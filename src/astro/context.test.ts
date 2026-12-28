import { describe, it, expect } from "vitest";
import {
  buildAdminNav,
  buildCreateMenu,
  buildStartCards,
  contentListHref,
  makeAdminContext,
  offeredPostFormats,
  type AdminNavGroup,
} from "./context.js";
import { POST_FORMATS } from "../content/formats.js";

const base = { adminBase: "/admin" };

function activeIds(groups: AdminNavGroup[]): string[] {
  return groups.flatMap((g) => g.items.filter((i) => i.active).map((i) => i.id));
}

function ids(groups: AdminNavGroup[], group: AdminNavGroup["id"]): string[] {
  return groups.find((g) => g.id === group)!.items.map((i) => i.id);
}

describe("buildAdminNav", () => {
  it("appends host items to their named group, after the engine's own", () => {
    const nav = buildAdminNav(
      {
        ...base,
        hostNav: [
          { group: "settings", label: "Account", href: "/admin/account" },
          { group: "audience", label: "Payouts", href: "/admin/account/payouts" },
          { group: "settings", label: "Billing", href: "/admin/account/billing" },
        ],
      },
      { pathname: "/admin" }
    );
    expect(ids(nav, "settings")).toEqual(["design", "site", "host:Account", "host:Billing"]);
    expect(ids(nav, "audience")).toEqual(["subscribers", "comments", "host:Payouts"]);
  });

  it("lists Earnings only when the host can take payments", () => {
    expect(ids(buildAdminNav(base, { pathname: "/admin" }), "audience")).not.toContain("earnings");
    expect(
      ids(buildAdminNav({ ...base, paymentsEnabled: true }, { pathname: "/admin" }), "audience")
    ).toContain("earnings");
  });

  it("tells the Posts and Pages lists apart by their kind filter", () => {
    const posts = buildAdminNav(base, { pathname: "/admin/editor", search: "?kind=post" });
    expect(activeIds(posts)).toEqual(["posts"]);
    const pages = buildAdminNav(base, { pathname: "/admin/editor", search: "?kind=page" });
    expect(activeIds(pages)).toEqual(["pages"]);
  });

  it("marks only the dashboard on the admin root, and never as a prefix", () => {
    expect(activeIds(buildAdminNav(base, { pathname: "/admin/" }))).toEqual(["dashboard"]);
    expect(activeIds(buildAdminNav(base, { pathname: "/admin/media" }))).toEqual(["media"]);
    expect(activeIds(buildAdminNav(base, { pathname: "/admin/unknown" }))).toEqual([]);
  });

  it("highlights the most specific of nested host items, once", () => {
    const nav = buildAdminNav(
      {
        ...base,
        hostNav: [
          { group: "settings", label: "Account", href: "/admin/account" },
          { group: "settings", label: "Payouts", href: "/admin/account/payouts" },
        ],
      },
      { pathname: "/admin/account/payouts/connect" }
    );
    expect(activeIds(nav)).toEqual(["host:Payouts"]);
  });

  it("lets a page name its section when the URL cannot (editing a page by id)", () => {
    const nav = buildAdminNav(base, {
      pathname: "/admin/editor/abc123",
      activeHref: contentListHref("/admin", "page"),
    });
    expect(activeIds(nav)).toEqual(["pages"]);
  });
});

describe("buildCreateMenu", () => {
  it("starts a text post on the main click and offers every format, each to its own editor", () => {
    const offeredFormats = POST_FORMATS.map((f) => f.id);
    const menu = buildCreateMenu({ adminBase: "/admin", editorBase: "/admin/editor", offeredFormats });
    expect(menu.primary.href).toBe("/admin/editor/new");

    const formatItems = menu.items.slice(0, POST_FORMATS.length);
    expect(formatItems.map((i) => i.id)).toEqual(POST_FORMATS.map((f) => f.id));
    expect(new Set(formatItems.map((i) => i.href)).size).toBe(POST_FORMATS.length);
    expect(formatItems.find((i) => i.id === "audio")?.href).toBe("/admin/editor/new?format=audio");
    expect(menu.items.map((item) => item.hint)).toMatchInlineSnapshot(`
      [
        "Dated. On your site, by email, in feed apps.",
        "Recording first. On your site, by email, in podcast apps.",
        "Video first. On your site, by email, in feed apps.",
        "Standalone, like About. Never emailed.",
        "Turn an existing site or document into drafts",
      ]
    `);
  });

  it("uses the host's site noun in every applicable destination hint", () => {
    const menu = buildCreateMenu({
      adminBase: "/admin",
      editorBase: "/admin/editor",
      vocabulary: { siteNoun: "plot" },
    });

    expect(menu.items.map((item) => item.hint)).toMatchInlineSnapshot(`
      [
        "Dated. On your plot, by email, in feed apps.",
        "Recording first. On your plot, by email, in podcast apps.",
        "Standalone, like About. Never emailed.",
        "Turn an existing plot or document into drafts",
      ]
    `);
  });
});

