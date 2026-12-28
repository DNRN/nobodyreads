// --- Import agent: HTML → DocumentOutline ---
//
// A deliberately dumb structural walk. It knows three things: what a section
// is (a top-level <section>, and outside those a run of content under an
// h1–h3), what a block is (prose, list, image, caption, footnote,
// sub-heading), and what is presentation (scripts, styles, canvases, inline
// SVG, buttons) and must never reach the model. Everything else is treated
// generically: a div that contains only inline elements is prose (gallery
// labels, kickers, eyebrows), so is text that sits between blocks, and a div
// that contains structure is a container to recurse into. No deck-specific
// classes are read, on purpose — the same walk must survive the next
// hand-made export format too. Nor does it need a whole page: people paste
// pieces of one, and HTML lets a page leave out <html>, <head> and <body>.

import { parseHTML } from "linkedom";
import type { DocumentOutline, OutlineBlock, OutlineSection } from "./types.js";

/** Presentation, interactivity and the page's title: dropped wholesale, never read. */
const SKIP_TAGS: Record<string, true> = {
  title: true,
  script: true,
  style: true,
  canvas: true,
  svg: true,
  noscript: true,
  template: true,
  audio: true,
  video: true,
  iframe: true,
  object: true,
  embed: true,
  button: true,
  select: true,
  input: true,
  form: true,
  nav: true,
};

/** Inline elements: transparent for text, never block boundaries. */
const INLINE_TAGS: Record<string, true> = {
  span: true,
  em: true,
  strong: true,
  a: true,
  small: true,
  b: true,
  i: true,
  u: true,
  s: true,
  code: true,
  br: true,
  abbr: true,
  sub: true,
  sup: true,
  mark: true,
  time: true,
  cite: true,
  q: true,
  dfn: true,
  kbd: true,
  samp: true,
  var: true,
  ins: true,
  del: true,
  data: true,
  bdi: true,
  bdo: true,
  wbr: true,
  label: true,
  font: true,
  strike: true,
  big: true,
  tt: true,
  nobr: true,
};

const HEADING_LEVELS: Record<string, number> = { h1: 1, h2: 2, h3: 3 };

function normalize(text: string | null | undefined): string {
  return (text ?? "").replaceAll(/\s+/g, " ").trim();
}

interface NodeLike {
  nodeType: number;
  localName?: string;
  textContent: string | null;
  childNodes?: NodeLike[];
}

interface ElementLike extends NodeLike {
  localName: string;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ElementLike[];
}

/**
 * Whether an element's descendants are all inline. A div (or figure, article,
 * …) like that is one prose run — the gallery labels, kickers, eyebrows and
 * verdict chips that carry real text but no structure.
 */
function isProse(element: ElementLike): boolean {
  for (const child of element.querySelectorAll("*")) {
    if (!INLINE_TAGS[child.localName.toLowerCase()]) return false;
  }
  return true;
}

/** Read as one block, a paragraph or a list would lose the images in it. */
function holdsImage(element: ElementLike): boolean {
  return element.querySelectorAll("img").length > 0;
}

/** ASP.NET puts the whole page in one form, which it marks with this field. */
function wrapsPage(element: ElementLike, tag: string): boolean {
  return tag === "form" && element.querySelectorAll('input[name="__VIEWSTATE"]').length > 0;
}

