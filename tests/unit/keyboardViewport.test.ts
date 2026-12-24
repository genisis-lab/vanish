// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import {
  createKeyboardViewport,
  describeState,
  GUESS_KEYBOARD_SHARE,
  isAppleTouch,
  isTextEntry,
  SETTLE_MS,
  takeKeyboardDebugParam,
  VIEWPORT_EVENT,
} from "../../src/lib/keyboardViewport"

// Sizes in CSS px from the Dec 2026 screen recording (iPhone, Safari tab with
// the bottom toolbar): the page area is about 680 px tall, and about 418 px of
// it stays visible above the keyboard.
const FULL = 680
const KEYBOARD_UP = 418
/** What the first-ever focus uses before any keyboard size is known. */
const GUESS = Math.round(FULL * (1 - GUESS_KEYBOARD_SHARE))

type Listener = (e: Event) => void

class FakeTarget {
  private listeners = new Map<string, Set<Listener>>()
  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(fn)
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn)
  }
  dispatchEvent(e: Event) {
    for (const fn of [...(this.listeners.get(e.type) ?? [])]) fn.call(this, e)
    return true
  }
  fire(type: string) {
    this.dispatchEvent(new Event(type))
  }
}

function memoryStorage(map = new Map<string, string>()) {
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

type PhoneOptions = {
  apple?: boolean
  touch?: boolean
  storage?: ReturnType<typeof memoryStorage>
  debug?: boolean
}

function phone({ apple = true, touch = true, storage = memoryStorage(), debug = false }: PhoneOptions = {}) {
  let time = 0
  let nextFrame = 0
  const frames = new Map<number, () => void>()
  const style = new Map<string, string>()
  let mounted = true
  const body = { tagName: "BODY" }
  const vv = Object.assign(new FakeTarget(), { height: FULL, width: 393, offsetTop: 0, scale: 1 })
  const doc = Object.assign(new FakeTarget(), {
    documentElement: {
      clientHeight: FULL,
      offsetHeight: FULL,
      style: {
        setProperty: (k: string, v: string) => void style.set(k, v),
        removeProperty: (k: string) => void style.delete(k),
      },
    },
    activeElement: body as unknown,
    querySelector: (sel: string) => (sel === ".app > .chat" && mounted ? {} : null),
    body: debug ? document.body : null,
    createElement: (tag: string) => document.createElement(tag),
  })
  const scrolls: Array<[number, number]> = []
  let viewportEvents = 0
  const win = Object.assign(new FakeTarget(), {
    innerWidth: 393,
    innerHeight: FULL,
    scrollX: 0,
    scrollY: 0,
    visualViewport: vv,
    scrollTo(x: number, y: number) {
      scrolls.push([x, y])
      win.scrollX = x
      win.scrollY = y
    },
    matchMedia: (q: string) => ({ matches: q.includes("pointer: coarse") ? touch : false }),
    navigator: { userAgent: "test", platform: "test", maxTouchPoints: 5 },
    screen: { orientation: { angle: 0 } },
    setInterval: () => 0,
    clearInterval: () => {},
  })
  win.addEventListener(VIEWPORT_EVENT, () => viewportEvents++)

  const kv = createKeyboardViewport({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    now: () => time,
    raf: (cb) => {
      const id = ++nextFrame
      frames.set(id, cb)
      return id
    },
    caf: (id) => void frames.delete(id),
    storage,
    appleTouch: apple,
    debug,
  })

  const editor = { tagName: "DIV", isContentEditable: true }
  const select = { tagName: "SELECT" }

  return {
    kv,
    vv,
    win,
    storage,
    scrolls,
    editor,
    select,
    /** What the chat shell's height comes out as. */
    shell: () => style.get("--app-vh") ?? "100%",
    viewportEvents: () => viewportEvents,
    pendingFrames: () => frames.size,
    focus(el: object) {
      doc.activeElement = el
      doc.fire("focusin")
    },
    blur() {
      doc.activeElement = body
      doc.fire("focusout")
    },
    /** Safari's visual viewport height, with or without a resize event. */
    viewport(height: number, { event = true } = {}) {
      vv.height = height
      if (event) vv.fire("resize")
    },
    wait(ms: number) {
      const end = time + ms
      while (time < end) {
        time += 16
        const queued = [...frames.values()]
        frames.clear()
        for (const cb of queued) cb()
      }
    },
    unmount() {
      mounted = false
    },
    /** The browser itself makes the page shorter (newer iOS, native shell). */
    shrinkPage(layout: number) {
      doc.documentElement.clientHeight = layout
      win.innerHeight = layout
      vv.height = layout
      win.fire("resize")
      vv.fire("resize")
    },
    rotate(angle: number, layout: number) {
      win.screen.orientation.angle = angle
      win.innerWidth = angle ? 852 : 393
      win.innerHeight = layout
      doc.documentElement.clientHeight = layout
      vv.height = layout
      win.fire("orientationchange")
    },
  }
}

describe("keyboard viewport (screen recording, Dec 2026)", () => {
  it("keeps the composer above the keyboard when Safari reports the full height again after it opens", () => {
    const p = phone()
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)

    // At 0:07 the reading went back to the full height with the keyboard up.
    p.viewport(FULL)
    p.wait(100)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)
    p.wait(SETTLE_MS)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)
  })

  it("returns to full height as soon as the keyboard closes, though Safari still reports it", () => {
    const p = phone()
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)

    // Done: the reading stays at the keyboard-up height and no event follows.
    p.blur()
    p.wait(50)
    expect(p.shell()).toBe("100%")
    p.wait(3000)
    expect(p.shell()).toBe("100%")
  })

  it("doesn't move the layout when the timer menu opens after the keyboard closed", () => {
    const p = phone()
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    p.blur()
    p.wait(300)
    const events = p.viewportEvents()

    p.focus(p.select)
    p.wait(100)
    expect(p.shell()).toBe("100%")
    expect(p.viewportEvents()).toBe(events)
  })

  it("uses last time's keyboard size when Safari never reports it while typing", () => {
    const p = phone()
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    p.blur()
    p.viewport(FULL)
    p.wait(300)

    // At 0:02 the reading stayed at the full height for the whole time typing.
    p.focus(p.editor)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`) // already on focus, before any frame
    p.wait(1500)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)
  })

  it("learns the keyboard size from the reading Safari leaves behind after Done", () => {
    const p = phone()
    // Typing with the reading stuck at the full height: only a guess to go on.
    p.focus(p.editor)
    p.wait(500)
    expect(p.shell()).toBe(`${GUESS}px`)

    // After Done the keyboard-up height shows up, too late to use, but learned.
    p.blur()
    p.viewport(KEYBOARD_UP)
    p.wait(100)
    expect(p.shell()).toBe("100%")
    p.viewport(FULL)
    p.wait(100)

    p.focus(p.editor)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)
  })

  it("guesses a typical keyboard the first time, in portrait only", () => {
    const p = phone()
    p.focus(p.editor)
    expect(p.shell()).toBe(`${GUESS}px`)
    expect(GUESS).toBeLessThan(KEYBOARD_UP) // a small gap, never hidden
    p.blur()
    p.wait(50)

    p.rotate(90, 340)
    p.wait(50)
    p.focus(p.editor)
    p.wait(200)
    expect(p.shell()).toBe("100%")
  })

  it("lets the page fit itself when the browser shrinks it for the keyboard", () => {
    const p = phone()
    p.focus(p.editor)
    p.viewport(380) // remembered from an emoji keyboard
    p.wait(50)
    p.blur()
    p.wait(50)

    p.focus(p.editor)
    expect(p.shell()).toBe("380px")
    p.shrinkPage(KEYBOARD_UP)
    p.wait(50)
    expect(p.shell()).toBe("100%")
  })

  it("remembers the keyboard size across page loads", () => {
    const storage = memoryStorage()
    const first = phone({ storage })
    first.focus(first.editor)
    first.viewport(KEYBOARD_UP)
    first.wait(50)
    first.kv.stop()

    const next = phone({ storage })
    next.focus(next.editor)
    expect(next.shell()).toBe(`${KEYBOARD_UP}px`)
  })

  it("keeps portrait and landscape keyboard sizes apart", () => {
    const p = phone()
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    p.blur()
    p.wait(50)

    p.rotate(90, 340)
    p.wait(50)
    p.focus(p.editor)
    expect(p.shell()).toBe("100%") // nothing known for landscape yet
    p.viewport(150)
    p.wait(50)
    expect(p.shell()).toBe("150px")
  })

  it("follows the keyboard when it changes size while typing", () => {
    const p = phone()
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    p.viewport(380) // emoji keyboard is taller
    p.wait(50)
    expect(p.shell()).toBe("380px")
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)
  })

  it("picks up a change Safari makes without firing an event", () => {
    const p = phone()
    p.focus(p.editor)
    p.wait(50)
    expect(p.shell()).toBe(`${GUESS}px`)
    p.viewport(KEYBOARD_UP, { event: false })
    p.wait(50)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)
    p.wait(SETTLE_MS)
    expect(p.pendingFrames()).toBe(0) // stops re-reading once things settle
  })

  it("announces height changes so the message list can stay at the bottom", () => {
    const p = phone()
    const before = p.viewportEvents()
    p.focus(p.editor)
    expect(p.viewportEvents()).toBe(before + 1) // first-time guess
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    expect(p.viewportEvents()).toBe(before + 2)
    p.viewport(FULL) // stale, ignored: no change, no event
    p.wait(50)
    expect(p.viewportEvents()).toBe(before + 2)
    p.blur()
    p.wait(50)
    expect(p.viewportEvents()).toBe(before + 3)
  })

  it("trusts the numbers off Apple devices, where the keyboard can hide while the field keeps focus", () => {
    const p = phone({ apple: false })
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    expect(p.shell()).toBe(`${KEYBOARD_UP}px`)
    p.viewport(FULL) // Android back button
    p.wait(50)
    expect(p.shell()).toBe("100%")
  })

  it("doesn't shrink the chat without an on-screen keyboard", () => {
    const storage = memoryStorage()
    const iphone = phone({ storage })
    iphone.focus(iphone.editor)
    iphone.viewport(KEYBOARD_UP)
    iphone.wait(50)
    iphone.kv.stop()

    // iPad with a trackpad: same remembered size, but no prediction.
    const ipad = phone({ storage, touch: false })
    ipad.focus(ipad.editor)
    ipad.wait(500)
    expect(ipad.shell()).toBe("100%")

    const desktop = phone({ apple: false, touch: false })
    desktop.focus(desktop.editor)
    desktop.wait(500)
    expect(desktop.shell()).toBe("100%")
  })

  it("doesn't mistake pinch zoom for a keyboard", () => {
    const p = phone()
    p.focus(p.editor)
    p.wait(50)
    p.blur()
    p.vv.scale = 2
    p.viewport(FULL / 2)
    p.wait(100)
    p.vv.scale = 1
    p.viewport(FULL)
    p.wait(100)
    expect(p.kv.state().learned).toBeNull()
    p.focus(p.editor)
    expect(p.shell()).toBe(`${GUESS}px`)
  })

  it("holds the window at the top while the chat is open, and only then", () => {
    const p = phone()
    p.win.scrollY = 120
    p.win.fire("scroll")
    expect(p.scrolls).toEqual([[0, 0]])

    p.unmount()
    p.win.scrollY = 50
    p.win.fire("scroll")
    p.wait(50)
    expect(p.scrolls).toEqual([[0, 0]])
  })

  it("leaves other screens alone", () => {
    const p = phone()
    p.unmount()
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(100)
    expect(p.shell()).toBe("100%")
  })

  it("shows a readout of the numbers when asked to", () => {
    const p = phone({ debug: true })
    p.focus(p.editor)
    p.viewport(KEYBOARD_UP)
    p.wait(50)
    const box = document.body.querySelector("pre.kbdebug")
    expect(box?.textContent).toContain(`vv ${KEYBOARD_UP}`)
    expect(box?.textContent).toContain(`shell ${KEYBOARD_UP}px`)
    p.kv.stop()
    expect(document.body.querySelector("pre.kbdebug")).toBeNull()
  })
})

describe("keyboard viewport helpers", () => {
  it("counts only fields that bring up the keyboard", () => {
    expect(isTextEntry({ tagName: "DIV", isContentEditable: true })).toBe(true)
    expect(isTextEntry({ tagName: "TEXTAREA" })).toBe(true)
    expect(isTextEntry({ tagName: "INPUT", type: "text" })).toBe(true)
    expect(isTextEntry({ tagName: "INPUT", type: "search" })).toBe(true)
    expect(isTextEntry({ tagName: "INPUT", type: "" })).toBe(true)
    expect(isTextEntry({ tagName: "INPUT", type: "checkbox" })).toBe(false)
    expect(isTextEntry({ tagName: "INPUT", type: "date" })).toBe(false)
    expect(isTextEntry({ tagName: "INPUT", type: "text", readOnly: true })).toBe(false)
    expect(isTextEntry({ tagName: "TEXTAREA", disabled: true })).toBe(false)
    expect(isTextEntry({ tagName: "SELECT" })).toBe(false)
    expect(isTextEntry({ tagName: "BUTTON" })).toBe(false)
    expect(isTextEntry(null)).toBe(false)
  })

  it("recognises iPhone and iPad, including iPadOS that says it's a Mac", () => {
    const nav = (userAgent: string, platform: string, maxTouchPoints: number) => ({
      userAgent,
      platform,
      maxTouchPoints,
    })
    expect(isAppleTouch(nav("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)", "iPhone", 5))).toBe(true)
    expect(isAppleTouch(nav("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)", "iPad", 5))).toBe(true)
    expect(isAppleTouch(nav("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 5))).toBe(true)
    expect(isAppleTouch(nav("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 0))).toBe(false)
    expect(isAppleTouch(nav("Mozilla/5.0 (Linux; Android 16)", "Linux armv8l", 5))).toBe(false)
  })

  it("turns the readout on and off from the address and tidies the address", () => {
    const storage = memoryStorage()
    let href = "https://chat.example.com/?kbdebug=1&open=abc#k"
    const win = {
      location: {
        get href() {
          return href
        },
      },
      history: {
        state: null,
        replaceState: (_s: unknown, _t: string, url: string) => {
          href = `https://chat.example.com${url}`
        },
      },
    } as unknown as Window

    expect(takeKeyboardDebugParam(win, storage)).toBe(true)
    expect(href).toBe("https://chat.example.com/?open=abc#k")
    expect(takeKeyboardDebugParam(win, storage)).toBe(true) // remembered

    href = "https://chat.example.com/?kbdebug=0"
    expect(takeKeyboardDebugParam(win, storage)).toBe(false)
    expect(href).toBe("https://chat.example.com/")
  })

  it("describes the numbers without any message content", () => {
    const lines = describeState(
      {
        focused: true,
        sessionHeight: KEYBOARD_UP,
        applied: `${KEYBOARD_UP}px`,
        layoutHeight: FULL,
        viewportHeight: FULL,
        viewportTop: 0,
        scale: 1,
        learned: KEYBOARD_UP,
        key: "portrait:browser",
      },
      0,
      FULL,
    )
    expect(lines.join("\n")).toBe(
      [
        "focus text  portrait:browser",
        `layout ${FULL}  inner ${FULL}  scrollY 0`,
        `vv ${FULL}  top 0  scale 1.00`,
        `shell ${KEYBOARD_UP}px  session ${KEYBOARD_UP}  learned ${KEYBOARD_UP}`,
      ].join("\n"),
    )
  })
})
