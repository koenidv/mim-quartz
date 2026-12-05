import { Root } from "hast"
import { GlobalConfiguration } from "../../cfg"
import { getDate } from "../../components/Date"
import { escapeHTML } from "../../util/escape"
import { FilePath, FullSlug, SimpleSlug, joinSegments, simplifySlug, stripSlashes, slugifyFilePath } from "../../util/path"
import { QuartzEmitterPlugin } from "../types"
import { toHtml } from "hast-util-to-html"
import { write } from "./helpers"
import { i18n } from "../../i18n"
import { glob } from "../../util/glob"
import { isSlugProtected } from "../../util/accessControl"

export type ContentIndexMap = Map<FullSlug, ContentDetails>
export type ContentDetails = {
  slug: FullSlug
  filePath: FilePath
  title: string
  links: SimpleSlug[]
  tags: string[]
  content: string
  richContent?: string
  date?: Date
  description?: string
}

interface Options {
  enableSiteMap: boolean
  enableRSS: boolean
  rssLimit?: number
  rssFullHtml: boolean
  rssSlug: string
  includeEmptyFiles: boolean
}

const defaultOptions: Options = {
  enableSiteMap: true,
  enableRSS: true,
  rssLimit: 10,
  rssFullHtml: false,
  rssSlug: "index",
  includeEmptyFiles: true,
}

