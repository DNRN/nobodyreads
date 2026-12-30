import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, type TestDb } from "../../test/db.js";
import { makeWav } from "../../test/wav.js";
import { createMediaRoutes } from "../../admin/server/modules/media.js";
import { createUploadSessionRoutes } from "../../admin/server/modules/upload-sessions.js";
import { listMedia } from "../../content/db.js";
import { LocalMediaStorage } from "../storage.js";
import { UPLOAD_CHUNK_BYTES } from "./session.js";
import { uploadInParts, uploadLimits, uploadPicture } from "./client.js";

/**
 * The browser's end of an upload, against the server's real one. What matters:
 * megabytes that arrived are not sent again, and an upload the server won't have
 * doesn't come back, but its reason reaches the author.
 */

const TENANT = "_default";

let t: TestDb;
let dir: string;
let saved: Map<string, string>;
/** What was asked of the server, with "id" for the session's id. */
let asked: string[];
/** Gets between the browser and the server; "lost" drops the answer on its way back. */
let trouble: (request: string) => "offline" | "lost" | Response | undefined;

beforeEach(async () => {
  t = await createTestDb();
  dir = await mkdtemp(join(tmpdir(), "nr-upload-client-"));
  const storage = new LocalMediaStorage(dir);
  await storage.init();
  const app = new Hono();
  const ctx = { db: t.db, storage, tenantId: TENANT, urlPrefix: "", adminBase: "/admin", editorBase: "/admin/editor" };
  app.route("/admin", createUploadSessionRoutes(ctx));
  app.route("/admin", createMediaRoutes(ctx));

  saved = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });

  asked = [];
  trouble = () => undefined;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    init.signal?.throwIfAborted();
    const path = url.replace("/admin/media/upload-session", "").replace(/[0-9a-f-]{36}/, "id");
    const request = `${init.method ?? "GET"} ${path}`;
    asked.push(request);
    const what = trouble(request);
    if (what instanceof Response) return what;
    if (what === "offline") throw new TypeError("Failed to fetch");
    const res = await app.request(url, init);
    if (what === "lost") throw new TypeError("Failed to fetch");
    return res;
  });

  // The pause before trying again.
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((resume: () => void) => setImmediate(resume)) as never);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const sound = makeWav(2 * UPLOAD_CHUNK_BYTES);
/** The same three-part file, as the author would choose it again. */
const episode = () => new File([sound], "episode.wav", { type: "audio/wav", lastModified: 1 });
const library = () => listMedia(t.db, TENANT, (key) => key);

it("puts a file in the library, part by part", async () => {
  const shares: number[] = [];

  const uploaded = await uploadInParts(episode(), { adminBase: "/admin", onProgress: (share) => shares.push(share) });

  expect(await library()).toMatchObject([{ id: uploaded.id, originalName: "episode.wav", size: sound.length }]);
  expect(uploaded.status).toBe("ready");
  expect(shares).toEqual([1 / 3, 2 / 3, 1]);
  expect(saved.size).toBe(0);
});

describe("an upload that is interrupted", () => {
  it("goes on from what arrived when the same file is chosen again", async () => {
    trouble = (request) => (request.endsWith("/parts/2") ? "offline" : undefined);
    await expect(uploadInParts(episode(), { adminBase: "/admin" })).rejects.toThrow(/Choose the same file again/);
    // Tried more than once before giving up.
    expect(asked.filter((r) => r === "PUT /id/parts/2")).toHaveLength(3);

    trouble = () => undefined;
    asked = [];
    await uploadInParts(episode(), { adminBase: "/admin" });

    expect(asked).toEqual(["GET /id", "PUT /id/parts/2", "POST /id/complete"]);
    expect(await library()).toHaveLength(1);
    expect(saved.size).toBe(0);
  });

  it("starts over when the server has cleared it away meanwhile", async () => {
    trouble = (request) => (request.endsWith("/parts/2") ? "offline" : undefined);
    await expect(uploadInParts(episode(), { adminBase: "/admin" })).rejects.toThrow();
    await t.client.execute("DELETE FROM upload_session");

    trouble = () => undefined;
    await uploadInParts(episode(), { adminBase: "/admin" });

    expect(await library()).toHaveLength(1);
  });

  it("gets through a passing failure by itself", async () => {
    let failures = 1;
    trouble = (request) =>
      request.endsWith("/complete") && failures-- > 0 ? Response.json({ error: "busy" }, { status: 502 }) : undefined;

    await uploadInParts(episode(), { adminBase: "/admin" });

    expect(await library()).toHaveLength(1);
  });

  it("is kept when the author's login ran out, and says so", async () => {
    const toLogin = Object.defineProperty(new Response(), "type", { value: "opaqueredirect" });
    trouble = (request) => (request.endsWith("/parts/1") ? toLogin : undefined);

    await expect(uploadInParts(episode(), { adminBase: "/admin" })).rejects.toThrow(/signed out/);

    expect(saved.size).toBe(1);
  });

  it("points at the library when it was the last answer that got lost", async () => {
    let answers = 1;
    trouble = (request) => (request.endsWith("/complete") && answers-- > 0 ? "lost" : undefined);

    await expect(uploadInParts(episode(), { adminBase: "/admin" })).rejects.toThrow(/isn't in your library/);

    expect(await library()).toHaveLength(1);
  });
});

it("forgets a file the server turns down, and passes on why", async () => {
  const notSound = new File(["not a sound"], "episode.wav", { type: "audio/wav", lastModified: 1 });

  await expect(uploadInParts(notSound, { adminBase: "/admin" })).rejects.toThrow(/not a readable audio file/);
  await expect(uploadInParts(notSound, { adminBase: "/admin" })).rejects.toThrow(/not a readable audio file/);

  expect(asked.filter((r) => r === "POST ")).toHaveLength(2);
  expect(saved.size).toBe(0);
});

it("leaves nothing behind when the author cancels", async () => {
  const cancel = new AbortController();
  trouble = (request) => void (request.endsWith("/parts/1") && cancel.abort());

  await expect(uploadInParts(episode(), { adminBase: "/admin", signal: cancel.signal })).rejects.toThrow();

  expect(asked).not.toContain("PUT /id/parts/2");
  await vi.waitFor(async () => expect(await readdir(join(dir, "upload-sessions"), { recursive: true })).toHaveLength(1));
  expect(saved.size).toBe(0);
});

it("uploads a picture, or passes on why the server won't have it", async () => {
  const picture = (hex: string, name: string) => new File([Buffer.from(hex, "hex")], name);

  const url = await uploadPicture(picture("ffd8ffd9", "a.jpg"), "/admin");

  expect(await listMedia(t.db, TENANT, (key) => `/media/${key}`)).toMatchObject([{ url, originalName: "a.jpg" }]);
  await expect(uploadPicture(picture("49492a00", "b.tif"), "/admin")).rejects.toThrow(/Export it as a JPEG/);
  trouble = () => new Response("Bad gateway", { status: 502 });
  await expect(uploadPicture(picture("ffd8ffd9", "c.jpg"), "/admin")).rejects.toThrow("c.jpg couldn't be uploaded");
});

it("knows how large a file may be, for each format that can be uploaded", async () => {
  expect(await uploadLimits("/admin")).toEqual({ audio: "500 MB" });
});
