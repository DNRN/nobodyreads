import { describe, it, expect, beforeEach, vi } from "vitest";
import { createTestDb, type TestDb } from "../test/db.js";
import { seedVideo } from "../test/video.js";
import type { Page, ContentView } from "./types.js";

vi.mock("../shared/db.js", () => ({
  getRawClient: () => testClient,
}));

import {
  upsertPage,
  getPageBySlug,
  getPageById,
  listPosts,
  listPostsForView,
  deletePage,
  getPageByKind,
  findPageByKind,
  getNavItems,
  resolvePageLinks,
  listAllPages,
  upsertContentView,
  getContentViewBySlug,
  getContentViewById,
  deleteContentView,
  listContentViews,
  CUSTOM_VIEW_ALLOWED_TABLES,
  executeCustomViewQuery,
  insertMedia,
  listMedia,
  getMediaById,
} from "./db.js";

const TENANT = "_default";

let t: TestDb;
let testClient: import("@libsql/client").Client;

function makePage(overrides: Partial<Page> = {}): Page {
  return {
    id: "p1",
    slug: "hello-world",
    title: "Hello World",
    content: "# Hello",
    excerpt: "A greeting",
    tags: ["intro"],
    date: "2025-01-15",
    published: true,
    kind: "post",
    ...overrides,
  };
}

beforeEach(async () => {
  t = await createTestDb();
  testClient = t.client;
});

// ---------- Pages ----------

describe("upsertPage", () => {
  it("inserts a new page", async () => {
    const p = makePage();
    await upsertPage(t.db, p, TENANT);

    const fetched = await getPageById(t.db, "p1", TENANT);
    expect(fetched).not.toBeNull();
    expect(fetched!.title).toBe("Hello World");
    expect(fetched!.tags).toEqual(["intro"]);
  });

  it("updates an existing page on conflict", async () => {
    await upsertPage(t.db, makePage(), TENANT);
    await upsertPage(t.db, makePage({ title: "Updated Title" }), TENANT);

    const fetched = await getPageById(t.db, "p1", TENANT);
    expect(fetched!.title).toBe("Updated Title");
  });
});

describe("episodes", () => {
  const episode = { audioMediaId: "m-audio", number: 4, season: 2 };

  it("round-trips through upsert and read", async () => {
    await upsertPage(t.db, makePage({ episode }), TENANT);

    expect((await getPageById(t.db, "p1", TENANT))!.episode).toEqual(episode);
  });

  it("turns back into a plain post when the episode is removed", async () => {
    await upsertPage(t.db, makePage({ episode }), TENANT);
    await upsertPage(t.db, makePage({ episode: null }), TENANT);

    expect((await getPageById(t.db, "p1", TENANT))!.episode).toBeNull();
    const row = await testClient.execute(
      "SELECT content_type, audio_media_id, episode_number FROM page WHERE page_id = 'p1'",
    );
    expect(row.rows[0]).toMatchObject({ content_type: null, audio_media_id: null, episode_number: null });
  });

  it("reads a row marked audio but missing its file as a plain post", async () => {
    await upsertPage(t.db, makePage(), TENANT);
    await testClient.execute("UPDATE page SET content_type = 'audio' WHERE page_id = 'p1'");

    expect((await getPageById(t.db, "p1", TENANT))!.episode).toBeNull();
  });

  it("ignores a file id left on a row not marked audio", async () => {
    await upsertPage(t.db, makePage(), TENANT);
    await testClient.execute("UPDATE page SET audio_media_id = 'm-stray' WHERE page_id = 'p1'");

    expect((await getPageById(t.db, "p1", TENANT))!.episode).toBeNull();
  });
});

describe("videos", () => {
  const video = { mediaId: "m-video" };

  it("round-trips through upsert and read", async () => {
    await upsertPage(t.db, makePage({ video }), TENANT);

    expect(await getPageById(t.db, "p1", TENANT)).toMatchObject({ format: "video", video, episode: null });
  });

  it("leaves nothing of the video behind when the post becomes something else", async () => {
    await upsertPage(t.db, makePage({ video }), TENANT);
    await upsertPage(t.db, makePage({ video: null }), TENANT);

    expect(await getPageById(t.db, "p1", TENANT)).toMatchObject({ format: "text", video: null });
    const row = await testClient.execute("SELECT video_media_id FROM page WHERE page_id = 'p1'");
    expect(row.rows[0].video_media_id).toBeNull();
  });

  it("reads a draft of one whose file is still to come", async () => {
    await upsertPage(t.db, makePage({ format: "video" }), TENANT);

    expect(await getPageById(t.db, "p1", TENANT)).toMatchObject({ format: "video", video: null });
  });
});

