// RoomDurableObject — one instance per room id.
//
// Responsibilities:
//   - persist room metadata + encrypted message envelopes (never plaintext)
//   - verify the access proof (proof-of-possession of the invite secret)
//   - coordinate realtime delivery over WebSockets
//   - sweep expired messages via storage alarms and delete orphaned R2 objects
//   - self-destruct the whole room when its lifetime elapses
//   - enforce basic abuse controls (rate limit, envelope size cap, room cap)
//   - enforce owner controls (encrypted topic, bans, clear, destroy)
//   - fan out background Web Push pings to closed/asleep devices
//
// All chat content is opaque to this object. It only ever sees ciphertext and
// operational metadata (ids, timestamps, sizes, verifier hashes).

import { RoomCore } from "../../shared/roomCore"
import { RoomStore, type KvStorage } from "./roomStorage"
import { fromBase64Url, hashAccessProof } from "../../shared/crypto"
import type {
  BroadcastRequest,
  ClaimUploadRequest,
  CompleteUploadRequest,
  CreateRoomRequest,
  DeleteOwnMessageRequest,
  EditMessageRequest,
  EncryptedMediaRef,
  ListMessagesRequest,
  ConsumeMessagesRequest,
  ReadReceiptRequest,
  OwnerActionRequest,
  PostMessageRequest,
  PruneRequest,
  PushSubscribeRequest,
  PushTestRequest,
  PushUnsubscribeRequest,
  ReactRequest,
  ReportMessageRequest,
  RealtimeFrame,
  ReserveUploadRequest,
  SessionRequest,
  SetPinRequest,
  SetTimerRequest,
  SetTopicRequest,
  StoredMessage,
  UpdateInviteRequest,
  ValidateInviteRequest,
} from "../../shared/types"
import {
  clampRoomLifetime,
  clampTtl,
  inviteExpiryToMs,
  isNeverExpireTtl,
  isValidObjectKey,
  isValidProof,
  isValidRoomId,
  MAX_ENVELOPE_CHARS,
  MAX_ID_CHARS,
  MAX_MEDIA_BYTES,
  MAX_MESSAGES_PER_ROOM,
  MAX_REACTION_ENVELOPE_CHARS,
  MAX_ROOM_STORED_CHARS,
  MAX_PARTICIPANTS_PER_ROOM,
  MAX_PUSH_SUBSCRIPTIONS,
  MAX_ROOM_MEDIA_BYTES,
  MAX_UPLOAD_RESERVATIONS,
  MAX_WS_CONNECTIONS_PER_PARTICIPANT,
  MAX_WS_CONNECTIONS_PER_ROOM,
  MULTIPART_UPLOAD_TOKEN_TTL_MS,
  MESSAGE_RATE_LIMIT,
  MESSAGE_RATE_WINDOW_MS,
  UPLOAD_TOKEN_TTL_MS,
} from "../../shared/constants"
import {
  checkVapidKeys,
  MAX_PUSH_TTL_SECONDS,
  normalizeVapidSubject,
  sendWebPush,
  type PushSubscription,
  type VapidKeys,
  type VapidProblem,
} from "./webpush"

export interface RoomEnv {
  MEDIA: R2Bucket
  MODERATION_QUEUE: Queue<ModerationReport>
  /** VAPID keys for Web Push. When unset, push fan-out is silently disabled. */
  VAPID_PUBLIC_KEY?: string
  VAPID_PRIVATE_KEY?: string
  VAPID_SUBJECT?: string
}

export interface ModerationReport {
  version: 1
  reportId: string
  roomDigest: string
  messageId: string
  reporterDigest: string
  reportedParticipantDigest: string
  category: "spam" | "harassment" | "threat" | "other"
  createdAt: number
}

interface Session {
  ws: WebSocket
  participantId: string
  /** Last "attention" report from this socket; absent for clients too old to send one. */
  attention?: Attention
}

/** Whether a device has the room on screen (visible and focused), and when it said so. */
interface Attention {
  active: boolean
  at: number
}

// A stored Web Push registration. The endpoint + keys are opaque routing data
// for the push service; participantId lets us skip the sender and anyone who
// has the room on screen right now.
interface PushRecord {
  sub: PushSubscription
  participantId: string
  at: number
}

interface UploadReservation {
  size: number
  participantId: string
  expiresAt: number
  claimed: boolean
  /** Set only after Pages verifies that R2 published the exact reserved bytes. */
  completed?: boolean
}

const PUSH_KEY = "pushSubs"
const RATE_KEY = "rateWindows"
const UPLOAD_RESERVATIONS_KEY = "uploadReservations"
// A device that says it has the room on screen gets no push for this long after
// it last said so. Open clients repeat it every 20 s and take it back the moment
// they are hidden, so a socket that silently died (a locked phone often keeps
// one looking open) stops holding pushes back within this window.
export const ATTENTION_LEASE_MS = 45_000
// Longest wait a test notification may ask for before it is sent.
const MAX_PUSH_TEST_DELAY_MS = 10_000
// Contact URI sent to push services when the VAPID_SUBJECT secret is unset.
// Deployments should set VAPID_SUBJECT to their own mailto: or https: contact.
const DEFAULT_VAPID_SUBJECT = "https://github.com/genisis-lab/vanish"
// Signalling frames (typing/seen) are cheap, so they get a more generous rate
// limit than message sends — but they are still bounded to stop floods.
const SIGNAL_RATE_LIMIT = MESSAGE_RATE_LIMIT * 4
// Hard cap on a relayed WebSocket frame. Signal frames are tiny; anything
// larger is dropped without parsing.
const MAX_WS_FRAME_CHARS = 16_384
// Push endpoints are URLs we POST to; keep them sane.
const MAX_PUSH_ENDPOINT_CHARS = 2048
const MAX_PUSH_KEY_CHARS = 512
// A message may reference at most this many media objects.
const MAX_MEDIA_REFS = 10

export class RoomDurableObject {
  private state: DurableObjectState
  private env: RoomEnv
  private core: RoomCore
  private store: RoomStore
  private sessions = new Set<Session>()
  // Short-lived signalling frames (typing/seen) buffered so clients on the
  // polling fallback can receive them via the list response. In-memory only.
  private recentSignals: Array<{ at: number; frame: RealtimeFrame }> = []
  // Mirrored to storage so hibernation cannot reset abuse controls.
  private rate = new Map<string, number[]>()
  private uploadReservations = new Map<string, UploadReservation>()
  // Lazily-loaded Web Push registrations, keyed by endpoint. Persisted so they
  // survive hibernation; null until first read.
  private pushSubs: Map<string, PushRecord> | null = null
  // Attention reported over HTTP by clients on the polling fallback. In memory
  // only: polling keeps the object awake, and losing it just means a push.
  private httpAttention = new Map<string, Attention>()
  // VAPID keys checked once per instance (the secrets can't change under it).
  private vapidState: Promise<{ vapid: VapidKeys | null; problem: VapidProblem | null }> | null =
    null
  private loaded = false
  // Participants counted as present at the last presence broadcast, so the next
  // one can name who dropped out. In-memory only: after hibernation the first
  // broadcast just re-seeds it (clients fall back to a generic leave notice).
  private lastActive: Set<string> | null = null

  constructor(state: DurableObjectState, env: RoomEnv) {
    this.state = state
    this.env = env
    this.core = new RoomCore()
    this.store = new RoomStore(this.state.storage as unknown as KvStorage)
    this.state.blockConcurrencyWhile(async () => {
      const [snap, rate, reservations] = await Promise.all([
        this.store.load(),
        this.state.storage.get<Record<string, number[]>>(RATE_KEY),
        this.state.storage.get<Record<string, UploadReservation>>(UPLOAD_RESERVATIONS_KEY),
      ])
      if (snap) this.core = new RoomCore(snap)
      this.rate = new Map(Object.entries(rate ?? {}))
      this.uploadReservations = new Map(Object.entries(reservations ?? {}))
      // Cloudflare retains accepted sockets while this object hibernates.
      for (const ws of this.state.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as {
          participantId?: unknown
          attention?: unknown
        } | null
        if (typeof attachment?.participantId === "string") {
          this.sessions.add({
            ws,
            participantId: attachment.participantId,
            attention: readAttention(attachment.attention),
          })
        } else {
          ws.close(1011, "Missing session")
        }
      }
      this.loaded = true
      await this.scheduleSweep()
    })
  }

  private async persist(): Promise<void> {
    await this.store.save(this.core.toSnapshot())
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.state.blockConcurrencyWhile(async () => {})
  }

