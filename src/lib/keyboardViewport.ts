// Keeps the chat screen inside the part of the screen that the on-screen
// keyboard leaves visible (iPhone Safari, the home-screen app, Android).
//
// Layout: the chat shell (.app > .chat) sits in a position:fixed body that
// spans the layout viewport. iOS does not shrink the layout viewport for the
// keyboard, only the visual viewport, so while a text field is focused the
// shell gets an explicit height (--app-vh, capped at 100% in CSS) and the
// window is kept from scrolling so the header stays put.
//
// Why this doesn't just copy visualViewport.height (the code it replaced did):
// since iOS 26, Safari reports it a step behind around the keyboard. A screen
// recording from Dec 2026 showed the reading stuck at the keyboard-up height
// after Done (the composer floated mid-screen over an empty gap, and the timer
// menu opened in the wrong place when the layout jumped back), and back at the
// full height once the keyboard had finished opening (the composer sat behind
// the keyboard). So:
//
// 1. Focus decides whether a keyboard can be up. With no text field focused,
//    the shell fills the screen whatever the visual viewport says.
// 2. While a text field is focused, only a keyboard-sized reading (at least
//    MIN_KEYBOARD_PX shorter than the layout) moves the shell. On iPhone and
//    iPad a full-height reading after that is stale and is ignored.
// 3. Readings are re-taken every frame for a while after each event, because
//    Safari can change them without firing an event.
// 4. On iPhone and iPad the keyboard size is remembered per orientation and
//    display mode (if Safari never reports it while typing, the stale
//    keyboard-up reading it leaves behind after Done is used). It is applied
//    the moment a text field is focused, so the composer is already above the
//    keyboard before Safari decides whether it must scroll to reveal it. With
//    nothing remembered yet (the first time, in portrait), a typical keyboard
//    share of the screen is used: a small gap beats a hidden composer.
// 5. If the browser shrinks the page itself for the keyboard (newer iOS, the
//    native app shell), the shell just fills the page.
//
// Add ?kbdebug=1 to the address to show a live readout of these numbers (and
// ?kbdebug=0 to hide it again), for screen recordings of keyboard problems.

/** A reading at least this much shorter than the layout counts as a keyboard. */
export const MIN_KEYBOARD_PX = 120
/** Keep re-reading every frame for this long after the last event. */
export const SETTLE_MS = 1200
/** How long after a text field loses focus its stale keyboard height is learned. */
export const AFTER_BLUR_LEARN_MS = 1000
/** Fired on window whenever the shell height changes (for scroll pinning). */
export const VIEWPORT_EVENT = "vanish:viewport"
/**
 * First-time guess at how much of the page a portrait keyboard covers on an
 * iPhone (Safari's bars included). Measured about 0.39 in the Dec 2026
 * recording; erring high leaves a small gap instead of hiding the composer.
 */
export const GUESS_KEYBOARD_SHARE = 0.44

const STORE_KEY = "vanish.keyboard.v1"
const DEBUG_KEY = "vanish.kbdebug"
const CHAT_SELECTOR = ".app > .chat"
const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"])

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">

export type KeyboardViewportEnv = {
  win: Window
  doc: Document
  now?: () => number
  raf?: (cb: () => void) => number
  caf?: (id: number) => void
  storage?: StorageLike | null
  /** iPhone/iPad WebKit, where viewport readings lag the keyboard. Detected when omitted. */
  appleTouch?: boolean
  debug?: boolean
}

export type KeyboardViewportState = {
  focused: boolean
  /** Visible height used for the shell while typing, or null for full height. */
  sessionHeight: number | null
  applied: string | null
  layoutHeight: number
  viewportHeight: number | null
  viewportTop: number | null
  scale: number | null
  learned: number | null
  key: string
}

export type KeyboardViewport = {
  measure: () => void
  refresh: () => void
  state: () => KeyboardViewportState
  stop: () => void
}

/** Text fields that bring up the on-screen keyboard (not selects or pickers). */
export function isTextEntry(el: unknown): boolean {
  if (!el || typeof el !== "object") return false
  const node = el as {
    isContentEditable?: boolean
    tagName?: string
    type?: string
    readOnly?: boolean
    disabled?: boolean
  }
  if (node.isContentEditable) return true
  const tag = (node.tagName ?? "").toUpperCase()
  if (tag !== "TEXTAREA" && tag !== "INPUT") return false
  if (node.readOnly || node.disabled) return false
  if (tag === "TEXTAREA") return true
  return TEXT_INPUT_TYPES.has((node.type ?? "").toLowerCase())
}

