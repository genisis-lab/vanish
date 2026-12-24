import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createInvite } from "../../shared/invite"
import { ApiError } from "../../src/lib/api"
import type { RoomSession } from "../../src/lib/session"
import type { RememberedRoom } from "../../src/lib/vault"

// The app side of background notifications: what this device does to sign up
// with a room, and what it reports when it can't.

const api = vi.hoisted(() => ({
  pushVapid: vi.fn(),
  pushSubscribe: vi.fn(),
  pushUnsubscribe: vi.fn(),
  pushTest: vi.fn(),
}))
vi.mock("../../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/api")>()),
  api,
}))

const push = await import("../../src/lib/push")

const UA = {
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  android:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
}

const SERVER_KEY = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM"

function keyBytes(b64u: string): ArrayBuffer {
  return new Uint8Array(Buffer.from(b64u, "base64url")).buffer
}

interface FakeSub {
  endpoint: string
  options: { applicationServerKey: ArrayBuffer | null }
  toJSON(): { endpoint: string; keys: { p256dh: string; auth: string } }
  unsubscribe: ReturnType<typeof vi.fn>
}

function fakeBrowser(
  opts: {
    ua?: string
    standalone?: boolean
    push?: boolean
    permission?: NotificationPermission
    existingKey?: string | null
  } = {},
) {
  const { ua = UA.android, standalone = false, push: hasPush = true, permission = "granted" } = opts
  let current: FakeSub | null = null
  let n = 0
  const makeSub = (key: ArrayBuffer | null): FakeSub => {
    const sub: FakeSub = {
      endpoint: `https://fcm.googleapis.com/fcm/send/device-${++n}`,
      options: { applicationServerKey: key },
      toJSON: () => ({ endpoint: sub.endpoint, keys: { p256dh: "p256dh-key", auth: "auth-key" } }),
      unsubscribe: vi.fn(async () => {
        if (current === sub) current = null
        return true
      }),
    }
    return sub
  }
  if (opts.existingKey !== undefined) {
    current = makeSub(opts.existingKey === null ? null : keyBytes(opts.existingKey))
  }
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async ({ applicationServerKey }: PushSubscriptionOptionsInit) => {
      current = makeSub(new Uint8Array(applicationServerKey as Uint8Array).buffer)
      return current
    }),
  }
  const reg = { pushManager }
  const Notification = { permission }
  const win: Record<string, unknown> = {
    matchMedia: (query: string) => ({ matches: standalone && query.includes("standalone") }),
  }
  if (hasPush) {
    win.PushManager = function PushManager() {}
    win.Notification = Notification
  }
  vi.stubGlobal("window", win)
  vi.stubGlobal("Notification", Notification)
  vi.stubGlobal("navigator", {
    userAgent: ua,
    platform: ua.includes("iPhone") ? "iPhone" : "Linux armv8l",
    maxTouchPoints: 5,
    serviceWorker: { getRegistration: async () => reg, ready: Promise.resolve(reg) },
  })
  return { pushManager, current: () => current }
}

const auth = {
  roomId: "room-aaaaaaaaaa",
  accessProof: "access",
  participantId: "me",
  participantProof: "proof",
}

