// Vanish service worker — offline app shell + Web Push receiver.
//
// SECURITY: never caches API responses, media, or anything containing secrets.
// Only static, non-sensitive build assets and the navigation shell are cached.
// Push payloads never contain message content (the server is zero-knowledge),
// so the notification shown here is a generic "new message" ping.
// The build replaces __VANISH_BUILD__ with a hash of the release (see
// vite.config.ts), so sw.js changes on every deploy. That is what makes the
// browser install the new worker and the app show its "update available" bar;
// with identical bytes, open tabs and installed apps never heard about a deploy.
const BUILD = "__VANISH_BUILD__"
const CACHE = "vanish-shell-" + BUILD
const SHELL = [
  "/",
  "/manifest.webmanifest",
  "/icon.svg?v=2",
  "/icon-192.png?v=2",
  "/icon-512.png?v=2",
  "/icon-maskable-192.png?v=2",
  "/icon-maskable-512.png?v=2",
  "/apple-touch-icon.png?v=2",
  "/badge-96.png",
]

// Raster images: Android can't draw SVG notification icons, and its status-bar
// badge must be a white shape on transparency.
const ICON = "/icon-192.png"
const BADGE = "/badge-96.png"
const ROOM_ID = /^[A-Za-z0-9_-]{10,64}$/
// How many message ids one room's notification remembers (see onPush).
const MAX_IDS = 50
// A push shown only to keep the subscription alive, then removed at once.
const QUIET_TAG = "vanish-quiet"
// How long to wait for an open window to say what it shows.
const ASK_TIMEOUT_MS = 500

// WebKit (Safari, and every browser on iPhone and iPad) removes a push
// subscription after three pushes that show no notification, even while the
// app is open, and the device then never hears from Vanish again. Other
// browsers allow a push to show nothing while a window of the site is visible.
const EVERY_PUSH_MUST_NOTIFY = everyPushMustNotify(
  (self.navigator && self.navigator.userAgent) || "",
)

function everyPushMustNotify(ua) {
  return /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua)
}

self.addEventListener("install", (event) => {
  // Note: we intentionally do NOT call skipWaiting() here. A freshly installed
  // worker waits until the page tells it to activate (see the message handler),
  // so the app can prompt the user to refresh instead of swapping assets out
  // from under an open conversation.
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .catch(() => {}),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

// The page posts SKIP_WAITING when the user accepts an update, letting the
// waiting worker take over immediately (a controllerchange then reloads the
// page).
self.addEventListener("message", (event) => {
  const data = event.data || {}
  if (data.type === "SKIP_WAITING") self.skipWaiting()
})

// Background Web Push: show a content-free notification. The payload carries
// no message text (the server can't read it), only the room and message id;
// tapping opens the app, which decrypts and renders the conversation.
//
// Policy:
//   - The server already skips devices that have the room on screen, so a push
//     that arrives here is normally for someone who isn't looking.
//   - Every push shows a notification, with one exception: when a window that
//     answers right now says it is showing that same room, visible and in use.
//     Then other browsers show nothing, and WebKit (which must show something)
//     shows a silent one and removes it at once.
//   - Pushes for other rooms, or while Vanish sits on its home screen, still
//     notify: nothing on screen would tell you about them otherwise.
//   - One notification per room. When the running app already showed this
//     message with its decrypted text, it is shown again unchanged instead of
//     alerting a second time.
self.addEventListener("push", (event) => {
  event.waitUntil(onPush(readPush(event)))
})

function readPush(event) {
  try {
    const data = event.data ? event.data.json() : {}
    return data && typeof data === "object" ? data : {}
  } catch {
    return {}
  }
}

async function onPush(data) {
  const room = typeof data.room === "string" && ROOM_ID.test(data.room) ? data.room : null
  if (data.t === "test") {
    return show("Vanish", {
      body: "Test notification: notifications are working on this device.",
      tag: "vanish-test",
      renotify: true,
      data: { room, ids: [] },
    })
  }
  const tag = room ? "vanish-" + room : "vanish-message"
  const id = typeof data.id === "string" && data.id.length <= 128 ? data.id : null
  const shown = await shownWith(tag)
  const ids = shown.flatMap(idsOf)

  if (id && ids.includes(id)) {
    const prev = shown.find((n) => idsOf(n).includes(id))
    return show(prev.title, { body: prev.body, tag, renotify: false, data: prev.data })
  }

  if (room && (await roomOnScreen(room))) {
    if (!EVERY_PUSH_MUST_NOTIFY) return
    await show("Vanish", { body: "New encrypted message", tag: QUIET_TAG, silent: true })
    for (const n of await shownWith(QUIET_TAG)) n.close()
    return
  }

  const next = id ? ids.concat(id).slice(-MAX_IDS) : ids
  return show("Vanish", {
    body: next.length > 1 ? next.length + " new encrypted messages" : "New encrypted message",
    tag,
    renotify: true,
    data: { room, ids: next },
  })
}

function show(title, options) {
  return self.registration.showNotification(title, { icon: ICON, badge: BADGE, ...options })
}

async function shownWith(tag) {
  try {
    return await self.registration.getNotifications({ tag })
  } catch {
    return []
  }
}

function idsOf(notification) {
  const ids = notification && notification.data && notification.data.ids
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []
}

// True only if an open window answers that it is showing this room, visible
// and focused. A window that can't answer (frozen in the background, or a
// suspended iPhone app that still looks "visible") counts as not looking.
async function roomOnScreen(room) {
  let clients = []
  try {
    clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  } catch {
    return false
  }
  const candidates = clients.filter((c) => c.visibilityState !== "hidden")
  if (candidates.length === 0) return false
  const answers = await Promise.all(candidates.map(askClient))
  return answers.some((a) => a && a.room === room && a.visible === true && a.focused === true)
}

function askClient(client) {
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    try {
      const channel = new MessageChannel()
      channel.port1.onmessage = (event) => finish(event.data || null)
      client.postMessage({ type: "VANISH_WHICH_ROOM" }, [channel.port2])
    } catch {
      finish(null)
    }
    // Don't let an unresponsive window (e.g. mid-reload) stall the push.
    setTimeout(() => finish(null), ASK_TIMEOUT_MS)
  })
}

