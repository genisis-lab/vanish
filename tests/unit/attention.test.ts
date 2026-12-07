// @vitest-environment happy-dom
// How a device tells its room whether the room is on screen, which decides
// whether the room sends this device a push for new messages.
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ListMessagesRequest } from "@shared/types"
import { Realtime, type RealtimeHandlers } from "../../src/lib/realtime"
import type { RoomSession } from "../../src/lib/session"

const lists = vi.hoisted(() => [] as ListMessagesRequest[])

vi.mock("../../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/api")>()),
  api: {
    listMessages: async (req: ListMessagesRequest) => {
      lists.push(req)
      return { messages: [], currentMessageIds: [], serverTime: Date.now(), signals: [] }
    },
  },
}))

class FakeSocket {
  static OPEN = 1
  static instances: FakeSocket[] = []
  readyState = 0
  sent: unknown[] = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    FakeSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.()
  }
}

const session = {
  invite: { roomId: "r".repeat(22) },
  keys: { accessProof: "proof" },
  participantId: "bea",
  participantProof: "bea-proof",
  username: "Bea",
} as RoomSession

const handlers = new Proxy({} as RealtimeHandlers, {
  get: (_target, name) => (name === "onSync" ? () => null : () => {}),
})

let rt: Realtime | null = null

beforeEach(() => {
  vi.useFakeTimers()
  lists.length = 0
  FakeSocket.instances = []
})

afterEach(() => {
  rt?.stop()
  rt = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const attentionFrames = (ws: FakeSocket) =>
  ws.sent.filter((f) => (f as { t?: string }).t === "attention")

it("reports over the socket when it changes, when it opens, and on each reminder", async () => {
  vi.stubGlobal("WebSocket", FakeSocket)
  rt = new Realtime(session, handlers)
  rt.start()
  rt.setAttention(true) // before the socket is open: sent once it opens
  const ws = FakeSocket.instances[0]
  // Tells the room this client reports, so the socket alone holds back nothing.
  expect(new URL(ws.url).searchParams.get("attn")).toBe("1")
  ws.open()
  expect(attentionFrames(ws)).toEqual([{ t: "attention", active: true }])
  rt.setAttention(true)
  expect(attentionFrames(ws)).toHaveLength(1)
  rt.setAttention(false)
  rt.renewAttention()
  expect(attentionFrames(ws)).toEqual([
    { t: "attention", active: true },
    { t: "attention", active: false },
    { t: "attention", active: false },
  ])
  expect(rt.active).toBe(false)
})

it("on the polling fallback, every poll carries it and leaving is reported at once", async () => {
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor() {
        throw new Error("no socket")
      }
    },
  )
  rt = new Realtime(session, handlers)
  rt.setAttention(true)
  rt.start()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(lists.length).toBeGreaterThan(0)
  expect(lists.every((req) => req.active === true)).toBe(true)

  const before = lists.length
  rt.setAttention(false)
  // No waiting for the next tick: a phone may freeze the page right away.
  await vi.advanceTimersByTimeAsync(0)
  expect(lists.length).toBe(before + 1)
  expect(lists.at(-1)?.active).toBe(false)
})
