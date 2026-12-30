import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../test/db.js";
import { insertMedia, listMedia } from "../content/db.js";
import { media } from "./schema.js";
import type { MediaStorage } from "./storage.js";
import type { VideoProbe } from "./upload/video.js";
import { passthroughVideoPipeline } from "./video-passthrough.js";
import {
  beginVideoProcessing,
  completeVideoProcessing,
  deleteMedia,
  failVideoProcessing,
  getMediaProgress,
  getPlayableVideo,
  videoDerivedKeys,
  type VideoPipeline,
  type VideoProcessingEvent,
} from "./video-processing.js";

/**
 * A video's state is shared between the web process and whatever does the
 * work, which may report twice, late or not at all. What matters: readers only
 * ever get a finished video, and no file outlives the video it belongs to.
 */

const TENANT = "t1";
const PREFIX = "tenants/t1/";
const HOUR = 60 * 60 * 1000;

const PROBE: VideoProbe = {
  container: "quicktime",
  videoCodec: "hevc",
  h264Profile: null,
  audioCodec: "aac",
  width: 2160,
  height: 3840,
  durationSeconds: 60,
};

let t: TestDb;
/** Keys in storage. */
let stored: Set<string>;
let storage: MediaStorage;

beforeEach(async () => {
  t = await createTestDb();
  stored = new Set();
  storage = { delete: async (key: string) => void stored.delete(key) } as MediaStorage;
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Upload a video whose pipeline takes over and says nothing yet. */
async function processing(options: { mediaId?: string; tenantId?: string; limitMs?: number } = {}) {
  const { mediaId = "v1", tenantId = TENANT, limitMs = HOUR } = options;
  const storageKey = `${PREFIX}${mediaId}.mp4`;
  stored.add(storageKey);
  let started: VideoProcessingEvent | undefined;
  const pipeline: VideoPipeline = {
    accept: () => ({ ok: true }),
    start: (event) => {
      started = event;
    },
  };
  await beginVideoProcessing(t.db, pipeline, limitMs, {
    tenantId,
    mediaId,
    keyPrefix: PREFIX,
    storageKey,
    originalName: "IMG_1.MOV",
    mimeType: "video/mp4",
    size: 100,
    probe: PROBE,
  });
  return started!;
}

/** What a transcoder does at the end: store its files, then report them. */
function finish({ tenantId, mediaId }: VideoProcessingEvent, run: string) {
  const keys = videoDerivedKeys(PREFIX, mediaId, run);
  stored.add(keys.playback).add(keys.poster);
  return completeVideoProcessing(t.db, storage, {
    tenantId,
    mediaId,
    run,
    keyPrefix: PREFIX,
    width: 1080,
    height: 1920,
    durationSeconds: 61,
    playbackSize: 50,
    posterSize: 5,
  });
}

const progress = (mediaId = "v1", tenantId = TENANT) =>
  getMediaProgress(t.db, tenantId, mediaId, (key) => `https://files.example/${key}`);

const rowIds = async () => (await t.db.select({ id: media.mediaId }).from(media)).map((r) => r.id);

/** Move a video's deadline into the past, as if its run had gone silent. */
async function expire(mediaId = "v1") {
  await t.db.update(media).set({ processingDeadline: 1 }).where(eq(media.mediaId, mediaId));
}

/** Start another run on a video, as reprocessing will. */
async function restart(run: string, mediaId = "v1") {
  await t.db
    .update(media)
    .set({ status: "processing", processingRun: run, processingDeadline: 2 ** 40 })
    .where(eq(media.mediaId, mediaId));
}

describe("a finished run", () => {
  it("makes the video ready, as it will play, with its poster", async () => {
    const video = await processing();
    expect(await progress()).toMatchObject({ status: "processing", posterUrl: null });

    expect(await finish(video, video.run)).toBe(true);

    expect(await progress()).toEqual({
      id: "v1",
      status: "ready",
      failureReason: null,
      width: 1080,
      height: 1920,
      durationSeconds: 61,
      posterUrl: `https://files.example/${videoDerivedKeys(PREFIX, "v1", video.run).poster}`,
    });
  });

  it("keeps the files it made out of the library", async () => {
    const video = await processing();
    await finish(video, video.run);

    const library = await listMedia(t.db, TENANT, (key) => key);

    expect(library.map((m) => [m.id, m.role, m.status])).toEqual([["v1", "source", "ready"]]);
  });

  it("may be reported twice", async () => {
    const video = await processing();
    await finish(video, video.run);
    const [rows, files] = [await rowIds(), new Set(stored)];

    expect(await finish(video, video.run)).toBe(true);

    expect(await rowIds()).toEqual(rows);
    expect(stored).toEqual(files);
  });

  it("replaces the files of the run before it, at keys of its own", async () => {
    const video = await processing();
    await finish(video, video.run);
    const before = videoDerivedKeys(PREFIX, "v1", video.run);
    await restart("run-2");

    expect(await finish(video, "run-2")).toBe(true);

    const after = videoDerivedKeys(PREFIX, "v1", "run-2");
    expect(after.playback).not.toBe(before.playback);
    expect(stored).toEqual(new Set([video.storageKey, after.playback, after.poster]));
    expect(await rowIds()).toHaveLength(3);
    expect((await progress())!.posterUrl).toContain("run-2");
  });
});

describe("a result nobody can use", () => {
  it.each([
    ["the video was deleted", () => deleteMedia(t.db, storage, PREFIX, TENANT, "v1"), null],
    [
      "the run was given up on",
      (run: string) => failVideoProcessing(t.db, { tenantId: TENANT, mediaId: "v1", run, reason: "Too long." }),
      { status: "failed", failureReason: "Too long.", width: 2160 },
    ],
    ["its deadline had passed", () => expire(), { status: "failed", width: 2160 }],
    ["another run took over", () => restart("run-2"), { status: "processing", width: 2160 }],
  ])("is thrown away with its files when %s", async (_label, meanwhile, state) => {
    const video = await processing();
    await meanwhile(video.run);
    const [rows, files] = [await rowIds(), new Set(stored)];

    expect(await finish(video, video.run)).toBe(false);

    expect(stored).toEqual(files);
    expect(await rowIds()).toEqual(rows);
    if (state) expect(await progress()).toMatchObject(state);
    else expect(await progress()).toBeNull();
  });

  it("cannot reach another tenant's video", async () => {
    const video = await processing();

    expect(await finish({ ...video, tenantId: "t2" }, video.run)).toBe(false);
    await failVideoProcessing(t.db, { ...video, tenantId: "t2", reason: "Not yours." });

    expect(await progress()).toMatchObject({ status: "processing" });
  });
});

describe("a report while storage won't delete", () => {
  beforeEach(() => {
    storage.delete = async () => {
      throw new Error("403");
    };
  });

  it("still says that the result came too late, and names what is left", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const video = await processing();
    await expire();

    expect(await finish(video, video.run)).toBe(false);

    expect(await rowIds()).toEqual(["v1"]);
    const { playback, poster } = videoDerivedKeys(PREFIX, "v1", video.run);
    expect(log.mock.calls.join()).toContain(playback);
    expect(log.mock.calls.join()).toContain(poster);
  });

  it("still makes the video ready when an earlier run's files won't go", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const video = await processing();
    await finish(video, video.run);
    await restart("second");

    expect(await finish(video, "second")).toBe(true);

    const { playback } = videoDerivedKeys(PREFIX, "v1", "second");
    expect(await getPlayableVideo(t.db, TENANT, "v1", (key) => key)).toMatchObject({ url: playback });
  });
});

