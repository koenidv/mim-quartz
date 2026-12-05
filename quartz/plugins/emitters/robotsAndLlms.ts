import { QuartzEmitterPlugin } from "../types"
import { FullSlug, joinSegments, simplifySlug } from "../../util/path"
import { write } from "./helpers"
import { isSlugProtected } from "../../util/accessControl"

const SYSTEM_DISALLOWS = [
  "/auth/",
  "/admin",
  "/api/",
  "/unauthorized",
  "/request-access",
  "/mcp",
]

const PROTECTED_DISALLOWS = [
  "/Case-Study-Seminar/",
  "/Smart-Start-Seminar/",
  "/*/Slides/",
  "/*/Resources/",
  "/*/videos/",
]

const AI_CRAWLERS = [
  "OAI-SearchBot",
  "ChatGPT-User",
  "PerplexityBot",
  "ClaudeBot",
  "Applebot-Extended",
  "Google-Extended",
]

function buildRobotsTxt(baseUrl?: string): string {
  const disallows = [...SYSTEM_DISALLOWS, ...PROTECTED_DISALLOWS]
  const rulesBlock = (agent: string) =>
    [`User-agent: ${agent}`, "Allow: /", ...disallows.map((p) => `Disallow: ${p}`)].join("\n")

  const sections = [rulesBlock("*"), ...AI_CRAWLERS.map(rulesBlock)]
  if (baseUrl) {
    sections.push(`Sitemap: https://${baseUrl}/sitemap.xml`)
  }
  return sections.join("\n\n") + "\n"
}

function buildLlmsTxt(
  pageTitle: string,
  baseUrl: string,
  entries: Array<{ slug: FullSlug; title: string; description?: string }>,
  homeDescription?: string,
): string {
  const lines: string[] = [`# ${pageTitle}`]
  if (homeDescription) {
    lines.push("", `> ${homeDescription}`)
  }

  lines.push("", `Canonical base URL: https://${baseUrl}/`, `Sitemap: https://${baseUrl}/sitemap.xml`)

  const groups = new Map<string, Array<{ title: string; url: string; description?: string }>>()
  for (const entry of entries) {
    if (entry.slug === "index") continue
    const simple = simplifySlug(entry.slug)
    const parts = entry.slug.split("/")
    const groupKey = parts.length > 1 ? parts[0].replaceAll("-", " ") : "General"
    const url =
      simple === "/"
        ? `https://${baseUrl}/`
        : `https://${joinSegments(baseUrl, encodeURI(simple))}`

    if (!groups.has(groupKey)) {
      groups.set(groupKey, [])
    }
    groups.get(groupKey)!.push({
      title: entry.title,
      url,
      description: entry.description,
    })
  }

  const sortedGroups = Array.from(groups.entries()).sort(([a], [b]) => {
    if (a === "General") return -1
    if (b === "General") return 1
    return a.localeCompare(b)
  })

  for (const [group, items] of sortedGroups) {
    lines.push("", `## ${group}`)
    items.sort((a, b) => a.title.localeCompare(b.title))
    for (const item of items) {
      const desc = item.description?.replace(/\s+/g, " ").trim()
      lines.push(desc ? `- [${item.title}](${item.url}): ${desc}` : `- [${item.title}](${item.url})`)
    }
  }

  return lines.join("\n") + "\n"
}

export const RobotsAndLlms: QuartzEmitterPlugin = () => {
  return {
    name: "RobotsAndLlms",
    async *emit(ctx, content) {
      const cfg = ctx.cfg.configuration
      const baseUrl = cfg.baseUrl

      yield write({
        ctx,
        content: buildRobotsTxt(baseUrl),
        slug: "robots" as FullSlug,
        ext: ".txt",
      })

      if (!baseUrl) return

      let homeDescription: string | undefined
      const publicEntries: Array<{ slug: FullSlug; title: string; description?: string }> = []

      for (const [_tree, file] of content) {
        const slug = file.data.slug
        if (!slug) continue
        if (slug === "index") {
          homeDescription = file.data.frontmatter?.description
          continue
        }
        if (isSlugProtected(slug, cfg.accessControl?.protectedRoutes)) continue
        const title = file.data.frontmatter?.title ?? slug
        const description = file.data.frontmatter?.description ?? file.data.description
        publicEntries.push({ slug, title, description })
      }

      yield write({
        ctx,
        content: buildLlmsTxt(cfg.pageTitle, baseUrl, publicEntries, homeDescription),
        slug: "llms" as FullSlug,
        ext: ".txt",
      })
    },
  }
}
