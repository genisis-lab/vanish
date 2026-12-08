import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"

// Runs public/sw.js as a browser would, against fake registration, clients and
// notification centre, and checks what a push shows in each situation.

const source = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")

const UA = {
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  android:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
}

const ROOM = "abcdefghij12345"
const OTHER_ROOM = "zyxwvutsrq98765"

interface Shown {
  title: string
  body?: string
  tag?: string
  data?: unknown
  close(): void
  [key: string]: unknown
}

type Answer = { room: string | null; visible: boolean; focused: boolean } | "silent"

interface FakeClient {
  url: string
  focused: boolean
  visibilityState: "visible" | "hidden"
  posted: unknown[]
  focus: ReturnType<typeof vi.fn>
  postMessage(message: unknown, ports?: Array<{ postMessage(data: unknown): void }>): void
}

function windowClient(answer: Answer, opts: Partial<FakeClient> = {}): FakeClient {
  const client: FakeClient = {
    url: "https://chat.example/",
    focused: false,
    visibilityState: "visible",
    posted: [],
    focus: vi.fn(async () => client),
    postMessage(message, ports) {
      client.posted.push(message)
      const msg = message as { type?: string }
      if (msg.type === "VANISH_WHICH_ROOM" && answer !== "silent") ports?.[0].postMessage(answer)
    },
    ...opts,
  }
  return client
}

// Ports deliver asynchronously, like the real thing.
class FakeMessageChannel {
  port1: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null }
  port2 = {
    postMessage: (data: unknown) => {
      queueMicrotask(() => this.port1.onmessage?.({ data }))
    },
  }
}

function loadWorker(ua: string, clients: FakeClient[] = []) {
  const listeners = new Map<string, Array<(event: unknown) => void>>()
  const notifications: Shown[] = []
  const shownLog: Shown[] = []
  const registration = {
    showNotification: vi.fn(async (title: string, options: Record<string, unknown> = {}) => {
      const shown: Shown = {
        title,
        ...options,
        close() {
          const at = notifications.indexOf(shown)
          if (at >= 0) notifications.splice(at, 1)
        },
      } as Shown
      // Same tag replaces the earlier notification, as browsers do.
      const same = notifications.findIndex((n) => options.tag && n.tag === options.tag)
      if (same >= 0) notifications.splice(same, 1)
      notifications.push(shown)
      shownLog.push(shown)
    }),
    getNotifications: vi.fn(async ({ tag }: { tag?: string } = {}) =>
      notifications.filter((n) => !tag || n.tag === tag),
    ),
    pushManager: { subscribe: vi.fn(async () => ({ endpoint: "https://push.example/new" })) },
  }
  const self = {
    navigator: { userAgent: ua },
    location: { origin: "https://chat.example" },
    registration,
    clients: {
      matchAll: vi.fn(async () => clients),
      openWindow: vi.fn(async (url: string) => ({ url })),
      claim: vi.fn(async () => {}),
    },
    skipWaiting: vi.fn(),
    addEventListener(type: string, fn: (event: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn])
    },
  }
  runInNewContext(source, {
    self,
    caches: { open: async () => ({ addAll: async () => {} }), keys: async () => [] },
    MessageChannel: FakeMessageChannel,
    // The worker gives a window half a second to answer; keep tests quick.
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 20)),
    URL,
    console,
  })

  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = []
    for (const fn of listeners.get(type) ?? []) {
      fn({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) })
    }
    await Promise.all(pending)
  }
  const push = (payload: unknown) =>
    dispatch("push", {
      data: {
        json: () => {
          if (typeof payload === "string") return JSON.parse(payload)
          return payload
        },
      },
    })
  const click = async (data: unknown) => {
    const notification = { data, close: vi.fn() }
    await dispatch("notificationclick", { notification })
    return notification
  }
  return { self, registration, notifications, shownLog, dispatch, push, click }
}

const msg = (id: string, room = ROOM) => ({ t: "msg", room, id })