describe("a failed run", () => {
  it("says why, and the first reason stands", async () => {
    const { run } = await processing();
    const failed = { tenantId: TENANT, mediaId: "v1", run };

    await failVideoProcessing(t.db, { ...failed, reason: "We couldn't process this video." });
    await failVideoProcessing(t.db, { ...failed, reason: "Something else." });

    expect(await progress()).toMatchObject({
      status: "failed",
      failureReason: "We couldn't process this video.",
    });
  });

  it("cannot fail a video that is ready", async () => {
    const video = await processing();
    await finish(video, video.run);

    await failVideoProcessing(t.db, { ...video, reason: "Too late." });

    expect(await progress()).toMatchObject({ status: "ready" });
  });

  it("is noticed at the deadline when it dies without a word", async () => {
    await processing();
    await expire();

    expect(await progress()).toMatchObject({ status: "failed", failureReason: expect.stringMatching(/too long/) });
    const [listed] = await listMedia(t.db, TENANT, (key) => key);
    expect(listed.status).toBe("failed");
  });

  it("is one that never started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pipeline: VideoPipeline = {
      accept: () => ({ ok: true }),
      start: () => Promise.reject(new Error("403 from the job API")),
    };

    await beginVideoProcessing(t.db, pipeline, HOUR, {
      tenantId: TENANT, mediaId: "v1", keyPrefix: PREFIX, storageKey: "k", originalName: "a.mp4",
      mimeType: "video/mp4", size: 1, probe: PROBE,
    });

    expect(await progress()).toMatchObject({
      status: "failed",
      failureReason: "We couldn't start processing this video.",
    });
  });
});