/** iPhone/iPad (including iPadOS that reports itself as a Mac), any browser. */
export function isAppleTouch(
  nav: Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints"> | undefined,
): boolean {
  if (!nav) return false
  if (/iPhone|iPad|iPod/.test(nav.userAgent ?? "")) return true
  return nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1
}

function safeStorage(win: Window): StorageLike | null {
  try {
    return win.localStorage ?? null
  } catch {
    return null
  }
}

/**
 * Reads ?kbdebug=1 / ?kbdebug=0 once, remembers the choice on this device, and
 * removes the parameter from the address. Returns whether the readout is on.
 */
export function takeKeyboardDebugParam(
  win: Window,
  storage: StorageLike | null = safeStorage(win),
): boolean {
  try {
    const url = new URL(win.location.href)
    const value = url.searchParams.get("kbdebug")
    if (value !== null) {
      if (value === "0") storage?.removeItem(DEBUG_KEY)
      else storage?.setItem(DEBUG_KEY, "1")
      url.searchParams.delete("kbdebug")
      win.history.replaceState(win.history.state, "", url.pathname + url.search + url.hash)
    }
  } catch {
    /* ignore: a bad URL or blocked storage just leaves the readout off */
  }
  try {
    return storage?.getItem(DEBUG_KEY) === "1"
  } catch {
    return false
  }
}

