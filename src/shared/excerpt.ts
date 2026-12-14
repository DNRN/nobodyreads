import { embedTokenPattern } from "./embed-token.js";

/** Roughly what search results and share cards show before they cut. */
export const DERIVED_EXCERPT_CHARS = 160;

/**
 * A one-line summary from a Markdown body, for when the author wrote no
 * excerpt: what a meta description, a share card or a feed reader shows
 * instead of a bare title.
 *
 * Plain text only — markup, images, code blocks, embeds and comments are
 * dropped, links keep their text — cut at a word boundary with "…".
 *
 * It summarises whatever it is given, so hand it only text the reader may see:
 * the redacted page for a render, a public post's body for a feed.
 */
export function deriveExcerpt(markdown: string, maxChars: number = DERIVED_EXCERPT_CHARS): string {
  const text = decodeEntities(
    markdown
      .replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[ \t]*$/gm, " ") // fenced code
      .replace(/<!--[\s\S]*?-->/g, " ") // comments, incl. paywall markers
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ") // their contents are not prose
      .replace(embedTokenPattern(), " ") // {{collection:…}} embeds
      .replace(/^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S.*$/gm, " ") // [ref]: url definitions
      .replace(/!\[[^\]]*\](\([^)]*\)|\[[^\]]*\])/g, " ") // images
      .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, "$1") // [[id|label]]
      .replace(/\[\[[^\]]*\]\]/g, " ") // [[id]] — the id is not prose
      .replace(/\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])/g, "$1") // links keep their text
      .replace(/<\/?[a-z][^>]*>/gi, " ") // inline HTML tags (not "x < y")
      .replace(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/gm, " ") // table rules
      .replace(/^[ \t]*(=+|-+)[ \t]*$/gm, " ") // setext underlines
      .replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, " ") // thematic breaks
      .replace(/^[ \t]*(#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, "") // block markers
      .replace(/[ \t]*\|[ \t]*/g, " ") // table cell pipes
      .replace(/\\([\\`*_{}\[\]()#+\-.!|<>~])/g, (_, c: string) => `\uE000${c.charCodeAt(0)}\uE001`) // hide escapes…
      .replace(/(\*\*|\*|~~|`)/g, "") // emphasis and code spans
      .replace(/(^|\W)_{1,2}|_{1,2}(?=\W|$)/g, "$1") // _emphasis_, not snake_case
      .replace(/\uE000(\d+)\uE001/g, (_, n: string) => String.fromCharCode(Number(n))), // …restore as literals
  )
    .replace(/\s+/g, " ")
    .replace(/ ([.,;:!?])/g, "$1") // a dropped tag left a gap before punctuation
    .trim();

  // By code point, so a cut never splits an emoji or other astral character.
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const cut = chars.slice(0, maxChars - 1).join("");
  const atWord = cut.lastIndexOf(" ");
  return `${(atWord > cut.length / 2 ? cut.slice(0, atWord) : cut).replace(/[\s.,;:!?—–-]+$/, "")}…`;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

/** Callers escape the result for HTML/XML, so it must hold characters, not entities. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}
