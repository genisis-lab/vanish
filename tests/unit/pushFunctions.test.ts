import { describe, expect, it, vi } from "vitest"
import { onRequestPost as pushTest } from "../../functions/api/push/test"
import { onRequestGet as vapid } from "../../functions/api/push/vapid"

// The Pages side of push: which key the app is given, and the test route.

const ROOM = "abcdefghij12345"

function envWith(answer: (op: string, body: unknown) => Response | Promise<Response>) {
  const calls: Array<{ room: string; op: string; body: unknown }> = []
  const env = {
    VAPID_PUBLIC_KEY: " pages-copy-of-key\n",
    ROOM: {
      idFromName: (name: string) => name,
      get: (room: string) => ({
        fetch: vi.fn(async (url: string, init: RequestInit) => {
          const op = new URL(url).pathname.slice(1)
          const body = JSON.parse(String(init.body))
          calls.push({ room, op, body })
          return answer(op, body)
        }),
      }),
    },
  }
  return { env, calls }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

async function getKey(env: object, query = `?room=${ROOM}`) {
  const request = new Request(`https://chat.example/api/push/vapid${query}`)
  const res = await vapid({ request, env } as never)
  return res.json()
}

describe("GET /api/push/vapid", () => {
  it("hands out the key the room worker signs with, and whether it can push", async () => {
    const { env, calls } = envWith(() => json({ publicKey: "", ready: false, problem: "key-mismatch" }))
    expect(await getKey(env)).toEqual({ publicKey: "", ready: false, problem: "key-mismatch" })
    expect(calls).toEqual([{ room: ROOM, op: "push-config", body: {} }])
  })

  it("falls back to the Pages key for older clients and older workers", async () => {
    const { env, calls } = envWith(() => json({ error: "unknown op" }, 404))
    expect(await getKey(env, "")).toEqual({ publicKey: "pages-copy-of-key" })
    expect(calls).toEqual([])
    expect(await getKey(env)).toEqual({ publicKey: "pages-copy-of-key" })
    expect(await getKey(env, "?room=../../x")).toEqual({ publicKey: "pages-copy-of-key" })
  })

  it("falls back when the worker can't be reached", async () => {
    const { env } = envWith(() => {
      throw new Error("unreachable")
    })
    expect(await getKey(env)).toEqual({ publicKey: "pages-copy-of-key" })
  })
})

describe("POST /api/push/test", () => {
  const body = {
    roomId: ROOM,
    accessProof: "access",
    participantId: "me",
    participantProof: "proof",
    endpoint: "https://fcm.googleapis.com/fcm/send/x",
    delayMs: 5000,
  }
  const post = (env: object, payload: object) =>
    pushTest({
      request: new Request("https://chat.example/api/push/test", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
      env,
    } as never)

  it("forwards to the room", async () => {
    const { env, calls } = envWith(() => json({ status: 201 }))
    const res = await post(env, body)
    expect(await res.json()).toEqual({ status: 201 })
    expect(calls).toEqual([{ room: ROOM, op: "push-test", body }])
  })

  it("rejects incomplete requests", async () => {
    const { env, calls } = envWith(() => json({ status: 201 }))
    const { endpoint: _drop, ...partial } = body
    expect((await post(env, partial)).status).toBe(400)
    expect(calls).toEqual([])
  })
})
