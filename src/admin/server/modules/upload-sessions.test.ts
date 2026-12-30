import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createTestDb, type TestDb } from "../../../test/db.js";
import { makeWav, WAV_SAMPLE_RATE as SAMPLE_RATE } from "../../../test/wav.js";
import { LocalMediaStorage } from "../../../media/storage.js";
import { media, uploadSession } from "../../../media/schema.js";
import { UPLOAD_CHUNK_BYTES, discardUploadSessions } from "../../../media/upload/session.js";
import { passthroughVideoPipeline } from "../../../media/video-passthrough.js";
import type { VideoPipeline, VideoProcessingEvent } from "../../../media/video-processing.js";
import { listMedia } from "../../../content/db.js";
import type { PostFormat } from "../../../content/types.js";
import { createUploadSessionRoutes } from "./upload-sessions.js";
import type { AdminModuleContext, MediaUploadedEvent } from "./types.js";

/**
 * The chunked upload protocol end to end, on real local storage: what reaches
 * the media library, what is left on disk, and what a client can retry.
 */

const TENANT = "_default";

const Started = z.object({ sessionId: z.string(), chunkBytes: z.number(), partCount: z.number() });
const Completed = z.object({ id: z.string(), durationSeconds: z.number() });
const Failed = z.object({ error: z.string() });

let t: TestDb;
let dir: string;
let storage: LocalMediaStorage;
let events: MediaUploadedEvent[];

beforeEach(async () => {
  t = await createTestDb();
  dir = await mkdtemp(join(tmpdir(), "nr-upload-"));
  storage = new LocalMediaStorage(dir);
  await storage.init();
  events = [];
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
    keyPrefix: "tenants/t1/",
    onMediaUploaded: (e) => {
      events.push(e);
    },
    ...overrides,
  };
  const app = new Hono();
  app.route("/", createUploadSessionRoutes(ctx));
  return app;
}

