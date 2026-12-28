import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, type TestDb } from "../test/db.js";
import { createFeedRoutes } from "./feed.js";
import { upsertPage } from "./db.js";
import type { Page } from "./types.js";

const TENANT = "t1";

let t: TestDb;

beforeEach(async () => {
  t = await createTestDb();
});

async function seed(id: string, overrides: Partial<Page>) {
  await upsertPage(
    t.db,
    {
      id,
      slug: id,
      title: id,
      content: "",
      excerpt: "",
      tags: [],
      date: "2026-01-01",
      published: true,
      kind: "post",
      commentsEnabled: true,
      inFeed: true,
      accessTier: "public",
      priceAmount: null,
      ...overrides,
    } as Page,
    TENANT,
  );
}

async function itemFor(slug: string): Promise<string> {
  const app = createFeedRoutes({ db: t.db, tenantId: TENANT, siteUrl: "https://a.example" });
  const xml = await (await app.request("/feed.xml")).text();
  const item = xml.split("<item>").find((i) => i.includes(`/posts/${slug}<`));
  if (!item) throw new Error(`no item for ${slug}`);
  return item;
}

describe("feed item descriptions", () => {
  it("uses the author's excerpt", async () => {
    await seed("with", { excerpt: "Written by hand.", content: "Body." });
    expect(await itemFor("with")).toContain("<description>Written by hand.</description>");
  });

  it("summarises a public post with no excerpt", async () => {
    await seed("bare", { content: "The **opening** line." });
    expect(await itemFor("bare")).toContain("<description>The opening line.</description>");
  });

  it("never summarises a gated post's body", async () => {
    await seed("paid", {
      content: "Free intro.\n\n<!--paywall-->\n\nTHE PAID BODY",
      accessTier: "paid",
      priceAmount: 300,
    });
    const item = await itemFor("paid");
    expect(item).not.toContain("Free intro");
    expect(item).not.toContain("THE PAID BODY");
    expect(item).toContain("Read the full post");
  });
});

it("lists a video like any other post, without its file", async () => {
  await seed("clip", { video: { mediaId: "m-video" }, excerpt: "Me, talking." });

  const item = await itemFor("clip");

  expect(item).toContain("Me, talking.");
  expect(item).not.toMatch(/enclosure|m-video/);
});
