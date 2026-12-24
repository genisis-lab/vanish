// Tracks which room (if any) is on screen and answers the service worker when a
// push arrives: the worker shows nothing (or, on WebKit, a silent notification
// it removes at once) only while a window answers that it is showing that very
// room, visible and in use. A window that can't answer counts as away.
//
// Also relays the service worker's requests to the app: open a room after a
// notification tap, and re-register rooms after the push service replaced this
// device's subscription.

import { appActive } from "./notify"

let currentRoom: string | null = null
let wired = false
let openRoomHandler: ((roomId: string) => void) | null = null
let pushRenewedHandler: (() => void) | null = null

/** What the service worker is told when it asks which room is on screen. */
export function snapshot(): { room: string | null; visible: boolean; focused: boolean } {
  const visible = typeof document === "undefined" || document.visibilityState === "visible"
  return { room: currentRoom, visible, focused: appActive() }
}

function ensureWired(): void {
  if (wired) return
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return
  wired = true
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as { type?: string; room?: unknown } | undefined
    if (!data) return
    if (data.type === "VANISH_WHICH_ROOM") {
      event.ports?.[0]?.postMessage(snapshot())
    } else if (data.type === "VANISH_OPEN_ROOM" && typeof data.room === "string") {
      openRoomHandler?.(data.room)
    } else if (data.type === "VANISH_PUSH_RENEWED") {
      pushRenewedHandler?.()
    }
  })
}

// Called by the app's router: pass the room id while a room is on screen, or
// null when it isn't (home screen, join screen, locked vault).
export function setActiveRoom(roomId: string | null): void {
  currentRoom = roomId
  ensureWired()
}

/** Where a tapped notification should take the app. */
export function onOpenRoomRequest(handler: ((roomId: string) => void) | null): void {
  openRoomHandler = handler
  ensureWired()
}

/** The push service gave this device a new endpoint; rooms must learn it. */
export function onPushRenewed(handler: (() => void) | null): void {
  pushRenewedHandler = handler
  ensureWired()
}
