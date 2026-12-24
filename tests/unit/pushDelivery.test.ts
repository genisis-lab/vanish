import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ATTENTION_LEASE_MS,
  pushTtlSeconds,
  RoomDurableObject,
} from "../../room-worker/src/RoomDurableObject"
import { MAX_PUSH_TTL_SECONDS } from "../../room-worker/src/webpush"
import {
  decryptPush,
  fakePushService,
  makeSubscriber,
  makeVapidKeys,
  readVapidHeader,
  type PushAnswer,
  type Subscriber,
} from "./pushTestKit"

// When does a new message wake someone's phone? These tests drive the room
// object the way the Pages functions do, with sockets restored the way
// Cloudflare hands them back after hibernation, and a fake push service that
// records (and can decrypt) every push the room sends.

interface FakeSocket {
  attachment: unknown
  deserializeAttachment(): unknown
  serializeAttachment: ReturnType<typeof vi.fn>
  send: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

function socket(participantId: string, attention?: { active: boolean; at: number }): FakeSocket {
  const ws: FakeSocket = {
    attachment: attention ? { participantId, attention } : { participantId },
    deserializeAttachment: () => ws.attachment,
    serializeAttachment: vi.fn((value: unknown) => {
      ws.attachment = structuredClone(value)
    }),
    send: vi.fn(),
    close: vi.fn(),
  }
  return ws
}

function memoryStorage() {
  const data = new Map<string, unknown>()
  return {
    data,
    get: vi.fn(async (key: string) => structuredClone(data.get(key))),
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown) => {
      const entries = typeof key === "string" ? { [key]: value } : key
      for (const [k, v] of Object.entries(entries)) data.set(k, structuredClone(v))
    }),
    delete: vi.fn(async (keys: string | string[]) => {
      let n = 0
      for (const k of Array.isArray(keys) ? keys : [keys]) if (data.delete(k)) n++
      return typeof keys === "string" ? n > 0 : n
    }),
    list: vi.fn(async ({ prefix }: { prefix: string }) => {
      const out = new Map<string, unknown>()
      for (const [k, v] of data) if (k.startsWith(prefix)) out.set(k, structuredClone(v))
      return out
    }),
    getAlarm: vi.fn(async () => null),
    setAlarm: vi.fn(async () => {}),
  }
}

interface SetupOptions {
  sockets?: FakeSocket[]
  env?: Record<string, string | undefined>
  answer?: PushAnswer
}

async function setup(opts: SetupOptions = {}) {
  const keys = await makeVapidKeys()
  const env = {
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: "mailto:ops@example.com",
    ...opts.env,
  }
  const sockets = opts.sockets ?? []
  const pending: Promise<unknown>[] = []
  const storage = memoryStorage()
  let ready: Promise<unknown> = Promise.resolve()
  const state = {
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => {
      ready = fn()
      return ready
    },
    getWebSockets: () => sockets,
    waitUntil: vi.fn((p: Promise<unknown>) => {
      pending.push(p)
    }),
    storage,
  }
  const room = new RoomDurableObject(state as unknown as DurableObjectState, env as never)
  await ready
  const internals = room as unknown as Record<string, unknown> & {
    core: {
      createRoom(input: object): void
      banParticipant(id: string): void
      touchParticipant(id: string, now: number): void
    }
  }
  internals.verifyProof = async () => true
  internals.verifyParticipantProof = async () => true
  internals.registerParticipantProof = async () => true
  internals.core.createRoom({
    roomId: "room-1",
    accessProofHash: "hash",
    inviteExpiresAt: null,
    ttlMs: 24 * 3_600_000,
    now: Date.now(),
  })

  const service = fakePushService(opts.answer ?? 201)
  vi.stubGlobal("fetch", service.fetch)

  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0))
  }
  const call = async (op: string, body: object) => {
    const res = await room.fetch(
      new Request(`https://room/${op}`, { method: "POST", body: JSON.stringify(body) }),
    )
    await settle()
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }
  const auth = (participantId: string) => ({
    roomId: "room-1",
    accessProof: "proof",
    participantId,
    participantProof: "pproof",
  })
  const subscribe = async (participantId: string, sub: Subscriber) => {
    const res = await call("push-subscribe", {
      ...auth(participantId),
      subscription: { endpoint: sub.endpoint, keys: sub.keys },
    })
    expect(res.status).toBe(200)
  }
  let counter = 0
  const post = (participantId: string, extra: Record<string, unknown> = {}) =>
    call("message", {
      roomId: "room-1",
      accessProof: "proof",
      participantProof: "pproof",
      message: {
        id: `m${++counter}`,
        participantId,
        envelope: "opaque",
        kind: "text",
        ...extra,
      },
    })
  const frame = async (ws: FakeSocket, value: object) => {
    await room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(value))
  }
  const pushedTo = () => service.sent.map((p) => p.url)
  return {
    room,
    internals,
    keys,
    env,
    state,
    storage,
    service,
    call,
    auth,
    subscribe,
    post,
    frame,
    pushedTo,
    settle,
  }
}