describe("deleteMedia", () => {
  it("takes a video's files with it, and nothing of its neighbours", async () => {
    const [gone, kept] = [await processing(), await processing({ mediaId: "v2" })];
    await finish(gone, gone.run);
    await finish(kept, kept.run);

    await deleteMedia(t.db, storage, PREFIX, TENANT, "v1");

    const { playback, poster } = videoDerivedKeys(PREFIX, "v2", kept.run);
    expect(stored).toEqual(new Set([kept.storageKey, playback, poster]));
    expect(await rowIds()).toHaveLength(3);
    expect(await progress("v1")).toBeNull();
  });

  it.each(["the upload", "what readers play", "the poster"])(
    "keeps a video that plays, to try again with, when %s can't be deleted",
    async (what) => {
      const video = await processing();
      await finish(video, video.run);
      const { playback, poster } = videoDerivedKeys(PREFIX, "v1", video.run);
      const stuck = { "the upload": video.storageKey, "what readers play": playback, "the poster": poster }[what];
      const { delete: works } = storage;
      storage.delete = async (key) => {
        if (key === stuck) throw new Error("403");
        await works(key);
      };

      await expect(deleteMedia(t.db, storage, PREFIX, TENANT, "v1")).rejects.toThrow("403");
      expect(await getPlayableVideo(t.db, TENANT, "v1", (key) => key)).toMatchObject({ url: playback });
      expect(stored).toContain(playback);

      storage.delete = works;
      expect(await deleteMedia(t.db, storage, PREFIX, TENANT, "v1")).toBe(true);
      expect(stored).toEqual(new Set());
      expect(await rowIds()).toEqual([]);
    },
  );

  it("keeps what readers play when its run reports halfway and then the poster can't be deleted", async () => {
    const video = await processing();
    const { playback, poster } = videoDerivedKeys(PREFIX, "v1", video.run);
    const { delete: works } = storage;
    storage.delete = async (key) => {
      if (key === poster) throw new Error("403");
      await works(key);
      if (key === video.storageKey) await finish(video, video.run);
    };

    await expect(deleteMedia(t.db, storage, PREFIX, TENANT, "v1")).rejects.toThrow("403");

    expect(await getPlayableVideo(t.db, TENANT, "v1", (key) => key)).toMatchObject({ url: playback });
    expect(stored).toContain(playback);
  });

  it.each([
    [1, "reports them"],
    [2, "reports them"],
    [3, "reports them"],
    [3, "dies"],
  ])("takes the files a run stores once %i of the video's are deleted, and then %s", async (after, then) => {
    const video = await processing();
    const { playback, poster } = videoDerivedKeys(PREFIX, "v1", video.run);
    const { delete: works } = storage;
    let deletes = 0;
    storage.delete = async (key) => {
      await works(key);
      if (++deletes !== after) return;
      if (then === "dies") stored.add(playback).add(poster);
      else expect(await finish(video, video.run)).toBe(true);
    };

    await deleteMedia(t.db, storage, PREFIX, TENANT, "v1");

    expect(deletes).toBeGreaterThan(after);
    expect(stored).toEqual(new Set());
    expect(await rowIds()).toEqual([]);
  });

  it("finds the files of a run that crashed before reporting them", async () => {
    const { mediaId, run } = await processing();
    const { playback, poster } = videoDerivedKeys(PREFIX, mediaId, run);
    stored.add(playback).add(poster);

    await deleteMedia(t.db, storage, PREFIX, TENANT, mediaId);

    expect(stored).toEqual(new Set());
  });

  it("deletes only this tenant's own files, and derived ones only with their video", async () => {
    await insertMedia(t.db, { id: "theirs", storageKey: "theirs.png", originalName: "a.png", mimeType: "image/png", size: 1 }, "t2");
    stored.add("theirs.png");
    const video = await processing();
    await finish(video, video.run);
    const [rows, files] = [await rowIds(), new Set(stored)];
    const [{ posterId }] = await t.db
      .select({ posterId: media.mediaId })
      .from(media)
      .where(and(eq(media.role, "poster"), eq(media.tenantId, TENANT)));

    expect(await deleteMedia(t.db, storage, PREFIX, TENANT, "theirs")).toBe(false);
    expect(await deleteMedia(t.db, storage, PREFIX, TENANT, posterId)).toBe(false);

    expect(await rowIds()).toEqual(rows);
    expect(stored).toEqual(files);
    expect(await progress(posterId)).toBeNull();
  });
});

