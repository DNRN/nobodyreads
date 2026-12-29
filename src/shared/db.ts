import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as schema from "../db/schema/index.js";
import type { Database } from "../db/index.js";
import { validateCustomQuery } from "../content/custom-view-sql.js";
import { SCHEMA_SQL } from "./schema-sql.generated.js";

// --- Database connection ---

let database: Database | undefined;
let rawClient: Client | undefined;
let dbPromise: Promise<Database> | null = null;

export async function initDb(): Promise<Database> {
  if (dbPromise) return dbPromise;

  dbPromise = (async () => {
    const url = process.env.DATABASE_URL || "file:data/blog.db";

    if (url.startsWith("file:")) {
      const dbPath = url.slice(5);
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    const client = createClient({
      url,
      authToken: process.env.TURSO_AUTH_TOKEN || undefined,
    });

    // Local SQLite only — Turso rejects PRAGMA over the remote protocol.
    if (url.startsWith("file:")) {
      await client.execute("PRAGMA busy_timeout = 5000");
    }

    await client.executeMultiple(SCHEMA_SQL);

    await migrateColumns(client);
    await warnOnDeniedCustomViews(client);

    rawClient = client;
    database = drizzle(client, { schema });

    console.log(`database connected (${url})`);
    return database;
  })();

  return dbPromise;
}

/** Get the Drizzle database instance (undefined if not yet initialized). */
export function getDb(): Database | undefined {
  return database;
}

/** Get the raw libSQL client for queries that need raw SQL (e.g. user-defined queries). */
export function getRawClient(): Client {
  if (!rawClient) throw new Error("Database not initialized");
  return rawClient;
}

/** Add columns that may be missing from older databases. */
async function migrateColumns(client: Client): Promise<void> {
  const migrations = [
    "ALTER TABLE tenant ADD COLUMN display_name TEXT",
    "ALTER TABLE tenant ADD COLUMN avatar_url TEXT",
    "ALTER TABLE tenant ADD COLUMN avatar_color TEXT",
    "ALTER TABLE tenant ADD COLUMN bio TEXT",
    "ALTER TABLE site_template ADD COLUMN current_revision_id INTEGER",
    "ALTER TABLE page ADD COLUMN comments_enabled INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE page ADD COLUMN in_feed INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE comment ADD COLUMN pinned_at TEXT",
    "ALTER TABLE comment ADD COLUMN held_at TEXT",
    "ALTER TABLE page ADD COLUMN access_tier TEXT NOT NULL DEFAULT 'public'",
    "ALTER TABLE page ADD COLUMN price_amount INTEGER",
    "ALTER TABLE media ADD COLUMN duration_seconds INTEGER",
    "ALTER TABLE page ADD COLUMN content_type TEXT",
    "ALTER TABLE page ADD COLUMN audio_media_id TEXT",
    "ALTER TABLE page ADD COLUMN episode_number INTEGER",
    "ALTER TABLE page ADD COLUMN season_number INTEGER",
    "ALTER TABLE page ADD COLUMN video_media_id TEXT",
    "ALTER TABLE media ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'",
    "ALTER TABLE media ADD COLUMN failure_reason TEXT",
    "ALTER TABLE media ADD COLUMN width INTEGER",
    "ALTER TABLE media ADD COLUMN height INTEGER",
    "ALTER TABLE media ADD COLUMN source_media_id TEXT",
    "ALTER TABLE media ADD COLUMN role TEXT",
    "ALTER TABLE media ADD COLUMN processing_run TEXT",
    "ALTER TABLE media ADD COLUMN processing_deadline INTEGER",
  ];
  for (const sql of migrations) {
    try {
      await client.execute(sql);
    } catch {
      // Column already exists — ignore
    }
  }

  // Added together with its backfill, atomically: a post published before this
  // column existed was already emailed under the old first-publish rule, so it
  // must read as emailed or "Email subscribers now" would send it again. Runs
  // only when the ALTER succeeds — a fresh database gets the column from
  // schema.sql and has nothing to backfill.
  try {
    await client.batch(
      [
        "ALTER TABLE page ADD COLUMN notified_at TEXT",
        "UPDATE page SET notified_at = COALESCE(updated, date) WHERE kind = 'post' AND published = 1",
      ],
      "write"
    );
  } catch {
    // Column already exists — ignore
  }

  await migrateContentViewKind(client);
}

/**
 * Warn about stored custom view queries that the table allowlist now rejects.
 *
 * Stored queries are deliberately **not** rewritten: silently editing an
 * author's SQL is worse than telling them it stopped running. `renderCustomView`
 * shows its styled error block on the page, the admin views screen shows a
 * banner, and this warns the operator at boot. The usual fix is
 * `FROM page` → `FROM page_public`.
 *
 * Raw SQL rather than Drizzle so this module stays free of a `content/` import
 * cycle; `custom-view-sql.js` imports nothing from there on purpose.
 */
async function warnOnDeniedCustomViews(client: Client): Promise<void> {
  try {
    const result = await client.execute(
      "SELECT tenant_id, slug, config FROM content_view WHERE kind = 'custom'"
    );

    for (const row of result.rows) {
      let query = "";
      try {
        query = (JSON.parse(String(row.config ?? "{}")) as { query?: string }).query ?? "";
      } catch {
        continue;
      }
      if (!query) continue;

      const error = await validateCustomQuery(query);
      if (!error) continue;

      console.warn(
        `[custom view] "${row.slug}" (tenant ${row.tenant_id}) will not run: ${error}`
      );
    }
  } catch (err) {
    // An audit failure must never stop the server booting.
    console.warn(`[custom view] audit skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Recreate the content_view table if the CHECK constraint doesn't include 'custom'.
 * SQLite does not support ALTER CONSTRAINT, so we recreate the table.
 */
async function migrateContentViewKind(client: Client): Promise<void> {
  const info = await client.execute(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='content_view'"
  );
  if (info.rows.length === 0) return;

  const createSql = info.rows[0].sql as string;
  if (createSql.includes("'custom'")) return;

  await client.executeMultiple(`
    CREATE TABLE content_view_new (
      content_view_id TEXT NOT NULL,
      tenant_id       TEXT NOT NULL DEFAULT '_default',
      slug            TEXT NOT NULL,
      title           TEXT NOT NULL,
      kind            TEXT NOT NULL CHECK(kind IN ('post_list', 'custom')),
      config          TEXT NOT NULL DEFAULT '{}',
      published       INTEGER NOT NULL DEFAULT 0,
      updated         TEXT,
      PRIMARY KEY (content_view_id, tenant_id),
      UNIQUE (slug, tenant_id)
    );
    INSERT INTO content_view_new SELECT * FROM content_view;
    DROP TABLE content_view;
    ALTER TABLE content_view_new RENAME TO content_view;
  `);
}