describe("service worker: showing pushes", () => {
  it("shows a content-free notification when nothing is open", async () => {
    const sw = loadWorker(UA.android)
    await sw.push(msg("m1"))
    expect(sw.notifications).toHaveLength(1)
    expect(sw.notifications[0]).toMatchObject({
      title: "Vanish",
      body: "New encrypted message",
      tag: `vanish-${ROOM}`,
      renotify: true,
      icon: "/icon-192.png",
      badge: "/badge-96.png",
      data: { room: ROOM, ids: ["m1"] },
    })
  })

  it("keeps one notification per room and counts the messages", async () => {
    const sw = loadWorker(UA.iphone)
    await sw.push(msg("m1"))
    await sw.push(msg("m2"))
    await sw.push(msg("x1", OTHER_ROOM))
    expect(sw.notifications.map((n) => [n.tag, n.body])).toEqual([
      [`vanish-${ROOM}`, "2 new encrypted messages"],
      [`vanish-${OTHER_ROOM}`, "New encrypted message"],
    ])
    expect(sw.notifications[0].data).toEqual({ room: ROOM, ids: ["m1", "m2"] })
  })

  it("doesn't alert twice for a message the app already showed with its text", async () => {
    const sw = loadWorker(UA.iphone)
    await sw.registration.showNotification("Ash", {
      body: "see you at 6",
      tag: `vanish-${ROOM}`,
      data: { room: ROOM, ids: ["m1"] },
    })
    await sw.push(msg("m1"))
    expect(sw.notifications).toHaveLength(1)
    // WebKit still needs a notification for every push: the same one, quietly.
    expect(sw.registration.showNotification).toHaveBeenCalledTimes(2)
    expect(sw.notifications[0]).toMatchObject({
      title: "Ash",
      body: "see you at 6",
      renotify: false,
      data: { room: ROOM, ids: ["m1"] },
    })
  })

  it("stays quiet in Chrome when the open window shows that room", async () => {
    const window = windowClient({ room: ROOM, visible: true, focused: true }, { focused: true })
    const sw = loadWorker(UA.android, [window])
    await sw.push(msg("m1"))
    expect(sw.registration.showNotification).not.toHaveBeenCalled()
    expect(window.posted).toEqual([{ type: "VANISH_WHICH_ROOM" }])
  })

  it.each([
    ["iPhone", UA.iphone],
    ["Safari on a Mac", UA.mac],
  ])("on %s shows a silent notification and removes it at once", async (_name, ua) => {
    // WebKit cancels the push subscription after three pushes that show nothing.
    const window = windowClient({ room: ROOM, visible: true, focused: true })
    const sw = loadWorker(ua, [window])
    await sw.push(msg("m1"))
    expect(sw.registration.showNotification).toHaveBeenCalledTimes(1)
    expect(sw.shownLog[0]).toMatchObject({ tag: "vanish-quiet", silent: true })
    expect(sw.notifications).toEqual([])
  })

  it.each([
    ["another room", { room: OTHER_ROOM, visible: true, focused: true }],
    ["the home screen", { room: null, visible: true, focused: true }],
    ["the room, but not focused", { room: ROOM, visible: true, focused: false }],
    ["nothing (frozen window)", "silent" as const],
  ])("notifies when the open window shows %s", async (_name, answer) => {
    const sw = loadWorker(UA.android, [windowClient(answer as Answer)])
    await sw.push(msg("m1"))
    expect(sw.notifications.map((n) => n.tag)).toEqual([`vanish-${ROOM}`])
  })

  it("doesn't ask hidden windows, and notifies", async () => {
    const hidden = windowClient({ room: ROOM, visible: true, focused: true }, { visibilityState: "hidden" })
    const sw = loadWorker(UA.android, [hidden])
    await sw.push(msg("m1"))
    expect(hidden.posted).toEqual([])
    expect(sw.notifications).toHaveLength(1)
  })

  it("always shows a test notification", async () => {
    const window = windowClient({ room: ROOM, visible: true, focused: true })
    const sw = loadWorker(UA.android, [window])
    await sw.push({ t: "test", room: ROOM })
    expect(sw.notifications).toHaveLength(1)
    expect(sw.notifications[0]).toMatchObject({
      tag: "vanish-test",
      body: expect.stringContaining("notifications are working"),
    })
  })

  it("still shows something for a push it can't read", async () => {
    const sw = loadWorker(UA.iphone)
    await sw.push("{not json")
    await sw.push({ t: "msg", room: "../../etc", id: "m1" })
    expect(sw.notifications.map((n) => [n.tag, (n.data as { room: unknown }).room])).toEqual([
      ["vanish-message", null],
    ])
  })
})

describe("service worker: tapping a notification", () => {
  it("brings the open window forward and asks it to open the room", async () => {
    const window = windowClient("silent")
    const sw = loadWorker(UA.android, [window])
    const n = await sw.click({ room: ROOM, ids: ["m1"] })
    expect(n.close).toHaveBeenCalled()
    expect(window.focus).toHaveBeenCalled()
    expect(window.posted).toEqual([{ type: "VANISH_OPEN_ROOM", room: ROOM }])
    expect(sw.self.clients.openWindow).not.toHaveBeenCalled()
  })

  it("prefers the focused window over others", async () => {
    const background = windowClient("silent", { visibilityState: "hidden" })
    const front = windowClient("silent", { focused: true })
    const sw = loadWorker(UA.android, [background, front])
    await sw.click({ room: ROOM })
    expect(front.posted).toEqual([{ type: "VANISH_OPEN_ROOM", room: ROOM }])
    expect(background.posted).toEqual([])
  })

  it("starts the app on the room when nothing is open", async () => {
    const sw = loadWorker(UA.iphone)
    await sw.click({ room: ROOM })
    expect(sw.self.clients.openWindow).toHaveBeenCalledWith(`/?open=${ROOM}`)
  })

  it("starts on the home screen for a notification without a valid room", async () => {
    const sw = loadWorker(UA.iphone)
    await sw.click({ room: "javascript:alert(1)" })
    await sw.click(undefined)
    expect(sw.self.clients.openWindow.mock.calls).toEqual([["/"], ["/"]])
  })
})

describe("service worker: renewed subscriptions", () => {
  it("subscribes again with the same key and tells open windows", async () => {
    const window = windowClient("silent")
    const sw = loadWorker(UA.firefox, [window])
    const key = new Uint8Array([4, 1, 2, 3])
    await sw.dispatch("pushsubscriptionchange", {
      oldSubscription: { options: { applicationServerKey: key } },
    })
    expect(sw.registration.pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: key,
    })
    expect(window.posted).toEqual([{ type: "VANISH_PUSH_RENEWED" }])
  })

  it("leaves it to the app when the old key is unknown", async () => {
    const sw = loadWorker(UA.firefox, [windowClient("silent")])
    await sw.dispatch("pushsubscriptionchange", { oldSubscription: null })
    expect(sw.registration.pushManager.subscribe).not.toHaveBeenCalled()
  })
})