describe("passthroughVideoPipeline", () => {
  const h264: VideoProbe = { ...PROBE, container: "mp4", videoCodec: "h264", h264Profile: 100 };
  const webm: VideoProbe = { ...PROBE, container: "webm", videoCodec: "vp9", audioCodec: "opus" };
  const pipeline = () => passthroughVideoPipeline({ db: t.db, storage });

  it.each([
    ["H.264 with AAC in MP4", h264],
    ["the same in a MOV", { ...h264, container: "quicktime" as const }],
    ["a silent one", { ...h264, audioCodec: null }],
    ["the Baseline profile", { ...h264, h264Profile: 66 }],
    ["VP9 with Opus in WebM", webm],
    ["VP8 with Vorbis, of unknown length", { ...webm, videoCodec: "vp8", audioCodec: "vorbis", durationSeconds: null }],
  ])("takes %s", async (_label, probe) => {
    expect(await pipeline().accept(probe)).toEqual({ ok: true });
  });

  it.each([
    ["HEVC, with the iPhone setting", { ...h264, videoCodec: "hevc" }, /HEVC.*H\.264.*Most Compatible/],
    ["10-bit H.264", { ...h264, h264Profile: 110 }, /8-bit/],
    ["AV1 in WebM", { ...webm, videoCodec: "av1" }, /AV1.*H\.264\.$/],
    ["VP9 in MP4", { ...h264, videoCodec: "vp9" }, /VP9/],
    ["uncompressed sound", { ...h264, audioCodec: "pcm" }, /sound.*AAC/],
    ["AAC in WebM", { ...webm, audioCodec: "aac" }, /sound.*Opus/],
    ["anything in Matroska", { ...h264, container: "matroska" as const }, /MKV.*MP4/],
    ["a codec it has no name for", { ...h264, videoCodec: "CFHD" }, /CFHD/],
  ])("refuses %s, and says what to do", async (_label, probe, reason) => {
    expect(await pipeline().accept(probe)).toEqual({ ok: false, reason: expect.stringMatching(reason) });
  });

  const upload = () => {
    stored.add("v1.mp4");
    return beginVideoProcessing(t.db, pipeline(), HOUR, {
      tenantId: TENANT, mediaId: "v1", keyPrefix: PREFIX, storageKey: "v1.mp4", originalName: "a.mp4",
      mimeType: "video/mp4", size: 1, probe: h264,
    });
  };

  it("has the video ready at once, as uploaded", async () => {
    await upload();

    expect(await progress()).toMatchObject({ status: "ready", width: 2160, height: 3840, durationSeconds: 60 });
    expect(await rowIds()).toEqual(["v1"]);
    // The upload is what readers get, and there is no poster.
    expect(await getPlayableVideo(t.db, TENANT, "v1", (key) => key)).toMatchObject({ url: "v1.mp4", posterUrl: null });
    expect(await listMedia(t.db, TENANT, (key) => key)).toMatchObject([{ id: "v1", url: "v1.mp4" }]);
    expect(await getPlayableVideo(t.db, "t2", "v1", (key) => key)).toBeNull();
  });

  it("has a video that still plays when it can't be deleted", async () => {
    await upload();
    const { delete: works } = storage;
    // Anything but the upload, which is what plays.
    storage.delete = async (key) => {
      if (key !== "v1.mp4") throw new Error("503");
      await works(key);
    };

    await expect(deleteMedia(t.db, storage, PREFIX, TENANT, "v1")).rejects.toThrow("503");

    expect(await getPlayableVideo(t.db, TENANT, "v1", (key) => key)).toMatchObject({ url: "v1.mp4" });
    expect(stored).toContain("v1.mp4");
  });
});
