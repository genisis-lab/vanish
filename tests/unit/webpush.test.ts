import { afterEach, describe, expect, it, vi } from "vitest"
import {
  checkVapidKeys,
  encryptPayload,
  MAX_PUSH_TTL_SECONDS,
  normalizeVapidSubject,
  sendWebPush,
} from "../../room-worker/src/webpush"
import {
  b64u,
  decryptPush,
  fakePushService,
  fromB64u,
  makeSubscriber,
  makeVapidKeys,
  readVapidHeader,
  type Subscriber,
} from "./pushTestKit"

// RFC 8291 Appendix A: the worked example every Web Push library checks against.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
}

async function ecdhPair(publicKey: string, privateKey: string): Promise<CryptoKeyPair> {
  const point = fromB64u(publicKey)
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    x: b64u(point.slice(1, 33)),
    y: b64u(point.slice(33, 65)),
    d: privateKey,
  }
  const algorithm = { name: "ECDH", namedCurve: "P-256" }
  return {
    publicKey: await crypto.subtle.importKey("raw", point, algorithm, true, []),
    privateKey: await crypto.subtle.importKey("jwk", jwk, algorithm, true, ["deriveBits"]),
  }
}

const utf8 = (text: string) => new TextEncoder().encode(text)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("push payload encryption (RFC 8291)", () => {
  it("matches the RFC's worked example byte for byte", async () => {
    const body = await encryptPayload(
      { endpoint: "https://push.example/", keys: { p256dh: RFC.uaPublic, auth: RFC.auth } },
      utf8(RFC.plaintext),
      { serverKeys: await ecdhPair(RFC.asPublic, RFC.asPrivate), salt: fromB64u(RFC.salt) },
    )
    expect(b64u(body)).toBe(RFC.body)
  })

  it("decrypts the RFC's example with the browser's key", async () => {
    const ua = await ecdhPair(RFC.uaPublic, RFC.uaPrivate)
    const subscriber: Subscriber = {
      endpoint: "https://push.example/",
      keys: { p256dh: RFC.uaPublic, auth: RFC.auth },
      privateKey: ua.privateKey,
    }
    expect(await decryptPush(subscriber, fromB64u(RFC.body))).toBe(RFC.plaintext)
  })

  it("uses a fresh key and salt for every push, and each one decrypts", async () => {
    const sub = await makeSubscriber("https://fcm.googleapis.com/fcm/send/abc")
    const text = JSON.stringify({ t: "msg", room: "room-1", id: "m1" })
    const first = await encryptPayload(sub, utf8(text))
    const second = await encryptPayload(sub, utf8(text))
    expect(b64u(first)).not.toBe(b64u(second))
    expect(b64u(first.slice(0, 16))).not.toBe(b64u(second.slice(0, 16)))
    expect(await decryptPush(sub, first)).toBe(text)
    expect(await decryptPush(sub, second)).toBe(text)
    // One record: header (16 salt + 4 size + 1 + 65 key) + text + delimiter + 16 tag.
    expect(first.length).toBe(86 + text.length + 1 + 16)
  })
})