describe("getPageBySlug", () => {
  it("returns a published page by slug and kind", async () => {
    await upsertPage(t.db, makePage(), TENANT);
    const page = await getPageBySlug(t.db, "hello-world", "post", TENANT);
    expect(page).not.toBeNull();
    expect(page!.slug).toBe("hello-world");
  });

  it("returns null for unpublished pages", async () => {
    await upsertPage(t.db, makePage({ published: false }), TENANT);
    const page = await getPageBySlug(t.db, "hello-world", "post", TENANT);
    expect(page).toBeNull();
  });

  it("returns null for wrong kind", async () => {
    await upsertPage(t.db, makePage({ kind: "post" }), TENANT);
    const page = await getPageBySlug(t.db, "hello-world", "page", TENANT);
    expect(page).toBeNull();
  });
});

describe("getPageById", () => {
  it("returns a page regardless of published status", async () => {
    await upsertPage(t.db, makePage({ published: false }), TENANT);
    const page = await getPageById(t.db, "p1", TENANT);
    expect(page).not.toBeNull();
    expect(page!.published).toBe(false);
  });

  it("returns null for nonexistent id", async () => {
    const page = await getPageById(t.db, "nope", TENANT);
    expect(page).toBeNull();
  });
});

describe("listPosts", () => {
  it("returns only published posts, newest first", async () => {
    await upsertPage(t.db, makePage({ id: "p1", slug: "old", date: "2025-01-01" }), TENANT);
    await upsertPage(t.db, makePage({ id: "p2", slug: "new", date: "2025-06-01" }), TENANT);
    await upsertPage(t.db, makePage({ id: "p3", slug: "draft", published: false, date: "2025-12-01" }), TENANT);
    await upsertPage(t.db, makePage({ id: "p4", slug: "about", kind: "page", date: "2025-03-01" }), TENANT);

    const posts = await listPosts(t.db, TENANT);
    expect(posts).toHaveLength(2);
    expect(posts[0].slug).toBe("new");
    expect(posts[1].slug).toBe("old");
  });

  it("returns empty array when no published posts", async () => {
    const posts = await listPosts(t.db, TENANT);
    expect(posts).toEqual([]);
  });
});

describe("listPostsForView", () => {
  it("respects limit", async () => {
    for (let i = 0; i < 5; i++) {
      await upsertPage(
        t.db,
        makePage({ id: `p${i}`, slug: `post-${i}`, date: `2025-0${i + 1}-01` }),
        TENANT,
      );
    }
    const posts = await listPostsForView(t.db, TENANT, { limit: 2 });
    expect(posts).toHaveLength(2);
  });

  it("returns all when no limit", async () => {
    for (let i = 0; i < 3; i++) {
      await upsertPage(
        t.db,
        makePage({ id: `p${i}`, slug: `post-${i}`, date: `2025-0${i + 1}-01` }),
        TENANT,
      );
    }
    const posts = await listPostsForView(t.db, TENANT);
    expect(posts).toHaveLength(3);
  });
});

describe("deletePage", () => {
  it("removes a page", async () => {
    await upsertPage(t.db, makePage(), TENANT);
    await deletePage(t.db, "p1", TENANT);
    const page = await getPageById(t.db, "p1", TENANT);
    expect(page).toBeNull();
  });
});

describe("getPageByKind", () => {
  it("returns the first published page of a kind", async () => {
    await upsertPage(
      t.db,
      makePage({ id: "home1", slug: "home", kind: "home", title: "Home Page" }),
      TENANT,
    );
    const page = await getPageByKind(t.db, "home", TENANT);
    expect(page).not.toBeNull();
    expect(page!.title).toBe("Home Page");
  });

  it("returns null if no published page of that kind", async () => {
    const page = await getPageByKind(t.db, "home", TENANT);
    expect(page).toBeNull();
  });
});

