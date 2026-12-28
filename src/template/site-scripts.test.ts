import { afterEach, beforeEach, expect, it } from "vitest";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Database } from "../db/index.js";
import * as schema from "../db/schema/index.js";
import { siteTemplate, siteTemplateRevision } from "../db/schema/index.js";
import { getSiteTemplate } from "../shared/site-bundle.js";
import { DEFAULT_TENANT_ID } from "../shared/types.js";
import { DEFAULT_TEMPLATE } from "./defaults.js";

/**
 * The scripts that change a site's look from the command line, run as their
 * users run them. What counts is what the site shows afterwards: a revision
 * nobody published changes nothing.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const LIVE = { ...DEFAULT_TEMPLATE, name: "Mine", customJs: "alert(1)" };

let dir: string;
let url: string;

const script = (name: string) =>
  promisify(execFile)(process.execPath, ["--import", "tsx", `scripts/${name}.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: url, TURSO_AUTH_TOKEN: "", TENANT_ID: DEFAULT_TENANT_ID },
  });

async function withDb<T>(use: (db: Database) => Promise<T>): Promise<T> {
  const client = createClient({ url });
  try {
    return await use(drizzle(client, { schema }));
  } finally {
    client.close();
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nr-site-scripts-"));
  url = `file:${join(dir, "blog.db")}`;
  await script("bootstrap-site");
  await withDb(async (db) => {
    const [live] = await db
      .insert(siteTemplateRevision)
      .values([
        { tenantId: DEFAULT_TENANT_ID, template: LIVE, createdAt: "2026-01-01" },
        { tenantId: DEFAULT_TENANT_ID, template: { ...LIVE, name: "Newer draft" }, createdAt: "2026-01-02" },
      ])
      .returning({ id: siteTemplateRevision.revisionId });
    await db.update(siteTemplate).set({ currentRevisionId: live.id });
  });
}, 20_000);

afterEach(() => rm(dir, { recursive: true, force: true }));

it("remove-site-script takes the custom JavaScript off the live site, and nothing else", async () => {
  await script("remove-site-script");

  expect(await withDb((db) => getSiteTemplate(db, DEFAULT_TENANT_ID))).toEqual({ ...LIVE, customJs: "" });
}, 20_000);

it("use-minimal-css puts the default look on the live site", async () => {
  await script("use-minimal-css");

  expect(await withDb((db) => getSiteTemplate(db, DEFAULT_TENANT_ID))).toEqual(DEFAULT_TEMPLATE);
}, 20_000);
