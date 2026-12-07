import { afterEach, describe, expect, it, vi } from "vitest"
import {
  appActive,
  clearRoomNotifications,
  enableNotifications,
  showMessageNotification,
} from "../../src/lib/notify"

// Notifications the open app shows itself, with the decrypted text, and how
// they share one notification per room with the content-free pushes.

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"

interface Shown {
  title: string
  tag?: string
  body?: string
  data?: unknown
  close(): void
  [key: string]: unknown
}

function fakePage(
  opts: {
    visible?: boolean
    focused?: boolean
    permission?: NotificationPermission
    grant?: NotificationPermission
    ua?: string
    notifications?: boolean
  } = {},
) {
  const shown: Shown[] = []
  const reg = {
    showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => {
      const n = {
        title,
        ...options,
        close: () => shown.splice(shown.indexOf(n), 1),
      } as Shown
      const same = shown.findIndex((s) => s.tag === options.tag)
      if (same >= 0) shown.splice(same, 1)
      shown.push(n)
    }),
    getNotifications: vi.fn(async ({ tag }: { tag: string }) => shown.filter((n) => n.tag === tag)),
  }
  const Notification = {
    permission: opts.permission ?? "granted",
    requestPermission: vi.fn(async () => {
      Notification.permission = opts.grant ?? "granted"
      return Notification.permission
    }),
  }
  const store = new Map<string, string>()
  vi.stubGlobal("window", opts.notifications === false ? {} : { Notification })
  vi.stubGlobal("Notification", Notification)
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  })
  vi.stubGlobal("document", {
    visibilityState: opts.visible === false ? "hidden" : "visible",
    hasFocus: () => opts.focused ?? false,
  })
  vi.stubGlobal("navigator", {
    userAgent: opts.ua ?? "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0",
    platform: "Linux",
    maxTouchPoints: 0,
    serviceWorker: { getRegistration: async () => reg },
  })
  return { reg, shown, Notification }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const ROOM = "abcdefghij12345"

describe("notifications from the open app", () => {
  it("count a window as away unless it is visible and focused", () => {
    fakePage({ visible: true, focused: true })
    expect(appActive()).toBe(true)
    fakePage({ visible: true, focused: false })
    expect(appActive()).toBe(false)
    fakePage({ visible: false, focused: true })
    expect(appActive()).toBe(false)
  })

  it("stay quiet while the app is in use", async () => {
    const page = fakePage({ focused: true })
    await showMessageNotification({ roomId: ROOM, messageId: "m1", title: "Ash", body: "hi" })
    expect(page.reg.showNotification).not.toHaveBeenCalled()
  })

  it("show the decrypted text in the room's one notification", async () => {
    const page = fakePage({ visible: false })
    await showMessageNotification({ roomId: ROOM, messageId: "m1", title: "Ash", body: "hi" })
    expect(page.shown).toHaveLength(1)
    expect(page.shown[0]).toMatchObject({
      title: "Ash",
      body: "hi",
      tag: `vanish-${ROOM}`,
      icon: "/icon-192.png",
      badge: "/badge-96.png",
      renotify: true,
      data: { room: ROOM, ids: ["m1"] },
    })
  })

  it("replace a push's generic text without alerting again", async () => {
    const page = fakePage({ visible: false })
    // The push for m1 got here first.
    await page.reg.showNotification("Vanish", {
      body: "New encrypted message",
      tag: `vanish-${ROOM}`,
      data: { room: ROOM, ids: ["m1"] },
    })
    await showMessageNotification({ roomId: ROOM, messageId: "m1", title: "Ash", body: "hi" })
    expect(page.shown).toHaveLength(1)
    expect(page.shown[0]).toMatchObject({ body: "hi", renotify: false, data: { ids: ["m1"] } })
    // A newer message does alert.
    await showMessageNotification({ roomId: ROOM, messageId: "m2", title: "Ash", body: "again" })
    expect(page.shown[0]).toMatchObject({ body: "again", renotify: true, data: { ids: ["m1", "m2"] } })
  })

  it("are cleared when the room is opened", async () => {
    const page = fakePage({ visible: false })
    await showMessageNotification({ roomId: ROOM, messageId: "m1", title: "Ash", body: "hi" })
    await clearRoomNotifications(ROOM)
    expect(page.shown).toEqual([])
  })
})

describe("turning notifications on", () => {
  it("asks for permission only when the browser hasn't been asked", async () => {
    const page = fakePage({ permission: "default" })
    expect(await enableNotifications()).toBe("enabled")
    expect(page.Notification.requestPermission).toHaveBeenCalledTimes(1)
    const again = fakePage({ permission: "granted" })
    expect(await enableNotifications()).toBe("enabled")
    expect(again.Notification.requestPermission).not.toHaveBeenCalled()
  })

  it("reports a refusal", async () => {
    fakePage({ permission: "default", grant: "denied" })
    expect(await enableNotifications()).toBe("blocked")
    fakePage({ permission: "denied" })
    expect(await enableNotifications()).toBe("blocked")
  })

  it("sends iPhone browser tabs to the Home Screen", async () => {
    fakePage({ ua: IPHONE, notifications: false })
    expect(await enableNotifications()).toBe("needs-install")
  })
})