describe("findPageByKind", () => {
  it("returns a page of the kind even if it is a draft", async () => {
    await upsertPage(
      t.db,
      makePage({ id: "home1", slug: "home", kind: "home", title: "Draft Home", published: false }),
      TENANT,
    );
    const page = await findPageByKind(t.db, "home", TENANT);
    expect(page).not.toBeNull();
    expect(page!.title).toBe("Draft Home");
  });

  it("returns null if no page of that kind exists", async () => {
    const page = await findPageByKind(t.db, "home", TENANT);
    expect(page).toBeNull();
  });
});

describe("getNavItems", () => {
  it("returns published pages with navLabel, ordered by navOrder", async () => {
    await upsertPage(
      t.db,
      makePage({ id: "n1", slug: "about", kind: "page", nav: { label: "About", order: 2 } }),
      TENANT,
    );
    await upsertPage(
      t.db,
      makePage({ id: "n2", slug: "contact", kind: "page", nav: { label: "Contact", order: 1 } }),
      TENANT,
    );
    await upsertPage(
      t.db,
      makePage({ id: "n3", slug: "no-nav", kind: "page" }),
      TENANT,
    );

    const items = await getNavItems(t.db, TENANT);
    expect(items).toHaveLength(2);
    expect(items[0].label).toBe("Contact");
    expect(items[1].label).toBe("About");
  });
});

describe("resolvePageLinks", () => {
  it("resolves published page ids to link targets", async () => {
    await upsertPage(t.db, makePage({ id: "p1", slug: "hello" }), TENANT);
    await upsertPage(t.db, makePage({ id: "p2", slug: "world" }), TENANT);
    await upsertPage(t.db, makePage({ id: "p3", slug: "draft", published: false }), TENANT);

    const targets = await resolvePageLinks(t.db, ["p1", "p2", "p3"], TENANT);
    expect(targets).toHaveLength(2);
    expect(targets.map((t) => t.id).sort()).toEqual(["p1", "p2"]);
  });

  it("returns empty for empty ids array", async () => {
    const targets = await resolvePageLinks(t.db, [], TENANT);
    expect(targets).toEqual([]);
  });
});

describe("listAllPages", () => {
  it("includes drafts and all kinds", async () => {
    await upsertPage(t.db, makePage({ id: "p1", slug: "post1" }), TENANT);
    await upsertPage(t.db, makePage({ id: "p2", slug: "draft1", published: false }), TENANT);
    await upsertPage(t.db, makePage({ id: "p3", slug: "home", kind: "home" }), TENANT);

    const pages = await listAllPages(t.db, TENANT);
    expect(pages).toHaveLength(3);
  });
});

// ---------- Content Views ----------

function makeView(overrides: Partial<ContentView> = {}): ContentView {
  return {
    id: "v1",
    slug: "latest-posts",
    title: "Latest Posts",
    kind: "post_list",
    config: { order: "newest" as const },
    published: true,
    ...overrides,
  };
}

describe("upsertContentView", () => {
  it("inserts a new view", async () => {
    await upsertContentView(t.db, makeView(), TENANT);
    const view = await getContentViewById(t.db, "v1", TENANT);
    expect(view).not.toBeNull();
    expect(view!.title).toBe("Latest Posts");
  });

  it("updates an existing view", async () => {
    await upsertContentView(t.db, makeView(), TENANT);
    await upsertContentView(t.db, makeView({ title: "Updated" }), TENANT);
    const view = await getContentViewById(t.db, "v1", TENANT);
    expect(view!.title).toBe("Updated");
  });
});

describe("getContentViewBySlug", () => {
  it("returns a view by slug", async () => {
    await upsertContentView(t.db, makeView(), TENANT);
    const view = await getContentViewBySlug(t.db, "latest-posts", TENANT);
    expect(view).not.toBeNull();
  });

  it("respects publishedOnly flag", async () => {
    await upsertContentView(t.db, makeView({ published: false }), TENANT);
    const view = await getContentViewBySlug(t.db, "latest-posts", TENANT, { publishedOnly: true });
    expect(view).toBeNull();
  });
});

describe("listContentViews", () => {
  it("lists all views for tenant", async () => {
    await upsertContentView(t.db, makeView({ id: "v1", slug: "b-view", title: "B View" }), TENANT);
    await upsertContentView(t.db, makeView({ id: "v2", slug: "a-view", title: "A View" }), TENANT);
    const views = await listContentViews(t.db, TENANT);
    expect(views).toHaveLength(2);
    expect(views[0].title).toBe("A View");
  });
});

