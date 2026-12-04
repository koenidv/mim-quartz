// @ts-ignore
import notesChatScript from "./scripts/notesChat.inline"
import styles from "./styles/notesChat.scss"
import { QuartzComponent, QuartzComponentConstructor } from "./types"

/**
 * "Ask Flo" chat. The server only renders an empty host element; the inline script builds the
 * launcher + panel once and re-attaches it to the host after every SPA navigation, so the
 * conversation survives page changes.
 */
const NotesChat: QuartzComponent = () => {
  return <div id="notes-chat-host" class="notes-chat-host" />
}

// Runs in <head> before first paint. If the chat was paused on the last visit, hide its entry
// points right away. Otherwise, if the chat was docked open in this session, reserve the
// right column right away so the page doesn't jump when the chat script mounts. The chat script
// removes the class again if it doesn't re-open (keep the breakpoint in sync with DOCK_MQ).
NotesChat.beforeDOMLoaded = `
try {
  // last known "chat paused/disabled" (the chat script re-checks): hide all entry points pre-paint
  if (localStorage.getItem("af:off") === "1") document.documentElement.classList.add("askflo-off")
  else if (sessionStorage.getItem("af:open") === "1" && window.matchMedia("(min-width: 1440px)").matches) {
    // final state, no transition on the first frames (the chat script removes askflo-no-anim)
    document.documentElement.classList.add("askflo-docked", "askflo-no-anim")
  }
} catch (e) {}
`
NotesChat.afterDOMLoaded = notesChatScript
NotesChat.css = styles

export default (() => NotesChat) satisfies QuartzComponentConstructor