// Bring Vanish forward when a notification is tapped, on the room it was for.
// An open window is focused and asked to open the room; otherwise a new one
// starts there (the app looks the room up among the ones saved on the device).
self.addEventListener("notificationclick", (event) => {
  const data = event.notification.data || {}
  const room = typeof data.room === "string" && ROOM_ID.test(data.room) ? data.room : null
  event.notification.close()
  event.waitUntil(openApp(room))
})

async function openApp(room) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  const client =
    clients.find((c) => c.focused) ||
    clients.find((c) => c.visibilityState === "visible") ||
    clients[0]
  if (client) {
    const focused = "focus" in client ? client.focus().catch(() => client) : Promise.resolve(client)
    if (room) client.postMessage({ type: "VANISH_OPEN_ROOM", room })
    return focused
  }
  if (self.clients.openWindow) {
    return self.clients.openWindow(room ? "/?open=" + encodeURIComponent(room) : "/")
  }
  return undefined
}

// The push service replaced this device's subscription (Firefox does this; the
// old endpoint stops working). Subscribe again with the same key, and let any
// open window tell its rooms the new endpoint; otherwise the app does that the
// next time it starts.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const old = event.oldSubscription
      const key = old && old.options ? old.options.applicationServerKey : null
      if (!key) return
      try {
        await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        })
      } catch {
        return
      }
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
      for (const c of clients) c.postMessage({ type: "VANISH_PUSH_RENEWED" })
    })(),
  )
})

self.addEventListener("fetch", (event) => {
  const req = event.request
  if (req.method !== "GET") return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  // Never touch API or upload traffic.
  if (url.pathname.startsWith("/api/")) return

  // Navigations: network-first, fall back to the cached shell when offline.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(() => caches.match("/").then((r) => r || caches.match("/index.html"))),
    )
    return
  }

  // Static assets: stale-while-revalidate.
  if (/\.(?:js|css|svg|png|ico|woff2?|webmanifest)$/.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const cached = await cache.match(req)
        const network = fetch(req)
          .then((res) => {
            if (res && res.ok) cache.put(req, res.clone())
            return res
          })
          .catch(() => cached)
        return cached || network
      }),
    )
  }
})
