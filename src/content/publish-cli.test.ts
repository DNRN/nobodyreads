import { afterEach, beforeEach, expect, it } from "vitest";
import { createClient, type Client } from "@libsql/client";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/**
 * `npm run post`, run as its users run it. A file is published again whenever
 * it is edited, and the author may have been in the admin since.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const run = promisify(execFile);

let dir: string;
let url: string;
let client: Client;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nr-publish-"));
  url = `file:${join(dir, "blog.db")}`;
  client = createClient({ url });
});

afterEach(async () => {
  client.close();
  await rm(dir, { recursive: true, force: true });
});

async function publish(frontmatter: string, body: string): Promise<void> {
  const file = join(dir, "post.md");
  await writeFile(
    file,
    `---\ntitle: Drying mushrooms\nslug: drying\ndate: 2026-01-01\nexcerpt: How.\npublished: true\n${frontmatter}---\n${body}\n`,
  );
  await run(process.execPath, ["--import", "tsx", "scripts/publish.ts", file], {
    cwd: ROOT,
    // No email config: nobody may be mailed from a developer's own setup.
    env: { ...process.env, DATABASE_URL: url, TURSO_AUTH_TOKEN: "", TENANT_ID: "_default", EMAIL_CONFIG: join(dir, "none.json") },
  });
}

const stored = async () => (await client.execute("SELECT * FROM page WHERE slug = 'drying'")).rows[0];

it("updates the post from its file, and leaves what only the admin can set", async () => {
  await publish("tags: [autumn]\nnav: { label: Drying, order: 1 }\n", "Slice them thin.");
  expect(await stored()).toMatchObject({ access_tier: "public", comments_enabled: 1, in_feed: 1, published: 1 });
  await client.execute(
    `UPDATE page SET access_tier = 'paid', price_amount = 300, comments_enabled = 0, in_feed = 0,
       content_type = 'audio', audio_media_id = 'm-audio', episode_number = 3`,
  );

  await publish("", "Slice them thin, and keep the heat low.");

  expect(await stored()).toMatchObject({
    content: "Slice them thin, and keep the heat low.",
    tags: "[]",
    nav_label: null,
    access_tier: "paid",
    price_amount: 300,
    comments_enabled: 0,
    in_feed: 0,
    content_type: "audio",
    audio_media_id: "m-audio",
    episode_number: 3,
  });
}, 20_000);

it.each([
  ["turn an episode into a page", 1, "kind: page\n", "switch the episode to text in the admin before making it a page"],
  ["publish an episode, whose audio may be missing", 0, "", "publish the episode in the admin"],
])("won't %s", async (_label, published, frontmatter, reason) => {
  await publish("", "Listen.");
  await client.execute({ sql: "UPDATE page SET content_type = 'audio', published = ?", args: [published] });

  await expect(publish(frontmatter, "Listen.")).rejects.toMatchObject({ stderr: expect.stringContaining(reason) });

  expect(await stored()).toMatchObject({ kind: "post", content_type: "audio", published });
}, 20_000);
