import { useCallback, useEffect, useRef, useState } from "react"
import { parseInviteFromUrl, parseInviteKey, type ParsedInvite } from "@shared/invite"
import { ToastProvider } from "./components/ui"
import { Home } from "./components/Home"
import { InviteJoin } from "./components/InviteJoin"
import { ChatRoom } from "./components/ChatRoom"
import { VaultLock } from "./components/VaultLock"
import { usePrefs } from "./lib/usePrefs"
import { buildSession, type RoomSession } from "./lib/session"
import { vault } from "./lib/vault"
import { onOpenRoomRequest, onPushRenewed, setActiveRoom } from "./lib/activeRoom"
import { notificationsEnabled } from "./lib/notify"
import { dropPushSubscription, syncSavedRooms } from "./lib/push"
import { isValidRoomId } from "@shared/constants"

// A notification tap that had to start the app names its room in ?open=.
function takeOpenParam(): string | null {
  const url = new URL(window.location.href)
  const room = url.searchParams.get("open")
  if (room === null) return null
  url.searchParams.delete("open")
  window.history.replaceState({}, "", url.pathname + url.search + url.hash)
  return isValidRoomId(room) ? room : null
}

type Route =
  | { name: "home" }
  | { name: "join"; invite: ParsedInvite }
  | { name: "chat"; session: RoomSession }

export default function App() {
  const prefs = usePrefs()
  const [route, setRoute] = useState<Route>({ name: "home" })
  const [locked, setLocked] = useState(() => vault.isLocked())
  // Room a tapped notification asked for, opened once the vault is unlocked.
  const [pendingRoom, setPendingRoom] = useState<string | null>(() => takeOpenParam())
  const routeRef = useRef(route)
  routeRef.current = route

  // Remove the invite secret from the address bar (both fragment and any legacy
  // query param) so it can't leak via history, Referer headers, or screen shares.
  const scrubInviteFromUrl = useCallback(() => {
    const url = new URL(window.location.href)
    let changed = false
    if (url.searchParams.has("invite")) {
      url.searchParams.delete("invite")
      changed = true
    }
    if (url.hash) {
      url.hash = ""
      changed = true
    }
    if (changed) window.history.replaceState({}, "", url.pathname + url.search)
  }, [])

  // On first load, honor an invite link, then immediately scrub the secret.
  useEffect(() => {
    const invite = parseInviteFromUrl(window.location.href)
    if (invite) {
      setRoute({ name: "join", invite })
      scrubInviteFromUrl()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Tell the service worker which room (if any) is on screen. The current push
  // policy suppresses system notifications whenever any Vanish window is visible
  // in the foreground, and still alerts when the app is hidden or closed.
  useEffect(() => {
    setActiveRoom(route.name === "chat" ? route.session.invite.roomId : null)
  }, [route])

  const goHome = useCallback(() => {
    scrubInviteFromUrl()
    setRoute({ name: "home" })
  }, [scrubInviteFromUrl])

  const enterChat = useCallback((session: RoomSession) => {
    setRoute({ name: "chat", session })
  }, [])

  const goJoinByKey = useCallback((rawKey: string): boolean => {
    const trimmed = rawKey.trim()
    // Accept either a raw invite key (anonchat:v1:…) or a full invite link
    // (https://…/#invite=…) pasted into the join box.
    const invite = parseInviteKey(trimmed) ?? parseInviteFromUrl(trimmed)
    if (invite) setRoute({ name: "join", invite })
    return !!invite
  }, [])

  // Resume a remembered room directly into chat.
  const resume = useCallback(
    async (roomId: string) => {
      const r = vault.get(roomId)
      if (!r) return
      const current = routeRef.current
      if (current.name === "chat" && current.session.invite.roomId === roomId) return
      const invite = parseInviteKey(r.inviteKey)
      if (!invite) return
      const session = await buildSession(invite, r.username, r.participantId, r.participantProof, {
        ownerSecret: r.ownerSecret,
        signing: r.signing,
      })
      vault.save({
        ...r,
        participantProof: session.participantProof,
        ownerSecret: session.ownerSecret,
        signing: session.signingExport,
        lastUsed: Date.now(),
      })
      enterChat(session)
    },
    [enterChat],
  )

  // Open the room a tapped notification was about, once the vault allows it.
  useEffect(() => {
    if (!pendingRoom || locked) return
    setPendingRoom(null)
    void resume(pendingRoom)
  }, [pendingRoom, locked, resume])

  useEffect(() => {
    onOpenRoomRequest((roomId) => setPendingRoom(roomId))
    return () => onOpenRoomRequest(null)
  }, [])

  // Make sure every saved room knows this device's push endpoint: rooms only
  // learn about a device when told, and the browser can replace the endpoint.
  // Runs once the vault is open, and again whenever the endpoint changes.
  useEffect(() => {
    if (locked) return
    const sync = () => {
      if (notificationsEnabled()) void syncSavedRooms(vault.list())
    }
    sync()
    onPushRenewed(sync)
    return () => onPushRenewed(null)
  }, [locked])

  // A duress unlock wipes the saved rooms; drop the push subscription too, so
  // the wiped rooms can't keep lighting the device up with notifications.
  useEffect(() => vault.onWipe(() => void dropPushSubscription()), [])

  let screen = null
  if (locked) {
    screen = <VaultLock onDone={() => setLocked(false)} />
  } else if (route.name === "home") {
    screen = <Home prefs={prefs} onCreated={enterChat} onJoinKey={goJoinByKey} onResume={resume} />
  } else if (route.name === "join") {
    screen = (
      <InviteJoin invite={route.invite} prefs={prefs} onJoined={enterChat} onCancel={goHome} />
    )
  } else {
    screen = <ChatRoom session={route.session} prefs={prefs} onLeave={goHome} />
  }

  return (
    <ToastProvider>
      <div className="app">{screen}</div>
    </ToastProvider>
  )
}
