// Web Push registration for the client. Lets a room wake this device with a
// notification even when the app is closed or the phone is locked (the service
// worker handles the `push` event).
//
// One browser subscription (one endpoint) serves every room on this device;
// each room is told about it separately, because each room is its own server
// object and keeps its own list of devices to notify.
//
// Each step reports a result the UI can show. Earlier versions swallowed every
// failure, so "notifications on" could mean nothing at all would ever arrive.
import { deriveKeys } from "@shared/crypto"
import { parseInviteKey } from "@shared/invite"
import type { PushConfigResponse } from "@shared/types"
import { api, ApiError } from "./api"
import type { RoomSession } from "./session"
import type { RememberedRoom } from "./vault"

/** What happened when this device tried to turn on background notifications. */
export type PushResult =
  | "subscribed" // this device will be woken for the room
  | "unsupported" // the browser has no Web Push
  | "needs-install" // iPhone/iPad: only an app added to the Home Screen can get them
  | "permission" // notification permission isn't granted
  | "server-off" // the server has no working VAPID keys
  | "failed" // the browser or the server refused the subscription

/** The room's credentials needed to (un)register this device for push. */
export interface PushRoomAuth {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
}

export function roomAuth(session: RoomSession): PushRoomAuth {
  return {
    roomId: session.invite.roomId,
    accessProof: session.keys.accessProof,
    participantId: session.participantId,
    participantProof: session.participantProof,
  }
}

export function isAppleMobile(): boolean {
  if (typeof navigator === "undefined") return false
  const iPadOS = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1
  return /iPad|iPhone|iPod/i.test(navigator.userAgent) || iPadOS
}

export function isStandaloneApp(): boolean {
  if (typeof window === "undefined") return false
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    window.matchMedia?.("(display-mode: fullscreen)").matches === true ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  )
}

export function pushSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof window !== "undefined" &&
    "PushManager" in window &&
    "Notification" in window
  )
}

/**
 * Safari on iPhone and iPad only offers notifications to a site that was added
 * to the Home Screen and opened from there; in a browser tab the APIs are
 * simply missing. Say so instead of "this browser can't show notifications".
 */
export function needsHomeScreenInstall(): boolean {
  return isAppleMobile() && !isStandaloneApp() && !pushSupported()
}

// Returns a Uint8Array backed by a plain ArrayBuffer (not ArrayBufferLike), as
// required by PushManager.subscribe's applicationServerKey under TS 5.7+.
export function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4)
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/")
  const raw = atob(b64)
  const buffer = new ArrayBuffer(raw.length)
  const out = new Uint8Array(buffer)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

let configCache: { at: number; value: PushConfigResponse } | null = null
const CONFIG_TTL_MS = 10 * 60 * 1000

/** The key to subscribe with, straight from the worker that signs pushes. */
export async function getPushConfig(roomId?: string): Promise<PushConfigResponse | null> {
  if (configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache.value
  try {
    const value = await api.pushVapid(roomId)
    configCache = { at: Date.now(), value }
    return value
  } catch {
    return null
  }
}

/** Test hook: forget the cached server key. */
export function resetPushConfigCache(): void {
  configCache = null
}

function sameKey(current: ArrayBuffer, wanted: Uint8Array): boolean {
  const a = new Uint8Array(current)
  if (a.length !== wanted.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== wanted[i]) return false
  return true
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return null
  // getRegistration() resolves undefined until the worker registers (it does
  // on "load"); `ready` waits for it, bounded so a missing worker can't hang us.
  const existing = await navigator.serviceWorker.getRegistration()
  if (existing) return existing
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
  ])
}

/** This device's push endpoint, if it has a subscription. */
export async function currentEndpoint(): Promise<string | null> {
  try {
    const reg = await registration()
    const sub = reg ? await reg.pushManager.getSubscription() : null
    return sub?.endpoint ?? null
  } catch {
    return null
  }
}

// A browser subscription for exactly this server key. One made for an older
// key (the server's keys were rotated) can never be delivered to, so replace it.
async function browserSubscription(
  reg: ServiceWorkerRegistration,
  publicKey: string,
): Promise<PushSubscription> {
  const key = urlBase64ToUint8Array(publicKey)
  const existing = await reg.pushManager.getSubscription()
  if (existing) {
    const current = existing.options?.applicationServerKey
    // Browsers that don't expose the key can't be checked; keep theirs.
    if (!current || sameKey(current, key)) return existing
    await existing.unsubscribe().catch(() => false)
  }
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
}

