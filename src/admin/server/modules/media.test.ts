import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { z } from "zod";
import { createTestDb, type TestDb } from "../../../test/db.js";
import { LocalMediaStorage } from "../../../media/storage.js";
import {
  beginVideoProcessing,
  completeVideoProcessing,
  videoDerivedKeys,
} from "../../../media/video-processing.js";
import { insertMedia, listMedia } from "../../../content/db.js";
import { createMediaRoutes } from "./media.js";
import type { AdminModuleContext, MediaUploadedEvent } from "./types.js";

/**
 * The single-request upload route refuses audio and video: both have to come
 * through the upload session, which checks the bytes, records what a post
 * needs and has a video made playable. A file picker's `accept` filter is not
 * enough — drag-and-drop skips it, and a browser's declared type is a guess.
 */

const TENANT = "_default";

const Failed = z.object({ error: z.string() });

let t: TestDb;
let dir: string;
let storage: LocalMediaStorage;

beforeEach(async () => {
  t = await createTestDb();
  dir = await mkdtemp(join(tmpdir(), "nr-media-"));
  storage = new LocalMediaStorage(dir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function mount(overrides: Partial<AdminModuleContext> = {}): Hono {
  const ctx: AdminModuleContext = {
    db: t.db,
    storage,
    tenantId: TENANT,
    urlPrefix: "",
    adminBase: "/admin",
    editorBase: "/admin/editor",
    ...overrides,
  };
  const app = new Hono();
  app.route("/", createMediaRoutes(ctx));
  return app;
}

function upload(app: Hono, file: File) {
  const body = new FormData();
  body.append("file", file);
  return app.request("/media/upload", {
    method: "POST",
    headers: { Accept: "application/json" },
    body,
  });
}

describe("POST /media/upload", () => {
  it("refuses audio by its declared type", async () => {
    const res = await upload(mount(), new File([new Uint8Array(8)], "ep.mp3", { type: "audio/mpeg" }));

    expect(res.status).toBe(415);
    expect(await listMedia(t.db, TENANT, (k) => k)).toHaveLength(0);
  });

  it("refuses audio by extension when no type was declared", async () => {
    const res = await upload(mount(), new File([new Uint8Array(8)], "ep.m4a"));

    expect(res.status).toBe(415);
  });

  it.each([
    ["by its declared type", new File([new Uint8Array(8)], "clip", { type: "video/mp4" })],
    ["by extension when no type was declared", new File([new Uint8Array(8)], "IMG_1.MOV")],
  ])("refuses video %s", async (_label, file) => {
    const res = await upload(mount(), file);

    expect(res.status).toBe(415);
    expect(Failed.parse(await res.json()).error).toBe("Video can't be uploaded here.");
    expect(await listMedia(t.db, TENANT, (k) => k)).toHaveLength(0);
  });

  it("points at the create menu only where its entry is", async () => {
    const audio = () => new File([new Uint8Array(8)], "ep.mp3", { type: "audio/mpeg" });
    const video = new File([new Uint8Array(8)], "clip.mp4", { type: "video/mp4" });
    const videoPipeline = { accept: () => ({ ok: true as const }), start: () => {} };

    const offered = await upload(mount(), audio());
    const videoOffered = await upload(mount({ videoPipeline }), video);
    const notOffered = await upload(mount({ offeredFormats: () => ["text"] }), audio());

    expect(Failed.parse(await offered.json()).error).toContain("New post ▾ → Audio episode");
    expect(Failed.parse(await videoOffered.json()).error).toContain("New post ▾ → Video");
    expect(Failed.parse(await notOffered.json()).error).toBe("Audio can't be uploaded here.");
  });

  it("still stores images", async () => {
    const res = await upload(mount(), new File([new Uint8Array(8)], "cover.png", { type: "image/png" }));

    expect(res.status).toBe(200);
    expect(await listMedia(t.db, TENANT, (k) => k)).toHaveLength(1);
  });

  it("stores a photo without what the phone wrote into it, and shows the host only that", async () => {
    const fixtures = join(import.meta.dirname, "../../../media/upload/fixtures");
    const plain = await readFile(join(fixtures, "plain.jpg"));
    const phone = new File([await readFile(join(fixtures, "phone.jpg"))], "IMG_1.jpg", { type: "image/jpeg" });
    const seen: MediaUploadedEvent[] = [];

    const res = await upload(mount({ onMediaUploaded: (event) => void seen.push(event) }), phone);

    expect(res.status).toBe(200);
    const [stored] = await listMedia(t.db, TENANT, (k) => k);
    expect((await readFile(join(dir, stored.url!))).equals(plain)).toBe(true);
    expect(stored.size).toBe(plain.length);
    expect(seen.map((event) => [event.size, event.data?.equals(plain)])).toEqual([[plain.length, true]]);
  });

  it("refuses a picture it can't clean, and says why", async () => {
    const scan = new File([Buffer.from("49492a0008000000", "hex")], "scan.tif", { type: "image/tiff" });

    const res = await upload(mount(), scan);

    expect(res.status).toBe(422);
    expect(Failed.parse(await res.json()).error).toMatch(/Export it as a JPEG/);
    expect(await listMedia(t.db, TENANT, (k) => k)).toHaveLength(0);
  });
});

describe("a post's video in the library", () => {
  const probe = {
    container: "mp4", videoCodec: "hevc", h264Profile: null, audioCodec: null,
    width: 1920, height: 1080, durationSeconds: 12,
  } as const;
  let run: string;

  beforeEach(async () => {
    const start = (event: { run: string }) => {
      run = event.run;
    };
    await storage.put("v1.mp4", Buffer.from("original"), "video/mp4");
    await beginVideoProcessing(t.db, { accept: () => ({ ok: true }), start }, 60_000, {
      tenantId: TENANT, mediaId: "v1", keyPrefix: "", storageKey: "v1.mp4",
      originalName: "IMG_1.MOV", mimeType: "video/mp4", size: 8, probe,
    });
  });

  const status = (id: string, app = mount()) => app.request(`/media/${id}/status`);

  it("reports how it is going, down to the poster", async () => {
    expect(await (await status("v1")).json()).toMatchObject({ status: "processing", posterUrl: null });

    await completeVideoProcessing(t.db, storage, {
      tenantId: TENANT, mediaId: "v1", run, keyPrefix: "", width: 1920, height: 1080,
      durationSeconds: 12, playbackSize: 5, posterSize: 5,
    });

    expect(await (await status("v1")).json()).toEqual({
      id: "v1", status: "ready", failureReason: null, durationSeconds: 12, width: 1920, height: 1080,
      posterUrl: `/media/${videoDerivedKeys("", "v1", run).poster}`,
    });
  });

  it("is reported only to its own site", async () => {
    expect((await status("v1", mount({ tenantId: "someone-else" }))).status).toBe(404);
    expect((await status("unknown")).status).toBe(404);
  });

  it("goes for good when deleted, files and all, but not through another site", async () => {
    const { playback, poster } = videoDerivedKeys("", "v1", run);
    await storage.put(playback, Buffer.from("made"), "video/mp4");
    await storage.put(poster, Buffer.from("made"), "image/jpeg");

    await mount({ tenantId: "someone-else" }).request("/media/delete/v1", { method: "POST" });
    expect(await text((await storage.openRead(playback))!)).toBe("made");

    const res = await mount().request("/media/delete/v1", { method: "POST" });

    expect(res.status).toBe(302);
    expect(await listMedia(t.db, TENANT, (k) => k)).toEqual([]);
    for (const key of ["v1.mp4", playback, poster]) expect(await storage.openRead(key)).toBeNull();
  });

  it("stays in the library, and its author hears so, when storage won't delete it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(storage, "delete").mockRejectedValue(new Error("403"));

    const res = await mount().request("/media/delete/v1", { method: "POST" });

    expect(res.headers.get("location")).toBe("/admin/media?error=delete");
    expect((await listMedia(t.db, TENANT, (k) => k)).map((m) => m.id)).toEqual(["v1"]);
  });

  it("deletes an ordinary file as before", async () => {
    await storage.put("a.png", Buffer.from("png"), "image/png");
    await insertMedia(t.db, { id: "img", storageKey: "a.png", originalName: "a.png", mimeType: "image/png", size: 3 }, TENANT);

    await mount().request("/media/delete/img", { method: "POST" });

    expect((await listMedia(t.db, TENANT, (k) => k)).map((m) => m.id)).toEqual(["v1"]);
    expect(await storage.openRead("a.png")).toBeNull();
  });
});