function generateSiteMap(cfg: GlobalConfiguration, idx: ContentIndexMap): string {
  const base = cfg.baseUrl ?? ""
  const createURLEntry = (slug: SimpleSlug, content: ContentDetails): string => `<url>
    <loc>https://${joinSegments(base, encodeURI(slug))}</loc>
    ${content.date ? `<lastmod>${content.date.toISOString()}</lastmod>` : ""}
  </url>`
  const urls = Array.from(idx)
    .map(([slug, content]) => createURLEntry(simplifySlug(slug), content))
    .join("")
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${urls}</urlset>`
}

function generateRSSFeed(cfg: GlobalConfiguration, idx: ContentIndexMap, limit?: number): string {
  const base = cfg.baseUrl ?? ""

  const createURLEntry = (slug: SimpleSlug, content: ContentDetails): string => `<item>
    <title>${escapeHTML(content.title)}</title>
    <link>https://${joinSegments(base, encodeURI(slug))}</link>
    <guid>https://${joinSegments(base, encodeURI(slug))}</guid>
    <description><![CDATA[ ${content.richContent ?? content.description} ]]></description>
    <pubDate>${content.date?.toUTCString()}</pubDate>
  </item>`

  const items = Array.from(idx)
    .sort(([_, f1], [__, f2]) => {
      if (f1.date && f2.date) {
        return f2.date.getTime() - f1.date.getTime()
      } else if (f1.date && !f2.date) {
        return -1
      } else if (!f1.date && f2.date) {
        return 1
      }

      return f1.title.localeCompare(f2.title)
    })
    .map(([slug, content]) => createURLEntry(simplifySlug(slug), content))
    .slice(0, limit ?? idx.size)
    .join("")

  return `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0">
    <channel>
      <title>${escapeHTML(cfg.pageTitle)}</title>
      <link>https://${base}</link>
      <description>${!!limit ? i18n(cfg.locale).pages.rss.lastFewNotes({ count: limit }) : i18n(cfg.locale).pages.rss.recentNotes} on ${escapeHTML(
        cfg.pageTitle,
      )}</description>
      <generator>Quartz -- quartz.jzhao.xyz</generator>
      ${items}
    </channel>
  </rss>`
}

export const ContentIndex: QuartzEmitterPlugin<Partial<Options>> = (opts) => {
  opts = { ...defaultOptions, ...opts }
  return {
    name: "ContentIndex",
    async *emit(ctx, content) {
      const cfg = ctx.cfg.configuration
      const linkIndex: ContentIndexMap = new Map()
      for (const [tree, file] of content) {
        const slug = file.data.slug!
        const date = getDate(ctx.cfg.configuration, file.data) ?? new Date()
        if (opts?.includeEmptyFiles || (file.data.text && file.data.text !== "")) {
          linkIndex.set(slug, {
            slug,
            filePath: file.data.relativePath!,
            title: file.data.frontmatter?.title!,
            links: file.data.links ?? [],
            tags: file.data.frontmatter?.tags ?? [],
            content: file.data.text ?? "",
            richContent: opts?.rssFullHtml
              ? escapeHTML(toHtml(tree as Root, { allowDangerousHtml: true }))
              : undefined,
            date: date,
            description: file.data.description ?? "",
          })
        }
      }

      // Add ghost pages to the index so they show up in the graph
      const simplifiedSlugs = Array.from(linkIndex.keys()).map((s) => simplifySlug(s))
      const existingSlugs = new Set(simplifiedSlugs)
      const existingSlugsNormalized = new Set(simplifiedSlugs.map((s) => stripSlashes(s)))

      // Identify ALL files on disk to find which ones were ignored
      const allFilesOnDisk = await glob("**/*.md", ctx.argv.directory, [])
      const allSlugsOnDisk = new Set(
        allFilesOnDisk.map((fp) => stripSlashes(simplifySlug(slugifyFilePath(fp as FilePath)))),
      )

      const ghostSlugs = new Map<SimpleSlug, Set<string>>()

      for (const details of linkIndex.values()) {
        if (details.slug === "index") continue

        for (const link of details.links) {
          const normalizedLink = stripSlashes(link)
          if (!existingSlugsNormalized.has(normalizedLink) && !link.startsWith("tags/")) {
            // Check if it matches any file on disk (including ignored ones)
            const isIgnored = Array.from(allSlugsOnDisk).some(
              (s) => s === normalizedLink || s.endsWith("/" + normalizedLink),
            )
            if (isIgnored) {
              continue
            }

            // Ignore common asset extensions
            const isAsset =
              link.endsWith(".png") ||
              link.endsWith(".jpg") ||
              link.endsWith(".jpeg") ||
              link.endsWith(".gif") ||
              link.endsWith(".svg") ||
              link.endsWith(".pdf") ||
              link.endsWith(".mp4") ||
              link.endsWith(".mp3")
            if (!isAsset) {
              if (!ghostSlugs.has(link)) {
                ghostSlugs.set(link, new Set())
              }
              ghostSlugs.get(link)!.add(details.slug)
            }
          }
        }
      }

      for (const [slug, backlinks] of ghostSlugs) {
        if (backlinks.size <= 1) {
          continue
        }

        const isDir = simplifiedSlugs.some((s) => s.startsWith(slug + "/"))
        const fullSlug = (isDir ? (joinSegments(slug, "index") as FullSlug) : slug) as FullSlug
        
        if (linkIndex.has(fullSlug) || existingSlugs.has(fullSlug as unknown as SimpleSlug)) {
          continue
        }

        const title = slug.split("/").pop()?.replace(/-/g, " ") || slug
        linkIndex.set(fullSlug, {
          slug: fullSlug,
          filePath: "" as FilePath,
          title: title,
          links: [],
          tags: [],
          content: "",
          date: new Date(),
        })
      }

      const publicIndex: ContentIndexMap = new Map(
        Array.from(linkIndex).filter(
          ([slug, details]) =>
            details.filePath !== "" &&
            !isSlugProtected(slug, cfg.accessControl?.protectedRoutes),
        ),
      )

      if (opts?.enableSiteMap) {
        yield write({
          ctx,
          content: generateSiteMap(cfg, publicIndex),
          slug: "sitemap" as FullSlug,
          ext: ".xml",
        })
      }

      if (opts?.enableRSS) {
        yield write({
          ctx,
          content: generateRSSFeed(cfg, publicIndex, opts.rssLimit),
          slug: (opts?.rssSlug ?? "index") as FullSlug,
          ext: ".xml",
        })
      }

      const fp = joinSegments("static", "contentIndex") as FullSlug
      const simplifiedIndex = Object.fromEntries(
        Array.from(linkIndex).map(([slug, content]) => {
          // remove description and from content index as nothing downstream
          // actually uses it. we only keep it in the index as we need it
          // for the RSS feed
          delete content.description
          return [slug, content]
        }),
      )

      yield write({
        ctx,
        content: JSON.stringify(simplifiedIndex),
        slug: fp,
        ext: ".json",
      })
    },
    externalResources: (ctx) => {
      if (opts?.enableRSS) {
        return {
          additionalHead: [
            <link
              rel="alternate"
              type="application/rss+xml"
              title="RSS Feed"
              href={`https://${ctx.cfg.configuration.baseUrl}/index.xml`}
            />,
          ],
        }
      }
    },
  }
}