beforeEach(() => {
  push.resetPushConfigCache()
  api.pushVapid.mockReset().mockResolvedValue({ publicKey: SERVER_KEY, ready: true })
  api.pushSubscribe.mockReset().mockResolvedValue({ ok: true })
  api.pushUnsubscribe.mockReset().mockResolvedValue({ ok: true })
  api.pushTest.mockReset().mockResolvedValue({ status: 201 })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("signing this device up for a room", () => {
  it("subscribes with the worker's own key and tells the room", async () => {
    const browser = fakeBrowser()
    expect(await push.subscribePush(auth)).toBe("subscribed")
    expect(api.pushVapid).toHaveBeenCalledWith(auth.roomId)
    const [{ applicationServerKey, userVisibleOnly }] = browser.pushManager.subscribe.mock.calls[0]
    expect(userVisibleOnly).toBe(true)
    expect(Buffer.from(applicationServerKey as Uint8Array).toString("base64url")).toBe(SERVER_KEY)
    expect(api.pushSubscribe).toHaveBeenCalledWith({
      ...auth,
      subscription: {
        endpoint: browser.current()!.endpoint,
        keys: { p256dh: "p256dh-key", auth: "auth-key" },
      },
    })
  })

  it("reuses the subscription it already has for that key", async () => {
    const browser = fakeBrowser({ existingKey: SERVER_KEY })
    const before = browser.current()
    expect(await push.subscribePush(auth)).toBe("subscribed")
    expect(browser.pushManager.subscribe).not.toHaveBeenCalled()
    expect(browser.current()).toBe(before)
  })

  it("replaces a subscription made for an older server key", async () => {
    // A subscription is bound to one key; after a key change nothing sent with
    // the new key can reach it.
    const oldKey = "BOld" + SERVER_KEY.slice(4)
    const browser = fakeBrowser({ existingKey: oldKey })
    const stale = browser.current()!
    expect(await push.subscribePush(auth)).toBe("subscribed")
    expect(stale.unsubscribe).toHaveBeenCalled()
    expect(browser.pushManager.subscribe).toHaveBeenCalledTimes(1)
    expect(browser.current()).not.toBe(stale)
  })

  it("keeps a subscription whose key the browser doesn't expose", async () => {
    const browser = fakeBrowser({ existingKey: null })
    expect(await push.subscribePush(auth)).toBe("subscribed")
    expect(browser.pushManager.subscribe).not.toHaveBeenCalled()
  })

  it("asks the server for its key once, not for every room", async () => {
    fakeBrowser()
    await push.subscribePush(auth)
    await push.subscribePush({ ...auth, roomId: "room-bbbbbbbbbb" })
    expect(api.pushVapid).toHaveBeenCalledTimes(1)
  })

  it("says what stands in the way", async () => {
    fakeBrowser({ ua: UA.iphone, push: false })
    expect(await push.subscribePush(auth)).toBe("needs-install")

    fakeBrowser({ push: false })
    expect(await push.subscribePush(auth)).toBe("unsupported")

    fakeBrowser({ permission: "default" })
    expect(await push.subscribePush(auth)).toBe("permission")

    fakeBrowser()
    api.pushVapid.mockResolvedValueOnce({ publicKey: "", ready: false, problem: "missing" })
    expect(await push.subscribePush(auth)).toBe("server-off")

    push.resetPushConfigCache()
    api.pushVapid.mockRejectedValueOnce(new Error("offline"))
    expect(await push.subscribePush(auth)).toBe("failed")

    push.resetPushConfigCache()
    api.pushSubscribe.mockRejectedValueOnce(new ApiError(400, "bad subscription"))
    expect(await push.subscribePush(auth)).toBe("failed")
  })

  it("knows an iPhone Home Screen app can get notifications", () => {
    fakeBrowser({ ua: UA.iphone, standalone: true })
    expect(push.isStandaloneApp()).toBe(true)
    expect(push.needsHomeScreenInstall()).toBe(false)
    fakeBrowser({ ua: UA.iphone, push: false })
    expect(push.needsHomeScreenInstall()).toBe(true)
  })
})

describe("signing off", () => {
  it("tells one room to stop, using this device's endpoint", async () => {
    const browser = fakeBrowser({ existingKey: SERVER_KEY })
    await push.unsubscribePush(auth)
    expect(api.pushUnsubscribe).toHaveBeenCalledWith({ ...auth, endpoint: browser.current()!.endpoint })
  })

  it("drops the browser subscription altogether", async () => {
    const browser = fakeBrowser({ existingKey: SERVER_KEY })
    const sub = browser.current()!
    await push.dropPushSubscription()
    expect(sub.unsubscribe).toHaveBeenCalled()
    expect(browser.current()).toBeNull()
  })
})

describe("keeping saved rooms in step", () => {
  const saved = (extra: Partial<RememberedRoom> = {}): RememberedRoom => {
    const invite = createInvite()
    return {
      roomId: invite.roomId,
      inviteKey: invite.inviteKey,
      username: "Ash",
      participantId: "me",
      participantProof: "proof",
      lastUsed: 0,
      ...extra,
    }
  }

  it("signs up with rooms whose alerts are on and off muted ones", async () => {
    fakeBrowser({ existingKey: SERVER_KEY })
    const loud = saved()
    const muted = saved({ muted: true })
    const mentions = saved({ mentionsOnly: true })
    expect(await push.syncSavedRooms([loud, muted, mentions])).toBe(2)
    const subscribed = api.pushSubscribe.mock.calls.map(([body]) => body.roomId)
    expect(subscribed).toEqual([loud.roomId, mentions.roomId])
    expect(api.pushUnsubscribe.mock.calls.map(([body]) => body.roomId)).toEqual([muted.roomId])
    // Each room gets its own proofs, derived from its own invite.
    const proofs = api.pushSubscribe.mock.calls.map(([body]) => body.accessProof)
    expect(new Set(proofs).size).toBe(2)
  })

  it("does nothing without permission, and stops early when the server can't push", async () => {
    fakeBrowser({ permission: "default" })
    expect(await push.syncSavedRooms([saved()])).toBe(0)
    expect(api.pushVapid).not.toHaveBeenCalled()

    fakeBrowser()
    api.pushVapid.mockResolvedValue({ publicKey: "", ready: false, problem: "missing" })
    expect(await push.syncSavedRooms([saved(), saved(), saved()])).toBe(0)
    expect(api.pushVapid).toHaveBeenCalledTimes(1)
  })

  it("skips rooms saved without a device proof", async () => {
    fakeBrowser()
    expect(await push.syncSavedRooms([saved({ participantProof: undefined })])).toBe(0)
    expect(api.pushSubscribe).not.toHaveBeenCalled()
  })
})

describe("test notification", () => {
  const invite = createInvite()
  const session = {
    invite: { roomId: invite.roomId },
    keys: { accessProof: "access" },
    participantId: "me",
    participantProof: "proof",
  } as unknown as RoomSession

  it("reports the push service's answer", async () => {
    const browser = fakeBrowser({ existingKey: SERVER_KEY })
    expect(await push.sendTestPush(session, 5000)).toEqual({ ok: true, status: 201 })
    expect(api.pushTest).toHaveBeenCalledWith({
      roomId: invite.roomId,
      accessProof: "access",
      participantId: "me",
      participantProof: "proof",
      endpoint: browser.current()!.endpoint,
      delayMs: 5000,
    })
  })

  it("explains failures", async () => {
    fakeBrowser({ existingKey: SERVER_KEY })
    api.pushTest.mockResolvedValueOnce({ status: 403 })
    expect(await push.sendTestPush(session)).toEqual({ ok: false, reason: "rejected", status: 403 })
    api.pushTest.mockRejectedValueOnce(new ApiError(429, "rate limited"))
    expect(await push.sendTestPush(session)).toEqual({ ok: false, reason: "busy" })
    api.pushTest.mockRejectedValueOnce(new ApiError(503, "push not configured"))
    expect(await push.sendTestPush(session)).toEqual({ ok: false, reason: "server-off" })
    fakeBrowser({ permission: "denied" })
    expect(await push.sendTestPush(session)).toEqual({ ok: false, reason: "permission" })
  })
})
