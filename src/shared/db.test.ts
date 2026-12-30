import { createClient, type Client } from "@libsql/client";
import { Sqlite3Client } from "@libsql/client/sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../test/db.js";

/** The tables that gained columns since, as they were first released, with some content. */
const FIRST_RELEASE = `
  CREATE TABLE tenant (
    id TEXT PRIMARY KEY, nickname TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE page (
    page_id TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT '_default', slug TEXT NOT NULL,
    title TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', excerpt TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]', date TEXT NOT NULL, updated TEXT,
    published INTEGER NOT NULL DEFAULT 0, scripts TEXT, seo TEXT,
    kind TEXT NOT NULL CHECK(kind IN ('home','page','post')), nav_label TEXT, nav_order INTEGER,
    PRIMARY KEY (page_id, tenant_id), UNIQUE (slug, kind, tenant_id)
  );
  CREATE TABLE content_view (
    content_view_id TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT '_default', slug TEXT NOT NULL,
    title TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('post_list')),
    config TEXT NOT NULL DEFAULT '{}', published INTEGER NOT NULL DEFAULT 0, updated TEXT,
    PRIMARY KEY (content_view_id, tenant_id), UNIQUE (slug, tenant_id)
  );
  CREATE TABLE site_template (
    tenant_id TEXT PRIMARY KEY DEFAULT '_default', template TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE media (
    media_id TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT '_default', storage_key TEXT NOT NULL,
    original_name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (media_id, tenant_id)
  );
  CREATE TABLE comment (
    comment_id TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT '_default', page_id TEXT NOT NULL,
    parent_id TEXT, member_issuer TEXT NOT NULL, member_subject TEXT NOT NULL,
    author_name TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT, deleted_at TEXT, PRIMARY KEY (comment_id, tenant_id)
  );
  INSERT INTO page (page_id, slug, title, kind, date, updated, published) VALUES
    ('1', 'edited', 'Edited', 'post', '2026-02-01', '2026-02-03', 1),
    ('2', 'untouched', 'Untouched', 'post', '2026-02-02', NULL, 1),
    ('3', 'draft', 'Draft', 'post', '2026-02-02', NULL, 0),
    ('4', 'about', 'About', 'page', '2026-02-02', NULL, 1);
  INSERT INTO content_view (content_view_id, slug, title, kind) VALUES ('v', 'latest', 'Latest', 'post_list');
`;

let dir: string;
let existing: Client;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nobodyreads-db-"));
  const url = `file:${join(dir, "blog.db")}`;
  vi.stubEnv("DATABASE_URL", url);
  vi.spyOn(console, "log").mockImplementation(() => {});
  existing = createClient({ url });
});

afterEach(() => {
  existing.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true });
});

/** A server that hasn't started yet. The module keeps one database for the life of a process. */
async function server() {
  vi.resetModules();
  return import("./db.js");
}

async function columnsOf(client: Client, table: string): Promise<string[]> {
  return [...(await client.execute(`SELECT * FROM ${table} LIMIT 0`)).columns].sort();
}

/** Every table and view with its columns. */
async function shape(client: Client): Promise<Record<string, string[]>> {
  const { rows } = await client.execute("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name");
  const names = rows.map((row) => String(row.name));
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await columnsOf(client, name)])));
}

describe("starting on a database from the first release", () => {
  beforeEach(() => existing.executeMultiple(FIRST_RELEASE));

  it("gives it every column a new database has", async () => {
    await (await server()).initDb();

    expect(await shape(existing)).toEqual(await shape((await createTestDb()).client));
  });

  it("marks posts that were already published as emailed, and nothing else", async () => {
    await (await server()).initDb();

    const pages = await existing.execute("SELECT slug, notified_at FROM page ORDER BY page_id");
    expect(pages.rows.map((row) => [row.slug, row.notified_at])).toEqual([
      ["edited", "2026-02-03"],
      ["untouched", "2026-02-02"],
      ["draft", null],
      ["about", null],
    ]);
  });

  it("allows custom views and keeps the ones there are", async () => {
    await (await server()).initDb();

    await existing.execute(
      "INSERT INTO content_view (content_view_id, slug, title, kind) VALUES ('c', 'mine', 'Mine', 'custom')"
    );
    const views = await existing.execute("SELECT slug FROM content_view ORDER BY slug");
    expect(views.rows.map((row) => row.slug)).toEqual(["latest", "mine"]);
  });

  it("works when two servers start at the same moment", async () => {
    const [one, other] = [await server(), await server()];

    await Promise.all([one.initDb(), other.initDb()]);

    expect(await shape(existing)).toEqual(await shape((await createTestDb()).client));
  });

  it("refuses to start when an update fails, and leaves nothing half done", async () => {
    await existing.execute(
      "CREATE TRIGGER no_updates BEFORE UPDATE ON page BEGIN SELECT RAISE(ABORT, 'page is read-only'); END"
    );

    await expect((await server()).initDb()).rejects.toThrow("page is read-only");

    expect(await columnsOf(existing, "tenant")).not.toContain("bio");
    expect(await columnsOf(existing, "page")).not.toContain("notified_at");
  });
});

it("asks an up-to-date database for no more than it must", async () => {
  await (await server()).initDb();
  const requests = (["execute", "batch", "executeMultiple"] as const).map((method) =>
    vi.spyOn(Sqlite3Client.prototype, method)
  );

  await (await server()).initDb();

  // The schema, what is there, the custom views, and a setting that only a local file gets.
  expect(requests.flatMap((request) => request.mock.calls)).toHaveLength(4);
});