/**
 * Register this device for background notifications in one room. Safe to call
 * repeatedly: the room just refreshes its record of this device. Never asks for
 * permission itself; the caller does that from a tap (see notify.ts).
 */
export async function subscribePush(auth: PushRoomAuth): Promise<PushResult> {
  if (!pushSupported()) return needsHomeScreenInstall() ? "needs-install" : "unsupported"
  if (Notification.permission !== "granted") return "permission"
  const config = await getPushConfig(auth.roomId)
  if (!config) return "failed"
  if (!config.publicKey) return "server-off"
  try {
    const reg = await registration()
    if (!reg?.pushManager) return "unsupported"
    const sub = await browserSubscription(reg, config.publicKey)
    const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return "failed"
    await api.pushSubscribe({
      ...auth,
      subscription: {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      },
    })
    return "subscribed"
  } catch {
    return "failed"
  }
}

/** Tell one room to stop pushing to this device. Other rooms keep working. */
export async function unsubscribePush(auth: PushRoomAuth): Promise<void> {
  const endpoint = await currentEndpoint()
  if (!endpoint) return
  try {
    await api.pushUnsubscribe({ ...auth, endpoint })
  } catch {
    /* best effort: a dead registration is pruned once the device is gone */
  }
}

/**
 * Drop this device's push subscription altogether. Every room then gets "gone"
 * from the push service on its next try and forgets the device. Used when
 * notifications are switched off and when the vault is wiped, so a wiped phone
 * can't keep lighting up with alerts from rooms it no longer shows.
 */
export async function dropPushSubscription(): Promise<void> {
  try {
    const reg = await registration()
    const sub = reg ? await reg.pushManager.getSubscription() : null
    await sub?.unsubscribe()
  } catch {
    /* best effort */
  }
}

/** Saved rooms whose alerts are on: muted rooms get no background push. */
export function wantsPush(room: Pick<RememberedRoom, "muted">): boolean {
  return !room.muted
}

async function savedRoomAuth(room: RememberedRoom): Promise<PushRoomAuth | null> {
  if (!room.participantProof) return null
  const invite = parseInviteKey(room.inviteKey)
  if (!invite) return null
  try {
    const keys = await deriveKeys(invite.secret, invite.roomId)
    return {
      roomId: invite.roomId,
      accessProof: keys.accessProof,
      participantId: room.participantId,
      participantProof: room.participantProof,
    }
  } catch {
    return null
  }
}

/**
 * Bring every saved room in line with this device: register it with rooms whose
 * alerts are on, unregister it from muted ones. Rooms only learn about a device
 * when told, so without this a room you weren't looking at when you turned
 * notifications on (or after the browser replaced the subscription) would never
 * notify you. Returns how many rooms now push to this device.
 */
export async function syncSavedRooms(rooms: RememberedRoom[]): Promise<number> {
  if (!pushSupported() || Notification.permission !== "granted" || rooms.length === 0) return 0
  let registered = 0
  for (const room of rooms) {
    const auth = await savedRoomAuth(room)
    if (!auth) continue
    if (wantsPush(room)) {
      if ((await subscribePush(auth)) === "subscribed") registered++
      else if (configCache?.value.publicKey === "") break // server push is off
    } else {
      await unsubscribePush(auth)
    }
  }
  return registered
}

/** Unregister this device from one saved room, e.g. when it is forgotten. */
export async function unsubscribeSavedRoom(room: RememberedRoom): Promise<void> {
  const auth = await savedRoomAuth(room)
  if (auth) await unsubscribePush(auth)
}

export type TestPushResult =
  | { ok: true; status: number }
  | { ok: false; reason: PushResult | "rejected" | "busy" | "error"; status?: number }

/**
 * Ask the room to send this device a test notification after `delayMs`, and
 * report what the push service said (201 means it accepted it for delivery).
 */
export async function sendTestPush(session: RoomSession, delayMs = 0): Promise<TestPushResult> {
  const auth = roomAuth(session)
  const subscribed = await subscribePush(auth)
  if (subscribed !== "subscribed") return { ok: false, reason: subscribed }
  const endpoint = await currentEndpoint()
  if (!endpoint) return { ok: false, reason: "failed" }
  try {
    const { status } = await api.pushTest({ ...auth, endpoint, delayMs })
    return status >= 200 && status < 300 ? { ok: true, status } : { ok: false, reason: "rejected", status }
  } catch (e) {
    if (e instanceof ApiError && e.status === 429) return { ok: false, reason: "busy" }
    if (e instanceof ApiError && e.status === 503) return { ok: false, reason: "server-off" }
    return { ok: false, reason: "error" }
  }
}
