import { Root as HTMLRoot, Element } from "hast"
import { toString } from "hast-util-to-string"
import { QuartzTransformerPlugin } from "../types"
import { escapeHTML } from "../../util/escape"

const SKIP_DESC_CLASSES = new Set(["law-disclaimer", "callout", "secure-callout-island"])

function extractBodyTextForDescription(node: HTMLRoot | Element): string {
  const parts: string[] = []
  for (const child of node.children ?? []) {
    if (child.type === "text") {
      parts.push(child.value)
    } else if (child.type === "element") {
      if (child.tagName === "script" || child.tagName === "style") continue
      const cls = child.properties?.className
      const classList = Array.isArray(cls)
        ? cls.map(String)
        : typeof cls === "string"
          ? cls.split(/\s+/)
          : []
      if (classList.some((c) => SKIP_DESC_CLASSES.has(c))) continue
      parts.push(extractBodyTextForDescription(child))
    }
  }
  return parts.join(" ")
}

export interface Options {
  descriptionLength: number
  maxDescriptionLength: number
  replaceExternalLinks: boolean
}

const defaultOptions: Options = {
  descriptionLength: 150,
  maxDescriptionLength: 300,
  replaceExternalLinks: true,
}

const urlRegex = new RegExp(
  /(https?:\/\/)?(?<domain>([\da-z\.-]+)\.([a-z\.]{2,6})(:\d+)?)(?<path>[\/\w\.-]*)(\?[\/\w\.=&;-]*)?/,
  "g",
)

export const Description: QuartzTransformerPlugin<Partial<Options>> = (userOpts) => {
  const opts = { ...defaultOptions, ...userOpts }
  return {
    name: "Description",
    htmlPlugins() {
      return [
        () => {
          return async (tree: HTMLRoot, file) => {
            let frontMatterDescription = file.data.frontmatter?.description
            let text = escapeHTML(toString(tree))

            if (opts.replaceExternalLinks) {
              frontMatterDescription = frontMatterDescription?.replace(
                urlRegex,
                "$<domain>" + "$<path>",
              )
              text = text.replace(urlRegex, "$<domain>" + "$<path>")
            }

            if (frontMatterDescription) {
              file.data.description = frontMatterDescription
              file.data.text = text
              return
            }

            // otherwise, use the body text content (skipping disclaimers, callouts, and scripts)
            const cleanBody = escapeHTML(extractBodyTextForDescription(tree)).replace(/\s+/g, " ").trim()
            const descText = opts.replaceExternalLinks
              ? cleanBody.replace(urlRegex, "$<domain>" + "$<path>")
              : cleanBody
            const desc = descText || text
            const sentences = desc.replace(/\s+/g, " ").split(/\.\s/)
            let finalDesc = ""
            let sentenceIdx = 0

            // Add full sentences until we exceed the guideline length
            while (sentenceIdx < sentences.length) {
              const sentence = sentences[sentenceIdx]
              if (!sentence) break

              const currentSentence = sentence.endsWith(".") ? sentence : sentence + "."
              const nextLength = finalDesc.length + currentSentence.length + (finalDesc ? 1 : 0)

              // Add the sentence if we're under the guideline length
              // or if this is the first sentence (always include at least one)
              if (nextLength <= opts.descriptionLength || sentenceIdx === 0) {
                finalDesc += (finalDesc ? " " : "") + currentSentence
                sentenceIdx++
              } else {
                break
              }
            }

            // truncate to max length if necessary
            file.data.description =
              finalDesc.length > opts.maxDescriptionLength
                ? finalDesc.slice(0, opts.maxDescriptionLength) + "..."
                : finalDesc
            file.data.text = text
          }
        },
      ]
    },
  }
}

declare module "vfile" {
  interface DataMap {
    description: string
    text: string
  }
}