export function createKeyboardViewport(env: KeyboardViewportEnv): KeyboardViewport {
  const { win, doc } = env
  const now = env.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()))
  const raf = env.raf ?? ((cb: () => void) => win.requestAnimationFrame(() => cb()))
  const caf = env.caf ?? ((id: number) => win.cancelAnimationFrame(id))
  const storage = env.storage === undefined ? safeStorage(win) : env.storage
  const appleTouch = env.appleTouch ?? isAppleTouch(win.navigator)

  let wasFocused = false
  let sessionHeight: number | null = null
  let sessionKey = ""
  let sessionLayout = 0
  let sawKeyboard = false
  let applied: string | null = null
  let blurredAt = Number.NEGATIVE_INFINITY
  let learnAfterBlur = false
  let blurMin: number | null = null
  let pollUntil = 0
  let frame = 0
  let stopped = false
  const learned = loadLearned()
  const readout = env.debug ? createReadout(win, doc, now) : null

  function loadLearned(): Record<string, number> {
    try {
      const raw = storage?.getItem(STORE_KEY)
      const parsed: unknown = raw ? JSON.parse(raw) : null
      if (!parsed || typeof parsed !== "object") return {}
      const out: Record<string, number> = {}
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = Math.round(v)
      }
      return out
    } catch {
      return {}
    }
  }

  function remember(key: string, height: number) {
    if (learned[key] === height) return
    learned[key] = height
    try {
      storage?.setItem(STORE_KEY, JSON.stringify(learned))
    } catch {
      /* ignore: private mode or full storage only loses the head start */
    }
  }

  function recall(key: string, layout: number): number | null {
    const height = learned[key]
    if (typeof height === "number") return isKeyboardSized(height, layout) ? height : null
    if (!key.startsWith("portrait")) return null
    const guess = Math.round(layout * (1 - GUESS_KEYBOARD_SHARE))
    return isKeyboardSized(guess, layout) ? guess : null
  }

  function chatMounted(): boolean {
    return !!doc.querySelector(CHAT_SELECTOR)
  }

  function layoutHeight(): number {
    return Math.round(doc.documentElement.clientHeight || win.innerHeight || 0)
  }

  function isKeyboardSized(height: number, layout: number): boolean {
    return height >= layout * 0.25 && height <= layout - MIN_KEYBOARD_PX
  }

  function touchOnly(): boolean {
    return !!win.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches
  }

  function orientationKey(): string {
    const angle =
      win.screen?.orientation?.angle ?? (win as unknown as { orientation?: number }).orientation
    const landscape =
      typeof angle === "number" && Number.isFinite(angle)
        ? Math.abs(angle) % 180 === 90
        : win.innerWidth > win.innerHeight
    const standalone =
      !!win.matchMedia?.("(display-mode: standalone)")?.matches ||
      (win.navigator as unknown as { standalone?: boolean } | undefined)?.standalone === true
    return `${landscape ? "landscape" : "portrait"}:${standalone ? "app" : "browser"}`
  }

  function lockWindowScroll() {
    // iOS scrolls the window to reveal the caret even though the body can't
    // scroll, which moves the whole fixed chat up. All scrolling in the chat
    // happens inside .messages, so the window always goes straight back to 0.
    if (!chatMounted()) return
    if (win.scrollX !== 0 || win.scrollY !== 0) win.scrollTo(0, 0)
  }

  function apply(height: number | null) {
    const value = height === null ? null : `${height}px`
    if (value === applied) return
    applied = value
    const style = doc.documentElement.style
    if (value === null) style.removeProperty("--app-vh")
    else style.setProperty("--app-vh", value)
    try {
      win.dispatchEvent(new Event(VIEWPORT_EVENT))
    } catch {
      /* ignore: environments without Event */
    }
  }

  function measure() {
    if (stopped) return
    const vv = win.visualViewport
    const layout = layoutHeight()
    const height = vv ? Math.round(vv.height) : null
    const scale = vv?.scale ?? 1
    const key = orientationKey()
    const mounted = chatMounted()
    const focused = mounted && isTextEntry(doc.activeElement)
    const keyboardSized = height !== null && scale <= 1.01 && isKeyboardSized(height, layout)

    if (focused) {
      if (!wasFocused || key !== sessionKey) {
        sessionHeight = null
        sessionKey = key
        sessionLayout = layout
        sawKeyboard = false
      }
      sessionLayout = Math.max(sessionLayout, layout)
      if (keyboardSized) {
        sessionHeight = height
        sawKeyboard = true
        if (appleTouch) remember(key, height)
      } else if (!appleTouch || layout <= sessionLayout - MIN_KEYBOARD_PX) {
        // Elsewhere the numbers can be trusted, and the keyboard can be hidden
        // while the field keeps focus (Android's back button). And when the
        // page itself got shorter, the browser already made room.
        sessionHeight = null
      } else if (sessionHeight === null && touchOnly()) {
        // No keyboard-sized reading yet, and Safari may never send one: start
        // from last time's size. Once the keyboard size is known, a full-height
        // reading is the stale one, so the height just stays.
        sessionHeight = recall(key, layout)
      }
      apply(sessionHeight)
    } else {
      if (wasFocused) {
        blurredAt = now()
        learnAfterBlur = appleTouch && !sawKeyboard
        blurMin = null
      }
      sessionHeight = null
      // Safari never reported the keyboard while typing, but right after Done
      // it tends to keep reporting the keyboard-up height. Learn from that.
      if (learnAfterBlur && keyboardSized && mounted && now() - blurredAt <= AFTER_BLUR_LEARN_MS) {
        blurMin = blurMin === null ? height : Math.min(blurMin, height)
        remember(key, blurMin)
      }
      apply(null)
    }
    wasFocused = focused
    readout?.render(snapshot())
  }

  function snapshot(): KeyboardViewportState {
    const vv = win.visualViewport
    const key = orientationKey()
    return {
      focused: wasFocused,
      sessionHeight,
      applied,
      layoutHeight: layoutHeight(),
      viewportHeight: vv ? Math.round(vv.height) : null,
      viewportTop: vv ? Math.round(vv.offsetTop) : null,
      scale: vv ? (vv.scale ?? 1) : null,
      learned: learned[key] ?? null,
      key,
    }
  }

  function tick() {
    frame = 0
    if (stopped) return
    lockWindowScroll()
    measure()
    if (now() < pollUntil) frame = raf(tick)
  }

  function kick(reason: string) {
    if (stopped) return
    readout?.log(reason, snapshot())
    pollUntil = Math.max(pollUntil, now() + SETTLE_MS)
    if (!frame) frame = raf(tick)
  }

  const vv = win.visualViewport
  const onViewportResize = () => {
    lockWindowScroll()
    kick("vv.resize")
  }
  const onViewportScroll = () => {
    lockWindowScroll()
    kick("vv.scroll")
  }
  const onWindowResize = () => kick("resize")
  const onOrientation = () => kick("orientation")
  const onWindowScroll = () => {
    lockWindowScroll()
    kick("scroll")
  }
  const onFocusIn = () => {
    lockWindowScroll()
    // Size the shell now, before Safari works out how far to scroll for the
    // keyboard, and have the browser lay it out straight away.
    measure()
    void doc.documentElement.offsetHeight
    kick("focusin")
  }
  const onFocusOut = () => kick("focusout")
  const onShow = () => kick("show")

  vv?.addEventListener("resize", onViewportResize)
  vv?.addEventListener("scroll", onViewportScroll)
  win.addEventListener("resize", onWindowResize)
  win.addEventListener("orientationchange", onOrientation)
  win.addEventListener("scroll", onWindowScroll, { passive: true })
  win.addEventListener("pageshow", onShow)
  doc.addEventListener("focusin", onFocusIn)
  doc.addEventListener("focusout", onFocusOut)
  doc.addEventListener("visibilitychange", onShow)
  // The readout also shows the live numbers between events.
  const readoutTimer = readout ? win.setInterval(() => readout.render(snapshot()), 250) : 0
  measure()

  return {
    measure,
    refresh: () => kick("refresh"),
    state: snapshot,
    stop() {
      stopped = true
      if (frame) caf(frame)
      frame = 0
      if (readoutTimer) win.clearInterval(readoutTimer)
      vv?.removeEventListener("resize", onViewportResize)
      vv?.removeEventListener("scroll", onViewportScroll)
      win.removeEventListener("resize", onWindowResize)
      win.removeEventListener("orientationchange", onOrientation)
      win.removeEventListener("scroll", onWindowScroll)
      win.removeEventListener("pageshow", onShow)
      doc.removeEventListener("focusin", onFocusIn)
      doc.removeEventListener("focusout", onFocusOut)
      doc.removeEventListener("visibilitychange", onShow)
      readout?.remove()
    },
  }
}