const BOB = "https://fcm.googleapis.com/fcm/send/bob-phone"
const ALICE = "https://web.push.apple.com/alice-phone"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("who gets a push for a new message", () => {
  it("pushes a member with nothing open, with only the room and message id inside", async () => {
    const t = await setup()
    const bob = await makeSubscriber(BOB)
    await t.subscribe("bob", bob)
    const res = await t.post("alice")
    expect(res.status).toBe(200)
    expect(t.pushedTo()).toEqual([BOB])
    const [push] = t.service.sent
    expect(JSON.parse(await decryptPush(bob, push.body))).toEqual({
      t: "msg",
      room: "room-1",
      id: res.body.message.id,
    })
    expect(push.headers.Urgency).toBe("high")
    const token = await readVapidHeader(push.headers.Authorization)
    expect(token.signatureValid).toBe(true)
    expect(token.publicKey).toBe(t.keys.publicKey)
    expect(token.claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "mailto:ops@example.com" })
  })

  it("never pushes the sender", async () => {
    const t = await setup()
    await t.subscribe("alice", await makeSubscriber(ALICE))
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("pushes a member whose app is connected but in the background", async () => {
    // The old rule skipped anyone with an open socket. Phones often keep the
    // socket alive for a while after the app is put away, so nothing arrived.
    const ws = socket("bob")
    const t = await setup({ sockets: [ws] })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.frame(ws, { t: "attention", active: false })
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("holds the push while the member has the room on screen, and sends once they leave", async () => {
    const ws = socket("bob")
    const t = await setup({ sockets: [ws] })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.frame(ws, { t: "attention", active: true })
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
    await t.frame(ws, { t: "attention", active: false })
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("stops trusting an on-screen report once it is older than the lease", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"))
    const ws = socket("bob")
    const t = await setup({ sockets: [ws] })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.frame(ws, { t: "attention", active: true })
    vi.setSystemTime(Date.now() + ATTENTION_LEASE_MS - 1_000)
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
    // The phone locked without saying so; its socket still looks open.
    vi.setSystemTime(Date.now() + 2_000)
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("counts any one device on screen for that member", async () => {
    const phone = socket("bob")
    const laptop = socket("bob")
    const t = await setup({ sockets: [phone, laptop] })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.frame(phone, { t: "attention", active: false })
    await t.frame(laptop, { t: "attention", active: true })
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
  })

  it("treats a socket from an older app that never reports as watching", async () => {
    const t = await setup({ sockets: [socket("bob")] })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
  })

  it("uses what a polling client reports with its requests", async () => {
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    expect((await t.call("list", { ...t.auth("bob"), active: true })).status).toBe(200)
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
    expect((await t.call("session", { ...t.auth("bob"), active: false })).status).toBe(200)
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("still pushes someone who was active moments ago but has put the app away", async () => {
    // The old rule also skipped anyone seen in the last 30 s, so a reply to a
    // message you had just sent never reached your locked phone.
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.post("bob")
    t.internals.core.touchParticipant("bob", Date.now())
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("sends nothing for decoy (quiet) messages or chat notices", async () => {
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    expect((await t.post("alice", { quiet: true })).status).toBe(200)
    expect(t.state.waitUntil).not.toHaveBeenCalled()
    const send = t.internals.sendPushNotifications as (m: object) => Promise<void>
    await send.call(t.room, {
      id: "notice",
      participantId: "alice",
      kind: "system",
      expiresAt: null,
    })
    expect(t.pushedTo()).toEqual([])
    expect((await t.post("alice", { quiet: "yes" })).status).toBe(400)
  })

  it("skips banned members", async () => {
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    t.internals.core.banParticipant("bob")
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
  })

  it("lets the push service hold the ping only until the message disappears", async () => {
    // Keep message creation and push delivery on the same millisecond.
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"))
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.post("alice", { ttlMs: 5 * 60_000 })
    await t.post("alice")
    const [short, long] = t.service.sent.map((p) => Number(p.headers.TTL))
    expect(short).toBe(300)
    expect(long).toBe(MAX_PUSH_TTL_SECONDS)
  })
})

describe("push TTL", () => {
  const now = 1_700_000_000_000
  it("follows the message's own expiry, up to a day", () => {
    expect(pushTtlSeconds(null, now)).toBe(MAX_PUSH_TTL_SECONDS)
    expect(pushTtlSeconds(now + 30_500, now)).toBe(30)
    expect(pushTtlSeconds(now + 3 * 86_400_000, now)).toBe(MAX_PUSH_TTL_SECONDS)
  })
  it("sends nothing for a message that is already gone", () => {
    expect(pushTtlSeconds(now + 999, now)).toBeNull()
    expect(pushTtlSeconds(now - 1, now)).toBeNull()
  })
})

describe("push service answers", () => {
  it("forgets a device the push service says is gone", async () => {
    const t = await setup({ answer: 410 })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
    expect(t.storage.data.get("pushSubs")).toEqual({})
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("keeps the device after a rejection and logs why, without the endpoint", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const t = await setup({
      answer: () => new Response(JSON.stringify({ reason: "BadJwtToken" }), { status: 403 }),
    })
    await t.subscribe("alice", await makeSubscriber(ALICE))
    await t.post("bob")
    expect(Object.keys(t.storage.data.get("pushSubs") as object)).toEqual([ALICE])
    const logged = warn.mock.calls.map(([line]) => String(line))
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0])).toEqual({
      event: "push.rejected",
      service: "web.push.apple.com",
      status: 403,
      reason: "BadJwtToken",
    })
    expect(logged[0]).not.toContain("alice-phone")
  })

  it("survives a network failure and logs it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const t = await setup()
    vi.stubGlobal("fetch", async () => {
      throw new Error("network down")
    })
    await t.subscribe("bob", await makeSubscriber(BOB))
    expect((await t.post("alice")).status).toBe(200)
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
      event: "push.failed",
      service: "fcm.googleapis.com",
    })
  })
})

describe("VAPID configuration", () => {
  it("serves the key the worker signs with, tidied of stray whitespace", async () => {
    const keys = await makeVapidKeys()
    const t = await setup({
      env: { VAPID_PUBLIC_KEY: `${keys.publicKey}\n`, VAPID_PRIVATE_KEY: ` ${keys.privateKey}\n` },
    })
    const res = await t.call("push-config", {})
    expect(res.body).toEqual({ publicKey: keys.publicKey, ready: true })
    const bob = await makeSubscriber(BOB)
    await t.subscribe("bob", bob)
    await t.post("alice")
    const token = await readVapidHeader(t.service.sent[0].headers.Authorization)
    expect(token).toMatchObject({ publicKey: keys.publicKey, signatureValid: true })
  })

  it("says so when the keys don't belong together, and sends nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const other = await makeVapidKeys()
    const t = await setup({ env: { VAPID_PRIVATE_KEY: other.privateKey } })
    const res = await t.call("push-config", {})
    expect(res.body).toEqual({ publicKey: "", ready: false, problem: "key-mismatch" })
    expect(JSON.parse(String(error.mock.calls[0][0]))).toEqual({
      event: "push.vapid_invalid",
      problem: "key-mismatch",
    })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
  })

  it("reports missing keys quietly", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const t = await setup({ env: { VAPID_PUBLIC_KEY: undefined, VAPID_PRIVATE_KEY: undefined } })
    expect((await t.call("push-config", {})).body).toEqual({
      publicKey: "",
      ready: false,
      problem: "missing",
    })
    expect(error).not.toHaveBeenCalled()
  })

  it.each([
    ["mailto: ops@example.com", "mailto:ops@example.com"],
    ["<ops@example.com>", "mailto:ops@example.com"],
    [undefined, "https://github.com/genisis-lab/vanish"],
  ])("signs with a contact Apple accepts (%j)", async (subject, expected) => {
    const t = await setup({ env: { VAPID_SUBJECT: subject } })
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.post("alice")
    const token = await readVapidHeader(t.service.sent[0].headers.Authorization)
    expect(token.claims.sub).toBe(expected)
  })
})

describe("test notification", () => {
  const test = (t: Awaited<ReturnType<typeof setup>>, who: string, endpoint: string, extra = {}) =>
    t.call("push-test", { ...t.auth(who), endpoint, ...extra })

  it("sends a test push to the caller's own device and reports the answer", async () => {
    const t = await setup()
    const bob = await makeSubscriber(BOB)
    await t.subscribe("bob", bob)
    const res = await test(t, "bob", BOB)
    expect(res).toEqual({ status: 200, body: { status: 201 } })
    const [push] = t.service.sent
    expect(push.headers.TTL).toBe("60")
    expect(JSON.parse(await decryptPush(bob, push.body))).toEqual({ t: "test", room: "room-1" })
  })

  it("waits first when asked, up to ten seconds", async () => {
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const pending = test(t, "bob", BOB, { delayMs: 60_000 })
    // The proof and key checks run on WebCrypto first; wait for the delay to start.
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(9_000)
    expect(t.pushedTo()).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await pending).body).toEqual({ status: 201 })
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("only tests a device registered to the caller", async () => {
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    expect((await test(t, "alice", BOB)).status).toBe(404)
    expect((await test(t, "bob", ALICE)).status).toBe(404)
    expect((await test(t, "bob", BOB, { delayMs: "soon" })).status).toBe(400)
    expect(t.pushedTo()).toEqual([])
  })

  it("is rate limited", async () => {
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    for (let i = 0; i < 3; i++) expect((await test(t, "bob", BOB)).status).toBe(200)
    expect((await test(t, "bob", BOB)).status).toBe(429)
  })

  it("explains when the server can't send pushes", async () => {
    const t = await setup({ env: { VAPID_PRIVATE_KEY: undefined } })
    await t.subscribe("bob", await makeSubscriber(BOB))
    expect(await test(t, "bob", BOB)).toEqual({
      status: 503,
      body: { error: "push not configured", problem: "missing" },
    })
  })

  it("forgets a registration the push service no longer knows", async () => {
    const t = await setup({ answer: 404 })
    await t.subscribe("bob", await makeSubscriber(BOB))
    expect((await test(t, "bob", BOB)).body).toEqual({ status: 404 })
    expect(t.storage.data.get("pushSubs")).toEqual({})
  })
})

describe("connecting", () => {
  // Node can't build a 101 response or a WebSocketPair; stand in for both.
  async function connect(t: Awaited<ReturnType<typeof setup>>, query: string) {
    const server = socket("unused")
    vi.stubGlobal("WebSocketPair", function WebSocketPair() {
      return { 0: socket("client-end"), 1: server }
    })
    const RealResponse = Response
    vi.stubGlobal(
      "Response",
      class extends RealResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          super(body, init?.status === 101 ? { ...init, status: 200 } : init)
        }
      },
    )
    ;(t.state as Record<string, unknown>).acceptWebSocket = vi.fn()
    const res = await t.room.fetch(
      new Request(`https://vanish.do/ws?room=room-1${query}`, {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "vanish.v1, proof, bob, pproof" },
      }),
    )
    vi.stubGlobal("Response", RealResponse)
    expect(res.status).toBe(200)
    return server
  }

  it("counts a new client's socket as away until it says otherwise", async () => {
    // A socket the client never got to use (a handshake that failed halfway)
    // must not hold back pushes.
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    const ws = await connect(t, "&attn=1")
    expect(ws.attachment).toMatchObject({ participantId: "bob", attention: { active: false } })
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
    await t.frame(ws, { t: "attention", active: true })
    await t.post("alice")
    expect(t.pushedTo()).toEqual([BOB])
  })

  it("keeps the old rule for clients that never report", async () => {
    const t = await setup()
    await t.subscribe("bob", await makeSubscriber(BOB))
    const ws = await connect(t, "")
    expect(ws.attachment).toEqual({ participantId: "bob" })
    await t.post("alice")
    expect(t.pushedTo()).toEqual([])
  })
})

