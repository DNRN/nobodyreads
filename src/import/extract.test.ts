import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractOutline } from "./extract.js";
import type { DocumentOutline } from "./types.js";

/**
 * The extractor decides what an imported page *is* — which text, lists and
 * images survive, and which presentation never reaches the model. These
 * tests pin that boundary on a fixture shaped like the real first target
 * (a reveal.js-style deck): fragments, gallery cards, quiz flips, speaker
 * notes, credits.
 */

const deckFixture = await readFile(
  join(dirname(fileURLToPath(import.meta.url)), "fixtures", "deck.html"),
  "utf8",
);

function section(outline: DocumentOutline, index: number) {
  return outline.sections[index];
}

describe("extractOutline — sectioned deck", () => {
  const outline = extractOutline(deckFixture);

  it("takes the title and language from the document", () => {
    expect(outline.title).toBe("Field Notes");
    expect(outline.language).toBe("en");
  });

  it("makes one section per top-level section element", () => {
    expect(outline.sections).toHaveLength(6);
  });

  it("promotes the first heading and keeps kicker/author as prose", () => {
    const title = section(outline, 0);
    expect(title.heading).toBe("Field Notes");
    expect(title.blocks).toEqual([
      { type: "text", text: "Autumn walks" },
      { type: "text", text: "A. Collector" },
    ]);
  });

  it("flattens inline emphasis and keeps document order", () => {
    const found = section(outline, 1);
    expect(found.heading).toBe("What we found");
    expect(found.blocks).toEqual([
      { type: "text", text: "We found the first specimens after rain." },
      { type: "text", text: "Note the ring on the stalk." },
      { type: "image", src: "photos/hero.png", alt: "A specimen in situ" },
    ]);
  });

  it("keeps h3s inside a section as sub-headings, not section titles", () => {
    const habitats = section(outline, 2);
    expect(habitats.heading).toBe("Three habitats");
    const headings = habitats.blocks.filter((block) => block.type === "heading");
    expect(headings).toEqual([
      { type: "heading", level: 3, text: "Moss" },
      { type: "heading", level: 3, text: "Pine" },
    ]);
    // Gallery label text survives as prose.
    expect(habitats.blocks).toContainEqual({ type: "text", text: "Tap a photo to enlarge" });
  });

  it("drops buttons but keeps the image and verdict text around them", () => {
    const quiz = section(outline, 3);
    expect(quiz.blocks).toEqual([
      { type: "image", src: "photos/quiz-1.jpg", alt: "" },
      { type: "text", text: "Keep" },
      { type: "text", text: "Waxy cap" },
      { type: "footnote", text: "Let the audience shout before flipping." },
    ]);
  });

  it("captures lists, captions, and rule text", () => {
    const comparison = section(outline, 4);
    expect(comparison.blocks).toEqual([
      { type: "list", ordered: false, items: ["Grows in tight clusters", "Small outward scales"] },
      { type: "image", src: "photos/compare.png", alt: "Side by side" },
      { type: "caption", text: "The two species side by side" },
      { type: "text", text: "When in doubt, leave it." },
    ]);
  });

  it("never emits script, style, canvas, or svg content", () => {
    const allText = JSON.stringify(outline);
    expect(allText).not.toContain("rebeccapurple");
    expect(allText).not.toContain("window.deck");
    expect(allText).not.toContain("decoration only");
    expect(allText).not.toContain("deck.css");
  });

  it("lists every unique image in document order", () => {
    expect(outline.images).toEqual([
      "photos/hero.png",
      "photos/moss.jpg",
      "photos/pine.jpg",
      "photos/quiz-1.jpg",
      "photos/compare.png",
    ]);
  });
});

describe("extractOutline — plain document", () => {
  const outline = extractOutline(`<!doctype html>
<html lang="da">
<head><title>En gammel side</title></head>
<body>
  <p>En indledning uden overskrift.</p>
  <h1>Første afsnit</h1>
  <p>Tekst &mdash; med tankestreg.</p>
  <img src="billede.jpg" alt="Et billede">
  <h2>Underafsnit</h2>
  <ol><li>Et</li><li>To</li></ol>
  <h1>Andet afsnit</h1>
  <img src="data:image/png;base64,AAAA" alt="indlejret">
  <img src="https://cdn.example.net/fjern.png" alt="fjern">
</body>
</html>`);

  it("splits by headings when there are no section elements", () => {
    expect(outline.language).toBe("da");
    expect(outline.title).toBe("En gammel side");
    expect(outline.sections.map((s) => s.heading)).toEqual([
      null,
      "Første afsnit",
      "Underafsnit",
      "Andet afsnit",
    ]);
  });

  it("keeps the preamble as its own untitled section", () => {
    expect(outline.sections[0].blocks).toEqual([{ type: "text", text: "En indledning uden overskrift." }]);
  });

  it("captures ordered lists", () => {
    expect(outline.sections[2].blocks).toEqual([
      { type: "list", ordered: true, items: ["Et", "To"] },
    ]);
  });

  it("skips data: URIs but keeps remote and relative srcs", () => {
    expect(outline.images).toEqual(["billede.jpg", "https://cdn.example.net/fjern.png"]);
  });
});

