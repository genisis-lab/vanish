// Test helpers for Web Push: a subscriber that can decrypt what the room
// worker sends (RFC 8291, written independently of room-worker/src/webpush.ts
// on WebCrypto's own HKDF), a VAPID header checker, and key pairs.
import { expect } from "vitest"

export const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url")
export const fromB64u = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(text, "base64url"))
const utf8 = (text: string) => new TextEncoder().encode(text)

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export async function makeVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  return { publicKey: b64u(pub), privateKey: jwk.d! }
}

export interface Subscriber {
  endpoint: string
  keys: { p256dh: string; auth: string }
  privateKey: CryptoKey
}

export async function makeSubscriber(endpoint: string): Promise<Subscriber> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return { endpoint, keys: { p256dh: b64u(pub), auth: b64u(auth) }, privateKey: pair.privateKey }
}

async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  bytes: number,
) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8)
  return new Uint8Array(bits)
}

/** Decrypt an aes128gcm push body the way a browser would. */
export async function decryptPush(sub: Subscriber, body: Uint8Array): Promise<string> {
  const salt = body.slice(0, 16)
  const recordSize = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0)
  expect(recordSize).toBeGreaterThanOrEqual(18)
  const idlen = body[20]
  const serverPublic = body.slice(21, 21 + idlen)
  const ciphertext = body.slice(21 + idlen)
  const serverKey = await crypto.subtle.importKey(
    "raw",
    serverPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  )
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, sub.privateKey, 256),
  )
  const uaPublic = fromB64u(sub.keys.p256dh)
  const ikm = await hkdf(
    fromB64u(sub.keys.auth),
    shared,
    concat(utf8("WebPush: info\0"), uaPublic, serverPublic),
    32,
  )
  const cek = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16)
  const nonce = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12)
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"])
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, ciphertext))
  let end = plain.length - 1
  while (end >= 0 && plain[end] === 0) end--
  expect(plain[end]).toBe(2) // last-record delimiter
  return new TextDecoder().decode(plain.slice(0, end))
}

/** Parse and verify a `vapid t=<jwt>, k=<key>` Authorization header. */
export async function readVapidHeader(header: string) {
  const match = /^vapid t=([^,\s]+), k=([A-Za-z0-9_-]+)$/.exec(header)
  expect(match).not.toBeNull()
  const [, jwt, k] = match!
  const [h, p, s] = jwt.split(".")
  const key = await crypto.subtle.importKey(
    "raw",
    fromB64u(k),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  )
  const signatureValid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    fromB64u(s),
    utf8(h + "." + p),
  )
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(p, "base64url").toString()) as {
      aud: string
      exp: number
      sub: string
    },
    publicKey: k,
    signatureValid,
  }
}

export interface CapturedPush {
  url: string
  headers: Record<string, string>
  body: Uint8Array
}

export type PushAnswer = number | ((url: string) => Response | number)

/** A fetch stand-in for push services: records requests and answers with a
 * status code, or with whatever `answer(url)` returns. */
export function fakePushService(answer: PushAnswer = 201) {
  const sent: CapturedPush[] = []
  const fetch = async (url: string | URL, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>
    sent.push({ url: String(url), headers, body: new Uint8Array(init?.body as Uint8Array) })
    const result = typeof answer === "number" ? answer : answer(String(url))
    return typeof result === "number" ? new Response(null, { status: result }) : result
  }
  return { sent, fetch }
}
