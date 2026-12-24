import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import App from "./App"
import { setupNativeShell } from "./lib/native"
import { startKeyboardViewport } from "./lib/keyboardViewport"
import { createUpdateReload } from "./lib/serviceWorkerUpdate"
import "./styles/index.css"
import "./styles/chat-refresh.css"
import "./styles/enhancements.css"

// Register the service worker for PWA/offline shell (best-effort), and surface a
// gentle refresh prompt when a newer build has been deployed.
const updateReload = createUpdateReload(() => window.location.reload())
if ("serviceWorker" in navigator && import.meta.env.PROD && import.meta.env.VITE_DISABLE_SW !== "1") {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      // updateViaCache:"none" makes the browser bypass its HTTP cache when
      // checking sw.js, so update() reliably notices a freshly deployed build.
      .register("/sw.js", { updateViaCache: "none" })
      .then((reg) => {
        if (reg.waiting) promptUpdate(reg)
        reg.addEventListener("updatefound", () => {
          const sw = reg.installing
          if (!sw) return
          sw.addEventListener("statechange", () => {
            // A new worker finished installing while an old one still controls
            // the page => there is an update waiting to take over.
            if (sw.state === "installed" && navigator.serviceWorker.controller) {
              promptUpdate(reg)
            }
          })
        })

        // Proactively poll for a new build so the refresh prompt appears
        // promptly, instead of only after a full tab reload or PWA relaunch.
        // We check shortly after load, on a steady interval, and whenever the
        // app regains focus/visibility (e.g. switching back to the PWA).
        const checkForUpdate = () => {
          reg.update().catch(() => {})
        }
        checkForUpdate()
        setInterval(checkForUpdate, 60_000)
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") checkForUpdate()
        })
        window.addEventListener("focus", checkForUpdate)
      })
      .catch(() => {})

    navigator.serviceWorker.addEventListener("controllerchange", updateReload.controllerChanged)
  })
}

function promptUpdate(reg: ServiceWorkerRegistration) {
  if (document.getElementById("vanish-update-bar")) return
  const bar = document.createElement("div")
  bar.id = "vanish-update-bar"
  bar.setAttribute("role", "status")
  bar.style.cssText =
    "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(16px + env(safe-area-inset-bottom));z-index:9999;display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:12px;background:#1c1c28;color:#fff;box-shadow:0 8px 30px rgba(0,0,0,.35);font:500 14px system-ui,sans-serif;max-width:calc(100vw - 32px)"
  const label = document.createElement("span")
  label.textContent = "A new version of Vanish is available."
  const btn = document.createElement("button")
  btn.textContent = "Refresh"
  btn.style.cssText =
    "border:none;border-radius:8px;padding:6px 12px;background:#7c83fd;color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer"
  btn.onclick = () => {
    if (!reg.waiting) return
    updateReload.request()
    reg.waiting?.postMessage({ type: "SKIP_WAITING" })
    btn.disabled = true
    btn.textContent = "Refreshing\u2026"
  }
  const dismiss = document.createElement("button")
  dismiss.textContent = "Later"
  dismiss.setAttribute("aria-label", "Dismiss update notice")
  dismiss.style.cssText =
    "border:none;background:transparent;color:#aaa;font:500 13px system-ui,sans-serif;cursor:pointer"
  dismiss.onclick = () => bar.remove()
  bar.append(label, btn, dismiss)
  document.body.appendChild(bar)
}

function isStandaloneDisplay() {
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  )
}

// ---------- desktop PWA install polish ----------
//
// Chromium desktop/Android fire `beforeinstallprompt` when the app is
// installable. We capture it, suppress the default mini-infobar, and show our
// own tidy "Install" bar so installing Vanish on desktop is a first-class,
// on-brand action. Built in vanilla DOM (like the update bar) so it never
// touches the React tree. Does nothing on iOS Safari (no event) or when the
// app is already running standalone.
function setupInstallPrompt() {
  if (isStandaloneDisplay()) return

  let deferred: (Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> }) | null =
    null
  const DISMISS_KEY = "vanish.install.dismissed.v1"

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault()
    deferred = e as never
    try {
      if (sessionStorage.getItem(DISMISS_KEY) === "1") return
    } catch {
      /* ignore */
    }
    showInstallBar()
  })

  window.addEventListener("appinstalled", () => {
    document.getElementById("vanish-install-bar")?.remove()
    deferred = null
  })

  function showInstallBar() {
    if (document.getElementById("vanish-install-bar")) return
    const bar = document.createElement("div")
    bar.id = "vanish-install-bar"
    bar.setAttribute("role", "dialog")
    bar.setAttribute("aria-label", "Install Vanish")
    bar.style.cssText =
      "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(16px + env(safe-area-inset-bottom));z-index:9998;display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:12px;background:#15151f;color:#fff;box-shadow:0 8px 30px rgba(0,0,0,.4);font:500 14px system-ui,sans-serif;max-width:calc(100vw - 32px)"
    const label = document.createElement("span")
    label.textContent = "Install Vanish for a faster, standalone window."
    const btn = document.createElement("button")
    btn.textContent = "Install"
    btn.style.cssText =
      "border:none;border-radius:8px;padding:6px 14px;background:#7c83fd;color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer"
    btn.onclick = async () => {
      if (!deferred) return
      btn.disabled = true
      try {
        await deferred.prompt()
        await deferred.userChoice
      } catch {
        /* ignore */
      }
      deferred = null
      bar.remove()
    }
    const dismiss = document.createElement("button")
    dismiss.textContent = "Not now"
    dismiss.setAttribute("aria-label", "Dismiss install prompt")
    dismiss.style.cssText =
      "border:none;background:transparent;color:#aaa;font:500 13px system-ui,sans-serif;cursor:pointer"
    dismiss.onclick = () => {
      try {
        sessionStorage.setItem(DISMISS_KEY, "1")
      } catch {
        /* ignore */
      }
      bar.remove()
    }
    bar.append(label, btn, dismiss)
    document.body.appendChild(bar)
  }
}
setupInstallPrompt()

// Initialize the native shell (no-op on web). Removes the iOS keyboard
// accessory bar and enables native keyboard resize inside the Capacitor wrapper.
void setupNativeShell()

// ---------- mobile keyboard / viewport ----------
//
// Keeps the chat inside the part of the screen the on-screen keyboard leaves
// visible, and pins the window scroll while the chat is open. See
// src/lib/keyboardViewport.ts for why it can't just follow visualViewport.
startKeyboardViewport(window, document)

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