/** With `onSection`, a `<section>` is handed over whole instead of read into `blocks`. */
function collectBlocks(
  node: NodeLike,
  blocks: OutlineBlock[],
  onSection?: (section: ElementLike) => void,
): void {
  const addText = (raw: string | null) => {
    // Two line breaks in a row are how a page without <p> starts a paragraph.
    for (const paragraph of (raw ?? "").split(/\u2028\s*\u2028/)) {
      const text = normalize(paragraph);
      if (text) blocks.push({ type: "text", text });
    }
  };

  // Text and inline elements since the last block. They are one sentence if
  // there is text between the tags (`Found <b>after rain</b>.`), or a tag whose
  // own text goes on from the last one or into the next (`<b>Found </b><i>it</i>`).
  // Otherwise they are labels side by side.
  let loose: NodeLike[] = [];
  const endLoose = () => {
    const isSentence = loose.some((part) =>
      part.nodeType === 3 ? normalize(part.textContent) : /^[\s.,;:!?)]|\s$/.test(part.textContent ?? ""),
    );
    if (isSentence) {
      addText(loose.map((part) => part.textContent ?? "").join(""));
    } else {
      for (const part of loose) addText(part.textContent);
    }
    loose = [];
  };

  for (const child of node.childNodes ?? []) {
    if (child.nodeType === 3) loose.push(child);
    if (child.nodeType !== 1) continue;
    const element = child as ElementLike;
    const tag = element.localName.toLowerCase();

    if (SKIP_TAGS[tag] && !wrapsPage(element, tag)) continue;
    if (INLINE_TAGS[tag] && isProse(element)) {
      loose.push(element);
      continue;
    }
    endLoose();

    if (tag === "section" && onSection) {
      onSection(element);
      continue;
    }

    const headingLevel = HEADING_LEVELS[tag] ?? null;
    if (headingLevel !== null) {
      const text = normalize(element.textContent);
      if (text) blocks.push({ type: "heading", level: headingLevel, text });
      continue;
    }

    if (tag === "p" && !holdsImage(element)) {
      addText(element.textContent);
      continue;
    }

    if ((tag === "ul" || tag === "ol") && !holdsImage(element)) {
      const items = (element.childNodes ?? [])
        .filter((item) => item.nodeType === 1 && (item as ElementLike).localName.toLowerCase() === "li")
        .map((item) => normalize((item as ElementLike).textContent))
        .filter((text) => text.length > 0);
      if (items.length > 0) blocks.push({ type: "list", ordered: tag === "ol", items });
      continue;
    }

    if (tag === "img") {
      const src = (element.getAttribute("src") ?? "").trim();
      // data: URIs cannot become media assets; absent/empty src is nothing.
      if (src && !src.startsWith("data:")) {
        blocks.push({ type: "image", src, alt: normalize(element.getAttribute("alt")) });
      }
      continue;
    }

    if (tag === "figcaption") {
      const text = normalize(element.textContent);
      if (text) blocks.push({ type: "caption", text });
      continue;
    }

    if (tag === "aside") {
      // reveal.js keeps speaker notes in <aside class="notes">; any aside is
      // author-facing marginalia, never body copy.
      const text = normalize(element.textContent);
      if (text) blocks.push({ type: "footnote", text });
      continue;
    }

    if (isProse(element)) {
      addText(element.textContent);
      continue;
    }

    collectBlocks(element, blocks, onSection);
  }
  endLoose();
}

/** Promote the first heading out of the blocks as the section's title. */
function toSection(blocks: OutlineBlock[]): OutlineSection {
  const headingIndex = blocks.findIndex((block) => block.type === "heading");
  if (headingIndex === -1) return { heading: null, blocks };
  const heading = blocks[headingIndex] as Extract<OutlineBlock, { type: "heading" }>;
  return {
    heading: heading.text,
    blocks: blocks.filter((_, index) => index !== headingIndex),
  };
}

function readSections(body: NodeLike): OutlineSection[] {
  const sections: OutlineSection[] = [];
  const outside: OutlineBlock[] = [];
  const endOutside = () => {
    let current: OutlineBlock[] = [];
    for (const block of outside.splice(0)) {
      if (block.type === "heading") {
        if (current.length > 0) sections.push(toSection(current));
        current = [block];
      } else {
        current.push(block);
      }
    }
    if (current.length > 0) sections.push(toSection(current));
  };

  collectBlocks(body, outside, (section) => {
    endOutside();
    const blocks: OutlineBlock[] = [];
    collectBlocks(section, blocks);
    sections.push(toSection(blocks));
  });
  endOutside();
  return sections;
}

export function extractOutline(html: string): DocumentOutline {
  const { document } = parseHTML(html);
  // `textContent` skips a line break, which would join the words around it.
  for (const br of document.querySelectorAll("br")) br.replaceWith("\u2028");
  // Not `document.body`: where the tag is missing, that getter adds an empty one.
  const body = (document.querySelector("body") ?? document) as unknown as NodeLike;

  const title =
    normalize((document.querySelector("title") as unknown as ElementLike | null)?.textContent) ||
    normalize(
      (document.querySelector("h1") as unknown as ElementLike | null)?.textContent,
    ) ||
    null;
  const language = normalize(document.querySelector("html")?.getAttribute("lang")) || null;

  const sections = readSections(body);

  const seen = new Set<string>();
  const images: string[] = [];
  for (const section of sections) {
    for (const block of section.blocks) {
      if (block.type === "image" && !seen.has(block.src)) {
        seen.add(block.src);
        images.push(block.src);
      }
    }
  }

  return { title, language, sections, images };
}
