import { describe, expect, it } from "vitest";
import { deriveExcerpt } from "./excerpt.js";

describe("deriveExcerpt", () => {
  it("returns short plain text unchanged", () => {
    expect(deriveExcerpt("Just a line.")).toBe("Just a line.");
  });

  it("drops markup, images, code, embeds and comments; keeps link text", () => {
    const md = [
      "## A title",
      "",
      "![cover|400px|right](/media/x.png)",
      "",
      "Some *emphasis*, __strong__ and `code` with [a link](https://x.example) and [[p1|a wiki link]].",
      "",
      "```js",
      "const hidden = 1;",
      "```",
      "",
      "{{collection:latest-posts}}",
      "<!--more-->",
      "- a list item",
      "> a quote",
      "",
      "* * *",
      "",
      "keeps snake_case",
    ].join("\n");
    expect(deriveExcerpt(md, 500)).toBe(
      "A title Some emphasis, strong and code with a link and a wiki link. a list item a quote keeps snake_case",
    );
  });

  it("drops script and style contents, keeps comparisons", () => {
    expect(deriveExcerpt("<style>.hero{color:red}</style>\n\nIf x < y and y > z, <em>fine</em>.")).toBe(
      "If x < y and y > z, fine.",
    );
  });

  it("decodes entities and Markdown escapes so callers escape once", () => {
    expect(deriveExcerpt("Tom &amp; Jerry \\*not bold\\* &#8212; ok")).toBe("Tom & Jerry *not bold* — ok");
  });

  it("drops tables' rules, setext underlines and reference links", () => {
    const md = "Title\n=====\n\n| Name | Score |\n|---|:--:|\n| Ann | 3 |\n\nSee [the docs][d].\n\n[d]: https://x.example";
    expect(deriveExcerpt(md)).toBe("Title Name Score Ann 3 See the docs.");
  });

  it("never splits an astral character", () => {
    const out = deriveExcerpt("😀".repeat(50), 10);
    expect(Array.from(out)).toHaveLength(10);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("cuts at a word boundary with an ellipsis", () => {
    const out = deriveExcerpt("word ".repeat(100), 40);
    expect(out.length).toBeLessThanOrEqual(40);
    expect(out.endsWith("word…")).toBe(true);
  });

  it("is empty for a body with no prose", () => {
    expect(deriveExcerpt("![](/a.png)\n\n{{collection:x}}")).toBe("");
  });
});
