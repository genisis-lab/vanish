import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowDown,
  Ban,
  Bell,
  BellOff,
  BellRing,
  BookmarkPlus,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  DoorOpen,
  Download,
  Eye,
  EyeOff,
  Flag,
  Flame,
  Ghost,
  Maximize2,
  Minimize2,
  Moon,
  MoreVertical,
  Pencil,
  Pin,
  PinOff,
  QrCode,
  Search,
  Share2,
  ShieldCheck,
  Sun,
  Timer,
  Tag,
  Trash2,
  Type,
  Users,
  Volume2,
  VolumeX,
  AtSign,
  ExternalLink,
  Copy,
  X,
  Zap,
  Infinity as InfinityIcon,
} from "lucide-react"
import type { RoomSession } from "../lib/session"
import type { Prefs } from "../lib/usePrefs"
import { useRoom, type SendOpts } from "../lib/useRoom"
import type { DecryptedMessage, ReplyRef } from "../lib/messages"
import type { AbuseReportCategory } from "@shared/types"
import type { MediaManifestItem } from "../lib/media"
import { revokeAllObjectUrls } from "../lib/media"
import { dayKey, formatDay } from "../lib/format"
import { useCountdown } from "../lib/useCountdown"
import { formatTtlShort, isNeverExpireTtl, MAX_MESSAGES_PER_ROOM } from "@shared/constants"
import { vault } from "../lib/vault"
import { refreshKeyboardViewport, VIEWPORT_EVENT } from "../lib/keyboardViewport"
import {
  enableNotifications,
  notificationPermission,
  notificationsEnabled,
  notificationSupport,
  notificationsTurnedOff,
  setNotificationsEnabled,
} from "../lib/notify"
import {
  dropPushSubscription,
  roomAuth,
  sendTestPush,
  subscribePush,
  syncSavedRooms,
  unsubscribePush,
  type PushResult,
  type TestPushResult,
} from "../lib/push"
import { ConfirmSheet, IconButton, PromptSheet, Sheet, useToast } from "./ui"
import { canEditMessage, copyableText, MessageItem } from "./MessageItem"
import { Composer } from "./Composer"
import { InvitePanel } from "./InvitePanel"
import { SafetyPanel } from "./SafetyPanel"
import { SecurityTransparency } from "./SecurityTransparency"
import { ReadOnceViewer } from "./ReadOnceViewer"
import { MediaViewer } from "./MediaViewer"
import { mentionNames, mentionsName, plainText } from "../lib/richText"

type AlertMode = "all" | "mentions" | "none"
const ALERT_LABEL: Record<AlertMode, string> = {
  all: "All messages",
  mentions: "Only @mentions",
  none: "Muted",
}

type Panel =
  "settings" | "invite" | "invite-qr" | "safety" | "security" | "actions" | "members" | null

// The "turn on notifications" banner, once dismissed, stays away on this device.
const NOTIFY_BANNER_KEY = "vanish.notify-banner.dismissed.v1"

function notifyBannerDismissed(): boolean {
  try {
    return localStorage.getItem(NOTIFY_BANNER_KEY) === "1"
  } catch {
    return false
  }
}

/** What turning notifications on achieved, in words. */
function enabledMessage(push: PushResult | "muted"): string {
  switch (push) {
    case "subscribed":
      return "Notifications on. You\u2019ll be notified even when Vanish is closed."
    case "muted":
      return "Notifications on. This room is muted on this device, so it stays quiet."
    case "server-off":
      return "Notifications on while Vanish is open. This server isn\u2019t set up to send them when it\u2019s closed."
    case "unsupported":
      return "Notifications on while Vanish is open. This browser can\u2019t get them when it\u2019s closed."
    default:
      return "Notifications on, but this device couldn\u2019t sign up for background alerts. Try again later."
  }
}

const BLOCKED_MESSAGE =
  "Notifications are blocked for Vanish. On iPhone, allow them in Settings \u2192 Notifications \u2192 Vanish; elsewhere, in the site settings."

const INSTALL_MESSAGE =
  "On iPhone and iPad, add Vanish to your Home Screen (Share \u2192 Add to Home Screen) and open it from there to get notifications."

function testResultMessage(result: TestPushResult): string {
  if (result.ok) {
    return "Test sent. If nothing showed up, check this device\u2019s notification settings for Vanish."
  }
  switch (result.reason) {
    case "server-off":
      return "This server can\u2019t send notifications yet: its push keys aren\u2019t set up."
    case "rejected":
      return `The push service refused the test (${result.status}). The server\u2019s push keys may not match.`
    case "busy":
      return "That\u2019s a lot of tests. Wait a few seconds and try again."
    case "permission":
      return "Allow notifications first."
    case "needs-install":
      return INSTALL_MESSAGE
    case "unsupported":
      return "This browser can\u2019t get notifications while Vanish is closed."
    default:
      return "Couldn\u2019t send a test notification. Check your connection and try again."
  }
}

// Questions asked in a sheet before acting, in place of window.confirm/prompt.
type Dialog =
  | { kind: "delete"; msg: DecryptedMessage }
  | { kind: "report"; msg: DecryptedMessage }
  | { kind: "ban"; pid: string; name: string }
  | { kind: "clear-all" }
  | { kind: "nickname" }
  | { kind: "topic" }
  | null

const REPORT_REASONS: [AbuseReportCategory, string][] = [
  ["spam", "Spam"],
  ["harassment", "Harassment"],
  ["threat", "Threat or violence"],
  ["other", "Something else"],
]

/** A one-line preview of a message, without formatting markers. */
function previewOf(m: DecryptedMessage, max = 90): string {
  const text = copyableText(m)
  if (text) return plainText(text).replace(/\s+/g, " ").trim().slice(0, max)
  return m.items && m.items.length > 0 ? "\u{1F4CE} Attachment" : "Message"
}