describe("extractOutline — anything less than a whole page", () => {
  const content = '<h1>Tørring</h1><p>Skær dem tynde.</p><img src="bakke.jpg" alt="En bakke">';

  it.each([
    ["a pasted piece", content],
    ["a piece straight from the clipboard", `<meta charset="utf-8"><!--StartFragment-->${content}<!--EndFragment-->`],
    ["a page that leaves the tags out", `<!doctype html><title>Svampe</title><link rel="icon" href="x.png"><style>p{}</style>${content}`],
    ["a page without <body>", `<html lang="da"><title>Svampe</title>${content}</html>`],
    ["a page without <html>", `<head><title>Svampe</title></head><body>${content}</body>`],
    ["a page that never closes its <head>", `<html><head><title>Svampe</title>${content}`],
  ])("reads %s to the end, and nothing twice", (_label, html) => {
    const outline = extractOutline(html);

    expect(outline.sections).toEqual([
      {
        heading: "Tørring",
        blocks: [
          { type: "text", text: "Skær dem tynde." },
          { type: "image", src: "bakke.jpg", alt: "En bakke" },
        ],
      },
    ]);
    expect(outline.images).toEqual(["bakke.jpg"]);
  });

  it("finds every section of a pasted deck", () => {
    const outline = extractOutline("<section><h2>Et</h2><p>a</p></section><section><h2>To</h2><p>b</p></section>");

    expect(outline.sections.map((s) => s.heading)).toEqual(["Et", "To"]);
  });

  it("keeps text that isn't in a block, sentences whole", () => {
    const outline = extractOutline(
      'Fundet <b>efter regn</b> i <a href="/skov">skoven</a>, siger <cite>Bo</cite>.<p>Mere.</p>Til sidst: <em>smør</em>.<!-- slut -->',
    );

    expect(outline.sections).toEqual([
      {
        heading: null,
        blocks: [
          { type: "text", text: "Fundet efter regn i skoven, siger Bo." },
          { type: "text", text: "Mere." },
          { type: "text", text: "Til sidst: smør." },
        ],
      },
    ]);
  });

  it("keeps a sentence whole when every part of it has its own tag, as Blogger writes", () => {
    const outline = extractOutline(
      '<div><span>Det var </span><b>godt</b><span>.</span><div><img src="a.jpg" alt=""></div><i>Smør</i><span>, salt.</span></div>',
    );

    expect(outline.sections[0].blocks).toEqual([
      { type: "text", text: "Det var godt." },
      { type: "image", src: "a.jpg", alt: "" },
      { type: "text", text: "Smør, salt." },
    ]);
  });

  it("keeps labels next to an image apart", () => {
    const outline = extractOutline('<div><span>Spiselig</span><span>Efterår</span><img src="a.jpg" alt=""></div>');

    expect(outline.sections[0].blocks).toEqual([
      { type: "text", text: "Spiselig" },
      { type: "text", text: "Efterår" },
      { type: "image", src: "a.jpg", alt: "" },
    ]);
  });

  it("reads one line break as a space, and two as a new paragraph", () => {
    const outline = extractOutline("Smør<br>Salt<br><br />\n<br>Ristet brød");

    expect(outline.sections[0].blocks).toEqual([
      { type: "text", text: "Smør Salt" },
      { type: "text", text: "Ristet brød" },
    ]);
  });
});

it("reads what stands outside a page's sections too, in order", () => {
  const outline = extractOutline(
    "<html><body><article><h1>Svampe</h1><p>Hele artiklen.</p></article>" +
      "<div><section><h2>Kommentarer</h2><p>Tak!</p></section></div><footer>Skrevet i skuret</footer></body></html>",
  );

  expect(outline.sections).toEqual([
    { heading: "Svampe", blocks: [{ type: "text", text: "Hele artiklen." }] },
    { heading: "Kommentarer", blocks: [{ type: "text", text: "Tak!" }] },
    { heading: null, blocks: [{ type: "text", text: "Skrevet i skuret" }] },
  ]);
});

it("reads a page that ASP.NET wrapped in a form, and still skips a real one", () => {
  const outline = extractOutline(
    '<html><body><form id="aspnetForm"><input type="hidden" name="__VIEWSTATE"><h2>Svampe</h2><p>Hele artiklen.</p></form>' +
      "<form><h1>Nyhedsbrev</h1><label>Din e-mail</label><input><button>Tilmeld</button></form></body></html>",
  );

  expect(outline.sections).toEqual([{ heading: "Svampe", blocks: [{ type: "text", text: "Hele artiklen." }] }]);
});

describe("extractOutline — images inside other blocks", () => {
  const image = { type: "image", src: "a.jpg", alt: "En bakke" };
  const text = (words: string) => ({ type: "text", text: words });

  it.each([
    ["a paragraph of its own, as Markdown writes it", '<p><img src="a.jpg" alt="En bakke"></p>', [image]],
    ["a sentence", '<p>Se <a href="/stor"><img src="a.jpg" alt="En bakke"></a> her.</p>', [text("Se"), image, text("her.")]],
    ["a list", '<ol><li>Skær <img src="a.jpg" alt="En bakke"></li><li>Tør</li></ol>', [text("Skær"), image, text("Tør")]],
  ])("keeps the one in %s", (_label, html, blocks) => {
    const outline = extractOutline(`<!doctype html><html><body>${html}</body></html>`);

    expect(outline.sections).toEqual([{ heading: null, blocks }]);
    expect(outline.images).toEqual(["a.jpg"]);
  });
});
