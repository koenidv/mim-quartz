// Compact "Ask Flo" banner on the site index: opens the chat (the chat script listens for
// `askflo:open`). No promo here on purpose — on this page the notes are the product.

function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
}

function setup() {
  // Listeners are removed by Quartz' cleanup before every SPA navigation, so binding on each
  // "nav" never doubles up — even when micromorph keeps the same banner element.
  const banner = document.querySelector<HTMLElement>("[data-askflo-banner]")
  if (!banner) return
  // the static markup ships the Mac shortcut; fix it up for everyone else
  const kbd = banner.querySelector<HTMLElement>("[data-afb-kbd]")
  if (kbd) kbd.textContent = isMac() ? "⌘J" : "Ctrl J"

  const onClick = (e: Event) => {
    if (!(e.target as HTMLElement).closest("[data-afb-open]")) return
    try {
      ;(window as any).posthog?.capture("askflo_banner_clicked")
    } catch {}
    document.dispatchEvent(new CustomEvent("askflo:open", { detail: {} }))
  }
  banner.addEventListener("click", onClick)
  window.addCleanup?.(() => banner.removeEventListener("click", onClick))
}

document.addEventListener("nav", setup)