// ---------- on-screen readout (?kbdebug=1) ----------

/** The readout's summary lines (no message content, only sizes). */
export function describeState(
  s: KeyboardViewportState,
  scrollY: number,
  innerHeight: number,
): string[] {
  const n = (v: number | null) => (v === null ? "-" : String(v))
  return [
    `focus ${s.focused ? "text" : "none"}  ${s.key}`,
    `layout ${s.layoutHeight}  inner ${Math.round(innerHeight)}  scrollY ${Math.round(scrollY)}`,
    `vv ${n(s.viewportHeight)}  top ${n(s.viewportTop)}  scale ${s.scale === null ? "-" : s.scale.toFixed(2)}`,
    `shell ${s.applied ?? "100%"}  session ${n(s.sessionHeight)}  learned ${n(s.learned)}`,
  ]
}

function createReadout(win: Window, doc: Document, now: () => number) {
  const start = now()
  const lines: string[] = []
  let box: HTMLElement | null = null

  function ensureBox(): HTMLElement | null {
    if (box?.isConnected) return box
    if (!doc.body) return null
    box = doc.createElement("pre")
    box.setAttribute("aria-hidden", "true")
    box.className = "kbdebug"
    box.style.cssText =
      "position:fixed;top:calc(env(safe-area-inset-top) + 96px);right:4px;z-index:2147483647;" +
      "margin:0;padding:4px 6px;max-width:72vw;pointer-events:none;white-space:pre-wrap;" +
      "font:10px/1.3 ui-monospace,Menlo,monospace;color:#fff;background:rgba(0,0,0,.72);" +
      "border-radius:6px"
    doc.body.appendChild(box)
    return box
  }

  function render(s: KeyboardViewportState) {
    const el = ensureBox()
    if (!el) return
    el.textContent = [
      `kbdebug ${Math.round(now() - start)}ms`,
      ...describeState(s, win.scrollY, win.innerHeight),
      ...lines,
    ].join("\n")
  }

  return {
    log(reason: string, s: KeyboardViewportState) {
      lines.push(
        `${Math.round(now() - start)}ms ${reason} vv ${s.viewportHeight ?? "-"}@${s.viewportTop ?? "-"}` +
          ` layout ${s.layoutHeight} shell ${s.applied ?? "100%"}`,
      )
      while (lines.length > 6) lines.shift()
      render(s)
    },
    render,
    remove() {
      box?.remove()
      box = null
    },
  }
}

// ---------- app-wide instance ----------

let instance: KeyboardViewport | null = null

/** Starts the app-wide controller once (from main.tsx). */
export function startKeyboardViewport(win: Window, doc: Document): KeyboardViewport {
  instance ??= createKeyboardViewport({ win, doc, debug: takeKeyboardDebugParam(win) })
  return instance
}

/** Re-measures soon, e.g. when the chat screen mounts or unmounts. */
export function refreshKeyboardViewport() {
  instance?.refresh()
}