describe("sending a push", () => {
  const endpoint = "https://web.push.apple.com/QGuS1aWqTVuN9ZhpqoLo1bQ"

  async function send(
    answer: Parameters<typeof fakePushService>[0],
    opts?: Parameters<typeof sendWebPush>[3],
    subject = "mailto:ops@example.com",
  ) {
    const vapid = { ...(await makeVapidKeys()), subject }
    const sub = await makeSubscriber(endpoint)
    const service = fakePushService(answer)
    vi.stubGlobal("fetch", service.fetch)
    const result = await sendWebPush(sub, '{"t":"msg"}', vapid, opts)
    return { result, sent: service.sent, sub, vapid }
  }

  it("signs a VAPID token the push service will accept and encrypts the body", async () => {
    const before = Math.floor(Date.now() / 1000)
    const { result, sent, sub, vapid } = await send(201)
    expect(result).toEqual({ status: 201 })
    expect(sent).toHaveLength(1)
    const [req] = sent
    expect(req.url).toBe(endpoint)
    expect(req.headers["Content-Encoding"]).toBe("aes128gcm")
    expect(req.headers["Content-Type"]).toBe("application/octet-stream")
    expect(req.headers.Urgency).toBe("high")
    expect(req.headers.TTL).toBe("60")

    const token = await readVapidHeader(req.headers.Authorization)
    expect(token.signatureValid).toBe(true)
    expect(token.publicKey).toBe(vapid.publicKey)
    expect(token.header).toEqual({ typ: "JWT", alg: "ES256" })
    expect(token.claims.aud).toBe("https://web.push.apple.com")
    expect(token.claims.sub).toBe("mailto:ops@example.com")
    // RFC 8292 caps the token at 24 hours; Apple rejects anything longer.
    expect(token.claims.exp).toBeGreaterThan(before)
    expect(token.claims.exp).toBeLessThanOrEqual(before + 24 * 60 * 60)

    expect(await decryptPush(sub, req.body)).toBe('{"t":"msg"}')
  })

  it("keeps the TTL between zero and one day", async () => {
    const ttl = async (ttlSeconds: number) =>
      (await send(201, { ttlSeconds })).sent[0].headers.TTL
    expect(await ttl(3600.7)).toBe("3600")
    expect(await ttl(30 * 24 * 3600)).toBe(String(MAX_PUSH_TTL_SECONDS))
    expect(await ttl(-5)).toBe("0")
  })

  it("passes the urgency through", async () => {
    const { sent } = await send(201, { urgency: "normal" })
    expect(sent[0].headers.Urgency).toBe("normal")
  })

  it("reports Apple's rejection reason", async () => {
    const answer = () =>
      new Response(JSON.stringify({ reason: "BadJwtToken" }), { status: 403 })
    expect((await send(answer)).result).toEqual({ status: 403, reason: "BadJwtToken" })
  })

  it("keeps no reason from bodies that are not a short plain word", async () => {
    const html = () => new Response("<html>nope</html>", { status: 400 })
    expect((await send(html)).result).toEqual({ status: 400, reason: undefined })
    const odd = () => new Response(JSON.stringify({ reason: "a b <c>" }), { status: 400 })
    expect((await send(odd)).result).toEqual({ status: 400, reason: undefined })
    expect((await send(410)).result).toEqual({ status: 410, reason: undefined })
  })
})

describe("the VAPID contact (sub claim)", () => {
  const fallback = "https://github.com/genisis-lab/vanish"
  it.each([
    [undefined, fallback],
    ["", fallback],
    ["   ", fallback],
    ["mailto:me@example.com", "mailto:me@example.com"],
    ["  mailto:me@example.com\n", "mailto:me@example.com"],
    ["mailto: me@example.com", "mailto:me@example.com"],
    ["MAILTO:me@example.com", "mailto:me@example.com"],
    ["mailto:<me@example.com>", "mailto:me@example.com"],
    ["<me@example.com>", "mailto:me@example.com"],
    ["me@example.com", "mailto:me@example.com"],
    ["https://example.com/contact", "https://example.com/contact"],
    ["http://example.com", fallback],
    ["https://exa mple.com", fallback],
    ["Me <me@example.com>", fallback],
    ["not an address", fallback],
  ])("%j becomes %j", (raw, expected) => {
    expect(normalizeVapidSubject(raw, fallback)).toBe(expected)
  })
})

describe("checking the VAPID keys", () => {
  it("accepts a matching pair, even with stray whitespace", async () => {
    const keys = await makeVapidKeys()
    expect(await checkVapidKeys(keys.publicKey, keys.privateKey)).toBeNull()
    expect(await checkVapidKeys(` ${keys.publicKey}\n`, `${keys.privateKey}\n`)).toBeNull()
  })

  it("says when the keys are missing or malformed", async () => {
    const keys = await makeVapidKeys()
    expect(await checkVapidKeys(undefined, keys.privateKey)).toBe("missing")
    expect(await checkVapidKeys(keys.publicKey, "  ")).toBe("missing")
    expect(await checkVapidKeys(keys.publicKey.slice(0, 40), keys.privateKey)).toBe(
      "bad-public-key",
    )
    expect(await checkVapidKeys("!!!not base64!!!", keys.privateKey)).toBe("bad-public-key")
    expect(await checkVapidKeys(keys.publicKey, keys.privateKey.slice(0, 20))).toBe(
      "bad-private-key",
    )
  })

  it("catches a public key from one pair and a private key from another", async () => {
    const a = await makeVapidKeys()
    const b = await makeVapidKeys()
    expect(await checkVapidKeys(a.publicKey, b.privateKey)).toBe("key-mismatch")
  })
})