describe("a site that doesn't offer every format", () => {
  const ctx = { adminBase: "/admin", editorBase: "/admin/editor", offeredFormats: ["text"] as const };

  it("has no way to start one in the menu, on the cards or in the editor", () => {
    expect(buildCreateMenu(ctx).items.map((i) => i.id)).toEqual(["text", "page", "import"]);
    expect(buildStartCards(ctx).map((c) => c.id)).toEqual(["text"]);
    expect(offeredPostFormats(ctx).map((f) => f.id)).toEqual(["text"]);
  });

  it("has video only when the host says so", () => {
    const { offeredFormats: _, ...unsaid } = ctx;

    expect(buildCreateMenu(unsaid).items.map((i) => i.id)).toEqual(["text", "audio", "page", "import"]);
    expect(buildStartCards(unsaid).map((c) => c.id)).toEqual(["text", "audio"]);
    expect(offeredPostFormats(unsaid).map((f) => f.id)).toEqual(["text", "audio"]);
  });

  it("still shows a post's own format in its editor", () => {
    expect(offeredPostFormats(ctx, "audio").map((f) => f.id)).toEqual(["text", "audio"]);
    expect(offeredPostFormats(ctx, "video").map((f) => f.id)).toEqual(["text", "video"]);
  });

  it("always offers text, which every other format can fall back to", () => {
    expect(offeredPostFormats({ offeredFormats: ["audio"] }).map((f) => f.id)).toEqual(["text", "audio"]);
    expect(buildCreateMenu({ ...ctx, offeredFormats: [] }).primary.id).toBe("text");
  });
});

describe("buildStartCards", () => {
  it("offers one linked card per post format, each to the editor the create menu uses", () => {
    const cards = buildStartCards({ editorBase: "/admin/editor", vocabulary: { siteNoun: "plot" } });
    const menu = buildCreateMenu({ adminBase: "/admin", editorBase: "/admin/editor" });

    expect(cards.map((c) => [c.label, c.href])).toEqual([
      ["Write", "/admin/editor/new"],
      ["Record", "/admin/editor/new?format=audio"],
    ]);
    for (const card of cards) {
      expect(card.href).toBe(menu.items.find((i) => i.id === card.id)?.href);
    }
    expect(cards[1].hint).toBe("Recording first. On your plot, by email, in podcast apps.");
  });

  it("shows the host's upcoming formats as unlinked notes until the site offers them", () => {
    const upcomingFormats = [{ id: "video", label: "Video", hint: "On your plot, by email, in feed apps." }];
    const before = buildStartCards({ editorBase: "/admin/editor", offeredFormats: ["text", "audio"], upcomingFormats });
    const after = buildStartCards({ editorBase: "/admin/editor", offeredFormats: ["text", "audio", "video"], upcomingFormats });

    expect(before.map((c) => [c.label, c.href])).toEqual([
      ["Write", "/admin/editor/new"],
      ["Record", "/admin/editor/new?format=audio"],
      ["Video", undefined],
    ]);
    expect(after.map((c) => [c.label, c.href])).toEqual([
      ["Write", "/admin/editor/new"],
      ["Record", "/admin/editor/new?format=audio"],
      ["Film", "/admin/editor/new?format=video"],
    ]);
  });
});

describe("makeAdminContext", () => {
  const input = { tenantId: "t", adminBase: "/admin/", siteBase: "/", loginHref: "/login" };

  it("leaves operator notes on unless the host turns them off", () => {
    expect(makeAdminContext(input).operatorNotes).toBeUndefined();
    expect(makeAdminContext({ ...input, operatorNotes: false }).operatorNotes).toBe(false);
  });

  it("preserves host vocabulary and labels the settings nav with it", () => {
    const ctx = makeAdminContext({ ...input, vocabulary: { siteNoun: "plot" } });
    expect(ctx.vocabulary).toEqual({ siteNoun: "plot" });
    expect(ids(buildAdminNav(ctx, { pathname: "/admin" }), "settings")).toContain("site");
    expect(buildAdminNav(ctx, { pathname: "/admin" })[2].items.find((item) => item.id === "site")?.label).toBe("Plot");
    expect(buildAdminNav(input, { pathname: "/admin" })[2].items.find((item) => item.id === "site")?.label).toBe("Site");
  });
});