describe("deleteContentView", () => {
  it("removes a view", async () => {
    await upsertContentView(t.db, makeView(), TENANT);
    await deleteContentView(t.db, "v1", TENANT);
    const view = await getContentViewById(t.db, "v1", TENANT);
    expect(view).toBeNull();
  });
});

// ---------- executeCustomViewQuery ----------
// validateCustomQuery itself is covered in custom-view-sql.test.ts.

describe("executeCustomViewQuery", () => {
  it("executes a valid SELECT and returns rows", async () => {
    await upsertPage(t.db, makePage(), TENANT);

    const rows = await executeCustomViewQuery(
      t.db,
      "SELECT slug, title FROM page_public WHERE tenant_id = :tenant_id",
      TENANT,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].slug).toBe("hello-world");
  });

  // A space for JavaScript, part of a name for SQLite. Pasted text has them.
  it("runs what was checked, without no-break spaces around it", async () => {
    await upsertPage(t.db, makePage(), TENANT);

    const sql = "\u00a0SELECT slug FROM page_public WHERE tenant_id = :tenant_id\u00a0";
    expect(await executeCustomViewQuery(t.db, sql, TENANT)).toEqual([{ slug: "hello-world" }]);
  });

  it("throws on invalid query", async () => {
    await expect(
      executeCustomViewQuery(t.db, "DROP TABLE page", TENANT),
    ).rejects.toThrow("Invalid custom view query");
  });

  it("refuses to read the page table, so markdown content is unreachable", async () => {
    await upsertPage(t.db, makePage(), TENANT);

    await expect(
      executeCustomViewQuery(
        t.db,
        "SELECT content FROM page WHERE tenant_id = :tenant_id",
        TENANT,
      ),
    ).rejects.toThrow("Invalid custom view query");
  });

  it.each([
    ["page_public", "content"],
    ["page_public", "video_media_id"],
    ["content_view", "config"],
    ["media", "processing_run"],
  ])("knows only the listed columns, so not %s.%s", async (table, column) => {
    const sql = `SELECT ${column} FROM ${table} WHERE tenant_id = :tenant_id`;
    await expect(executeCustomViewQuery(t.db, sql, TENANT)).rejects.toThrow(
      `no such column: ${column}`,
    );
  });

  it("doesn't tell the storage key of a video's original, only of what was made from it", async () => {
    const { playback, poster } = await seedVideo(t.db, TENANT, "v1");
    await insertMedia(
      t.db,
      { id: "m1", storageKey: "photo.png", originalName: "photo.png", mimeType: "image/png", size: 1 },
      TENANT,
    );

    const read = (sql: string) => executeCustomViewQuery(t.db, sql, TENANT);

    expect(
      await read("SELECT role, storage_key FROM media WHERE tenant_id = :tenant_id ORDER BY role"),
    ).toEqual([
      { role: null, storage_key: "photo.png" },
      { role: "playback", storage_key: playback },
      { role: "poster", storage_key: poster },
      { role: "source", storage_key: null },
    ]);
    expect(
      await read("SELECT 1 FROM media WHERE tenant_id = :tenant_id AND storage_key LIKE 'original%'"),
    ).toEqual([]);
  });

  it("page_public exposes no content column", async () => {
    await upsertPage(t.db, makePage(), TENANT);

    const rows = await executeCustomViewQuery(
      t.db,
      "SELECT * FROM page_public WHERE tenant_id = :tenant_id",
      TENANT,
    );
    expect(rows[0]).not.toHaveProperty("content");
    expect(rows[0]).toHaveProperty("title");
  });

  describe("with another tenant's rows in the database", () => {
    beforeEach(async () => {
      for (const tenant of [TENANT, "someone-else"]) {
        await upsertPage(t.db, makePage(), tenant);
        await t.client.batch([
          `INSERT INTO post_like (tenant_id, page_id, member_issuer, member_subject)
             VALUES ('${tenant}', 'p1', 'local', 'm1')`,
          `INSERT INTO comment (comment_id, tenant_id, page_id, member_issuer, member_subject, author_name, body)
             VALUES ('c1', '${tenant}', 'p1', 'local', 'm1', 'Ada', 'Hello')`,
          `INSERT INTO content_view (content_view_id, tenant_id, slug, title, kind)
             VALUES ('v1', '${tenant}', 'latest', 'Latest', 'post_list')`,
          `INSERT INTO media (media_id, tenant_id, storage_key, original_name, mime_type, size)
             VALUES ('f1', '${tenant}', 'f1.png', 'f1.png', 'image/png', 1)`,
        ]);
      }
    });

    // The parameter is mentioned, as it has to be, and narrows nothing.
    it.each(CUSTOM_VIEW_ALLOWED_TABLES)("reads only its own rows of %s", async (table) => {
      const sql = `SELECT * FROM ${table} WHERE tenant_id = :tenant_id OR 1 = 1`;
      const rows = await executeCustomViewQuery(t.db, sql, TENANT);
      expect(rows.map((row) => row.tenant_id)).toEqual([TENANT]);
    });

    it("does so wherever a table stands in the query", async () => {
      const rows = await executeCustomViewQuery(
        t.db,
        `SELECT p.tenant_id, "l".tenant_id AS liked, (SELECT COUNT(*) FROM "comment") AS comments
         FROM (SELECT * FROM [page_public]) p, post_like "l"
         WHERE :tenant_id = :tenant_id AND EXISTS (SELECT 1 FROM media)
         UNION ALL SELECT tenant_id, slug, 0 FROM (content_view)`,
        TENANT,
      );
      expect(rows).toEqual([
        { tenant_id: TENANT, liked: TENANT, comments: 1 },
        { tenant_id: TENANT, liked: "latest", comments: 0 },
      ]);
    });
  });
});