describe("attention across hibernation", () => {
  it("keeps a socket's report on its attachment and never relays it", async () => {
    const ws = socket("bob")
    const peer = socket("carol")
    const t = await setup({ sockets: [ws, peer] })
    await t.frame(ws, { t: "attention", active: true })
    expect(ws.serializeAttachment).toHaveBeenCalledTimes(1)
    expect(ws.attachment).toMatchObject({ participantId: "bob", attention: { active: true } })
    expect(peer.send).not.toHaveBeenCalled()
    await t.frame(ws, { t: "attention", active: "yes" })
    expect(ws.serializeAttachment).toHaveBeenCalledTimes(1)
  })

  it("restores what each socket last reported after the room wakes", async () => {
    const now = Date.now()
    const watching = socket("bob", { active: true, at: now })
    const stale = socket("carol", { active: true, at: now - ATTENTION_LEASE_MS - 1 })
    const away = socket("dave", { active: false, at: now })
    const t = await setup({ sockets: [watching, stale, away] })
    const carol = "https://fcm.googleapis.com/fcm/send/carol-phone"
    const dave = "https://updates.push.services.mozilla.com/wpush/v2/dave"
    await t.subscribe("bob", await makeSubscriber(BOB))
    await t.subscribe("carol", await makeSubscriber(carol))
    await t.subscribe("dave", await makeSubscriber(dave))
    await t.post("alice")
    expect(t.pushedTo().sort()).toEqual([carol, dave].sort())
  })
})
