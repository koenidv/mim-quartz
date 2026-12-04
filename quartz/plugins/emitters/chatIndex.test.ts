import test, { describe } from "node:test"
import assert from "node:assert"
import type { Root } from "hast"
import { fromHtml } from "hast-util-from-html"
import {
  extractBlocks,
  blocksToText,
  chunkNote,
  buildIndex,
  deriveSuggestions,
  type Block,
  type IndexInput,
} from "./chatIndex"

const parse = (html: string) => fromHtml(html, { fragment: true }) as Root

const KATEX_INLINE = `<span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true"><span>x</span><span>2</span></span></span>`
const KATEX_DISPLAY = `<span class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">\\frac{a}{b}</annotation></semantics></math></span><span class="katex-html"><span>GARBLE</span></span></span></span>`

describe("extractBlocks", () => {
  test("headings keep ids, lists/tables/paragraphs become text", () => {
    const b = extractBlocks(
      parse(
        `<h2 id="cost-drivers">Cost <em>Drivers</em></h2><p>Hello <strong>world</strong>.</p>` +
          `<ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul>` +
          `<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>` +
          `<pre><code>let x = 1\nlet y = 2</code></pre>`,
      ),
    )
    assert.deepStrictEqual(b[0], { type: "heading", level: 2, id: "cost-drivers", text: "Cost Drivers" })
    const text = blocksToText(b)
    assert.match(text, /## Cost Drivers\n\nHello world\./)
    assert.match(text, /- one\n\n- two\n\n- nested/)
    assert.match(text, /A \| B\n\n1 \| 2/)
    assert.match(text, /```\nlet x = 1\nlet y = 2\n```/)
  })

  test("KaTeX: TeX source, no duplicated visual spans", () => {
    const text = blocksToText(
      extractBlocks(parse(`<p>Let ${KATEX_INLINE} be big.</p><p>${KATEX_DISPLAY}</p>`)),
    )
    assert.match(text, /Let \$x\^2\$ be big\./)
    assert.match(text, /\$\$\\frac\{a\}\{b\}\$\$/)
    assert.doesNotMatch(text, /GARBLE/)
  })

  test("KaTeX without MathML annotation falls back to visible text", () => {
    const html = `<p>See <span class="katex"><span class="katex-html"><span class="mord">T</span><span class="mord">P</span><span class="mrel">=</span><span>​</span><span class="mord">5</span></span></span></p>`
    assert.match(blocksToText(extractBlocks(parse(html))), /See \$TP=5\$/)
  })

  test("skips scripts, styles, svg, images, law-disclaimer, footnote backrefs", () => {
    const text = blocksToText(
      extractBlocks(
        parse(
          `<script>evil()</script><style>.a{}</style><svg><text>SVGTEXT</text></svg><img alt="IMGALT" src="x">` +
            `<p class="law-disclaimer">This is not legal advice</p>` +
            `<p>Keep me<sup><a data-footnote-ref href="#f">1</a></sup></p>` +
            `<section data-footnotes><ol><li><p>Note body <a data-footnote-backref href="#r">↩</a></p></li></ol></section>`,
        ),
      ),
    )
    assert.doesNotMatch(text, /evil|SVGTEXT|IMGALT|legal advice|↩/)
    assert.match(text, /^Keep me$/m)
    assert.match(text, /Note body/)
  })

  test("secure callouts never appear (island and un-replaced blockquote)", () => {
    const html =
      `<p>Public text</p>` +
      `<div class="secure-callout-island" data-callout-id="abc" style="display:none;"></div>` +
      `<blockquote data-callout="note" data-callout-metadata="a@b.com"><p>TOP SECRET PHRASE</p></blockquote>` +
      `<blockquote data-callout="note"><p>Open callout</p></blockquote>`
    const text = blocksToText(extractBlocks(parse(html)))
    assert.doesNotMatch(text, /TOP SECRET PHRASE/)
    assert.match(text, /Public text/)
    assert.match(text, /Open callout/)
    const idx = buildIndex([{ slug: "M/n", title: "N", blocks: extractBlocks(parse(html)) }])
    assert.doesNotMatch(JSON.stringify(idx), /TOP SECRET PHRASE/)
  })
})

const H = (level: number, text: string, id = text.toLowerCase().replace(/\W+/g, "-")): Block => ({
  type: "heading",
  level,
  id,
  text,
})
const P = (n: number, ch = "a"): Block => ({ type: "text", text: (ch.repeat(99) + " ").repeat(n).trim() })

describe("chunkNote", () => {
  test("heading paths and anchors", () => {
    const chunks = chunkNote("Title", [
      P(1),
      H(2, "First"),
      P(30, "b"),
      H(3, "Deep"),
      P(30, "c"),
      H(2, "Second"),
      P(30, "d"),
    ])
    const headings = chunks.map((c) => c.heading)
    assert.ok(headings.includes("First › Deep"))
    const deep = chunks.find((c) => c.heading === "First › Deep")!
    assert.strictEqual(deep.anchor, "deep")
    assert.strictEqual(chunks[0].heading, "")
    assert.strictEqual(chunks[0].anchor, "")
  })

  test("h1 equal to title is not duplicated", () => {
    const c = chunkNote("Title", [H(1, "Title"), P(2), H(2, "Sub"), P(50)])
    assert.ok(c.some((x) => x.heading === "Sub"))
  })

  test("tiny sections are merged", () => {
    const c = chunkNote("T", [H(2, "A"), P(2), H(2, "B"), P(2), H(2, "C"), P(2)])
    assert.strictEqual(c.length, 1)
    assert.match(c[0].text, /## B/)
    assert.strictEqual(c[0].anchor, "a")
  })

  test("big sections are split with overlap and never exceed the hard max", () => {
    const blocks: Block[] = [H(2, "Big")]
    for (let i = 0; i < 40; i++) blocks.push({ type: "text", text: `para${i} ` + "x".repeat(900) })
    const c = chunkNote("T", blocks)
    assert.ok(c.length >= 2)
    for (const ch of c) {
      assert.ok(ch.text.length <= 4000, `len ${ch.text.length}`)
      assert.strictEqual(ch.heading, "Big")
    }
    for (let i = 1; i < c.length; i++) {
      const tail = c[i - 1].text.slice(-100)
      assert.ok(c[i].text.includes(tail), "next chunk starts with overlap of previous")
    }
    assert.ok(c[0].text.length >= 2400)
  })

  test("a single giant paragraph is split under the hard max", () => {
    const c = chunkNote("T", [{ type: "text", text: "word ".repeat(3000) }])
    assert.ok(c.length >= 4)
    for (const ch of c) assert.ok(ch.text.length <= 4000)
  })
})

describe("buildIndex", () => {
  const mk = (slug: string, folder?: string): IndexInput => ({
    slug,
    title: slug.split("/").pop()!,
    folder,
    blocks: [H(2, "Topic " + slug), P(3)],
  })

  test("module derivation, titles, counts, ids, hashes, determinism", () => {
    const inputs = [
      mk("Cost-Accounting/B", "Cost Accounting"),
      mk("Cost-Accounting/A", "Cost Accounting"),
      mk("Root-Note"),
    ]
    const idx = buildIndex(inputs, "t")
    assert.deepStrictEqual(
      idx.modules.map((m) => [m.slug, m.title, m.noteCount]),
      [
        ["Cost-Accounting", "Cost Accounting", 2],
        ["general", "General", 1],
      ],
    )
    assert.deepStrictEqual(idx.notes.map((n) => n.slug), ["Cost-Accounting/A", "Cost-Accounting/B", "Root-Note"])
    assert.strictEqual(idx.chunks[0].id, "Cost-Accounting/A#0")
    assert.match(idx.chunks[0].hash, /^[0-9a-f]{64}$/)
    assert.deepStrictEqual(buildIndex([...inputs].reverse(), "t"), idx)
  })
})

describe("deriveSuggestions", () => {
  test("filters generic and long headings, dedupes, max 3", () => {
    const s = deriveSuggestions([
      { slug: "a", title: "A", h2: ["Summary", "Exam", "🚀 Executive Summary", "Activity-Based Costing", "x".repeat(61)] },
      { slug: "b", title: "B", h2: ["Overview", "Cost Drivers", "Activity-Based Costing"] },
      { slug: "c", title: "Break-even Analysis", h2: ["Resources"] },
      { slug: "d", title: "D", h2: ["Variance Analysis"] },
      { slug: "e", title: "E", h2: ["Transfer Pricing"] },
    ])
    assert.ok(s.length === 3)
    assert.ok(s.every((q) => !/Summary|Exam|Overview|Resources/.test(q)))
    assert.ok(s.every((q) => q.length < 80))
    assert.strictEqual(new Set(s).size, 3)
  })

  test("falls back to titles and is deterministic", () => {
    const notes = [{ slug: "a", title: "Break-even Analysis", h2: ["Summary"] }]
    assert.deepStrictEqual(deriveSuggestions(notes), ["What is Break-even Analysis?"])
    assert.deepStrictEqual(deriveSuggestions(notes), deriveSuggestions(notes))
    assert.deepStrictEqual(deriveSuggestions([]), [])
  })
})