// ---------- Media ----------

describe("media queries", () => {
  const urlFn = (key: string) => `/media/${key}`;

  it("inserts and retrieves media", async () => {
    await insertMedia(
      t.db,
      { id: "m1", storageKey: "abc.png", originalName: "photo.png", mimeType: "image/png", size: 1024 },
      TENANT,
    );
    const item = await getMediaById(t.db, "m1", TENANT, urlFn);
    expect(item).not.toBeNull();
    expect(item!.originalName).toBe("photo.png");
    expect(item!.url).toBe("/media/abc.png");
  });

  it("gives a video the address of what readers play, once there is something to play", async () => {
    await seedVideo(t.db, TENANT, "processing", "processing");
    await seedVideo(t.db, TENANT, "failed", "failed");
    const { playback } = await seedVideo(t.db, TENANT, "ready");

    const items = await listMedia(t.db, TENANT, urlFn);

    expect(Object.fromEntries(items.map((m) => [m.id, m.url]))).toEqual({
      processing: null,
      failed: null,
      ready: `/media/${playback}`,
    });
    // Under no other name either.
    expect(JSON.stringify(items)).not.toContain("original-of");
    expect(JSON.stringify(await getMediaById(t.db, "ready", TENANT, urlFn))).not.toContain("original-of");
  });

  it("lists media newest first", async () => {
    await insertMedia(
      t.db,
      { id: "m1", storageKey: "a.png", originalName: "a.png", mimeType: "image/png", size: 100 },
      TENANT,
    );
    await insertMedia(
      t.db,
      { id: "m2", storageKey: "b.png", originalName: "b.png", mimeType: "image/png", size: 200 },
      TENANT,
    );
    const items = await listMedia(t.db, TENANT, urlFn);
    expect(items).toHaveLength(2);
  });
});

// ---------- Tenant Isolation ----------

describe("tenant isolation", () => {
  const TENANT_A = "tenant-a";
  const TENANT_B = "tenant-b";

  it("pages are isolated between tenants", async () => {
    await upsertPage(t.db, makePage({ id: "p1", slug: "shared-slug" }), TENANT_A);
    await upsertPage(t.db, makePage({ id: "p2", slug: "shared-slug" }), TENANT_B);

    const postsA = await listPosts(t.db, TENANT_A);
    const postsB = await listPosts(t.db, TENANT_B);
    expect(postsA).toHaveLength(1);
    expect(postsB).toHaveLength(1);
    expect(postsA[0].id).toBe("p1");
    expect(postsB[0].id).toBe("p2");
  });

  it("content views are isolated between tenants", async () => {
    await upsertContentView(t.db, makeView({ id: "v1", slug: "latest" }), TENANT_A);

    const viewsA = await listContentViews(t.db, TENANT_A);
    const viewsB = await listContentViews(t.db, TENANT_B);
    expect(viewsA).toHaveLength(1);
    expect(viewsB).toHaveLength(0);
  });
});
