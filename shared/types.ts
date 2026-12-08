// Shared wire types between the client, Pages Functions, and the Durable Object.
// Nothing here contains plaintext chat content — envelopes are opaque base64url.

export type InviteExpiryOption = "never" | "24h" | "7d"
export type MessageKind = "text" | "media" | "system"

export interface EncryptedMediaRef {
  /** R2 object key, e.g. rooms/<roomId>/<objectId>. Opaque, non-sensitive path. */
  objectKey: string
  /** Encrypted byte length stored in R2 (operational metadata only). */
  size: number
  /** "image" | "video" | "audio" hint for lazy decrypt UI. Real mime is inside the envelope. */
  previewKind: "image" | "video" | "audio"
}

export interface StoredMessage {
  id: string
  roomId: string
  participantId: string
  /** Optional legacy two-party sender slot ("a" | "b"); unused for multi-party rooms. */
  senderSlot?: string | null
  /** Opaque AES-GCM envelope (base64url). Server can never read it. */
  envelope: string
  /** Encrypted media references. Bytes live in R2; manifest detail is in the envelope. */
  media?: EncryptedMediaRef[]
  kind: MessageKind
  createdAt: number
  expiresAt: number | null
  /** Encrypted reaction envelopes keyed by reaction id. */
  reactions?: Record<string, { participantId: string; envelope: string }>
  /** burn-after-read marker: removed once delivered to a reader other than sender. */
  burn?: boolean
  /** Server time the author last edited this message's envelope, if ever. */
  editedAt?: number | null
  /** Soft-delete tombstone time: the author removed this message for everyone. */
  deletedAt?: number | null
  /**
   * Server time of the last change after sending (edit, reaction, delete,
   * kept). Polling clients only ask for what changed since their last poll,
   * so without this they never saw edits, reactions or deletions.
   */
  updatedAt?: number
}

export interface PublicRoomState {
  roomId: string
  createdAt: number
  deletedAt: number | null
  inviteExpiresAt: number | null
  defaultTtlMs: number
  burnAfterRead: boolean
  participantCount: number
  /** When set, the entire room self-destructs at this timestamp. */
  destroyAt: number | null
  /** Opaque encrypted room topic/name envelope (base64url) or null. Server can't read it. */
  topicEnvelope: string | null
  /** True when the room has a registered owner credential (owner controls available). */
  hasOwner: boolean
  /** Participant ids the owner has banned. Opaque pseudonymous ids. */
  banned: string[]
  /** Opaque encrypted pinned message (id + preview), set by the owner, or null. */
  pinEnvelope: string | null
  /** When true, only the owner can change the disappearing timer. */
  timerLocked: boolean
}

// ---------- request/response payloads ----------

export interface CreateRoomRequest {
  roomId: string
  accessProofHash: string
  inviteExpiry: InviteExpiryOption
  ttlMs?: number
  burnAfterRead?: boolean
  /** Whole-room auto-destruct lifetime in ms from creation. 0/undefined = off. */
  roomLifetimeMs?: number
  /** SHA-256(ownerSecret) registering the creator as owner. Optional/legacy-safe. */
  ownerKeyHash?: string
  /** Optional initial encrypted room topic envelope. */
  topicEnvelope?: string | null
}

export interface SessionRequest {
  roomId: string
  accessProof: string
  participantId: string
  /** Per-device proof binding this participant id to the caller. */
  participantProof: string
  /** This device has the room on screen right now, so it needs no Web Push. */
  active?: boolean
}

export interface ValidateInviteRequest {
  roomId: string
  accessProofHash: string
}

export interface ValidateInviteResponse {
  status: "valid" | "invalid" | "expired" | "deleted"
  room?: PublicRoomState
}

export interface UpdateInviteRequest {
  roomId: string
  accessProof: string
  /** Owner proof-of-possession; changing room policy is owner-gated. */
  ownerProof: string
  inviteExpiry?: InviteExpiryOption
  ttlMs?: number
  burnAfterRead?: boolean
  /** Reset the room auto-destruct lifetime (ms from now). 0 disables it. */
  roomLifetimeMs?: number
  /** Lock (true) or unlock (false) the disappearing timer to the owner only. */
  lockTimer?: boolean
}

