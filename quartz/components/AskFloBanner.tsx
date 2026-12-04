// @ts-ignore
import script from "./scripts/askFloBanner.inline"
import styles from "./styles/askFloBanner.scss"
import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "./types"
import { classNames } from "../util/lang"

/** Banner copy — keep it short; this sits on top of the notes, which are the product here. */
const BANNER_COPY = {
  title: "Ask Flo",
  tagline: "Ask anything about my notes.",
  button: "Ask a question…",
  buttonAria: "Open Ask Flo and ask a question",
}

const SPARK = (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <path
      fill="currentColor"
      d="M12 2c.5 4.8 2.2 6.5 7 7-4.8.5-6.5 2.2-7 7-.5-4.8-2.2-6.5-7-7 4.8-.5 6.5-2.2 7-7z"
    />
    <circle cx="19" cy="18" r="2.2" fill="currentColor" />
  </svg>
)

/**
 * Compact one-row "Ask Flo" entry point on the site index. Static markup; the inline script opens
 * the chat via the `askflo:open` event.
 */
const AskFloBanner: QuartzComponent = ({ displayClass }: QuartzComponentProps) => {
  const c = BANNER_COPY
  return (
    <section class={classNames(displayClass, "askflo-banner")} aria-label={c.title} data-askflo-banner>
      <div class="afb-box">
        <span class="afb-mark">{SPARK}</span>
        <p class="afb-text">
          <strong class="afb-title">{c.title}</strong>
          <span class="afb-tagline">{c.tagline}</span>
        </p>
        <button type="button" class="afb-input" data-afb-open aria-label={c.buttonAria}>
          <span class="afb-placeholder">{c.button}</span>
          <kbd class="afb-kbd" data-afb-kbd>
            ⌘J
          </kbd>
        </button>
      </div>
    </section>
  )
}

AskFloBanner.afterDOMLoaded = script
AskFloBanner.css = styles

export default (() => AskFloBanner) satisfies QuartzComponentConstructor