function start(app: Hono, body: { filename: string; mimeType: string; size: number }) {
  return app.request("/media/upload-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function startWav(app: Hono, file: Buffer, mimeType = "audio/wav") {
  const res = await start(app, { filename: "episode.wav", mimeType, size: file.length });
  expect(res.status).toBe(201);
  return Started.parse(await res.json());
}

function putPart(app: Hono, sessionId: string, n: number, bytes: Buffer) {
  return app.request(`/media/upload-session/${sessionId}/parts/${n}`, {
    method: "PUT",
    body: bytes,
  });
}

function complete(app: Hono, sessionId: string) {
  return app.request(`/media/upload-session/${sessionId}/complete`, { method: "POST" });
}

function partsDir(sessionId: string): string {
  return join(dir, "tenants/t1/upload-sessions", sessionId);
}

/** Start a session for `file` and send every part. Returns the session id. */
async function uploadAllParts(app: Hono, file: Buffer, mimeType = "audio/wav") {
  const { sessionId, chunkBytes, partCount } = await startWav(app, file, mimeType);
  for (let n = 0; n < partCount; n++) {
    const res = await putPart(app, sessionId, n, file.subarray(n * chunkBytes, (n + 1) * chunkBytes));
    expect(res.status).toBe(200);
  }
  return sessionId;
}

describe("chunked upload sessions", () => {
  it("assembles a multi-part file byte-for-byte into the media library", async () => {
    const app = mount();
    const file = makeWav(UPLOAD_CHUNK_BYTES + 1_000_000);
    const sessionId = await uploadAllParts(app, file);

    const res = await complete(app, sessionId);

    expect(res.status).toBe(201);
    const item = Completed.parse(await res.json());
    expect(item.durationSeconds).toBe(Math.round((file.length - 44) / SAMPLE_RATE));

    const [stored] = await t.db.select().from(media);
    expect(stored).toMatchObject({
      mediaId: item.id,
      mimeType: "audio/wav",
      size: file.length,
      durationSeconds: item.durationSeconds,
    });
    expect(stored.storageKey).toMatch(/^tenants\/t1\/[\w-]+\.wav$/);
    expect((await readFile(join(dir, stored.storageKey))).equals(file)).toBe(true);
    // No part objects survive a successful assembly.
    expect(existsSync(partsDir(sessionId))).toBe(false);
  });

  it("tells the host about the upload without handing it the bytes", async () => {
    const app = mount();
    const sessionId = await uploadAllParts(app, makeWav(SAMPLE_RATE * 2));

    await complete(app, sessionId);
    // The hook is fire-and-forget; let it run before looking.
    await setImmediate();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ mimeType: "audio/wav", durationSeconds: 2 });
    expect(events[0].data).toBeUndefined();
  });

  it("accepts a re-sent part and records it once", async () => {
    const app = mount();
    const file = makeWav(SAMPLE_RATE * 2);
    const sessionId = await uploadAllParts(app, file);

    expect((await putPart(app, sessionId, 0, file)).status).toBe(200);

    expect((await complete(app, sessionId)).status).toBe(201);
    expect(await listMedia(t.db, TENANT, (k) => k)).toHaveLength(1);
  });

  it("rejects a part whose length is not exactly the part's share", async () => {
    const app = mount();
    const file = makeWav(SAMPLE_RATE);
    const { sessionId } = await startWav(app, file);

    const res = await putPart(app, sessionId, 0, file.subarray(1));

    expect(res.status).toBe(400);
  });

  it("rejects a part number outside the file", async () => {
    const app = mount();
    const file = makeWav(SAMPLE_RATE);
    const { sessionId } = await startWav(app, file);

    expect((await putPart(app, sessionId, 1, file)).status).toBe(400);
    expect((await putPart(app, sessionId, -1, file)).status).toBe(400);
  });

  it("refuses to complete early, and stays open so the missing part can follow", async () => {
    const app = mount();
    const file = makeWav(UPLOAD_CHUNK_BYTES + 1000);
    const { sessionId } = await startWav(app, file);
    await putPart(app, sessionId, 0, file.subarray(0, UPLOAD_CHUNK_BYTES));

    expect((await complete(app, sessionId)).status).toBe(409);

    await putPart(app, sessionId, 1, file.subarray(UPLOAD_CHUNK_BYTES));
    expect((await complete(app, sessionId)).status).toBe(201);
  });

  it("lets only one of two completes win", async () => {
    const app = mount();
    const sessionId = await uploadAllParts(app, makeWav(SAMPLE_RATE));

    const [a, b] = await Promise.all([complete(app, sessionId), complete(app, sessionId)]);

    expect([a.status, b.status].sort()).toEqual([201, 404]);
    expect(await listMedia(t.db, TENANT, (k) => k)).toHaveLength(1);
  });

  it("rejects a file that is not what it was declared as, and cleans up its parts", async () => {
    const app = mount();
    const sessionId = await uploadAllParts(app, makeWav(SAMPLE_RATE), "audio/mpeg");

    const res = await complete(app, sessionId);

    expect(res.status).toBe(422);
    expect(Failed.parse(await res.json()).error).toContain("audio/wav");
    expect(await listMedia(t.db, TENANT, (k) => k)).toHaveLength(0);
    expect(await readdir(partsDir(sessionId))).toEqual([]);
  });

  it("still says why a file is rejected, or that it is cancelled, when its parts won't go yet", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = mount();
    const rejected = await uploadAllParts(app, makeWav(SAMPLE_RATE), "audio/mpeg");
    const cancelled = await uploadAllParts(app, makeWav(SAMPLE_RATE));
    vi.spyOn(storage, "delete").mockRejectedValue(new Error("403"));

    const res = await complete(app, rejected);

    expect(res.status).toBe(422);
    expect(Failed.parse(await res.json()).error).toContain("audio/wav");
    expect((await app.request(`/media/upload-session/${cancelled}`, { method: "DELETE" })).status).toBe(204);
    // What the sweep goes by.
    expect(await t.db.select().from(uploadSession)).toHaveLength(2);
  });

  it("refuses an unsupported type before anything is stored", async () => {
    const res = await start(mount(), { filename: "a.flac", mimeType: "audio/flac", size: 100 });

    expect(res.status).toBe(415);
  });

  it("refuses a file over the configured cap", async () => {
    const app = mount({ maxUploadBytes: 1_000_000 });

    const res = await start(app, { filename: "a.wav", mimeType: "audio/wav", size: 1_000_001 });

    expect(res.status).toBe(413);
    expect(Failed.parse(await res.json()).error).toContain("1 MB");
  });

  it("refuses a file the storage backend could not assemble", async () => {
    // A backend that joins at most one part cannot take a two-part file.
    const oneParter = Object.assign(new LocalMediaStorage(dir), { maxParts: 1 });
    const app = mount({ storage: oneParter });

    const res = await start(app, {
      filename: "a.wav",
      mimeType: "audio/wav",
      size: UPLOAD_CHUNK_BYTES + 1,
    });

    expect(res.status).toBe(413);
    expect(Failed.parse(await res.json()).error).toMatch(/larger than the \d+ MB limit/);
  });

  it("says beforehand what it takes and how large, for the formats on offer", async () => {
    const videoPipeline: VideoPipeline = { accept: () => ({ ok: true }), start: () => {} };
    const Limits = z.object({ maxBytes: z.record(z.string(), z.number()) });
    const maxBytes = async (overrides: Partial<AdminModuleContext>) => {
      const res = await mount(overrides).request("/media/upload-session");
      return Limits.parse(await res.json()).maxBytes;
    };

    expect(await maxBytes({ maxUploadBytes: 1_000_000 })).toEqual({ audio: 1_000_000 });
    expect(await maxBytes({ videoPipeline, maxVideoUploadBytes: 5_000_000, offeredFormats: () => ["video"] })).toEqual({
      video: 5_000_000,
    });
    const oneParter = Object.assign(new LocalMediaStorage(dir), { maxParts: 1 });
    expect(await maxBytes({ videoPipeline, storage: oneParter })).toEqual({
      audio: UPLOAD_CHUNK_BYTES,
      video: UPLOAD_CHUNK_BYTES,
    });
  });

  it("aborts a session and deletes what it uploaded", async () => {
    const app = mount();
    const file = makeWav(SAMPLE_RATE);
    const { sessionId } = await startWav(app, file);
    await putPart(app, sessionId, 0, file);

    const res = await app.request(`/media/upload-session/${sessionId}`, { method: "DELETE" });

    expect(res.status).toBe(204);
    expect(await readdir(partsDir(sessionId))).toEqual([]);
    expect((await complete(app, sessionId)).status).toBe(404);
  });

  it("sweeps sessions abandoned for over a day when a new one starts", async () => {
    const app = mount();
    const file = makeWav(SAMPLE_RATE);
    const old = await startWav(app, file);
    await putPart(app, old.sessionId, 0, file);
    const dayAndAHourAgo = Math.floor(Date.now() / 1000) - 25 * 60 * 60;
    await t.db
      .update(uploadSession)
      .set({ createdAt: dayAndAHourAgo })
      .where(eq(uploadSession.sessionId, old.sessionId));

    await startWav(app, file);

    expect(await readdir(partsDir(old.sessionId))).toEqual([]);
    expect((await putPart(app, old.sessionId, 0, file)).status).toBe(404);
  });

  it("sweeps the rest when the parts of one won't go", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = mount();
    const file = makeWav(SAMPLE_RATE);
    const [stuck, other] = [await uploadAllParts(app, file), await uploadAllParts(app, file)];
    await t.db.update(uploadSession).set({ createdAt: 1 });
    const works = storage.delete.bind(storage);
    vi.spyOn(storage, "delete").mockImplementation(async (key) => {
      if (key.includes(stuck)) throw new Error("403");
      await works(key);
    });

    const { sessionId: started } = await startWav(app, file);

    expect(await readdir(partsDir(other))).toEqual([]);
    const left = async () => (await t.db.select().from(uploadSession)).map((row) => row.sessionId);
    expect((await left()).sort()).toEqual([stuck, started].sort());

    // A host deleting an account discards them itself, and has to hear of it.
    await expect(discardUploadSessions(t.db, storage, "tenants/t1/", TENANT)).rejects.toThrow("1 of 2 uploads");
    expect(await left()).toEqual([stuck]);
  });

  it("tells a client that comes back which parts it still has to send", async () => {
    const app = mount();
    const file = makeWav(UPLOAD_CHUNK_BYTES * 2 + 1000);
    const { sessionId } = await startWav(app, file);
    await putPart(app, sessionId, 2, file.subarray(UPLOAD_CHUNK_BYTES * 2));
    await putPart(app, sessionId, 0, file.subarray(0, UPLOAD_CHUNK_BYTES));

    const res = await app.request(`/media/upload-session/${sessionId}`);

    expect(await res.json()).toEqual({
      sessionId,
      chunkBytes: UPLOAD_CHUNK_BYTES,
      partCount: 3,
      receivedParts: [0, 2],
    });
    expect((await app.request("/media/upload-session/unknown")).status).toBe(404);
  });
});