/**
 * Any member: change the room's disappearing-message timer for everyone. The
 * optional notice is an encrypted system message ("Sam set messages to
 * disappear after 1h") that the server stores and relays like any message.
 */
export interface SetTimerRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  /** New room default TTL. NEVER_EXPIRE_TTL_MS (0) means never auto-delete. */
  ttlMs: number
  /** Required only while the owner has locked the timer. */
  ownerProof?: string
  notice?: { id: string; envelope: string }
  /**
   * With ttlMs "never": also stop the countdown on these messages already in
   * the chat, the ones the client shows (read-once messages and deleted
   * placeholders still expire; hidden decoy traffic is never listed).
   */
  keepIds?: string[]
}

export interface SetTimerResponse {
  room: PublicRoomState
  /** The stored notice, when one was sent and the timer actually changed. */
  message?: StoredMessage
  /** Messages whose countdown was cleared by keepIds. */
  keptIds?: string[]
}

/** Owner-gated: pin a message (opaque envelope) or clear the pin with null. */
export interface SetPinRequest {
  roomId: string
  accessProof: string
  ownerProof: string
  pinEnvelope: string | null
}

/** Owner-gated: set or clear the encrypted room topic/name. */
export interface SetTopicRequest {
  roomId: string
  accessProof: string
  /** Proof-of-possession of the owner secret (raw). Server hashes to compare. */
  ownerProof: string
  /** New opaque encrypted topic envelope, or null to clear. */
  topicEnvelope: string | null
}

export type OwnerActionType = "ban" | "unban" | "clear" | "destroy"

/** Owner-gated moderation actions. */
export interface OwnerActionRequest {
  roomId: string
  accessProof: string
  ownerProof: string
  action: OwnerActionType
  /** Target participant id for ban/unban. */
  targetParticipantId?: string
}

export interface PostMessageRequest {
  roomId: string
  accessProof: string
  participantProof: string
  message: {
    id: string
    participantId: string
    senderSlot?: string | null
    envelope: string
    media?: EncryptedMediaRef[]
    kind: MessageKind
    ttlMs?: number
    burn?: boolean
    /** Send no Web Push for this message (cover-traffic decoys nobody sees). */
    quiet?: boolean
  }
}

export interface EditMessageRequest {
  roomId: string
  accessProof: string
  participantProof: string
  messageId: string
  participantId: string
  /** New opaque AES-GCM envelope (re-signed by the author). */
  envelope: string
  kind?: MessageKind
}

export interface DeleteOwnMessageRequest {
  roomId: string
  accessProof: string
  participantProof: string
  messageId: string
  participantId: string
}

export type AbuseReportCategory = "spam" | "harassment" | "threat" | "other"

/** Privacy-preserving report. Message contents and encrypted envelopes are never included. */
export interface ReportMessageRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  messageId: string
  category: AbuseReportCategory
}

export interface ListMessagesRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  since?: number
  /** Legacy hint, ignored: listing never consumes messages. */
  markReadFor?: string
  /** Return buffered signalling frames (typing/seen) newer than this server time. */
  signalsSince?: number
  /** This device has the room on screen right now, so it needs no Web Push. */
  active?: boolean
}

export interface ReadReceiptRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  messageIds: string[]
}

export interface ConsumeMessagesRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  messageIds: string[]
}

export interface ListMessagesResponse {
  messages: StoredMessage[]
  /** Complete current id set so polling clients can reconcile prunes/deletes. */
  currentMessageIds?: string[]
  room: PublicRoomState
  serverTime: number
  /** Recent signalling frames (typing/seen) for clients on the polling fallback. */
  signals?: RealtimeFrame[]
}

export interface SignUploadRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  size: number
  previewKind: "image" | "video" | "audio"
  /** Large files use R2 multipart upload; size is the final encrypted object size. */
  multipart?: boolean
}