export function ChatRoom({
  session,
  prefs,
  onLeave,
}: {
  session: RoomSession
  prefs: Prefs
  onLeave: () => void
}) {
  const toast = useToast()
  const room = useRoom(session)
  const [panel, setPanel] = useState<Panel>(null)
  const [dialog, setDialog] = useState<Dialog>(null)
  // My message being edited in the composer.
  const [editing, setEditing] = useState<DecryptedMessage | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [readOnce, setReadOnce] = useState<DecryptedMessage | null>(null)
  const [viewer, setViewer] = useState<MediaManifestItem | null>(null)
  const [showJump, setShowJump] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [replyTo, setReplyTo] = useState<ReplyRef | null>(null)
  const [privacy, setPrivacy] = useState(true)
  const [hidden, setHidden] = useState(false)
  const [unread, setUnread] = useState(0)
  const [savePrompt, setSavePrompt] = useState(() => !vault.get(session.invite.roomId))
  const [notifOn, setNotifOn] = useState(() => notificationsEnabled())
  const [permission, setPermission] = useState(() => notificationPermission())
  const [notifyBanner, setNotifyBanner] = useState(() => !notifyBannerDismissed())
  const [testing, setTesting] = useState(false)
  const [alertMode, setAlertMode] = useState<AlertMode>(() => {
    const saved = vault.get(session.invite.roomId)
    return saved?.muted ? "none" : saved?.mentionsOnly ? "mentions" : "all"
  })
  // Link the user tapped, waiting for them to confirm before leaving Vanish.
  const [linkToOpen, setLinkToOpen] = useState<string | null>(null)
  // "New messages" divider: id of the first message that arrived unseen.
  const [dividerId, setDividerId] = useState<string | null>(null)
  // Incoming messages that arrived while scrolled up (for the jump pill).
  const [newWhileUp, setNewWhileUp] = useState(0)
  const lastReadAt = useRef(vault.get(session.invite.roomId)?.lastReadAt ?? null)
  const dividerSeeded = useRef(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [matchIdx, setMatchIdx] = useState(-1)

  const isOwner = room.isOwner
  const support = notificationSupport()
  // Offer notifications in the chat itself: the switch in Room settings is easy
  // to miss, and Safari only asks for permission from a tap. Saving the room
  // comes first, since only a saved room can be reopened from a notification.
  const showNotifyBanner =
    notifyBanner &&
    !selecting &&
    !savePrompt &&
    !notificationsTurnedOff() &&
    ((support === "supported" && permission === "default") || support === "needs-install")
  const topic = room.topic

  const scrollRef = useRef<HTMLDivElement>(null)
  // Latest messages for callbacks that must keep a stable identity (so the
  // memoized message list doesn't re-render on every update).
  const messagesRef = useRef(room.messages)
  messagesRef.current = room.messages
  const nearBottom = useRef(true)
  // Set briefly when I send, so the list scrolls to my message even if I had
  // scrolled up.
  const scrollToMineUntil = useRef(0)
  const lastCount = useRef(0)
  const unreadLen = useRef(0)

  useEffect(() => () => revokeAllObjectUrls(), [])

  // Privacy veil: blur the conversation whenever the tab loses focus, so a
  // glance over your shoulder (or an app switcher preview) reveals nothing.
  useEffect(() => {
    const onVis = () => {
      const away = document.visibilityState === "hidden"
      setHidden(away)
      if (!away) setUnread(0)
    }
    const onBlur = () => setHidden(true)
    const onFocus = () => {
      setHidden(false)
      setUnread(0)
    }
    document.addEventListener("visibilitychange", onVis)
    window.addEventListener("blur", onBlur)
    window.addEventListener("focus", onFocus)
    return () => {
      document.removeEventListener("visibilitychange", onVis)
      window.removeEventListener("blur", onBlur)
      window.removeEventListener("focus", onFocus)
    }
  }, [])

  // A room that isn't saved can't be reopened once you leave it, so it must not
  // keep sending this device notifications either.
  useEffect(
    () => () => {
      if (!vault.get(session.invite.roomId)) void unsubscribePush(roomAuth(session))
    },
    [session],
  )

  // Notification permission can change in the system settings while Vanish is
  // in the background; pick that up when it comes back.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible") return
      setPermission(notificationPermission())
      setNotifOn(notificationsEnabled())
    }
    document.addEventListener("visibilitychange", refresh)
    return () => document.removeEventListener("visibilitychange", refresh)
  }, [])

  // Unread title badge + notification sound for messages that arrive while the
  // tab is in the background. Muted rooms stay silent (badge still updates).
  useEffect(() => {
    const msgs = room.messages
    const added = msgs.length - unreadLen.current
    unreadLen.current = msgs.length
    if (added <= 0) return
    const incoming = msgs.slice(-added).filter((m) => m.kind !== "system" && !m.mine)
    if (incoming.length === 0) return
    if (document.visibilityState === "hidden") {
      setUnread((u) => u + incoming.length)
      const alert =
        alertMode === "all" ||
        (alertMode === "mentions" && incoming.some((m) => mentionsName(m.text, session.username)))
      if (prefs.sound && alert) playChime()
    }
  }, [room.messages, prefs.sound, alertMode, session.username])

  // Place the "New messages" divider. On first load it goes before the first
  // message from someone else that is newer than what this device last read;
  // afterwards, before the first one that arrives while the tab is hidden or
  // the user is scrolled up. Sending a message clears it.
  const prevIds = useRef<Set<string> | null>(null)
  useEffect(() => {
    const msgs = room.messages
    const fromOthers = (m: DecryptedMessage) => !m.mine && m.kind !== "system" && !m.deleted
    if (!dividerSeeded.current) {
      // Wait for history: local join/leave notices can render before it loads.
      if (!msgs.some((m) => !m.id.startsWith("notice-"))) return
      dividerSeeded.current = true
      prevIds.current = new Set(msgs.map((m) => m.id))
      const since = lastReadAt.current
      if (since !== null) {
        const first = msgs.find((m) => fromOthers(m) && m.createdAt > since)
        if (first) setDividerId(first.id)
      }
      return
    }
    const seen = prevIds.current ?? new Set<string>()
    const added = msgs.filter((m) => !seen.has(m.id))
    prevIds.current = new Set(msgs.map((m) => m.id))
    if (added.length === 0) return
    if (added.some((m) => m.mine && m.kind !== "system")) {
      setDividerId(null)
      return
    }
    const incoming = added.filter(fromOthers)
    if (incoming.length === 0) return
    const away = document.visibilityState === "hidden" || !nearBottom.current
    if (away) setDividerId((d) => d ?? incoming[0].id)
    if (!nearBottom.current) setNewWhileUp((n) => n + incoming.length)
  }, [room.messages])

  // Remember how far this device has read, so the divider can be placed the
  // next time the room opens. Saved when the tab hides or the room closes.
  const latestAt = room.messages.length ? room.messages[room.messages.length - 1].createdAt : 0
  const latestAtRef = useRef(latestAt)
  latestAtRef.current = latestAt
  useEffect(() => {
    const roomId = session.invite.roomId
    const save = () => {
      if (latestAtRef.current && nearBottom.current) vault.setLastRead(roomId, latestAtRef.current)
    }
    const onVis = () => {
      if (document.visibilityState === "hidden") save()
    }
    document.addEventListener("visibilitychange", onVis)
    window.addEventListener("pagehide", save)
    return () => {
      save()
      document.removeEventListener("visibilitychange", onVis)
      window.removeEventListener("pagehide", save)
    }
  }, [session.invite.roomId])

  // Display names that can be @mentioned, longest first (stable between renders).
  const mentionList = useMemo(
    () => mentionNames([...Object.values(room.names), session.username]),
    [room.names, session.username],
  )
  // Names offered while typing "@": everyone but me.
  const mentionSuggestions = useMemo(
    () => mentionList.filter((name) => name.toLowerCase() !== session.username.toLowerCase()),
    [mentionList, session.username],
  )

  useEffect(() => {
    document.title = unread > 0 ? `(${unread}) Vanish` : "Vanish"
  }, [unread])

  // When the chat gets shorter (mobile keyboard opening), keep the latest
  // messages in view if the user was already at the bottom. The keyboard code
  // resizes the chat on focus, sometimes before the viewport reports anything,
  // so listen to its own event as well as the viewport.
  useEffect(() => {
    const vv = window.visualViewport
    const onResize = () => {
      if (nearBottom.current) {
        requestAnimationFrame(() =>
          scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }),
        )
      }
    }
    vv?.addEventListener("resize", onResize)
    window.addEventListener(VIEWPORT_EVENT, onResize)
    // Size the chat for the keyboard state it opens (or closes) in.
    refreshKeyboardViewport()
    return () => {
      vv?.removeEventListener("resize", onResize)
      window.removeEventListener(VIEWPORT_EVENT, onResize)
      refreshKeyboardViewport()
    }
  }, [])

  useEffect(() => {
    if (room.error) toast(room.error)
  }, [room.error, toast])

  // The two-step room delete starts over each time the actions sheet opens.
  useEffect(() => {
    if (panel !== "actions") setConfirmDelete(false)
  }, [panel])

  useEffect(() => {
    if (room.deleted) {
      toast("This room was deleted")
    }
  }, [room.deleted, toast])

  // Auto-scroll only when the user is near the bottom, or just sent a message;
  // otherwise surface a pill.
  useEffect(() => {
    const grew = room.messages.length > lastCount.current
    lastCount.current = room.messages.length
    if (!grew) return
    if (nearBottom.current || Date.now() < scrollToMineUntil.current) {
      scrollToMineUntil.current = 0
      nearBottom.current = true
      setShowJump(false)
      setNewWhileUp(0)
      requestAnimationFrame(() =>
        scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }),
      )
    } else {
      setShowJump(true)
    }
  }, [room.messages.length])

  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller || panel || viewer || readOnce) return
    const visible = new Set<string>()
    const eligible = new Set(
      room.messages
        .filter((m) => !m.mine && !m.burn && !m.deleted && m.kind !== "system")
        .map((m) => m.id),
    )
    const flush = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return
      room.markSeen([...visible].filter((id) => eligible.has(id)))
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.mid
          if (!id) continue
          // At least half of a normal message, or most of the viewport for tall messages.
          const visibleEnough =
            entry.isIntersecting &&
            entry.intersectionRect.height >=
              Math.min(entry.boundingClientRect.height * 0.5, scroller.clientHeight * 0.8)
          if (visibleEnough) visible.add(id)
          else visible.delete(id)
        }
        flush()
      },
      { root: scroller, threshold: [0, 0.1, 0.5, 1] },
    )
    scroller.querySelectorAll<HTMLElement>("[data-mid]").forEach((el) => observer.observe(el))
    const retry = window.setInterval(flush, 2000)
    window.addEventListener("focus", flush)
    document.addEventListener("visibilitychange", flush)
    return () => {
      observer.disconnect()
      clearInterval(retry)
      window.removeEventListener("focus", flush)
      document.removeEventListener("visibilitychange", flush)
    }
  }, [room.messages, room.markSeen, panel, viewer, readOnce])

  function onScroll() {
    const el = scrollRef.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    nearBottom.current = gap < 120
    if (nearBottom.current) {
      setShowJump(false)
      setNewWhileUp(0)
    } else if (gap > Math.max(400, el.clientHeight * 0.75)) {
      // Far enough up to need a shortcut back, even without new messages.
      setShowJump(true)
    }
  }

  function jumpToBottom() {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" })
    setShowJump(false)
    setNewWhileUp(0)
  }

  // Scroll to a quoted message and briefly highlight it (inline style only, so
  // no global CSS is required). Stable identity so it doesn't re-render every
  // memoized MessageItem.
  const jumpToMessage = useCallback((id: string) => {
    const el = scrollRef.current?.querySelector(`[data-mid="${id}"]`) as HTMLElement | null
    if (!el) return
    el.scrollIntoView({ behavior: "smooth", block: "center" })
    const prev = el.style.backgroundColor
    el.style.transition = "background-color .25s ease"
    el.style.backgroundColor = "var(--accent-weak, rgba(124, 131, 253, 0.16))"
    window.setTimeout(() => {
      el.style.backgroundColor = prev
    }, 1100)
  }, [])

  // Client-side search across the decrypted conversation. Everything stays on
  // this device — the server never sees the query (it can't search ciphertext).
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q.length < 2) return [] as string[]
    return room.messages
      .filter((m) => {
        if (m.deleted || m.kind === "system" || (m.burn && !m.mine)) return false
        const text = (m.text ?? "").toLowerCase()
        const who = (m.username ?? "").toLowerCase()
        return text.includes(q) || who.includes(q)
      })
      .map((m) => m.id)
  }, [room.messages, query])

  function gotoMatch(dir: 1 | -1) {
    if (matches.length === 0) return
    const len = matches.length
    const base = matchIdx < 0 && dir === -1 ? 0 : matchIdx
    const next = (((base + dir) % len) + len) % len
    setMatchIdx(next)
    jumpToMessage(matches[next])
  }

  function toggleSearch() {
    setSearchOpen((v) => !v)
    setQuery("")
    setMatchIdx(-1)
  }

  function cycleAlerts() {
    const next: AlertMode =
      alertMode === "all" ? "mentions" : alertMode === "mentions" ? "none" : "all"
    setAlertMode(next)
    vault.setAlertMode(session.invite.roomId, next)
    // Muted means no background notifications either: stop this room pushing
    // to this device, and sign it up again when unmuted.
    if (notificationsEnabled()) {
      if (next === "none") void unsubscribePush(roomAuth(session))
      else if (alertMode === "none") void subscribePush(roomAuth(session))
    }
    toast(
      next === "mentions"
        ? "Alerts only when someone @mentions you (this device)"
        : next === "none"
          ? "Room muted on this device — no sounds or pop-up alerts"
          : "Alerts on for every message",
    )
  }

  const sendText = useCallback(
    (text: string, opts?: SendOpts) => {
      scrollToMineUntil.current = Date.now() + 2_000
      void room.sendText(text, opts)
    },
    [room.sendText],
  )
  const sendMedia = useCallback(
    (files: File[], caption: string, opts?: SendOpts) => {
      scrollToMineUntil.current = Date.now() + 2_000
      void room.sendMedia(files, caption, opts)
    },
    [room.sendMedia],
  )

  const pinMessage = useCallback(
    (m: DecryptedMessage) => {
      void room.setPinned(m).then((ok) => ok && toast("Message pinned for everyone"))
    },
    [room.setPinned, toast],
  )

  function openPinned() {
    const id = room.pinned?.id
    if (!id) return
    if (scrollRef.current?.querySelector(`[data-mid="${id}"]`)) jumpToMessage(id)
    else toast("That message is no longer in the chat")
  }

  async function copyLink(href: string) {
    try {
      await navigator.clipboard.writeText(href)
      toast("Link copied")
    } catch {
      toast("Could not copy the link")
    }
  }

  const toggleSelect = useCallback(
    (id: string) => {
      const msg = messagesRef.current.find((m) => m.id === id)
      if (msg && !msg.mine) {
        toast("You can prune only your own messages")
        return
      }
      setSelected((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    [toast],
  )

  function cancelSelect() {
    setSelecting(false)
    setSelected(new Set())
  }

  const startReply = useCallback((m: DecryptedMessage) => {
    setEditing(null)
    setReplyTo({ id: m.id, username: m.username, preview: previewOf(m) })
  }, [])

  // Editing happens in the composer: it shows the message's text, and sending
  // saves the edit. Escape or the X cancels.
  const editMessage = useCallback((m: DecryptedMessage) => {
    setReplyTo(null)
    setEditing(m)
  }, [])

  // Up arrow in an empty composer edits my latest message that can be edited.
  const editLast = useCallback(() => {
    const msgs = messagesRef.current
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (canEditMessage(msgs[i])) {
        editMessage(msgs[i])
        return true
      }
    }
    return false
  }, [editMessage])

  function saveEdit(text: string) {
    const target = editing
    setEditing(null)
    if (target && text !== target.text) void room.editMessage(target.id, text)
  }

  // Stop editing if the message is deleted or expires meanwhile.
  useEffect(() => {
    if (!editing) return
    const current = room.messages.find((m) => m.id === editing.id)
    if (!current || !canEditMessage(current)) setEditing(null)
  }, [room.messages, editing])

  const copyMessage = useCallback(
    async (m: DecryptedMessage) => {
      const text = copyableText(m)
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        toast("Copied")
      } catch {
        toast("Couldn\u2019t copy the text")
      }
    },
    [toast],
  )

  const deleteMessage = useCallback((m: DecryptedMessage) => {
    setDialog({ kind: "delete", msg: m })
  }, [])

  const reportMessage = useCallback((m: DecryptedMessage) => {
    setDialog({ kind: "report", msg: m })
  }, [])

  function submitReport(m: DecryptedMessage, category: AbuseReportCategory) {
    setDialog(null)
    void room
      .reportMessage(m.id, category)
      .then(() => toast("Report sent. The message itself wasn\u2019t shared."))
      .catch(() => toast("Couldn\u2019t send the report. Try again later."))
  }

  function saveRoom() {
    if (vault.isLocked()) {
      toast("Unlock your device vault first to save this room")
      setSavePrompt(false)
      return
    }
    vault.setRememberEnabled(true)
    vault.save({
      roomId: session.invite.roomId,
      inviteKey: session.invite.inviteKey,
      username: session.username,
      participantId: session.participantId,
      participantProof: session.participantProof,
      ownerSecret: session.ownerSecret,
      signing: session.signingExport,
      lastUsed: Date.now(),
    })
    setSavePrompt(false)
    toast("Saved — you can rejoin this room after a refresh")
  }

  // Must run straight from a tap: enableNotifications() asks for permission
  // before anything else is awaited, which Safari and Firefox require.
  async function turnOnNotifications() {
    const result = await enableNotifications()
    setPermission(notificationPermission())
    if (result === "needs-install") {
      toast(INSTALL_MESSAGE)
      return
    }
    if (result === "unsupported") {
      toast("This browser can\u2019t show notifications")
      return
    }
    if (result === "blocked") {
      toast(BLOCKED_MESSAGE)
      return
    }
    setNotifOn(true)
    setNotifyBanner(false)
    if (!prefs.sound) prefs.toggleSound()
    const push = alertMode === "none" ? "muted" : await subscribePush(roomAuth(session))
    toast(enabledMessage(push))
    // Sign this device up with the other saved rooms too, not only this one.
    void syncSavedRooms(vault.list().filter((r) => r.roomId !== session.invite.roomId))
  }

  function turnOffNotifications() {
    setNotificationsEnabled(false)
    setNotifOn(false)
    if (prefs.sound) prefs.toggleSound()
    // Dropping the browser's subscription silences every room at once; each
    // one forgets this device the next time a push to it comes back "gone".
    void unsubscribePush(roomAuth(session)).then(() => dropPushSubscription())
    toast("Notifications off on this device")
  }

  function toggleNotifications() {
    if (notifOn) turnOffNotifications()
    else void turnOnNotifications()
  }

  function dismissNotifyBanner() {
    setNotifyBanner(false)
    try {
      localStorage.setItem(NOTIFY_BANNER_KEY, "1")
    } catch {
      /* ignore */
    }
  }

  async function testNotification() {
    if (testing) return
    setTesting(true)
    toast("Sending a test notification in 5 seconds. Lock your phone or switch apps to see it arrive.")
    try {
      const result = await sendTestPush(session, 5000)
      // If they put the app away, the notification itself is the answer.
      if (document.visibilityState === "visible") toast(testResultMessage(result))
    } finally {
      setTesting(false)
    }
  }

  function editTopic() {
    setPanel(null)
    setDialog({ kind: "topic" })
  }

  function saveTopic(next: string) {
    setDialog(null)
    if (next === topic) return
    void room.setTopic(next).then((ok) => ok && toast(next ? "Topic updated" : "Topic cleared"))
  }

  function exportTranscript() {
    const lines = room.messages
      .filter((m) => m.kind !== "system" && (!m.burn || m.mine))
      .map((m) => {
        const when = new Date(m.createdAt).toISOString()
        const who = m.mine ? `${m.username || "anon"} (you)` : m.username || "anon"
        const body =
          m.text && !m.text.startsWith("⚠")
            ? m.text
            : m.items && m.items.length > 0
              ? `[${m.items.length} attachment(s)]`
              : ""
        return `[${when}] ${who}: ${body}`
      })
    const header =
      `Vanish transcript\nRoom: ${session.invite.roomId}\nExported: ${new Date().toISOString()}\n` +
      `${"=".repeat(48)}\n\n`
    const blob = new Blob([header + lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `vanish-${session.invite.roomId.slice(0, 8)}.txt`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
    setPanel(null)
    toast("Transcript exported to this device")
  }

  async function pruneSelected() {
    await room.prune(Array.from(selected))
    cancelSelect()
  }

  async function doDelete() {
    await room.deleteRoom()
    setConfirmDelete(false)
    setPanel(null)
    onLeave()
  }

  function panic() {
    room.wipeLocal()
    setPanel(null)
    onLeave()
  }

  function changeNickname() {
    setPanel(null)
    setDialog({ kind: "nickname" })
  }

  function saveNickname(name: string) {
    setDialog(null)
    if (name === session.username) return
    room.rename(name)
    toast("Nickname updated")
  }

  function clearAll() {
    setDialog(null)
    void room.pruneAll().then((ok) => ok && toast("Cleared all messages"))
  }

  // Ban from the member list, after a confirm sheet that returns to the list.
  function askBan(pid: string, name: string) {
    setPanel(null)
    setDialog({ kind: "ban", pid, name })
  }

  function closeBanDialog(ban: boolean) {
    if (ban && dialog?.kind === "ban") void room.banMember(dialog.pid)
    setDialog(null)
    setPanel("members")
  }

  // Messages still counting down that "Never" could keep (read-once messages
  // and deleted placeholders always expire, so they don't count).
  // room.messages never includes decoys, so hidden cover traffic is never kept.
  const keepableIds = useMemo(
    () =>
      room.messages
        .filter((m) => m.expiresAt !== null && !m.burn && !m.deleted && !m.pending)
        .map((m) => m.id),
    [room.messages],
  )
  const changeTimer = useCallback(
    (ttlMs: number, opts?: { keepExisting?: boolean }) =>
      room.setMessageTimer(ttlMs, opts?.keepExisting ? { keepIds: keepableIds } : undefined),
    [room.setMessageTimer, keepableIds],
  )
  // The room keeps at most MAX_MESSAGES_PER_ROOM; warn before old ones go.
  const [capWarningDismissed, setCapWarningDismissed] = useState(false)
  const nearCap =
    !capWarningDismissed && room.messages.length >= Math.floor(MAX_MESSAGES_PER_ROOM * 0.9)

  const typingText = useMemo(() => {
    const names = room.typing.map((t) => t.username)
    if (names.length === 0) return ""
    if (names.length === 1) return `${names[0]} is typing…`
    if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`
    return "Several people are typing…"
  }, [room.typing])

  // Id of my most recent (non-deleted) message — the only one we annotate with
  // per-person read receipts, to avoid cluttering every bubble.
  const lastMineId = useMemo(() => {
    for (let i = room.messages.length - 1; i >= 0; i--) {
      const m = room.messages[i]
      if (m.mine && m.kind !== "system" && !m.deleted) return m.id
    }
    return null
  }, [room.messages])

  // Reply-thread indicators: how many messages reply to each message, and the
  // first reply's id for the jump-to-thread chip.
  const replyInfo = useMemo(() => {
    const counts = new Map<string, number>()
    const firstReply = new Map<string, string>()
    for (const m of room.messages) {
      if (m.replyTo) {
        counts.set(m.replyTo.id, (counts.get(m.replyTo.id) ?? 0) + 1)
        if (!firstReply.has(m.replyTo.id)) firstReply.set(m.replyTo.id, m.id)
      }
    }
    return { counts, firstReply }
  }, [room.messages])

  // Known participants for the member sheet: anyone we have a name for, plus
  // ourselves and anyone currently banned. Participants are anonymous, so this
  // is necessarily limited to people who have spoken (or been banned).
  const participants = useMemo(() => {
    const banned = new Set(room.room?.banned ?? [])
    const map = new Map<string, { pid: string; name: string; banned: boolean }>()
    map.set(session.participantId, {
      pid: session.participantId,
      name: session.username,
      banned: false,
    })
    for (const [pid, name] of Object.entries(room.names)) {
      map.set(pid, { pid, name: name || "anon", banned: banned.has(pid) })
    }
    for (const pid of banned) {
      if (!map.has(pid)) map.set(pid, { pid, name: "anon", banned: true })
    }
    return Array.from(map.values())
  }, [room.names, room.room, session.participantId, session.username])

  if (room.bannedSelf) {
    return (
      <div className="center-shell">
        <div className="card join-card" style={CENTER}>
          <Ban size={34} color="var(--accent)" />
          <h2 style={MT}>Removed from room</h2>
          <p className="hint" style={MB}>
            The room owner has removed you from this room. Your access has ended.
          </p>
          <button className="btn btn-primary btn-block" onClick={onLeave}>
            Back to home
          </button>
        </div>
      </div>
    )
  }

  if (room.deleted) {
    return (
      <div className="center-shell">
        <div className="card join-card" style={CENTER}>
          <Flame size={34} color="var(--accent)" />
          <h2 style={MT}>Room deleted</h2>
          <p className="hint" style={MB}>
            All encrypted messages and media for this room have been removed from the server.
          </p>
          <button className="btn btn-primary btn-block" onClick={onLeave}>
            Back to home
          </button>
        </div>
      </div>
    )
  }

  const veiled = privacy && hidden

  return (
    <div className={`chat ${prefs.compact ? "compact" : ""} fs-${prefs.fontScale}`}>
      <div className="topbar">
        {selecting ? (
          <div className="select-bar" style={GROW}>
            <IconButton icon={<X size={18} />} label="Cancel selection" onClick={cancelSelect} />
            <span className="count">{selected.size} selected</span>
            <button
              className="btn btn-danger"
              disabled={selected.size === 0}
              onClick={pruneSelected}
            >
              <Trash2 size={15} /> Prune
            </button>
          </div>
        ) : (
          <>
            <div className="room-id">
              <button type="button" className="t brand-home" onClick={onLeave} title="Back to home">
                <Flame size={16} color="var(--accent)" />
                <span>{topic || "Vanish room"}</span>
              </button>
              <span className="s">
                <span className={`dot ${room.connState}`} />
                {labelFor(room.connState)}
                <MemberDots count={room.participantCount} onClick={() => setPanel("members")} />
                {room.room && <ChatTimerChip ttlMs={room.room.defaultTtlMs} />}
                <RoomTimer destroyAt={room.room?.destroyAt ?? null} />
              </span>
            </div>
            <div className="topbar-actions">
              <IconButton
                icon={<Share2 size={19} />}
                label="Invite"
                onClick={() => setPanel("invite")}
              />
              <IconButton
                icon={<ShieldCheck size={19} />}
                label="Verify encryption"
                onClick={() => setPanel("safety")}
              />
              <IconButton
                icon={<Search size={18} />}
                label="Search messages"
                onClick={toggleSearch}
                active={searchOpen}
              />
              <IconButton
                icon={<MoreVertical size={19} />}
                label="Room actions"
                onClick={() => setPanel("actions")}
              />
              <IconButton icon={<DoorOpen size={18} />} label="Leave room" onClick={onLeave} />
            </div>
          </>
        )}
      </div>

      {room.pinned && !selecting && (
        <div className="pin-banner">
          <button type="button" className="pin-banner-body" onClick={openPinned}>
            <Pin size={14} aria-hidden="true" />
            <span className="pin-label">Pinned</span>
            <span className="pin-text">
              {room.pinned.username ? <b>{room.pinned.username}: </b> : null}
              {room.pinned.preview}
            </span>
          </button>
          {isOwner && (
            <IconButton
              icon={<PinOff size={15} />}
              label="Unpin message"
              onClick={() => {
                void room.setPinned(null).then((ok) => ok && toast("Message unpinned"))
              }}
            />
          )}
        </div>
      )}

      {nearCap && !selecting && (
        <div className="cap-banner" role="status">
          <span>
            This chat keeps the latest {MAX_MESSAGES_PER_ROOM.toLocaleString()} messages. Older ones
            are removed as new ones arrive{room.room && isNeverExpireTtl(room.room.defaultTtlMs) ? ", even with the timer off" : ""}.
          </span>
          <IconButton
            icon={<X size={15} />}
            label="Dismiss"
            onClick={() => setCapWarningDismissed(true)}
          />
        </div>
      )}

      {searchOpen && !selecting && (
        <div className="search-bar" style={SEARCH_BAR}>
          <Search size={15} style={SEARCH_ICON} />
          <input
            className="input"
            style={SEARCH_INPUT}
            placeholder="Search this conversation (stays on this device)…"
            value={query}
            autoFocus
            onChange={(e) => {
              setQuery(e.target.value)
              setMatchIdx(-1)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                gotoMatch(e.shiftKey ? -1 : 1)
              } else if (e.key === "Escape") {
                toggleSearch()
              }
            }}
            aria-label="Search messages"
          />
          {query.trim().length >= 2 && (
            <span style={SEARCH_COUNT}>
              {matchIdx >= 0 ? matchIdx + 1 : 0}/{matches.length}
            </span>
          )}
          <IconButton
            icon={<ChevronUp size={16} />}
            label="Previous match"
            onClick={() => gotoMatch(-1)}
          />
          <IconButton
            icon={<ChevronDown size={16} />}
            label="Next match"
            onClick={() => gotoMatch(1)}
          />
          <IconButton icon={<X size={16} />} label="Close search" onClick={toggleSearch} />
        </div>
      )}

      {showNotifyBanner && (
        <div className="save-banner" role="status">
          <BellRing size={16} />
          <span>
            {support === "needs-install"
              ? "To get notifications on iPhone or iPad, add Vanish to your Home Screen and open it from there."
              : "Get notified when new messages arrive, even when Vanish is closed."}
          </span>
          <div className="save-banner-actions">
            {support === "supported" && (
              <button className="btn btn-primary" onClick={() => void turnOnNotifications()}>
                Turn on
              </button>
            )}
            <button className="btn btn-ghost" onClick={dismissNotifyBanner}>
              {support === "supported" ? "Not now" : "Got it"}
            </button>
          </div>
        </div>
      )}

      {savePrompt && !selecting && (
        <div className="save-banner">
          <BookmarkPlus size={16} />
          <span>Remember this room on this device so you can rejoin after a refresh?</span>
          <div className="save-banner-actions">
            <button className="btn btn-primary" onClick={saveRoom}>
              Save
            </button>
            <button className="btn btn-ghost" onClick={() => setSavePrompt(false)}>
              Not now
            </button>
          </div>
        </div>
      )}

      <div className={`chat-body ${veiled ? "veiled" : ""}`}>
        <div className="messages" ref={scrollRef} onScroll={onScroll}>
          {room.messages.length === 0 && (
            <div className="center-spinner" style={EMPTY}>
              <Flame size={26} color="var(--accent)" />
              <h2>Your room is ready</h2>
              <p className="hint" style={EMPTYTEXT}>
                Invite someone to start talking. Messages expire on your chosen schedule.
              </p>
              <button className="btn btn-primary" onClick={() => setPanel("invite")}>
                <Share2 size={17} /> Invite someone
              </button>
              <button className="btn" onClick={() => setPanel("invite-qr")}>
                <QrCode size={17} /> Show invite QR
              </button>
            </div>
          )}
          {room.messages.map((m, i) => {
            const prev = room.messages[i - 1]
            // Times show only the hour, so mark where each day starts.
            const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt)
            const showWho =
              newDay ||
              !prev ||
              prev.participantId !== m.participantId ||
              prev.kind === "system"
            const seen = (room.readByMessage[m.id]?.length ?? 0) > 0
            const seenByNames =
              m.id === lastMineId
                ? (room.readByMessage[m.id] ?? [])
                    .filter((pid) => pid !== session.participantId)
                    .map((pid) => room.names[pid] || "someone")
                : undefined
            return (
              <Fragment key={m.id}>
                {newDay && (
                  <div className="day-divider" role="separator">
                    <span>{formatDay(m.createdAt)}</span>
                  </div>
                )}
                {m.id === dividerId && (
                  <div className="new-divider" role="separator" aria-label="New messages">
                    <span>New messages</span>
                  </div>
                )}
                <MessageItem
                  session={session}
                  msg={m}
                  showWho={showWho}
                  selecting={selecting}
                  selected={selected.has(m.id)}
                  seen={seen}
                  seenByNames={seenByNames}
                  replyCount={replyInfo.counts.get(m.id) ?? 0}
                  firstReplyId={replyInfo.firstReply.get(m.id)}
                  onToggleSelect={toggleSelect}
                  onReact={room.toggleReaction}
                  onReply={startReply}
                  onCopy={copyMessage}
                  onEdit={editMessage}
                  onDelete={deleteMessage}
                  onReport={reportMessage}
                  onOpenMedia={setViewer}
                  onOpenOnce={setReadOnce}
                  onRetry={room.retrySend}
                  onJumpTo={jumpToMessage}
                  names={mentionList}
                  onOpenLink={setLinkToOpen}
                  onPin={isOwner ? pinMessage : undefined}
                />
              </Fragment>
            )
          })}
        </div>

        {veiled && (
          <div className="privacy-veil" aria-hidden="true">
            <EyeOff size={30} />
            <span>Conversation hidden</span>
          </div>
        )}

        {showJump && (
          <button className="jump-pill" onClick={jumpToBottom}>
            <ArrowDown size={15} />{" "}
            {newWhileUp > 0
              ? `${newWhileUp} new message${newWhileUp === 1 ? "" : "s"}`
              : "Jump to latest"}
          </button>
        )}
      </div>

      <div className="typing">
        {typingText && (
          <span className="typing-live">
            <span className="typing-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {typingText}
          </span>
        )}
      </div>

      {room.error && (
        <p className="inline-error room-error" role="alert">
          {room.error}
        </p>
      )}
      <Composer
        uploads={room.uploads}
        onCancelUpload={room.cancelUpload}
        defaultTtlMs={room.room?.defaultTtlMs ?? 86_400_000}
        onChangeTimer={changeTimer}
        keepableCount={keepableIds.length}
        timerLocked={!!room.room?.timerLocked && !isOwner}
        defaultBurn={room.room?.burnAfterRead ?? false}
        roomId={session.invite.roomId}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        onSend={sendText}
        onSendMedia={sendMedia}
        onTyping={room.notifyTyping}
        editing={editing ? { id: editing.id, text: editing.text ?? "" } : null}
        onSaveEdit={saveEdit}
        onCancelEdit={() => setEditing(null)}
        onEditLast={editLast}
        mentionNames={mentionSuggestions}
      />

      {readOnce && (
        <ReadOnceViewer session={session} message={readOnce} onClose={() => setReadOnce(null)} />
      )}

      {panel === "invite" && (
        <InvitePanel session={session} prefs={prefs} onClose={() => setPanel(null)} />
      )}
      {panel === "invite-qr" && (
        <InvitePanel session={session} prefs={prefs} initialQr onClose={() => setPanel(null)} />
      )}
      {panel === "safety" && (
        <SafetyPanel session={session} prefs={prefs} onClose={() => setPanel(null)} />
      )}
      {panel === "security" && <SecurityTransparency onClose={() => setPanel(null)} />}
      {panel === "members" && (
        <Sheet title="Who’s here" icon={<Users size={18} />} onClose={() => setPanel(null)}>
          <div className="stack">
            <div className="members-count">
              <span className="big">{room.participantCount}</span>
              <span>
                {room.participantCount === 1
                  ? "person here right now — just you"
                  : "people here right now"}
              </span>
            </div>
            {topic && (
              <p className="hint">
                <Tag size={13} /> Topic: <strong>{topic}</strong>
              </p>
            )}
            <div className="member-list">
              {participants.map((p) => (
                <div key={p.pid} className="member-row" style={MEMBER_ROW}>
                  <span style={p.banned ? MEMBER_BANNED : undefined}>
                    {p.name}
                    {p.pid === session.participantId ? " (you)" : ""}
                    {p.banned ? " — banned" : ""}
                  </span>
                  {isOwner && p.pid !== session.participantId && (
                    <button
                      className={`btn ${p.banned ? "" : "btn-danger"}`}
                      onClick={() => (p.banned ? room.unbanMember(p.pid) : askBan(p.pid, p.name))}
                    >
                      {p.banned ? (
                        "Unban"
                      ) : (
                        <>
                          <Ban size={14} /> Ban
                        </>
                      )}
                    </button>
                  )}
                </div>
              ))}
            </div>
            <p className="hint">
              Presence counts anyone active in roughly the last 45 seconds. Vanish is anonymous, so
              the server can’t verify identities — treat this as an approximate count, and use the
              safety number (the shield icon) to confirm exactly who you’re talking to.
              {isOwner ? " As the room owner, you can ban anyone who has spoken here." : ""}
            </p>
          </div>
        </Sheet>
      )}
      {panel === "settings" && (
        <Sheet title="Room settings" onClose={() => setPanel(null)}>
          <div className="stack">
            <button className="btn" onClick={prefs.toggleTheme}>
              {prefs.theme === "dark" ? <Sun size={18} /> : <Moon size={18} />} Switch to{" "}
              {prefs.theme === "dark" ? "light" : "dark"} mode
            </button>
            <button className="btn" onClick={prefs.cycleFontScale}>
              <Type size={18} /> Text size: {prefs.fontScale.toUpperCase()}
            </button>
            <button className="btn" aria-pressed={prefs.compact} onClick={prefs.toggleCompact}>
              {prefs.compact ? <Maximize2 size={18} /> : <Minimize2 size={18} />} Compact mode:{" "}
              {prefs.compact ? "on" : "off"}
            </button>
            <button className="btn" aria-pressed={privacy} onClick={() => setPrivacy((v) => !v)}>
              {privacy ? <Eye size={18} /> : <EyeOff size={18} />} Privacy blur:{" "}
              {privacy ? "on" : "off"}
            </button>
            <button className="btn" aria-pressed={notifOn} onClick={toggleNotifications}>
              {notifOn ? <Bell size={18} /> : <BellOff size={18} />}{" "}
              {notifOn ? "Turn notifications off" : "Enable notifications"}
            </button>
            {notifOn && (
              <button className="btn" disabled={testing} onClick={() => void testNotification()}>
                <BellRing size={18} /> {testing ? "Sending a test\u2026" : "Send a test notification"}
              </button>
            )}
            {support === "needs-install" && <p className="hint">{INSTALL_MESSAGE}</p>}
            {support === "supported" && !notifOn && permission === "denied" && (
              <p className="hint">{BLOCKED_MESSAGE}</p>
            )}
            <button className="btn" onClick={() => setPanel("invite-qr")}>
              <QrCode size={18} /> Show invite QR
            </button>
          </div>
        </Sheet>
      )}
      {panel === "actions" && (
        <Sheet
          title="Room actions"
          icon={<MoreVertical size={18} />}
          onClose={() => setPanel(null)}
        >
          <div className="stack">
            <button className="btn btn-block" onClick={() => setPanel("settings")}>
              Appearance & notifications
            </button>
            <button className="btn btn-block" onClick={changeNickname}>
              <Pencil size={16} /> Change your nickname
            </button>
            <button className="btn btn-block" onClick={() => setPanel("security")}>
              <ShieldCheck size={16} /> Security transparency
            </button>
            {isOwner && (
              <button className="btn btn-block" onClick={editTopic}>
                <Tag size={16} /> {topic ? "Change room topic" : "Set room topic"}
              </button>
            )}
            <button
              className="btn btn-block"
              onClick={() => {
                room.toggleDecoy()
                toast(
                  room.decoyEnabled
                    ? "Decoy messages off"
                    : "Decoy messages on — sending fake encrypted messages to hide when you’re really talking",
                )
              }}
            >
              <Ghost size={16} /> Decoy messages: {room.decoyEnabled ? "on" : "off"}
            </button>
            <p className="hint" style={DECOY_HINT}>
              Sends harmless fake messages in the background so an outside observer can’t tell when
              you’re actually chatting. Recipients silently ignore them — only the timing pattern of
              your traffic is masked.
            </p>
            <button
              className="btn btn-block"
              onClick={cycleAlerts}
              title="Sounds and pop-up alerts on this device. Tap to change."
            >
              {alertMode === "none" ? (
                <VolumeX size={16} />
              ) : alertMode === "mentions" ? (
                <AtSign size={16} />
              ) : (
                <Volume2 size={16} />
              )}{" "}
              Alerts (this device): {ALERT_LABEL[alertMode]}
            </button>
            {isOwner && (
              <button
                className="btn btn-block"
                aria-pressed={!!room.room?.timerLocked}
                onClick={() => {
                  const next = !room.room?.timerLocked
                  void room
                    .setTimerLocked(next)
                    .then(
                      (ok) =>
                        ok &&
                        toast(
                          next
                            ? "Only you can change the disappearing timer now"
                            : "Anyone in the room can change the timer again",
                        ),
                    )
                }}
              >
                <Timer size={16} /> Timer changes:{" "}
                {room.room?.timerLocked ? "only you" : "anyone in the room"}
              </button>
            )}
            <button className="btn btn-block" onClick={exportTranscript}>
              <Download size={16} /> Export transcript (this device)
            </button>
            <button
              className="btn btn-block"
              onClick={() => {
                setSelecting(true)
                setPanel(null)
              }}
            >
              <CheckSquare size={16} /> Select messages to prune
            </button>
            {isOwner && (
              <button
                className="btn btn-block"
                onClick={() => {
                  setPanel(null)
                  setDialog({ kind: "clear-all" })
                }}
              >
                <Trash2 size={16} /> Clear all messages
              </button>
            )}
            <button className="btn btn-danger btn-block" onClick={panic}>
              <Zap size={16} /> Panic — wipe view & leave
            </button>
            {isOwner && (
              <>
                {confirmDelete ? (
                  <button className="btn btn-danger btn-block" onClick={doDelete}>
                    <Trash2 size={16} /> Confirm — delete room & all data
                  </button>
                ) : (
                  <button
                    className="btn btn-danger btn-block"
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 size={16} /> Delete room & encrypted data
                  </button>
                )}
                <p className="hint">
                  Deleting removes every encrypted message and media object from the server for all
                  participants. This cannot be undone.
                </p>
              </>
            )}
          </div>
        </Sheet>
      )}

      {dialog?.kind === "delete" && (
        <ConfirmSheet
          title="Delete this message?"
          icon={<Trash2 size={18} />}
          confirmLabel="Delete for everyone"
          danger
          onConfirm={() => {
            setDialog(null)
            void room.deleteMessage(dialog.msg.id)
          }}
          onClose={() => setDialog(null)}
        >
          <p className="confirm-quote">{previewOf(dialog.msg, 140)}</p>
          <p className="hint">
            It will be removed for everyone in the room, and they’ll see that a message was
            deleted.
          </p>
        </ConfirmSheet>
      )}
      {dialog?.kind === "report" && (
        <Sheet title="Report this message" icon={<Flag size={18} />} onClose={() => setDialog(null)}>
          <div className="stack">
            <p className="confirm-quote">{previewOf(dialog.msg, 140)}</p>
            <p className="hint">
              Choose a reason. The report includes only the reason and anonymous ids. The message
              itself stays encrypted and isn’t shared.
            </p>
            {REPORT_REASONS.map(([category, label]) => (
              <button
                key={category}
                type="button"
                className="btn btn-block"
                onClick={() => submitReport(dialog.msg, category)}
              >
                {label}
              </button>
            ))}
            <button type="button" className="btn btn-ghost btn-block" onClick={() => setDialog(null)}>
              Cancel
            </button>
          </div>
        </Sheet>
      )}
      {dialog?.kind === "clear-all" && (
        <ConfirmSheet
          title="Clear all messages?"
          icon={<Trash2 size={18} />}
          confirmLabel="Clear for everyone"
          danger
          onConfirm={clearAll}
          onClose={() => setDialog(null)}
        >
          <p className="hint">
            Every message in this chat, including attachments, is removed for everyone. The room
            itself stays open. This can’t be undone.
          </p>
        </ConfirmSheet>
      )}
      {dialog?.kind === "ban" && (
        <ConfirmSheet
          title={`Ban ${dialog.name}?`}
          icon={<Ban size={18} />}
          confirmLabel="Ban from this room"
          danger
          onConfirm={() => closeBanDialog(true)}
          onClose={() => closeBanDialog(false)}
        >
          <p className="hint">
            They’re removed from the room right away. You can unban them later from the member
            list.
          </p>
        </ConfirmSheet>
      )}
      {dialog?.kind === "nickname" && (
        <PromptSheet
          title="Change your nickname"
          icon={<Pencil size={18} />}
          label="Display name"
          hint="This changes your name in this room only."
          initialValue={session.username}
          maxLength={32}
          onSubmit={saveNickname}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "topic" && (
        <PromptSheet
          title="Room topic"
          icon={<Tag size={18} />}
          label="Topic"
          hint="Encrypted like messages, so everyone with the invite can read it. Leave it empty to remove the topic."
          initialValue={topic}
          maxLength={200}
          allowEmpty
          confirmLabel="Save topic"
          onSubmit={saveTopic}
          onClose={() => setDialog(null)}
        />
      )}

      {linkToOpen && (
        <Sheet
          title="Open this link?"
          icon={<ExternalLink size={18} />}
          onClose={() => setLinkToOpen(null)}
        >
          <div className="stack">
            <code className="link-preview-url">{linkToOpen}</code>
            <p className="hint">
              This opens a site outside Vanish in a new tab. Like any link, that site will see your
              IP address. Vanish never loads links on its own, so nobody else is exposed.
            </p>
            <a
              className="btn btn-primary btn-block"
              href={linkToOpen}
              target="_blank"
              rel="noopener noreferrer nofollow"
              referrerPolicy="no-referrer"
              onClick={() => setLinkToOpen(null)}
            >
              <ExternalLink size={16} /> Open link
            </a>
            <button className="btn btn-block" onClick={() => void copyLink(linkToOpen)}>
              <Copy size={16} /> Copy link
            </button>
            <button className="btn btn-ghost btn-block" onClick={() => setLinkToOpen(null)}>
              Cancel
            </button>
          </div>
        </Sheet>
      )}

      {viewer && <MediaViewer session={session} item={viewer} onClose={() => setViewer(null)} />}
    </div>
  )
}

function MemberDots({ count, onClick }: { count: number; onClick?: () => void }) {
  const shown = Math.min(count, 4)
  return (
    <button
      type="button"
      className="members members-btn"
      title={`${count} here — tap for details`}
      onClick={onClick}
    >
      <span className="member-dots" aria-hidden="true">
        {Array.from({ length: shown }).map((_, i) => (
          <i key={i} />
        ))}
      </span>
      <Users size={11} /> {count}
    </button>
  )
}

// Ticks once a second to show how long until the whole room self-destructs.
// The chat-wide disappearing timer, always visible in the header so nobody has
// to open the composer to know whether messages here are kept.
function ChatTimerChip({ ttlMs }: { ttlMs: number }) {
  const never = isNeverExpireTtl(ttlMs)
  const label = never ? "Kept" : formatTtlShort(ttlMs)
  const title = never
    ? "Disappearing messages are off: messages stay until deleted"
    : `Messages disappear ${formatTtlShort(ttlMs)} after they're sent`
  return (
    <span className={`chat-timer-chip${never ? " kept" : ""}`} title={title} aria-label={title}>
      {never ? <InfinityIcon size={11} /> : <Timer size={11} />} {label}
    </span>
  )
}

function RoomTimer({ destroyAt }: { destroyAt: number | null }) {
  const left = useCountdown(destroyAt)
  if (!left) return null
  return (
    <span className="room-timer" title="This room self-destructs automatically">
      <Flame size={11} /> {left}
    </span>
  )
}

function playChime() {
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new Ctx()
    const o = ctx.createOscillator()
    const g = ctx.createGain()
    o.connect(g)
    g.connect(ctx.destination)
    o.type = "sine"
    o.frequency.value = 660
    g.gain.setValueAtTime(0.0001, ctx.currentTime)
    g.gain.exponentialRampToValueAtTime(0.14, ctx.currentTime + 0.01)
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25)
    o.start()
    o.stop(ctx.currentTime + 0.26)
    setTimeout(() => void ctx.close(), 400)
  } catch {
    /* audio not available */
  }
}

function labelFor(state: string): string {
  switch (state) {
    case "live":
      return "Live"
    case "polling":
      return "Connected"
    case "connecting":
      return "Connecting…"
    default:
      return "Offline"
  }
}

const CENTER = { textAlign: "center" as const }
const MT = { marginTop: "12px" }
const MB = { marginBottom: "16px" }
const GROW = { flex: 1, border: "none", padding: 0, background: "transparent" }
const EMPTY = { flex: "none" as const, padding: "40px 20px" }
const EMPTYTEXT = { maxWidth: "320px", textAlign: "center" as const }
const DECOY_HINT = { marginTop: "-4px" }
const MEMBER_ROW = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "10px",
  padding: "8px 0",
}
const MEMBER_BANNED = { opacity: 0.6, textDecoration: "line-through" as const }
const SEARCH_BAR = {
  display: "flex",
  alignItems: "center",
  gap: "6px",
  padding: "6px 10px",
  borderBottom: "1px solid var(--border, rgba(255,255,255,0.08))",
} as const
const SEARCH_ICON = { flex: "none", opacity: 0.7 } as const
const SEARCH_INPUT = { flex: 1, minWidth: 0, padding: "6px 10px" } as const
const SEARCH_COUNT = {
  fontSize: "12px",
  color: "var(--text-faint)",
  minWidth: "34px",
  textAlign: "center",
} as const
