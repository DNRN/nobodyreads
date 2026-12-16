import type { Page } from "../content/types.js";
import { DEFAULT_TEASER_WORDS } from "./types.js";
import { embedTokenPattern } from "../shared/embed-token.js";

/**
 * Build the markdown shown above a paywall.
 *
 * Priority:
 *   1. everything above an explicit `<!--paywall-->` or `<!--more-->` marker
 *   2. the author-written `excerpt`
 *   3. the opening of the body, cut at a **block** boundary: about 75 words,
 *      and never more than half of the post (see {@link truncateAtBlock})
 *
 * Two things that are easy to get wrong and expensive to get wrong:
 *
 * - The cut is at a block boundary, never mid-markdown. Cutting inside a fenced
 *   code block leaves an unbalanced ``` that swallows the rest of the page; a
 *   cut inside an HTML comment leaves a dangling `<!--` that hides the paywall
 *   CTA itself.
 * - `{{collection:slug}}` tokens are stripped. A custom collection resolves against the
 *   database at render time, so leaving one in a teaser runs a query for a
 *   reader who has not paid.
 *
 * This returns **markdown**, not HTML, because `redactPage` swaps markdown for
 * markdown — `resolveLinks` and `renderMarkdown` still run downstream exactly
 * as they do for an ungated page.
 *
 * Per the Phase 5a decision the stored `excerpt` is never written to. Derivation
 * happens in memory, only for a gated page; RSS, newsletters and meta
 * descriptions keep using the stored excerpt verbatim.
 */
export interface TeaserOptions {
  words?: number;
}

const PAYWALL_MARKER = /^[ \t]*<!--\s*(?:paywall|more)\s*-->[ \t]*$/im;

export function buildTeaser(page: Page, options: TeaserOptions = {}): string {
  const words = options.words ?? DEFAULT_TEASER_WORDS;
  const body = stripViewTokens(page.content ?? "");

  const marker = PAYWALL_MARKER.exec(body);
  if (marker) {
    const above = body.slice(0, marker.index).trim();
    if (above) return above;
  }

  const excerpt = page.excerpt?.trim();
  if (excerpt) return excerpt;

  return truncateAtBlock(body, words);
}

function stripViewTokens(markdown: string): string {
  return markdown.replace(embedTokenPattern(), "");
}

/**
 * Take whole blocks until the word budget is spent, and never more than half
 * of the post.
 *
 * Blocks are split on blank lines, which is markdown's own paragraph boundary,
 * so a fenced code block, table or HTML comment is always taken or skipped
 * whole. A block that would open a fence and not close it is dropped rather
 * than half-included.
 *
 * The block that crosses the budget is still taken, so a long opening paragraph
 * makes a teaser. Half the post's words is a hard cap, though: without it a
 * short post fits inside the budget whole, and a reader who has not paid is
 * shown all of it. A post whose first block is already more than half of it
 * gets no derived teaser; its author can write an excerpt or place a marker.
 */
function truncateAtBlock(markdown: string, words: number): string {
  // Counted over the whole body: a comment with a blank line in it spans blocks.
  const cap = Math.floor(countWords(markdown) / 2);
  // Nothing visible to share; the raw markdown would still reach the posts API.
  if (cap === 0) return "";

  const blocks = markdown.split(/\n[ \t]*\n/).map((b) => b.trim()).filter(Boolean);
  const kept: string[] = [];
  let used = 0;

  for (const block of blocks) {
    if (used >= words || isUnbalanced(block)) break;
    const next = used + countWords(block);
    if (next > cap) break;
    kept.push(block);
    used = next;
  }

  // Under the cap something always remains, so a non-empty teaser is cut.
  return kept.length === 0 ? "" : `${kept.join("\n\n")}\n\n…`;
}

/** A block that opens a fence or an HTML comment it does not close. */
function isUnbalanced(block: string): boolean {
  const fences = (block.match(/^[ \t]*(?:```|~~~)/gm) ?? []).length;
  if (fences % 2 !== 0) return true;

  const opens = (block.match(/<!--/g) ?? []).length;
  const closes = (block.match(/-->/g) ?? []).length;
  return opens !== closes;
}

/** Words a reader would see: an HTML comment is invisible, so it adds none. */
function countWords(markdown: string): number {
  return markdown.replace(/<!--[\s\S]*?-->/g, " ").split(/\s+/).filter(Boolean).length;
}