/**
 * Video takes the same road as audio up to `complete`, then belongs to the
 * host's pipeline. Which sites offer it is the host's call, per request.
 */
describe("video uploads", () => {
  const fixture = (name: string) =>
    readFile(join(import.meta.dirname, "../../../media/upload/fixtures", name));

  const Refused = Failed.extend({ maxUploadBytes: z.number().optional() });
  const Video = z.object({
    id: z.string(),
    mimeType: z.string(),
    status: z.enum(["ready", "processing", "failed"]),
    failureReason: z.string().nullable(),
    width: z.number(),
    height: z.number(),
    durationSeconds: z.number(),
  });

  /** A pipeline that takes everything and remembers what it was handed. */
  function recorder(overrides: Partial<VideoPipeline> = {}) {
    const started: VideoProcessingEvent[] = [];
    const pipeline: VideoPipeline = {
      accept: () => ({ ok: true }),
      start: (event) => void started.push(event),
      ...overrides,
    };
    return { started, pipeline };
  }

  async function uploadVideo(app: Hono, name: string, mimeType: string) {
    const file = await fixture(name);
    const res = await start(app, { filename: name, mimeType, size: file.length });
    expect(res.status).toBe(201);
    const { sessionId } = Started.parse(await res.json());
    expect((await putPart(app, sessionId, 0, file)).status).toBe(200);
    return { sessionId, file };
  }

  it("stores a playable MOV as MP4, ready at once with the passthrough pipeline", async () => {
    const app = mount({ videoPipeline: passthroughVideoPipeline({ db: t.db, storage }) });
    const { sessionId, file } = await uploadVideo(app, "portrait.mov", "video/quicktime");

    const res = await complete(app, sessionId);

    expect(res.status).toBe(201);
    const video = Video.parse(await res.json());
    expect(video).toMatchObject({
      status: "ready", mimeType: "video/mp4", width: 54, height: 96, durationSeconds: 3,
    });
    const [stored] = await t.db.select().from(media);
    expect(stored).toMatchObject({ mediaId: video.id, role: "source", originalName: "portrait.mov" });
    expect(stored.storageKey).toMatch(/^tenants\/t1\/[\w-]+\.mp4$/);
    // The address of what a video is processed into has its id in it. The
    // original, with the place it was recorded, mustn't be found from there.
    expect(stored.storageKey).not.toContain(video.id);
    expect((await readFile(join(dir, stored.storageKey))).equals(file)).toBe(true);
    expect(existsSync(partsDir(sessionId))).toBe(false);
  });

  it("hands the video to the pipeline once, stored and described, and answers while it works", async () => {
    const { started, pipeline } = recorder();
    const app = mount({ videoPipeline: pipeline });
    const { sessionId } = await uploadVideo(app, "hevc.mov", "video/quicktime");

    const [a, b] = await Promise.all([complete(app, sessionId), complete(app, sessionId)]);

    const answer = await (a.status === 201 ? a : b).text();
    const video = Video.parse(JSON.parse(answer));
    expect(video.status).toBe("processing");
    // The address of the original stays with the host.
    expect(answer).not.toContain(started[0].storageKey);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      tenantId: TENANT,
      mediaId: video.id,
      keyPrefix: "tenants/t1/",
      probe: { container: "quicktime", videoCodec: "hevc" },
    });
    expect(existsSync(join(dir, started[0].storageKey))).toBe(true);
    await setImmediate();
    expect(events).toHaveLength(1);
  });

  it("keeps the upload but says so when processing can't start", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { pipeline } = recorder({
      start: () => {
        throw new Error("no permission to run the job");
      },
    });
    const app = mount({ videoPipeline: pipeline });
    const { sessionId } = await uploadVideo(app, "hevc.mov", "video/quicktime");

    const video = Video.parse(await (await complete(app, sessionId)).json());

    expect(video).toMatchObject({
      status: "failed",
      failureReason: "We couldn't start processing this video.",
    });
  });

  it("passes on the pipeline's refusal, and stores nothing", async () => {
    const app = mount({ videoPipeline: passthroughVideoPipeline({ db: t.db, storage }) });
    const { sessionId } = await uploadVideo(app, "hevc.mov", "video/quicktime");

    const res = await complete(app, sessionId);

    expect(res.status).toBe(422);
    expect(Refused.parse(await res.json()).error).toContain("Most Compatible");
    expect(await listMedia(t.db, TENANT, (k) => k)).toEqual([]);
    expect(await readdir(join(dir, "tenants/t1"))).toEqual(["upload-sessions"]);
    expect(await readdir(partsDir(sessionId))).toEqual([]);
  });

  it("keeps the parts when storage fails during the check, so finishing can be tried again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = mount({ videoPipeline: recorder().pipeline });
    const { sessionId } = await uploadVideo(app, "hevc.mov", "video/quicktime");
    const outage = vi.spyOn(storage, "openRead").mockRejectedValue(new Error("503"));

    expect((await complete(app, sessionId)).status).toBe(502);
    outage.mockRestore();

    expect((await complete(app, sessionId)).status).toBe(201);
  });

  it("has a cap of its own", async () => {
    const app = mount({
      videoPipeline: recorder().pipeline,
      maxUploadBytes: 1_000_000,
      maxVideoUploadBytes: 2_000_000_000,
    });
    const begin = (size: number) => start(app, { filename: "a.mp4", mimeType: "video/mp4", size });

    expect((await begin(2_000_000_000)).status).toBe(201);
    const res = await begin(2_000_000_001);
    expect(res.status).toBe(413);
    expect(Refused.parse(await res.json())).toEqual({
      error: "This file is larger than the 2 GB limit.",
      maxUploadBytes: 2_000_000_000,
    });
  });

  it("refuses a video the storage backend could not assemble", async () => {
    const oneParter = Object.assign(new LocalMediaStorage(dir), { maxParts: 1 });
    const app = mount({ videoPipeline: recorder().pipeline, storage: oneParter });

    const res = await start(app, {
      filename: "a.mp4", mimeType: "video/mp4", size: UPLOAD_CHUNK_BYTES + 1,
    });

    expect(res.status).toBe(413);
  });

  it("takes an MKV the browser had no type for", async () => {
    const app = mount({ videoPipeline: recorder().pipeline });
    const { sessionId } = await uploadVideo(app, "h264.mkv", "");

    expect(Video.parse(await (await complete(app, sessionId)).json()).mimeType).toBe("video/x-matroska");
  });

  it("is refused without a pipeline, even when the host offers it", async () => {
    const app = mount({ offeredFormats: () => ["text", "audio", "video"] });

    const res = await start(app, { filename: "a.mp4", mimeType: "video/mp4", size: 100 });

    expect(res.status).toBe(415);
    // Nor does it suggest another kind of video.
    expect(Refused.parse(await res.json()).error).not.toMatch(/mov|webm/);
  });

  it("asks the host on every request which formats the site offers", async () => {
    let offered: PostFormat[] = ["text", "audio"];
    const app = mount({ videoPipeline: recorder().pipeline, offeredFormats: async () => offered });
    const video = { filename: "a.mp4", mimeType: "video/mp4", size: 100 };
    const audio = { filename: "a.wav", mimeType: "audio/wav", size: 100 };
    expect((await start(app, video)).status).toBe(415);
    expect((await start(app, audio)).status).toBe(201);

    offered = ["text", "video"];

    expect((await start(app, video)).status).toBe(201);
    expect((await start(app, audio)).status).toBe(415);
  });
});
