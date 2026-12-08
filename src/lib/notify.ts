// Local message notifications, with first-class PWA support.
//
// These are notifications the running app shows itself for messages it has
// just decrypted, so they can name the sender and preview the text: nothing
// extra leaves the device. Background notifications for a closed app come from
// Web Push instead (see push.ts and public/sw.js); they carry no content.
//
// When the app is open but hidden, both can fire for the same message. They
// share one notification per room (the tag) and record the message ids they
// cover, so whichever comes second updates that notification quietly instead
// of alerting twice. We prefer the service worker registration's
// showNotification() because installed PWAs (especially on Android) cannot use
// the page-level `new Notification()`.

import { isAppleMobile, isStandaloneApp } from "./push"

const PREF_KEY = "vanish.notify"
export const NOTIFICATION_ICON = "/icon-192.png"
export const NOTIFICATION_BADGE = "/badge-96.png"
/** How many message ids one room's notification remembers. */
const MAX_IDS = 50

export function notificationsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window
}

export function notificationPermission(): NotificationPermission {
  if (!notificationsSupported()) return "denied"
  return Notification.permission
}

/**
 * Where this device stands on notifications, for the UI: "needs-install" is an
 * iPhone or iPad browser tab, which only gets notifications once Vanish is on
 * the Home Screen and opened from there.
 */
export type NotificationSupport = "supported" | "needs-install" | "unsupported"

export function notificationSupport(): NotificationSupport {
  if (notificationsSupported()) return "supported"
  return isAppleMobile() && !isStandaloneApp() ? "needs-install" : "unsupported"
}

// User preference, independent of the OS permission. Defaults to on so that
// once permission is granted notifications work without a second opt-in.
export function notificationsEnabled(): boolean {
  if (!notificationsSupported() || Notification.permission !== "granted") return false
  try {
    return localStorage.getItem(PREF_KEY) !== "0"
  } catch {
    return true
  }
}

export function setNotificationsEnabled(on: boolean): void {
  try {
    localStorage.setItem(PREF_KEY, on ? "1" : "0")
  } catch {
    /* storage unavailable — ignore */
  }
}

/** True once the person turned notifications off on this device. */
export function notificationsTurnedOff(): boolean {
  try {
    return localStorage.getItem(PREF_KEY) === "0"
  } catch {
    return false
  }
}

export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!notificationsSupported()) return "denied"
  if (Notification.permission !== "default") return Notification.permission
  try {
    return await Notification.requestPermission()
  } catch {
    return Notification.permission
  }
}

/**
 * One-call helper for an explicit "turn on notifications" tap. Browsers (Safari
 * and Firefox strictly) only show the permission prompt during a tap or click,
 * so call this directly from the click handler, before any other await.
 */
export async function enableNotifications(): Promise<
  "enabled" | "blocked" | "unsupported" | "needs-install"
> {
  const support = notificationSupport()
  if (support !== "supported") return support
  let permission = Notification.permission
  if (permission === "default") permission = await requestNotificationPermission()
  if (permission !== "granted") return "blocked"
  setNotificationsEnabled(true)
  return "enabled"
}

/**
 * This window has Vanish on screen and in use: visible and focused. A window
 * left visible behind another app on a desktop counts as away, like in other
 * chat apps, so its messages still raise a notification.
 */
export function appActive(): boolean {
  if (typeof document === "undefined" || document.visibilityState !== "visible") return false
  try {
    return document.hasFocus()
  } catch {
    return true
  }
}

export function roomNotificationTag(roomId: string): string {
  return "vanish-" + roomId
}

/** Message ids a shown notification covers (see the service worker). */
export function coveredIds(n: { data?: unknown }): string[] {
  const ids = (n.data as { ids?: unknown } | null | undefined)?.ids
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
}

async function swRegistration(): Promise<ServiceWorkerRegistration | null> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null
    return (await navigator.serviceWorker.getRegistration()) ?? null
  } catch {
    return null
  }
}

async function shownFor(reg: ServiceWorkerRegistration, tag: string): Promise<Notification[]> {
  try {
    return await reg.getNotifications({ tag })
  } catch {
    return []
  }
}

let lastNotification: Notification | null = null

// `renotify` is valid at runtime (and requires `tag`) but isn't declared on
// NotificationOptions in this project's DOM lib, so widen the payload type.
type VanishNotificationOptions = NotificationOptions & { renotify?: boolean }

export async function showMessageNotification(opts: {
  roomId: string
  messageId: string
  title: string
  body: string
}): Promise<void> {
  if (!notificationsEnabled()) return
  // Never interrupt while Vanish is on screen and in use.
  if (appActive()) return

  const tag = roomNotificationTag(opts.roomId)
  const reg = await swRegistration()
  // Prefer the service worker registration (required inside an installed PWA).
  if (reg && "showNotification" in reg) {
    try {
      const shown = await shownFor(reg, tag)
      const ids = shown.flatMap(coveredIds)
      // A push for this message got here first: replace its generic text with
      // the decrypted one, without a second sound or buzz.
      const alreadyAlerted = ids.includes(opts.messageId)
      const payload: VanishNotificationOptions = {
        body: opts.body,
        tag,
        icon: NOTIFICATION_ICON,
        badge: NOTIFICATION_BADGE,
        renotify: !alreadyAlerted,
        data: {
          room: opts.roomId,
          ids: [...ids.filter((id) => id !== opts.messageId), opts.messageId].slice(-MAX_IDS),
        },
      }
      await reg.showNotification(opts.title, payload)
      return
    } catch {
      /* fall through to the page-level Notification */
    }
  }

  try {
    lastNotification?.close()
    lastNotification = new Notification(opts.title, {
      body: opts.body,
      tag,
      icon: NOTIFICATION_ICON,
    })
    lastNotification.onclick = () => {
      try {
        window.focus()
      } catch {
        /* ignore */
      }
      lastNotification?.close()
    }
  } catch {
    /* notifications unavailable in this context — ignore */
  }
}

/** Clear a room's notifications once the room is on screen again. */
export async function clearRoomNotifications(roomId: string): Promise<void> {
  const reg = await swRegistration()
  if (!reg) return
  for (const n of await shownFor(reg, roomNotificationTag(roomId))) n.close()
}