export interface ReserveUploadRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  objectKey: string
  size: number
  expiresAt: number
}

export interface ClaimUploadRequest {
  objectKey: string
  size: number
}

export interface CompleteUploadRequest {
  objectKey: string
  size: number
}

export interface SignUploadResponse {
  objectKey: string
  uploadUrl: string
  token: string
  expiresAt: number
  /** Final encrypted object size bound into token. */
  size: number
  multipart?: boolean
}

export interface MultipartCreateResponse {
  uploadId: string
}

export interface MultipartUploadedPart {
  partNumber: number
  etag: string
}

export interface MultipartCompleteRequest {
  parts: MultipartUploadedPart[]
}

export interface DownloadRequest {
  roomId: string
  accessProof: string
  objectKey: string
  /** Optional authenticated R2 byte range for chunked media. */
  offset?: number
  length?: number
}

export interface PruneRequest {
  roomId: string
  accessProof: string
  /** Required for member pruning; only messages authored by this participant are removed. */
  participantId?: string
  participantProof?: string
  /** Required when all=true or when an owner removes arbitrary message ids. */
  ownerProof?: string
  /** specific message ids; omit with all=true to prune everything. */
  messageIds?: string[]
  all?: boolean
}

export interface BroadcastRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  /** Encrypted signalling envelope (typing/presence/reaction), opaque to server. */
  event: { type: string; envelope?: string; participantId: string }
}

export interface ReactRequest {
  roomId: string
  accessProof: string
  participantProof: string
  messageId: string
  reactionId: string
  participantId: string
  envelope: string | null
}

// ---------- web push ----------

/** A browser Web Push registration (PushSubscription.toJSON shape). Opaque routing data. */
export interface WebPushSubscriptionJSON {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export interface PushSubscribeRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  subscription: WebPushSubscriptionJSON
}

export interface PushUnsubscribeRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  endpoint: string
}

/** Ask the room to send one test notification to this device's registration. */
export interface PushTestRequest {
  roomId: string
  accessProof: string
  participantId: string
  participantProof: string
  endpoint: string
  /** Wait this long first (capped server-side), so the app can be put away. */
  delayMs?: number
}

export interface PushTestResponse {
  /** HTTP status from the push service: 201 means it accepted the message. */
  status: number
}

/** Why the server can't send background notifications, when it can't. */
export type PushProblem = "missing" | "bad-public-key" | "bad-private-key" | "key-mismatch"

/** GET /api/push/vapid: the key the room worker signs pushes with. */
export interface PushConfigResponse {
  /** base64url VAPID public key, or "" when background push is off. */
  publicKey: string
  /** False when the worker can't send pushes; `problem` says why. */
  ready?: boolean
  problem?: PushProblem
}

export interface ApiError {
  error: string
}

// ---------- realtime frames (sent over the WebSocket / broadcast) ----------

export type RealtimeFrame =
  | { t: "hello"; serverTime: number; participantCount: number }
  | { t: "message"; message: StoredMessage }
  | { t: "edit"; message: StoredMessage }
  | { t: "prune"; messageIds: string[]; all?: boolean }
  | {
      t: "react"
      messageId: string
      reactionId: string
      participantId: string
      envelope: string | null
    }
  | {
      t: "presence"
      participantCount: number
      /** Participant ids that just dropped out of the presence window. */
      left?: string[]
    }
  | { t: "signal"; event: { type: string; envelope?: string; participantId: string } }
  | { t: "seen"; participantId: string; lastSeen: number; messageIds?: string[] }
  /**
   * Client to server only: this device has the room on screen (visible and
   * focused) or not. While it does, the room sends it no Web Push.
   */
  | { t: "attention"; active: boolean }
  | { t: "room-updated"; room: PublicRoomState }
  /** These messages no longer expire (the chat switched to "never" and kept them). */
  | { t: "kept"; messageIds: string[] }
  | { t: "banned"; participantId: string }
  | { t: "room-deleted" }
