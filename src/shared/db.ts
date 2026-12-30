import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as schema from "../db/schema/index.js";
import type { Database } from "../db/index.js";
import { validateCustomQuery } from "../content/custom-view-sql.js";
import { createDatabaseFetch } from "./db-fetch.js";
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
      fetch: createDatabaseFetch(),
    });

    // Local SQLite only — Turso rejects PRAGMA over the remote protocol.
    if (url.startsWith("file:")) {
      await client.execute("PRAGMA busy_timeout = 5000");
    }

    // Each request to a hosted database keeps the first visitor waiting, so a
    // database that is up to date gets away with three. One after the other: a
    // second connection would take longer to open than a request does.
    await client.executeMultiple(SCHEMA_SQL);
    await migrate(client);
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

/** Columns added to a table after its first release, for databases that already have it. */
const ADDED_COLUMNS: Record<string, Record<string, string>> = {
  tenant: {
    display_name: "TEXT",
    avatar_url: "TEXT",
    avatar_color: "TEXT",
    bio: "TEXT",
  },
  site_template: {
    current_revision_id: "INTEGER",
  },
  page: {
    comments_enabled: "INTEGER NOT NULL DEFAULT 1",
    in_feed: "INTEGER NOT NULL DEFAULT 1",
    access_tier: "TEXT NOT NULL DEFAULT 'public'",
    price_amount: "INTEGER",
    content_type: "TEXT",
    audio_media_id: "TEXT",
    episode_number: "INTEGER",
    season_number: "INTEGER",
    video_media_id: "TEXT",
    notified_at: "TEXT",
  },
  comment: {
    pinned_at: "TEXT",
    held_at: "TEXT",
  },
  media: {
    duration_seconds: "INTEGER",
    status: "TEXT NOT NULL DEFAULT 'ready'",
    failure_reason: "TEXT",
    width: "INTEGER",
    height: "INTEGER",
    source_media_id: "TEXT",
    role: "TEXT",
    processing_run: "TEXT",
    processing_deadline: "INTEGER",
  },
};

/**
 * A post published before `notified_at` existed was already emailed under the
 * old first-publish rule, so it must read as emailed or "Email subscribers now"
 * would send it again.
 */
const BACKFILL_NOTIFIED_AT =
  "UPDATE page SET notified_at = COALESCE(updated, date) WHERE kind = 'post' AND published = 1";

/** SQLite cannot change a CHECK, so allowing 'custom' views takes a new table. */
const ALLOW_CUSTOM_VIEWS = [
  `CREATE TABLE content_view_new (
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
  )`,
  "INSERT INTO content_view_new SELECT * FROM content_view",
  "DROP TABLE content_view",
  "ALTER TABLE content_view_new RENAME TO content_view",
];

/**
 * Bring a database made by an earlier version up to date, all or nothing.
 *
 * A failure stops the start. Going on would mean serving pages from tables that
 * lack what the code expects.
 */
async function migrate(client: Client): Promise<void> {
  const statements = await pendingMigrations(client);
  if (statements.length === 0) return;

  try {
    await client.batch(statements, "write");
  } catch (err) {
    if (!/duplicate column name/i.test(String(err))) throw err;
    // Another server that started at the same moment was quicker. See what is left.
    return migrate(client);
  }
}

async function pendingMigrations(client: Client): Promise<string[]> {
  const tables = Object.keys(ADDED_COLUMNS);
  const [contentView, ...current] = await client.batch(
    [
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'content_view'",
      ...tables.map((table) => `SELECT * FROM ${table} LIMIT 0`),
    ],
    "read"
  );

  const statements: string[] = [];
  for (const [i, table] of tables.entries()) {
    for (const [column, type] of Object.entries(ADDED_COLUMNS[table])) {
      if (current[i].columns.includes(column)) continue;
      statements.push(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      if (column === "notified_at") statements.push(BACKFILL_NOTIFIED_AT);
    }
  }
  if (!String(contentView.rows[0].sql).includes("'custom'")) statements.push(...ALLOW_CUSTOM_VIEWS);
  return statements;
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
