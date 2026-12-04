import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import rehypeMathjax from "rehype-mathjax/svg"
//@ts-ignore
import rehypeTypst from "@myriaddreamin/rehype-typst"
import { QuartzTransformerPlugin } from "../types"
import { KatexOptions } from "katex"
import { visit, SKIP } from "unist-util-visit"
import { toString as hastToString } from "hast-util-to-string"
import type { Root as HastRoot, Element as HastElement } from "hast"
import { Options as MathjaxOptions } from "rehype-mathjax/svg"
//@ts-ignore
import { Options as TypstOptions } from "@myriaddreamin/rehype-typst"

interface Options {
  renderEngine: "katex" | "mathjax" | "typst"
  customMacros: MacroType
  katexOptions: Omit<KatexOptions, "macros" | "output">
  mathJaxOptions: Omit<MathjaxOptions, "macros">
  typstOptions: TypstOptions
}

interface MacroType {
  [key: string]: string
}

/**
 * Wrap each math node in `<span class="tex-src" data-tex="…">` before KaTeX replaces it,
 * so the TeX source survives in the final tree (used by the chat index emitter).
 * Rendering is unchanged: the wrapper is an unstyled span around KaTeX's output.
 */
function rehypePreserveTex() {
  const cls = (n: HastElement) => (Array.isArray(n.properties?.className) ? n.properties.className : [])
  const isMath = (n: HastElement) =>
    cls(n).some((c) => c === "language-math" || c === "math-inline" || c === "math-display")
  return (tree: HastRoot) => {
    visit(tree, "element", (node: HastElement, index, parent) => {
      if (index === undefined || !parent) return
      let target: HastElement | null = null
      if (node.tagName === "pre") {
        const code = node.children.find(
          (c): c is HastElement => c.type === "element" && c.tagName === "code",
        )
        if (code && isMath(code)) target = node
      } else if (isMath(node)) {
        target = node
      }
      if (!target) return
      parent.children[index] = {
        type: "element",
        tagName: "span",
        properties: { className: ["tex-src"], dataTex: hastToString(target).trim() },
        children: [target],
      }
      return [SKIP, index + 1]
    })
  }
}

export const Latex: QuartzTransformerPlugin<Partial<Options>> = (opts) => {
  const engine = opts?.renderEngine ?? "katex"
  const macros = opts?.customMacros ?? {}
  return {
    name: "Latex",
    markdownPlugins() {
      return [remarkMath]
    },
    htmlPlugins() {
      switch (engine) {
        case "katex": {
          return [
            rehypePreserveTex,
            [rehypeKatex, { output: "html", macros, ...(opts?.katexOptions ?? {}) }],
          ]
        }
        case "typst": {
          return [[rehypeTypst, opts?.typstOptions ?? {}]]
        }
        case "mathjax": {
          return [[rehypeMathjax, { macros, ...(opts?.mathJaxOptions ?? {}) }]]
        }
        default: {
          return [[rehypeMathjax, { macros, ...(opts?.mathJaxOptions ?? {}) }]]
        }
      }
    },
    externalResources() {
      switch (engine) {
        case "katex":
          return {
            css: [{ content: "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css" }],
            js: [
              {
                // fix copy behaviour: https://github.com/KaTeX/KaTeX/blob/main/contrib/copy-tex/README.md
                src: "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/copy-tex.min.js",
                loadTime: "afterDOMReady",
                contentType: "external",
              },
            ],
          }
      }
    },
  }
}
