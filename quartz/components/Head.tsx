import { i18n } from "../i18n"
import {
  FullSlug,
  getFileExtension,
  isAbsoluteURL,
  joinSegments,
  pathToRoot,
  simplifySlug,
} from "../util/path"
import { CSSResourceToStyleElement, JSResourceToScriptElement } from "../util/resources"
import { googleFontHref, googleFontSubsetHref } from "../util/theme"
import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "./types"
import { unescapeHTML } from "../util/escape"
import { CustomOgImagesEmitterName } from "../plugins/emitters/ogImage"
import { isSlugProtected } from "../util/accessControl"
import { trieFromAllFiles } from "../util/ctx"

function serializeJsonLd(data: Record<string, unknown>): string {
  return JSON.stringify(data).replace(/</g, "\\u003c")
}

export default (() => {
  const Head: QuartzComponent = ({
    cfg,
    fileData,
    externalResources,
    ctx,
    allFiles,
  }: QuartzComponentProps) => {
    const titleSuffix = cfg.pageTitleSuffix ?? ""
    const rawTitle = fileData.frontmatter?.title ?? i18n(cfg.locale).propertyDefaults.title
    const title = rawTitle + titleSuffix
    const description =
      fileData.frontmatter?.socialDescription ??
      fileData.frontmatter?.description ??
      unescapeHTML(fileData.description?.trim() ?? i18n(cfg.locale).propertyDefaults.description)

    const { css, js, additionalHead } = externalResources

    const slug = fileData.slug!
    const isNotFound = slug === "404"
    const isHome = slug === "index"
    const isRealFile = fileData.filePath !== undefined
    const isTagPage = slug.startsWith("tags/")
    const isGhostPage = !isNotFound && !isRealFile && !isTagPage && !slug.endsWith("/index")
    const isProtected = isSlugProtected(slug, cfg.accessControl?.protectedRoutes)
    const isArticle = !isNotFound && !isHome && isRealFile && !isTagPage && !slug.endsWith("/index")

    const url = new URL(`https://${cfg.baseUrl ?? "example.com"}`)
    const path = url.pathname as FullSlug
    const baseDir = isNotFound ? path : pathToRoot(slug)
    const iconPath = joinSegments(baseDir, "static/icon.png")

    const canonicalSlug = simplifySlug(slug)
    const canonicalUrl = isNotFound
      ? url.toString()
      : canonicalSlug === "/"
        ? url.toString()
        : `https://${joinSegments(cfg.baseUrl ?? "example.com", encodeURI(canonicalSlug))}`

    const usesCustomOgImage = ctx.cfg.plugins.emitters.some(
      (e) => e.name === CustomOgImagesEmitterName,
    )
    const ogImageDefaultPath = `https://${cfg.baseUrl}/static/og-image.png`
    let ogImageUrl = ogImageDefaultPath
    if (usesCustomOgImage && cfg.baseUrl) {
      const userOg = fileData.frontmatter?.socialImage
      if (userOg) {
        ogImageUrl = isAbsoluteURL(userOg) ? userOg : `https://${cfg.baseUrl}/static/${userOg}`
      } else if (isRealFile) {
        ogImageUrl = `https://${cfg.baseUrl}/${encodeURI(slug)}-og-image.webp`
      }
    }

    const lang = fileData.frontmatter?.lang ?? cfg.locale?.split("-")[0] ?? "en"
    const createdDate = fileData.dates?.created?.toISOString()
    const modifiedDate = fileData.dates?.modified?.toISOString()
    const tags = fileData.frontmatter?.tags ?? []

    const authorSchema = {
      "@type": "Person",
      name: "Florian König",
      url: "https://koeni.dev",
    }

    const websiteUrl = `https://${cfg.baseUrl ?? "example.com"}/`
    const jsonLdBlocks: Record<string, unknown>[] = []

    if (cfg.baseUrl && !isNotFound && !isProtected && !isGhostPage) {
      if (isHome) {
        jsonLdBlocks.push({
          "@context": "https://schema.org",
          "@type": "WebSite",
          "@id": `${websiteUrl}#website`,
          name: cfg.pageTitle,
          url: websiteUrl,
          description,
          inLanguage: lang,
          author: authorSchema,
        })
      } else if (isRealFile) {
        jsonLdBlocks.push({
          "@context": "https://schema.org",
          "@type": isArticle ? ["Article", "LearningResource"] : "CollectionPage",
          headline: rawTitle,
          name: rawTitle,
          description,
          url: canonicalUrl,
          inLanguage: lang,
          ...(createdDate ? { datePublished: createdDate } : {}),
          ...(modifiedDate ? { dateModified: modifiedDate } : {}),
          ...(tags.length > 0 ? { keywords: tags.join(", ") } : {}),
          image: ogImageUrl,
          author: authorSchema,
          isPartOf: {
            "@type": "WebSite",
            "@id": `${websiteUrl}#website`,
            name: cfg.pageTitle,
            url: websiteUrl,
          },
        })
      }

      if (!isHome && allFiles.length > 0) {
        const trie = (ctx.trie ??= trieFromAllFiles(allFiles))
        const pathNodes = trie.ancestryChain(slug.split("/"))
        if (pathNodes && pathNodes.length > 1) {
          jsonLdBlocks.push({
            "@context": "https://schema.org",
            "@type": "BreadcrumbList",
            itemListElement: pathNodes.map((node, idx) => {
              const nodeSimple = simplifySlug(node.slug)
              const itemUrl =
                nodeSimple === "/"
                  ? websiteUrl
                  : `https://${joinSegments(cfg.baseUrl!, encodeURI(nodeSimple))}`
              const name = idx === 0 ? "Home" : node.displayName.replaceAll("-", " ")
              return {
                "@type": "ListItem",
                position: idx + 1,
                name,
                item: itemUrl,
              }
            }),
          })
        }
      }
    }

    return (
      <head>
        <title>{title}</title>
        <meta charSet="utf-8" />
        {cfg.theme.cdnCaching && cfg.theme.fontOrigin === "googleFonts" && (
          <>
            <link rel="preconnect" href="https://fonts.googleapis.com" />
            <link rel="preconnect" href="https://fonts.gstatic.com" />
            <link rel="stylesheet" href={googleFontHref(cfg.theme)} />
            {cfg.theme.typography.title && (
              <link rel="stylesheet" href={googleFontSubsetHref(cfg.theme, cfg.pageTitle)} />
            )}
          </>
        )}
        <link rel="preconnect" href="https://cdnjs.cloudflare.com" crossOrigin="anonymous" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />

        {(isNotFound || isProtected) && <meta name="robots" content="noindex, nofollow" />}
        {isGhostPage && <meta name="robots" content="noindex, follow" />}

        {cfg.baseUrl && !isNotFound && <link rel="canonical" href={canonicalUrl} />}

        <meta property="og:site_name" content={cfg.pageTitle} />
        <meta property="og:title" content={title} />
        <meta property="og:type" content={isArticle ? "article" : "website"} />
        <meta property="og:locale" content={cfg.locale.replace("-", "_")} />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content={title} />
        <meta name="twitter:description" content={description} />
        <meta property="og:description" content={description} />
        <meta property="og:image:alt" content={description} />
        {isArticle && createdDate && <meta property="article:published_time" content={createdDate} />}
        {isArticle && modifiedDate && <meta property="article:modified_time" content={modifiedDate} />}
        {isArticle && tags.map((tag) => <meta property="article:tag" content={tag} />)}

        {!usesCustomOgImage && (
          <>
            <meta property="og:image" content={ogImageDefaultPath} />
            <meta property="og:image:url" content={ogImageDefaultPath} />
            <meta name="twitter:image" content={ogImageDefaultPath} />
            <meta
              property="og:image:type"
              content={`image/${getFileExtension(ogImageDefaultPath) ?? "png"}`}
            />
          </>
        )}

        {cfg.baseUrl && (
          <>
            <meta property="twitter:domain" content={cfg.baseUrl} />
            <meta property="og:url" content={canonicalUrl} />
            <meta property="twitter:url" content={canonicalUrl} />
          </>
        )}

        <link rel="icon" href={iconPath} />
        <meta name="description" content={description} />
        <meta name="generator" content="Quartz" />

        {jsonLdBlocks.map((block) => (
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: serializeJsonLd(block) }}
          />
        ))}

        {css.map((resource) => CSSResourceToStyleElement(resource, true))}
        {js
          .filter((resource) => resource.loadTime === "beforeDOMReady")
          .map((res) => JSResourceToScriptElement(res, true))}
        {additionalHead.map((resource) => {
          if (typeof resource === "function") {
            return resource(fileData)
          } else {
            return resource
          }
        })}
      </head>
    )
  }

  return Head
}) satisfies QuartzComponentConstructor
