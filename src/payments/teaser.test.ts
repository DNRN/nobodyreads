import { describe, it, expect } from "vitest";
import type { Page } from "../content/types.js";
import { buildTeaser } from "./teaser.js";

function makePage(overrides: Partial<Page> = {}): Page {
  return {
    id: "p1",
    slug: "post",
    title: "Post",
    content: "",
    excerpt: "",
    tags: [],
    date: "2026-01-01",
    published: true,
    kind: "post",
    commentsEnabled: true,
    inFeed: true,
    accessTier: "paid",
    priceAmount: null,
    ...overrides,
  };
}

describe("priority order", () => {
  it("prefers an explicit <!--paywall--> marker over everything else", () => {
    const page = makePage({
      excerpt: "The stored excerpt.",
      content: "Above the fold.\n\n<!--paywall-->\n\nPaid body.",
    });

    const teaser = buildTeaser(page);
    expect(teaser).toBe("Above the fold.");
    expect(teaser).not.toContain("Paid body.");
  });

  it("accepts <!--more--> as the same marker", () => {
    const page = makePage({ content: "Free part.\n\n<!--more-->\n\nPaid part." });
    expect(buildTeaser(page)).toBe("Free part.");
  });

  it("falls back to the author's excerpt when there is no marker", () => {
    const page = makePage({ excerpt: "The stored excerpt.", content: "Paid body." });
    expect(buildTeaser(page)).toBe("The stored excerpt.");
  });

  it("falls back to the body when there is no marker and no excerpt", () => {
    const page = makePage({ content: "First paragraph.\n\nSecond paragraph." });
    expect(buildTeaser(page)).toContain("First paragraph.");
  });

  it("ignores a marker with nothing above it and falls through", () => {
    const page = makePage({ excerpt: "Excerpt.", content: "<!--paywall-->\n\nBody." });
    expect(buildTeaser(page)).toBe("Excerpt.");
  });
});

describe("word-budget fallback", () => {
  it("stops once the budget is spent and marks the cut", () => {
    const page = makePage({
      content: [
        "one two three",
        "four five six",
        "seven eight nine",
        "ten eleven twelve",
        "thirteen fourteen fifteen",
        "sixteen seventeen eighteen",
      ].join("\n\n"),
    });

    const teaser = buildTeaser(page, { words: 4 });
    expect(teaser).toContain("one two three");
    expect(teaser).toContain("four five six");
    expect(teaser).not.toContain("seven eight nine");
    expect(teaser.endsWith("…")).toBe(true);
  });

  it("never shows a post whole, however short", () => {
    expect(buildTeaser(makePage({ content: "short body" }), { words: 50 })).toBe("");
  });

  it("stops at half the post even inside the budget", () => {
    const page = makePage({ content: ["alpha beta", "gamma delta", "epsilon zeta", "eta theta"].join("\n\n") });
    expect(buildTeaser(page)).toBe("alpha beta\n\ngamma delta\n\n…");
  });

  it("gives no teaser when the opening block is more than half the post", () => {
    const page = makePage({ content: "one two three four five\n\nsix" });
    expect(buildTeaser(page)).toBe("");
  });

  it("does not let a hidden comment stretch the cap over every visible word", () => {
    const note = Array.from({ length: 30 }, (_, i) => `note${i}`).join(" ");
    expect(buildTeaser(makePage({ content: `one two three four\n\n<!-- ${note} -->` }))).toBe("");
    // A blank line inside the comment splits it across blocks.
    expect(buildTeaser(makePage({ content: `one two three four\n\n<!-- ${note}\n\n${note} -->` }))).toBe("");
  });

  it("gives no teaser for a post with nothing visible", () => {
    expect(buildTeaser(makePage({ content: "<!-- only a note -->" }))).toBe("");
  });

  it("returns empty for an empty body", () => {
    expect(buildTeaser(makePage({ content: "" }))).toBe("");
  });
});

describe("never cuts mid-markdown", () => {
  it("takes a fenced code block whole or not at all", () => {
    const page = makePage({
      content: ["intro words here", "```js\nconst secret = 1;\nconst more = 2;\n```", "after"].join(
        "\n\n",
      ),
    });

    const teaser = buildTeaser(page, { words: 2 });
    // An unbalanced ``` would swallow the rest of the page, paywall CTA included.
    const fences = (teaser.match(/```/g) ?? []).length;
    expect(fences % 2).toBe(0);
  });

  it("never leaves a dangling HTML comment open", () => {
    const page = makePage({
      content: ["some intro text", "<!-- a long\nmulti-line note -->", "body"].join("\n\n"),
    });

    const teaser = buildTeaser(page, { words: 2 });
    const opens = (teaser.match(/<!--/g) ?? []).length;
    const closes = (teaser.match(/-->/g) ?? []).length;
    expect(opens).toBe(closes);
  });
});

describe("collection tokens", () => {
  it("strips {{collection:slug}} so no query runs for an unpaid reader", () => {
    const page = makePage({ content: "Intro.\n\n{{collection:latest-posts}}\n\nMore." });
    expect(buildTeaser(page)).not.toContain("{{collection:");
  });

  it("strips them from above a paywall marker too", () => {
    const page = makePage({
      content: "Intro {{collection:secret-list}} tail.\n\n<!--paywall-->\n\nBody.",
    });
    const teaser = buildTeaser(page);
    expect(teaser).not.toContain("{{collection:");
    expect(teaser).toContain("Intro");
  });

  it("strips several tokens in one teaser", () => {
    const page = makePage({
      content: "A {{collection:one}} B {{collection:two}} C.\n\n<!--paywall-->\n\nBody.",
    });
    const teaser = buildTeaser(page);
    expect(teaser).not.toContain("{{");
    expect(teaser).toContain("A");
    expect(teaser).toContain("C");
  });
});

describe("the stored excerpt is never modified", () => {
  it("derives in memory only", () => {
    const page = makePage({ content: "a b c d e f g h" });
    buildTeaser(page, { words: 2 });
    // RSS, the newsletter and meta descriptions all keep reading this verbatim.
    expect(page.excerpt).toBe("");
  });
});