  // ---------- routing ----------

  async fetch(request: Request): Promise<Response> {
    await this.ensureLoaded()
    // Enforce room self-destruct before handling any op, so an expired room
    // behaves as deleted even if the alarm has not fired yet.
    if (await this.enforceLifetime(Date.now())) {
      const url = new URL(request.url)
      if (url.pathname.replace(/^\//, "") === "ws") {
        return new Response("gone", { status: 410 })
      }
    }
    const url = new URL(request.url)
    const op = url.pathname.replace(/^\//, "")

    if (op === "ws") return this.handleWebSocket(request, url)

    let body: Record<string, unknown> = {}
    if (request.method !== "GET") {
      try {
        body = await request.json()
      } catch {
        body = {}
      }
    }

    try {
      switch (op) {
        case "create":
          return this.opCreate(body as unknown as CreateRoomRequest)
        case "validate":
          return this.opValidate(body as unknown as ValidateInviteRequest)
        case "session":
          return this.opSession(body as unknown as SessionRequest)
        case "update":
          return this.opUpdate(body as unknown as UpdateInviteRequest)
        case "set-timer":
          return this.opSetTimer(body as unknown as SetTimerRequest)
        case "set-pin":
          return this.opSetPin(body as unknown as SetPinRequest)
        case "set-topic":
          return this.opSetTopic(body as unknown as SetTopicRequest)
        case "owner-action":
          return this.opOwnerAction(body as unknown as OwnerActionRequest)
        case "message":
          return this.opMessage(body as unknown as PostMessageRequest)
        case "edit":
          return this.opEdit(body as unknown as EditMessageRequest)
        case "delete-message":
          return this.opDeleteOwn(body as unknown as DeleteOwnMessageRequest)
        case "report-message":
          return this.opReportMessage(body as unknown as ReportMessageRequest)
        case "list":
          return this.opList(body as unknown as ListMessagesRequest)
        case "read":
          return this.opRead(body as unknown as ReadReceiptRequest)
        case "consume":
          return this.opConsume(body as unknown as ConsumeMessagesRequest)
        case "prune":
          return this.opPrune(body as unknown as PruneRequest)
        case "react":
          return this.opReact(body as unknown as ReactRequest)
        case "broadcast":
          return this.opBroadcast(body as unknown as BroadcastRequest)
        case "reserve-upload":
          return this.opReserveUpload(body as unknown as ReserveUploadRequest)
        case "claim-upload":
          return this.opClaimUpload(body as unknown as ClaimUploadRequest)
        case "complete-upload":
          return this.opCompleteUpload(body as unknown as CompleteUploadRequest)
        case "push-subscribe":
          return this.opPushSubscribe(body as unknown as PushSubscribeRequest)
        case "push-unsubscribe":
          return this.opPushUnsubscribe(body as unknown as PushUnsubscribeRequest)
        case "push-test":
          return this.opPushTest(body as unknown as PushTestRequest)
        case "push-config":
          return this.opPushConfig()
        case "delete":
          return this.opDelete(body as { accessProof: string; ownerProof?: string })
        default:
          return json({ error: "unknown op" }, 404)
      }
    } catch (err) {
      console.error(JSON.stringify({ message: "room operation failed", op, error: String(err) }))
      return json({ error: "internal error" }, 500)
    }
  }

  // ---------- proof gates ----------

  private async verifyProof(accessProof: string | undefined): Promise<boolean> {
    const hash = await this.hashPresentedProof(accessProof)
    return hash !== null && this.core.verifyHash(hash)
  }

  // Owner proof-of-possession: the raw owner secret hashes to the stored owner
  // verifier. Distinct from the access proof so only the creator can moderate.
  private async verifyOwnerProof(ownerProof: string | undefined): Promise<boolean> {
    const hash = await this.hashPresentedProof(ownerProof)
    return hash !== null && this.core.verifyOwner(hash)
  }

  private async hashPresentedProof(proof: string | undefined): Promise<string | null> {
    if (!isValidProof(proof)) return null
    try {
      return await hashAccessProof(proof)
    } catch {
      return null
    }
  }

  private async registerParticipantProof(req: {
    participantId?: string
    participantProof?: string
  }): Promise<boolean> {
    if (!this.validId(req.participantId)) return false
    const proofHash = await this.hashPresentedProof(req.participantProof)
    if (!proofHash) return false
    return this.core.registerParticipant(req.participantId, Date.now(), proofHash)
  }

  private async verifyParticipantProof(req: {
    participantId?: string
    participantProof?: string
  }): Promise<boolean> {
    if (!this.validId(req.participantId)) return false
    const proofHash = await this.hashPresentedProof(req.participantProof)
    if (!proofHash) return false
    return this.core.verifyParticipant(req.participantId, proofHash)
  }

  private async allowRate(id: string, now: number, limit = MESSAGE_RATE_LIMIT): Promise<boolean> {
    for (const [key, timestamps] of this.rate) {
      const active = timestamps.filter((t) => now - t < MESSAGE_RATE_WINDOW_MS)
      if (active.length) this.rate.set(key, active)
      else this.rate.delete(key)
    }
    const arr = (this.rate.get(id) ?? []).filter((t) => now - t < MESSAGE_RATE_WINDOW_MS)
    if (arr.length >= limit) {
      this.rate.set(id, arr)
      await this.state.storage.put(RATE_KEY, Object.fromEntries(this.rate))
      return false
    }
    arr.push(now)
    this.rate.set(id, arr)
    await this.state.storage.put(RATE_KEY, Object.fromEntries(this.rate))
    return true
  }

  private async saveUploadReservations(): Promise<void> {
    await this.state.storage.put(
      UPLOAD_RESERVATIONS_KEY,
      Object.fromEntries(this.uploadReservations),
    )
  }

  private pendingUploadBytes(now: number): number {
    let total = 0
    for (const reservation of this.uploadReservations.values()) {
      if (reservation.expiresAt > now) total += reservation.size
    }
    return total
  }

  private async sweepUploadReservations(now: number): Promise<void> {
    const expired: string[] = []
    for (const [objectKey, reservation] of this.uploadReservations) {
      if (reservation.expiresAt <= now) {
        expired.push(objectKey)
        this.uploadReservations.delete(objectKey)
      }
    }
    if (!expired.length) return
    await this.saveUploadReservations()
    await this.deleteObjects(expired)
  }

  // Generic guard for client-supplied identifier strings (message ids,
  // participant ids). Bounded so ids can't be used to bloat storage.
  private validId(id: unknown): id is string {
    return typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS
  }

  private validIdList(ids: unknown): ids is string[] {
    return (
      Array.isArray(ids) &&
      ids.length <= MAX_MESSAGES_PER_ROOM &&
      ids.every((id) => this.validId(id))
    )
  }

  private validOptionalNumber(value: unknown): value is number | undefined {
    return value === undefined || (typeof value === "number" && Number.isFinite(value))
  }

  // Media refs must point inside THIS room's R2 prefix and match the exact key
  // pattern minted by /api/uploads/sign. Without this check a sender could
  // attach another room's object keys to a message and have our expiry sweeps
  // delete that other room's media (cross-room deletion).
  private validMediaRefs(media: EncryptedMediaRef[] | undefined, roomId: string): boolean {
    if (media === undefined || media === null) return true
    if (!Array.isArray(media) || media.length > MAX_MEDIA_REFS) return false
    for (const ref of media) {
      if (!ref || typeof ref.objectKey !== "string") return false
      if (!isValidObjectKey(ref.objectKey)) return false
      if (!ref.objectKey.startsWith(`rooms/${roomId}/`)) return false
      if (!Number.isInteger(ref.size) || ref.size <= 0 || ref.size > MAX_MEDIA_BYTES) {
        return false
      }
      if (!["image", "video", "audio"].includes(ref.previewKind)) return false
    }
    return true
  }

  // Push endpoints are URLs this object POSTs to, so they must be real https
  // URLs — this stops the worker being used as a generic request proxy (SSRF).
  private validPushEndpoint(endpoint: unknown): endpoint is string {
    if (typeof endpoint !== "string" || !endpoint || endpoint.length > MAX_PUSH_ENDPOINT_CHARS) {
      return false
    }
    try {
      const url = new URL(endpoint)
      if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash)
        return false
      const host = url.hostname.toLowerCase()
      return (
        host === "fcm.googleapis.com" ||
        host === "updates.push.services.mozilla.com" ||
        host === "push.services.mozilla.com" ||
        host === "web.push.apple.com" ||
        host.endsWith(".notify.windows.com")
      )
    } catch {
      return false
    }
  }

  private validPushKey(value: unknown, expectedBytes: number, uncompressedPoint = false): boolean {
    if (typeof value !== "string" || !value || value.length > MAX_PUSH_KEY_CHARS) return false
    try {
      const bytes = fromBase64Url(value)
      return bytes.length === expectedBytes && (!uncompressedPoint || bytes[0] === 4)
    } catch {
      return false
    }
  }

  // ---------- operations ----------

  private async opCreate(req: CreateRoomRequest): Promise<Response> {
    const now = Date.now()
    if (!req.roomId || !req.accessProofHash) return json({ error: "missing fields" }, 400)
    // Room ids become R2 key prefixes and DO names; reject anything that could
    // collide with another room's prefix (e.g. ids containing "/").
    if (!isValidRoomId(req.roomId)) return json({ error: "bad room id" }, 400)
    if (!isValidProof(req.accessProofHash)) {
      return json({ error: "bad verifier" }, 400)
    }
    if (!["never", "24h", "7d"].includes(req.inviteExpiry))
      return json({ error: "bad expiry" }, 400)
    if (!this.validOptionalNumber(req.ttlMs) || !this.validOptionalNumber(req.roomLifetimeMs)) {
      return json({ error: "bad room policy" }, 400)
    }
    if (req.burnAfterRead !== undefined && typeof req.burnAfterRead !== "boolean") {
      return json({ error: "bad room policy" }, 400)
    }
    if (req.ownerKeyHash != null && !isValidProof(req.ownerKeyHash)) {
      return json({ error: "bad verifier" }, 400)
    }
    if (
      req.topicEnvelope != null &&
      (typeof req.topicEnvelope !== "string" || req.topicEnvelope.length > MAX_ENVELOPE_CHARS)
    ) {
      return json({ error: "too large" }, 413)
    }
    const existing = this.core.getRoom()
    if (existing) {
      // Idempotent retries must present the original verifier. Do not expose
      // metadata for an existing room or resurrect a deleted room identifier.
      if (existing.deletedAt !== null || !this.core.verifyHash(req.accessProofHash)) {
        return json({ error: "room unavailable" }, 409)
      }
      return json({ room: this.core.publicState(now) })
    }
    this.core.createRoom({
      roomId: req.roomId,
      accessProofHash: req.accessProofHash,
      inviteExpiresAt: inviteExpiryToMs(req.inviteExpiry ?? "never", now),
      ttlMs: req.ttlMs,
      burnAfterRead: req.burnAfterRead,
      roomLifetimeMs: req.roomLifetimeMs,
      ownerKeyHash: req.ownerKeyHash ?? null,
      topicEnvelope: req.topicEnvelope ?? null,
      now,
    })
    await this.persist()
    // A room with a lifetime needs an alarm even if no message is ever sent.
    await this.scheduleSweep()
    return json({ room: this.core.publicState(now) })
  }

  private async opValidate(req: ValidateInviteRequest): Promise<Response> {
    const now = Date.now()
    if (!isValidProof(req.accessProofHash)) return json({ status: "invalid" })
    const status = this.core.validateInvite(req.accessProofHash ?? "", now)
    return json({ status, room: status === "valid" ? this.core.publicState(now) : undefined })
  }

  private async opSession(req: SessionRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    const now = Date.now()
    if (this.core.isInviteExpired(now)) return json({ error: "expired" }, 410)
    if (!(await this.registerParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    this.noteHttpAttention(req.participantId, req.active, now)
    await this.persist()
    this.broadcast(this.presenceFrame(now))
    return json({ room: this.core.publicState(now) })
  }

  private async opUpdate(req: UpdateInviteRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!(await this.verifyOwnerProof(req.ownerProof))) return json({ error: "not owner" }, 403)
    const now = Date.now()
    if (req.inviteExpiry !== undefined && !["never", "24h", "7d"].includes(req.inviteExpiry)) {
      return json({ error: "bad expiry" }, 400)
    }
    if (!this.validOptionalNumber(req.ttlMs) || !this.validOptionalNumber(req.roomLifetimeMs)) {
      return json({ error: "bad room policy" }, 400)
    }
    if (req.burnAfterRead !== undefined && typeof req.burnAfterRead !== "boolean") {
      return json({ error: "bad room policy" }, 400)
    }
    if (req.lockTimer !== undefined && typeof req.lockTimer !== "boolean") {
      return json({ error: "bad room policy" }, 400)
    }
    let destroyAt: number | null | undefined
    if (req.roomLifetimeMs !== undefined) {
      const lifetime = clampRoomLifetime(req.roomLifetimeMs)
      destroyAt = lifetime > 0 ? now + lifetime : null
    }
    const room = this.core.updateRoom({
      inviteExpiresAt:
        req.inviteExpiry !== undefined ? inviteExpiryToMs(req.inviteExpiry, now) : undefined,
      ttlMs: req.ttlMs,
      burnAfterRead: req.burnAfterRead,
      destroyAt,
      timerLocked: req.lockTimer,
    })
    if (!room) return json({ error: "not found" }, 404)
    await this.persist()
    await this.scheduleSweep()
    // Tell connected members so their timer and countdowns update live.
    const state = this.core.publicState(now)
    if (state) this.broadcast({ t: "room-updated", room: state })
    return json({ room: state })
  }

  // Any member (not only the owner) can change the room's disappearing-message
  // timer, like the chat-wide timer in other messengers. Connected members get
  // the new room state at once, plus an optional encrypted system notice so the
  // change shows in the conversation. The notice never triggers Web Push.
  private async opSetTimer(req: SetTimerRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    const now = Date.now()
    if (this.core.isInviteExpired(now)) return json({ error: "expired" }, 410)
    if (typeof req.ttlMs !== "number" || !Number.isFinite(req.ttlMs)) {
      return json({ error: "bad ttl" }, 400)
    }
    const notice = req.notice
    if (notice !== undefined) {
      if (
        !notice ||
        !this.validId(notice.id) ||
        typeof notice.envelope !== "string" ||
        !notice.envelope
      ) {
        return json({ error: "bad notice" }, 400)
      }
      if (notice.envelope.length > MAX_ENVELOPE_CHARS) return json({ error: "too large" }, 413)
    }
    const room = this.core.getRoom()
    if (!room || room.deletedAt !== null) return json({ error: "not found" }, 404)
    if (room.timerLocked && !(await this.verifyOwnerProof(req.ownerProof))) {
      return json({ error: "Only the room owner can change the timer" }, 403)
    }
    if (
      req.keepIds !== undefined &&
      (!Array.isArray(req.keepIds) ||
        req.keepIds.length > MAX_MESSAGES_PER_ROOM ||
        !req.keepIds.every((id) => this.validId(id)))
    ) {
      return json({ error: "bad keepIds" }, 400)
    }
    const ttlMs = clampTtl(req.ttlMs, room.defaultTtlMs)
    // Keeping existing messages only makes sense with "never".
    const keepIds = isNeverExpireTtl(ttlMs) ? (req.keepIds ?? []) : []
    const keep = keepIds.length > 0 && this.core.canKeepAny(keepIds)
    // Picking the current value changes nothing, so it posts no notice either
    // (unless the chat is already "never" and they now ask to keep the rest).
    if (ttlMs === room.defaultTtlMs && !keep) return json({ room: this.core.publicState(now) })
    if (notice && this.core.hasMessage(notice.id)) {
      return json({ error: "message already exists" }, 409)
    }
    if (!(await this.allowRate(req.participantId, now))) {
      return json({ error: "rate limited" }, 429)
    }
    this.core.updateRoom({ ttlMs })
    const keptIds = keep ? this.core.keepMessages(keepIds, now) : []
    const message = notice
      ? this.core.addMessage(
          {
            id: notice.id,
            participantId: req.participantId,
            envelope: notice.envelope,
            kind: "system",
            ttlMs,
            burn: false,
          },
          now,
        )
      : undefined
    await this.persist()
    const state = this.core.publicState(now)
    if (state) this.broadcast({ t: "room-updated", room: state })
    if (keptIds.length) {
      const kept: RealtimeFrame = { t: "kept", messageIds: keptIds }
      this.broadcast(kept)
      // Polling clients don't re-fetch messages they already have, so hand
      // them the change through the signal buffer like typing/seen frames.
      this.recordSignal(kept)
    }
    if (message) {
      this.broadcast({ t: "message", message })
      await this.enforceMessageCap(now)
      await this.persist()
    }
    await this.scheduleSweep()
    return json({ room: state, message, keptIds })
  }

  // Owner-gated: pin a message or clear the pin. The envelope (message id and a
  // short preview) is encrypted on the device; the server only stores and
  // rebroadcasts it.
  private async opSetPin(req: SetPinRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!(await this.verifyOwnerProof(req.ownerProof))) return json({ error: "not owner" }, 403)
    const now = Date.now()
    const envelope = req.pinEnvelope ?? null
    if (envelope !== null && (typeof envelope !== "string" || !envelope)) {
      return json({ error: "bad pin" }, 400)
    }
    if (envelope && envelope.length > MAX_ENVELOPE_CHARS) return json({ error: "too large" }, 413)
    const room = this.core.setPin(envelope)
    if (!room) return json({ error: "not found" }, 404)
    await this.persist()
    const state = this.core.publicState(now)
    if (state) this.broadcast({ t: "room-updated", room: state })
    return json({ room: state })
  }

  // Owner-gated: set or clear the opaque encrypted room topic, then notify peers.
  private async opSetTopic(req: SetTopicRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!(await this.verifyOwnerProof(req.ownerProof))) return json({ error: "not owner" }, 403)
    const now = Date.now()
    const envelope = req.topicEnvelope ?? null
    if (envelope !== null && typeof envelope !== "string") return json({ error: "bad topic" }, 400)
    if (envelope && envelope.length > MAX_ENVELOPE_CHARS) return json({ error: "too large" }, 413)
    const room = this.core.setTopic(envelope)
    if (!room) return json({ error: "not found" }, 404)
    await this.persist()
    const state = this.core.publicState(now)
    if (state) this.broadcast({ t: "room-updated", room: state })
    return json({ room: state })
  }

  // Owner-gated moderation: ban/unban a participant, clear all messages, or
  // destroy the whole room.
  private async opOwnerAction(req: OwnerActionRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!(await this.verifyOwnerProof(req.ownerProof))) return json({ error: "not owner" }, 403)
    const now = Date.now()
    switch (req.action) {
      case "ban": {
        if (!this.validId(req.targetParticipantId)) return json({ error: "bad target" }, 400)
        const banned = this.core.getRoom()?.banned ?? []
        if (
          !banned.includes(req.targetParticipantId) &&
          banned.length >= MAX_PARTICIPANTS_PER_ROOM
        ) {
          return json({ error: "too many bans" }, 413)
        }
        this.core.banParticipant(req.targetParticipantId)
        await this.persist()
        // Notify the banned device, then drop its live sockets.
        this.broadcast({ t: "banned", participantId: req.targetParticipantId })
        for (const s of this.sessions) {
          if (s.participantId === req.targetParticipantId) {
            try {
              s.ws.close(1008, "banned")
            } catch {
              /* ignore */
            }
            this.sessions.delete(s)
          }
        }
        this.broadcast(this.presenceFrame(now))
        const state = this.core.publicState(now)
        if (state) this.broadcast({ t: "room-updated", room: state })
        return json({ room: state })
      }
      case "unban": {
        if (!this.validId(req.targetParticipantId)) return json({ error: "bad target" }, 400)
        this.core.unbanParticipant(req.targetParticipantId)
        await this.persist()
        const state = this.core.publicState(now)
        if (state) this.broadcast({ t: "room-updated", room: state })
        return json({ room: state })
      }
      case "clear": {
        const result = this.core.pruneAll()
        await this.persist()
        if (result.orphanObjectKeys.length) await this.deleteObjects(result.orphanObjectKeys)
        this.broadcast({ t: "prune", messageIds: result.removedIds, all: true })
        return json({ removedIds: result.removedIds })
      }
      case "destroy": {
        await this.destroyRoom(now)
        return json({ ok: true })
      }
      default:
        return json({ error: "unknown action" }, 400)
    }
  }

  private async opMessage(req: PostMessageRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!req.message) return json({ error: "bad message" }, 400)
    if (!this.validId(req.message.id) || !this.validId(req.message.participantId)) {
      return json({ error: "bad message" }, 400)
    }
    if (
      !(await this.verifyParticipantProof({
        participantId: req.message.participantId,
        participantProof: req.participantProof,
      }))
    ) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (this.core.isBanned(req.message.participantId)) return json({ error: "banned" }, 403)
    const now = Date.now()
    if (req.message.kind !== "text" && req.message.kind !== "media") {
      return json({ error: "bad message kind" }, 400)
    }
    if (this.core.isInviteExpired(now)) {
      // Expired invites block new joins/sends but existing data is preserved.
      return json({ error: "expired" }, 410)
    }
    // Abuse controls: validate shapes, cap envelope size, rate-limit per sender.
    if (typeof req.message.envelope !== "string") return json({ error: "bad message" }, 400)
    if (req.message.envelope.length > MAX_ENVELOPE_CHARS) {
      return json({ error: "message too large" }, 413)
    }
    if (
      req.message.senderSlot != null &&
      (typeof req.message.senderSlot !== "string" || req.message.senderSlot.length > 32)
    )
      return json({ error: "bad message" }, 400)
    if (!this.validOptionalNumber(req.message.ttlMs)) return json({ error: "bad ttl" }, 400)
    if (req.message.burn !== undefined && typeof req.message.burn !== "boolean") {
      return json({ error: "bad burn setting" }, 400)
    }
    if (req.message.quiet !== undefined && typeof req.message.quiet !== "boolean") {
      return json({ error: "bad message" }, 400)
    }
    const room = this.core.getRoom()
    if (!room) return json({ error: "not found" }, 404)
    if (!this.validMediaRefs(req.message.media, room.roomId)) {
      return json({ error: "bad media ref" }, 400)
    }
    if (req.message.kind === "media" && !req.message.media?.length) {
      return json({ error: "missing media" }, 400)
    }
    if (req.message.kind === "text" && req.message.media?.length) {
      return json({ error: "unexpected media" }, 400)
    }
    if (this.core.hasMessage(req.message.id)) return json({ error: "message already exists" }, 409)
    for (const ref of req.message.media ?? []) {
      if (this.core.hasObjectKey(ref.objectKey))
        return json({ error: "media already attached" }, 409)
      const reservation = this.uploadReservations.get(ref.objectKey)
      if (
        !reservation ||
        !reservation.completed ||
        reservation.participantId !== req.message.participantId ||
        reservation.size !== ref.size ||
        reservation.expiresAt <= now
      )
        return json({ error: "unreserved media" }, 409)
    }
    if (!(await this.allowRate(req.message.participantId, now))) {
      return json({ error: "rate limited" }, 429)
    }
    const message = this.core.addMessage(
      {
        id: req.message.id,
        participantId: req.message.participantId,
        senderSlot: req.message.senderSlot,
        envelope: req.message.envelope,
        media: req.message.media,
        kind: req.message.kind,
        ttlMs: req.message.ttlMs,
        burn: req.message.burn,
      },
      now,
    )
    // Save before anyone sees it. Peers used to get the message first, so a
    // failed save left them showing a message the room never stored. With one
    // storage key per message the save is a single small write.
    try {
      await this.persist()
    } catch (err) {
      // Forget it in memory too, so the sender's retry (same id) is accepted
      // instead of bouncing off "message already exists". Its media stays
      // reserved and in R2 for that retry.
      this.core.forgetMessage(message.id)
      throw err
    }
    if (req.message.media?.length) {
      for (const ref of req.message.media) this.uploadReservations.delete(ref.objectKey)
      await this.saveUploadReservations()
    }
    this.broadcast({ t: "message", message })
    // Wake background/closed devices via Web Push. Fire-and-forget so it never
    // blocks the send. Decoys ask for no push: nobody would see them.
    if (!req.message.quiet) this.state.waitUntil(this.sendPushNotifications(message))
    await this.enforceMessageCap(now)
    await this.persist()
    await this.scheduleSweep()
    return json({ message })
  }

  // Rolling per-room cap: prune the oldest messages beyond the ceiling.
  /** Would growing stored ciphertext by `growth` chars exceed the room budget? */
  private wouldOverflow(growth: number | null): boolean {
    return growth !== null && growth > 0 && this.core.storedTotal() + growth > MAX_ROOM_STORED_CHARS
  }

  private async enforceMessageCap(now: number): Promise<void> {
    // Expired messages first, so they don't count against the caps. Their R2
    // bytes are freed here too (list() used to sweep them silently).
    const swept = this.core.sweep(now)
    if (swept.orphanObjectKeys.length) await this.deleteObjects(swept.orphanObjectKeys)
    if (swept.removedIds.length) this.broadcast({ t: "prune", messageIds: swept.removedIds })
    const overflow = this.core.overflowIds(MAX_MESSAGES_PER_ROOM, MAX_ROOM_STORED_CHARS)
    if (!overflow.length) return
    const pr = this.core.prune(overflow)
    if (pr.orphanObjectKeys.length) await this.deleteObjects(pr.orphanObjectKeys)
    if (pr.removedIds.length) this.broadcast({ t: "prune", messageIds: pr.removedIds })
  }

  // Replace the caller's own message envelope (edit-your-own). The plaintext is
  // re-encrypted + re-signed client-side; we only swap one opaque envelope for
  // another. Broadcast a dedicated "edit" frame so peers update in place without
  // re-notifying or re-ordering.
  private async opEdit(req: EditMessageRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    if (!this.validId(req.messageId)) return json({ error: "bad message" }, 400)
    const now = Date.now()
    if (typeof req.envelope !== "string" || !req.envelope)
      return json({ error: "bad envelope" }, 400)
    if (req.envelope.length > MAX_ENVELOPE_CHARS) {
      return json({ error: "message too large" }, 413)
    }
    if (!(await this.allowRate(req.participantId, now))) {
      return json({ error: "rate limited" }, 429)
    }
    // Sends prune the oldest messages to stay under the room's storage budget,
    // but an edit shouldn't silently delete history, so one that would push
    // the room over is refused instead.
    if (this.wouldOverflow(this.core.storedGrowth(req.messageId, req.envelope.length))) {
      return json({ error: "room storage full" }, 413)
    }
    const message = this.core.editMessage(
      { messageId: req.messageId, participantId: req.participantId, envelope: req.envelope },
      now,
    )
    if (!message) return json({ error: "not found" }, 404)
    await this.persist()
    this.broadcast({ t: "edit", message })
    return json({ message })
  }

  // Soft-delete the caller's own message, leaving a tombstone and freeing any
  // backing R2 bytes. Broadcast as an "edit" frame (same in-place update path).
  private async opDeleteOwn(req: DeleteOwnMessageRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    if (!this.validId(req.messageId)) return json({ error: "bad message" }, 400)
    const now = Date.now()
    const result = this.core.deleteOwnMessage(
      { messageId: req.messageId, participantId: req.participantId },
      now,
    )
    if (!result) return json({ error: "not found" }, 404)
    await this.persist()
    if (result.orphanObjectKeys.length) await this.deleteObjects(result.orphanObjectKeys)
    this.broadcast({ t: "edit", message: result.message })
    return json({ message: result.message })
  }

  private async opReportMessage(req: ReportMessageRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId) || !this.validId(req.messageId)) {
      return json({ error: "bad report" }, 400)
    }
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (!(["spam", "harassment", "threat", "other"] as string[]).includes(req.category)) {
      return json({ error: "bad category" }, 400)
    }
    const message = this.core.list(Date.now()).find((item) => item.id === req.messageId)
    if (!message || message.participantId === req.participantId) {
      return json({ error: "message not reportable" }, 409)
    }
    if (!(await this.allowRate(`report:${req.participantId}`, Date.now(), 3))) {
      return json({ error: "report rate limited" }, 429)
    }
    const digest = async (value: string) => {
      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
      return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      )
    }
    const report: ModerationReport = {
      version: 1,
      reportId: crypto.randomUUID(),
      roomDigest: await digest(`room:${this.core.getRoom()?.roomId ?? ""}`),
      messageId: req.messageId,
      reporterDigest: await digest(`participant:${req.participantId}`),
      reportedParticipantDigest: await digest(`participant:${message.participantId}`),
      category: req.category,
      createdAt: Date.now(),
    }
    await this.env.MODERATION_QUEUE.send(report)
    return json({ ok: true, reportId: report.reportId }, 202)
  }

  private async opList(req: ListMessagesRequest): Promise<Response> {
    const room = this.core.getRoom()
    if (room && room.deletedAt !== null) return json({ error: "deleted" }, 410)
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (req.markReadFor && req.markReadFor !== req.participantId) {
      return json({ error: "bad reader" }, 400)
    }
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    // Banned participants keep the access proof but lose room capabilities.
    if (this.core.isBanned(req.participantId)) {
      return json({ error: "banned" }, 403)
    }
    const now = Date.now()
    this.noteHttpAttention(req.participantId, req.active, now)
    const swept = this.core.sweep(now)
    if (swept.orphanObjectKeys.length) await this.deleteObjects(swept.orphanObjectKeys)
    let messages = this.core.list(now)
    const currentMessageIds = messages.map((message) => message.id)
    // Polling clients pass the newest server time they've seen; send them new
    // messages and ones changed since (edits, reactions, deletes, kept).
    if (typeof req.since === "number") {
      const since = req.since
      messages = messages.filter((m) => m.createdAt > since || (m.updatedAt ?? 0) > since)
    }

    const signalsSince = typeof req.signalsSince === "number" ? req.signalsSince : now
    const signals = this.recentSignals.filter((s) => s.at > signalsSince).map((s) => s.frame)
    return json({
      messages,
      currentMessageIds,
      room: this.core.publicState(now),
      serverTime: now,
      signals,
    })
  }

  private async sweepExpired(now: number): Promise<void> {
    const swept = this.core.sweep(now)
    if (swept.removedIds.length) {
      await this.persist()
      await this.deleteObjects(swept.orphanObjectKeys)
      this.broadcast({ t: "prune", messageIds: swept.removedIds })
    }
  }

  private async opRead(req: ReadReceiptRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId) || !this.validIdList(req.messageIds))
      return json({ error: "bad receipt" }, 400)
    if (!(await this.verifyParticipantProof(req)) || this.core.isBanned(req.participantId))
      return json({ error: "forbidden" }, 403)
    const now = Date.now()
    if (!(await this.allowRate(`sig:${req.participantId}`, now, SIGNAL_RATE_LIMIT)))
      return json({ error: "rate limited" }, 429)
    await this.sweepExpired(now)
    const messages = this.core
      .list(now)
      .filter(
        (m) => req.messageIds.includes(m.id) && !m.burn && m.participantId !== req.participantId,
      )
    if (messages.length) {
      const frame: RealtimeFrame = {
        t: "seen",
        participantId: req.participantId,
        lastSeen: Math.max(...messages.map((m) => m.createdAt)),
        messageIds: messages.map((m) => m.id),
      }
      this.broadcast(frame)
      this.recordSignal(frame)
    }
    return json({ ok: true })
  }

  private async opConsume(req: ConsumeMessagesRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId) || !this.validIdList(req.messageIds)) {
      return json({ error: "bad reader or message ids" }, 400)
    }
    if (!(await this.verifyParticipantProof(req)) || this.core.isBanned(req.participantId)) {
      return json({ error: "bad participant proof" }, 403)
    }
    const now = Date.now()
    if (!(await this.allowRate(`sig:${req.participantId}`, now, SIGNAL_RATE_LIMIT)))
      return json({ error: "rate limited" }, 429)
    await this.sweepExpired(now)
    const { burnedIds, orphanObjectKeys } = this.core.markRead(
      req.participantId,
      now,
      req.messageIds,
    )
    if (burnedIds.length) {
      await this.persist()
      await this.deleteObjects(orphanObjectKeys)
      this.broadcast({ t: "prune", messageIds: burnedIds })
    }
    return json({ consumedIds: burnedIds })
  }

  private async opPrune(req: PruneRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!req.all && !this.validIdList(req.messageIds))
      return json({ error: "bad message ids" }, 400)
    let result: { removedIds: string[]; orphanObjectKeys: string[] }
    if (req.all) {
      if (!(await this.verifyOwnerProof(req.ownerProof))) return json({ error: "not owner" }, 403)
      result = this.core.pruneAll()
    } else if (req.ownerProof && (await this.verifyOwnerProof(req.ownerProof))) {
      result = this.core.prune(req.messageIds ?? [])
    } else {
      if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
      if (!(await this.verifyParticipantProof(req))) {
        return json({ error: "bad participant proof" }, 403)
      }
      if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
      result = this.core.pruneOwn(req.messageIds ?? [], req.participantId)
    }
    await this.persist()
    if (result.orphanObjectKeys.length) await this.deleteObjects(result.orphanObjectKeys)
    this.broadcast({ t: "prune", messageIds: result.removedIds, all: req.all })
    return json({ removedIds: result.removedIds })
  }

  private async opReact(req: ReactRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!this.validId(req.reactionId)) return json({ error: "bad reaction" }, 400)
    if (!this.validId(req.messageId)) return json({ error: "bad message" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    if (req.envelope != null) {
      if (typeof req.envelope !== "string" || req.envelope.length > MAX_REACTION_ENVELOPE_CHARS) {
        return json({ error: "bad envelope" }, 400)
      }
    }
    if (!(await this.allowRate(req.participantId, Date.now()))) {
      return json({ error: "rate limited" }, 429)
    }
    const reactionCapacity = this.core.reactionCapacity(req.messageId, req.reactionId)
    if (reactionCapacity === null) return json({ error: "not found" }, 404)
    if (!reactionCapacity && req.envelope !== null) {
      return json({ error: "too many reactions" }, 413)
    }
    // Like edits, a reaction that would push the room over its storage budget
    // is refused rather than pruning history to make room for it.
    if (
      req.envelope != null &&
      this.wouldOverflow(this.core.storedGrowth(req.messageId, req.envelope.length, req.reactionId))
    ) {
      return json({ error: "room storage full" }, 413)
    }
    const m = this.core.setReaction({
      messageId: req.messageId,
      reactionId: req.reactionId,
      participantId: req.participantId,
      envelope: req.envelope,
    })
    if (!m) return json({ error: "not found" }, 404)
    await this.persist()
    this.broadcast({
      t: "react",
      messageId: req.messageId,
      reactionId: req.reactionId,
      participantId: req.participantId,
      envelope: req.envelope,
    })
    return json({ ok: true })
  }

  private async opBroadcast(req: BroadcastRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (!req.event) {
      return json({ error: "bad event" }, 400)
    }
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    if (typeof req.event.type !== "string" || req.event.type.length > 64) {
      return json({ error: "bad event" }, 400)
    }
    if (req.event.envelope != null) {
      if (
        typeof req.event.envelope !== "string" ||
        req.event.envelope.length > MAX_ENVELOPE_CHARS
      ) {
        return json({ error: "bad event" }, 400)
      }
    }
    if (!(await this.allowRate(`sig:${req.participantId}`, Date.now(), SIGNAL_RATE_LIMIT))) {
      return json({ error: "rate limited" }, 429)
    }
    const frame: RealtimeFrame = {
      t: "signal",
      event: {
        type: req.event.type,
        envelope: req.event.envelope,
        participantId: req.participantId,
      },
    }
    this.broadcast(frame)
    this.recordSignal(frame)
    return json({ ok: true })
  }

  private async opReserveUpload(req: ReserveUploadRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req)))
      return json({ error: "bad participant proof" }, 403)
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    const room = this.core.getRoom()
    const now = Date.now()
    if (!room) return json({ error: "not found" }, 404)
    if (this.core.isInviteExpired(now)) return json({ error: "expired" }, 410)
    if (!isValidObjectKey(req.objectKey) || !req.objectKey.startsWith(`rooms/${room.roomId}/`)) {
      return json({ error: "bad object key" }, 400)
    }
    if (!Number.isSafeInteger(req.size) || req.size <= 0 || req.size > MAX_MEDIA_BYTES) {
      return json({ error: "bad size" }, 400)
    }
    if (
      !Number.isSafeInteger(req.expiresAt) ||
      req.expiresAt <= now ||
      req.expiresAt > now + Math.max(UPLOAD_TOKEN_TTL_MS, MULTIPART_UPLOAD_TOKEN_TTL_MS) + 5_000
    )
      return json({ error: "bad expiry" }, 400)
    await this.sweepUploadReservations(now)
    if (this.uploadReservations.size >= MAX_UPLOAD_RESERVATIONS) {
      return json({ error: "too many pending uploads" }, 429)
    }
    if (
      this.core.totalMediaBytes() + this.pendingUploadBytes(now) + req.size >
      MAX_ROOM_MEDIA_BYTES
    ) {
      return json({ error: "room media quota exceeded" }, 413)
    }
    if (this.uploadReservations.has(req.objectKey)) return json({ error: "already reserved" }, 409)
    this.uploadReservations.set(req.objectKey, {
      size: req.size,
      participantId: req.participantId,
      expiresAt: req.expiresAt,
      claimed: false,
      completed: false,
    })
    await this.saveUploadReservations()
    await this.scheduleSweep()
    return json({ ok: true })
  }

  private async opClaimUpload(req: ClaimUploadRequest): Promise<Response> {
    if (!isValidObjectKey(req.objectKey) || !Number.isSafeInteger(req.size)) {
      return json({ error: "bad upload" }, 400)
    }
    const reservation = this.uploadReservations.get(req.objectKey)
    if (!reservation || reservation.size !== req.size || reservation.expiresAt <= Date.now()) {
      return json({ error: "upload reservation expired" }, 409)
    }
    if (reservation.claimed) return json({ error: "upload token already used" }, 409)
    reservation.claimed = true
    await this.saveUploadReservations()
    return json({ ok: true })
  }

  private async opCompleteUpload(req: CompleteUploadRequest): Promise<Response> {
    if (!isValidObjectKey(req.objectKey) || !Number.isSafeInteger(req.size)) {
      return json({ error: "bad upload" }, 400)
    }
    const reservation = this.uploadReservations.get(req.objectKey)
    if (!reservation || reservation.size !== req.size || reservation.expiresAt <= Date.now()) {
      return json({ error: "upload reservation expired" }, 409)
    }
    if (!reservation.claimed) return json({ error: "upload not claimed" }, 409)
    reservation.completed = true
    await this.saveUploadReservations()
    return json({ ok: true })
  }

  private async opDelete(req: { accessProof: string; ownerProof?: string }): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!(await this.verifyOwnerProof(req.ownerProof))) return json({ error: "not owner" }, 403)
    const now = Date.now()
    await this.destroyRoom(now)
    return json({ ok: true })
  }

  // ---------- web push ----------

  private async getPushSubs(): Promise<Map<string, PushRecord>> {
    if (this.pushSubs) return this.pushSubs
    const obj = (await this.state.storage.get<Record<string, PushRecord>>(PUSH_KEY)) ?? {}
    this.pushSubs = new Map(Object.entries(obj))
    return this.pushSubs
  }

  private async savePushSubs(): Promise<void> {
    if (!this.pushSubs) return
    await this.state.storage.put(PUSH_KEY, Object.fromEntries(this.pushSubs))
  }

  // The keys pushes are signed with, or null (with the reason) when push is off
  // or misconfigured. Secrets pasted with a trailing newline are tidied here:
  // the public key also goes into a header, where a newline breaks the request.
  private vapidConfig(): Promise<{ vapid: VapidKeys | null; problem: VapidProblem | null }> {
    this.vapidState ??= (async () => {
      const publicKey = this.env.VAPID_PUBLIC_KEY?.trim()
      const privateKey = this.env.VAPID_PRIVATE_KEY?.trim()
      const problem = await checkVapidKeys(publicKey, privateKey)
      if (problem || !publicKey || !privateKey) {
        if (problem !== "missing") {
          console.error(JSON.stringify({ event: "push.vapid_invalid", problem }))
        }
        return { vapid: null, problem: problem ?? "missing" }
      }
      const subject = normalizeVapidSubject(this.env.VAPID_SUBJECT, DEFAULT_VAPID_SUBJECT)
      return { vapid: { publicKey, privateKey, subject }, problem: null }
    })()
    return this.vapidState
  }

  // The public key clients must subscribe with: always the one this worker
  // signs with, so the Pages copy of the key can never drift out of step.
  private async opPushConfig(): Promise<Response> {
    const { vapid, problem } = await this.vapidConfig()
    return json(
      vapid ? { publicKey: vapid.publicKey, ready: true } : { publicKey: "", ready: false, problem },
    )
  }

  private async opPushSubscribe(req: PushSubscribeRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    const s = req.subscription
    if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) {
      return json({ error: "bad subscription" }, 400)
    }
    if (!this.validPushEndpoint(s.endpoint)) return json({ error: "bad subscription" }, 400)
    if (!this.validPushKey(s.keys.p256dh, 65, true)) {
      return json({ error: "bad subscription" }, 400)
    }
    if (!this.validPushKey(s.keys.auth, 16)) {
      return json({ error: "bad subscription" }, 400)
    }
    const subs = await this.getPushSubs()
    // Cap stored registrations per room so push state can't grow unbounded;
    // evict the oldest registration when full.
    if (!subs.has(s.endpoint) && subs.size >= MAX_PUSH_SUBSCRIPTIONS) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [key, rec] of subs) {
        if (rec.at < oldestAt) {
          oldestAt = rec.at
          oldestKey = key
        }
      }
      if (oldestKey) subs.delete(oldestKey)
    }
    const sub: PushSubscription = {
      endpoint: s.endpoint,
      keys: { p256dh: s.keys.p256dh, auth: s.keys.auth },
    }
    subs.set(s.endpoint, { sub, participantId: req.participantId, at: Date.now() })
    await this.savePushSubs()
    return json({ ok: true })
  }

  private async opPushUnsubscribe(req: PushUnsubscribeRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    const subs = await this.getPushSubs()
    const rec = req.endpoint ? subs.get(req.endpoint) : null
    if (rec?.participantId === req.participantId && subs.delete(req.endpoint))
      await this.savePushSubs()
    return json({ ok: true })
  }

  // Send one test notification to the caller's own registration and report
  // what the push service said, so a person can check the whole path from
  // their phone. The optional delay gives them time to put the app away.
  private async opPushTest(req: PushTestRequest): Promise<Response> {
    if (!(await this.verifyProof(req.accessProof))) return json({ error: "forbidden" }, 403)
    if (!this.validId(req.participantId)) return json({ error: "bad participant" }, 400)
    if (!(await this.verifyParticipantProof(req))) {
      return json({ error: "bad participant proof" }, 403)
    }
    if (this.core.isBanned(req.participantId)) return json({ error: "banned" }, 403)
    const room = this.core.getRoom()
    if (!room) return json({ error: "not found" }, 404)
    if (!this.validOptionalNumber(req.delayMs)) return json({ error: "bad delay" }, 400)
    const { vapid, problem } = await this.vapidConfig()
    if (!vapid) return json({ error: "push not configured", problem }, 503)
    const subs = await this.getPushSubs()
    const rec = typeof req.endpoint === "string" ? subs.get(req.endpoint) : undefined
    if (!rec || rec.participantId !== req.participantId) {
      return json({ error: "not registered" }, 404)
    }
    if (!(await this.allowRate(`push-test:${req.participantId}`, Date.now(), 3))) {
      return json({ error: "rate limited" }, 429)
    }
    const delay = Math.max(0, Math.min(MAX_PUSH_TEST_DELAY_MS, Math.floor(req.delayMs ?? 0)))
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    const payload = JSON.stringify({ t: "test", room: room.roomId })
    const status = await this.deliverPush(rec, payload, 60)
    if (status === 404 || status === 410) {
      subs.delete(rec.sub.endpoint)
      await this.savePushSubs()
    }
    return json({ status })
  }

  // Would a push to this participant be redundant? True while one of their
  // devices has the room on screen: a socket or poll that said so within the
  // lease. Sockets from clients too old to report attention (connected without
  // attn=1) keep the old rule, an open socket counts as watching, until those
  // clients update.
  private isAttentive(participantId: string, now: number): boolean {
    let unreported = false
    for (const s of this.sessions) {
      if (s.participantId !== participantId) continue
      if (!s.attention) {
        unreported = true
        continue
      }
      if (s.attention.active && now - s.attention.at <= ATTENTION_LEASE_MS) return true
    }
    const polled = this.httpAttention.get(participantId)
    if (polled?.active && now - polled.at <= ATTENTION_LEASE_MS) return true
    return unreported
  }

  private noteHttpAttention(participantId: string, active: unknown, now: number): void {
    if (typeof active !== "boolean") return
    this.httpAttention.set(participantId, { active, at: now })
  }

  // Best-effort background fan-out to everyone but the sender and the devices
  // that have the room on screen. A device that is merely connected (a phone
  // in a pocket often keeps its socket) still gets the push. Payloads carry no
  // message content — the server can't read it anyway — only the room and the
  // message id, which lets the device avoid alerting twice for one message.
  private async sendPushNotifications(message: StoredMessage): Promise<void> {
    if (message.kind === "system") return
    const { vapid } = await this.vapidConfig()
    if (!vapid) return
    const subs = await this.getPushSubs()
    if (subs.size === 0) return
    const room = this.core.getRoom()
    if (!room) return
    const now = Date.now()
    const ttl = pushTtlSeconds(message.expiresAt, now)
    if (ttl === null) return
    const payload = JSON.stringify({ t: "msg", room: room.roomId, id: message.id })
    const targets = Array.from(subs.values()).filter(
      (rec) =>
        rec.participantId !== message.participantId &&
        !this.core.isBanned(rec.participantId) &&
        !this.isAttentive(rec.participantId, now),
    )
    const dead: string[] = []
    await Promise.all(
      targets.map(async (rec) => {
        const status = await this.deliverPush(rec, payload, ttl)
        if (status === 404 || status === 410) dead.push(rec.sub.endpoint)
      }),
    )
    if (dead.length) {
      for (const ep of dead) subs.delete(ep)
      await this.savePushSubs()
    }
  }

  // One push, with failures logged by push service and status only: the
  // endpoint itself is a capability for that device and stays out of logs.
  private async deliverPush(rec: PushRecord, payload: string, ttlSeconds: number): Promise<number> {
    const { vapid } = await this.vapidConfig()
    if (!vapid) return 0
    let service = "unknown"
    try {
      service = new URL(rec.sub.endpoint).hostname
    } catch {
      /* validated on subscribe */
    }
    try {
      const result = await sendWebPush(rec.sub, payload, vapid, { ttlSeconds })
      if (result.status < 200 || result.status >= 300) {
        console.warn(
          JSON.stringify({
            event: "push.rejected",
            service,
            status: result.status,
            reason: result.reason,
          }),
        )
      }
      return result.status
    } catch (err) {
      console.warn(JSON.stringify({ event: "push.failed", service, error: String(err) }))
      return 0
    }
  }

  // ---------- realtime ----------

  private async handleWebSocket(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 })
    }
    // Proofs arrive in the WebSocket subprotocol (the Sec-WebSocket-Protocol
    // header) so they never appear in request URLs, CDN logs, or Referer
    // headers. Token order is positional:
    //   [0] "vanish.v1" marker, [1] accessProof, [2] participantId, [3] participantProof
    // Values are encodeURIComponent'd by the client; decode defensively. Older
    // clients that still put the proofs in the query string keep working via
    // the fallback below.
    const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    const dec = (s: string | undefined): string => {
      if (!s) return ""
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    }
    const usedSubprotocol = offered[0] === "vanish.v1"
    const accessProof = usedSubprotocol ? dec(offered[1]) : (url.searchParams.get("p") ?? "")
    const participantId = usedSubprotocol
      ? dec(offered[2]) || "anon"
      : (url.searchParams.get("u") ?? "anon")
    const participantProof = usedSubprotocol ? dec(offered[3]) : (url.searchParams.get("pp") ?? "")
    if (!(await this.verifyProof(accessProof))) {
      return new Response("forbidden", { status: 403 })
    }
    if (!this.validId(participantId)) return new Response("bad participant", { status: 400 })
    if (!(await this.verifyParticipantProof({ participantId, participantProof }))) {
      return new Response("bad participant proof", { status: 403 })
    }
    if (this.core.isBanned(participantId)) return new Response("banned", { status: 403 })
    const now = Date.now()
    if (this.core.isInviteExpired(now)) return new Response("expired", { status: 410 })
    if (this.sessions.size >= MAX_WS_CONNECTIONS_PER_ROOM) {
      return new Response("too many connections", { status: 429 })
    }
    let participantConnections = 0
    for (const active of this.sessions) {
      if (active.participantId === participantId) participantConnections++
    }
    if (participantConnections >= MAX_WS_CONNECTIONS_PER_PARTICIPANT) {
      return new Response("too many participant connections", { status: 429 })
    }

    // Clients that report attention say so when connecting (attn=1), and their
    // socket counts as away until the first report, which follows at once.
    // Otherwise a socket the client never got to use (a handshake that failed
    // halfway) would hold back this device's pushes for as long as it stays
    // open. Older clients never report: their open socket counts as watching.
    const attention: Attention | undefined =
      url.searchParams.get("attn") === "1" ? { active: false, at: now } : undefined
    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    server.serializeAttachment(attention ? { participantId, attention } : { participantId })
    this.state.acceptWebSocket(server)
    const session: Session = { ws: server, participantId, attention }
    this.sessions.add(session)
    this.core.touchParticipant(participantId, now)

    this.send(session, {
      t: "hello",
      serverTime: now,
      participantCount: this.core.participantCount(now),
    })
    this.broadcast(this.presenceFrame(now))

    // Echo the negotiated subprotocol NAME only (never the proof tokens) so the
    // browser completes the handshake. Legacy query-param clients get no header.
    const wsHeaders = usedSubprotocol ? { "Sec-WebSocket-Protocol": "vanish.v1" } : undefined
    return new Response(null, { status: 101, webSocket: client, headers: wsHeaders })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ensureLoaded()
    if (await this.enforceLifetime(Date.now())) return
    const session = [...this.sessions].find((candidate) => candidate.ws === ws)
    if (session) await this.onClientFrame(session, message)
  }

  webSocketClose(ws: WebSocket, code: number): void {
    this.dropSocket(ws)
    ws.close([1005, 1006, 1015].includes(code) ? 1000 : code)
  }

  webSocketError(ws: WebSocket): void {
    this.dropSocket(ws)
    ws.close(1011, "Connection error")
  }

  private dropSocket(ws: WebSocket): void {
    for (const session of this.sessions) {
      if (session.ws === ws) this.sessions.delete(session)
    }
    this.broadcast(this.presenceFrame(Date.now()))
  }

  private presenceFrame(now: number): RealtimeFrame {
    const active = this.core.activeParticipantIds(now)
    const left = this.lastActive
      ? [...this.lastActive].filter((id) => !active.has(id) && !this.core.isBanned(id))
      : []
    this.lastActive = active
    return left.length
      ? { t: "presence", participantCount: active.size, left }
      : { t: "presence", participantCount: active.size }
  }

  // Client frames are opaque signalling (typing/presence/seen). Content stays
  // encrypted; we just relay envelopes between peers. Oversized or overly
  // frequent frames are dropped before they reach anyone.
  private async onClientFrame(session: Session, raw: string | ArrayBuffer): Promise<void> {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw)
    if (text.length > MAX_WS_FRAME_CHARS) return
    let frame: RealtimeFrame | null = null
    try {
      frame = JSON.parse(text)
    } catch {
      return
    }
    if (!frame) return
    if (this.core.isBanned(session.participantId)) return
    const now = Date.now()
    this.core.touchParticipant(session.participantId, now)
    if (frame.t === "attention") {
      // Never relayed. Kept on the socket's attachment so it survives
      // hibernation, which happens between the client's 20 s reminders.
      if (typeof frame.active !== "boolean") return
      session.attention = { active: frame.active, at: now }
      try {
        session.ws.serializeAttachment({
          participantId: session.participantId,
          attention: session.attention,
        })
      } catch {
        /* the socket is closing; its attention no longer matters */
      }
      return
    }
    if (frame.t === "signal") {
      if (!frame.event || typeof frame.event.type !== "string") return
      if (!(await this.allowRate(`sig:${session.participantId}`, now, SIGNAL_RATE_LIMIT))) return
      const safeFrame: RealtimeFrame = {
        t: "signal",
        event: {
          type: frame.event.type.slice(0, 64),
          envelope:
            typeof frame.event.envelope === "string" &&
            frame.event.envelope.length <= MAX_ENVELOPE_CHARS
              ? frame.event.envelope
              : undefined,
          participantId: session.participantId,
        },
      }
      this.broadcast(safeFrame, session)
      this.recordSignal(safeFrame)
    } else if (frame.t === "seen") {
      if (typeof frame.lastSeen !== "number") return
      if (!(await this.allowRate(`sig:${session.participantId}`, now, SIGNAL_RATE_LIMIT))) return
      const safeFrame: RealtimeFrame = {
        t: "seen",
        participantId: session.participantId,
        lastSeen: frame.lastSeen,
      }
      this.broadcast(safeFrame, session)
      this.recordSignal(safeFrame)
    }
  }

  // Buffer a signalling frame for polling clients; ephemeral, capped, and
  // pruned to the last 15s so stale typing never replays.
  private recordSignal(frame: RealtimeFrame): void {
    const at = Date.now()
    this.recentSignals.push({ at, frame })
    const cutoff = at - 15000
    this.recentSignals = this.recentSignals.filter((s) => s.at > cutoff).slice(-100)
  }

  private send(session: Session, frame: RealtimeFrame): void {
    try {
      session.ws.send(JSON.stringify(frame))
    } catch {
      this.sessions.delete(session)
    }
  }

  private broadcast(frame: RealtimeFrame, except?: Session): void {
    const data = JSON.stringify(frame)
    for (const s of this.sessions) {
      if (s === except) continue
      try {
        s.ws.send(data)
      } catch {
        this.sessions.delete(s)
      }
    }
  }

  // ---------- expiry alarm ----------

  private async scheduleSweep(): Promise<void> {
    let next = this.core.nextExpiry()
    for (const reservation of this.uploadReservations.values()) {
      if (next === null || reservation.expiresAt < next) next = reservation.expiresAt
    }
    if (next === null) return
    const existing = await this.state.storage.getAlarm()
    if (existing === null || next < existing) {
      await this.state.storage.setAlarm(Math.max(next, Date.now() + 1000))
    }
  }

  async alarm(): Promise<void> {
    await this.ensureLoaded()
    const now = Date.now()
    // Whole-room self-destruct takes priority over per-message sweeps.
    if (await this.enforceLifetime(now)) return
    await this.sweepUploadReservations(now)
    const swept = this.core.sweep(now)
    if (swept.removedIds.length) {
      await this.persist()
      if (swept.orphanObjectKeys.length) await this.deleteObjects(swept.orphanObjectKeys)
      this.broadcast({ t: "prune", messageIds: swept.removedIds })
    }
    await this.scheduleSweep()
  }

  /** If the room has passed its self-destruct time, wipe it. Returns true if so. */
  private async enforceLifetime(now: number): Promise<boolean> {
    if (!this.core.isRoomDestroyed(now)) return false
    await this.destroyRoom(now)
    return true
  }

  /** Tear down the room: clear data, delete R2 objects, notify and drop clients. */
  private async destroyRoom(now: number): Promise<void> {
    const keys = this.core.deleteRoom(now)
    await this.persist()
    await this.deleteAllRoomObjects()
    if (keys.length) await this.deleteObjects(keys)
    // Drop any push registrations along with the room data.
    this.pushSubs = new Map()
    await this.state.storage.delete(PUSH_KEY)
    this.uploadReservations.clear()
    this.rate.clear()
    await this.state.storage.delete([UPLOAD_RESERVATIONS_KEY, RATE_KEY])
    this.broadcast({ t: "room-deleted" })
    for (const s of this.sessions) {
      try {
        s.ws.close(1000, "room closed")
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear()
  }

  // ---------- R2 cleanup ----------

  private async deleteObjects(keys: string[]): Promise<void> {
    if (!keys.length || !this.env.MEDIA) return
    try {
      await this.env.MEDIA.delete(keys)
    } catch {
      /* best effort */
    }
  }

  private async deleteAllRoomObjects(): Promise<void> {
    const room = this.core.getRoom()
    if (!room || !this.env.MEDIA) return
    const prefix = `rooms/${room.roomId}/`
    try {
      let cursor: string | undefined
      do {
        const listed = await this.env.MEDIA.list({ prefix, cursor })
        const keys = listed.objects.map((o) => o.key)
        if (keys.length) await this.env.MEDIA.delete(keys)
        cursor = listed.truncated ? listed.cursor : undefined
      } while (cursor)
    } catch {
      /* best effort */
    }
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

// An attention report restored from a socket attachment after hibernation.
function readAttention(value: unknown): Attention | undefined {
  const a = value as Partial<Attention> | null | undefined
  return a && typeof a.active === "boolean" && typeof a.at === "number"
    ? { active: a.active, at: a.at }
    : undefined
}

/**
 * How long a push service may hold the ping for an offline device: until the
 * message itself disappears (a notification for a message that is already gone
 * only confuses), and at most a day. Null when it has already expired.
 */
export function pushTtlSeconds(expiresAt: number | null, now: number): number | null {
  if (expiresAt === null) return MAX_PUSH_TTL_SECONDS
  const left = Math.floor((expiresAt - now) / 1000)
  return left > 0 ? Math.min(MAX_PUSH_TTL_SECONDS, left) : null
}
