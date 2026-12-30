import { and, eq, gt, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { randomUUID } from "node:crypto";
import type { Database } from "../db/index.js";
import type { MediaStatus, PlayableVideo } from "../content/types.js";
import { media } from "./schema.js";
import { deleteLeftovers, type MediaStorage } from "./storage.js";
import type { VideoProbe } from "./upload/video.js";

/**
 * A post's video, from uploaded to ready (ADR 0008).
 *
 * The engine owns the video's row and what state it is in. The work itself is
 * the host's: a {@link VideoPipeline} takes over once the upload is stored, in
 * this process or another one, and reports back through
 * `completeVideoProcessing` or `failVideoProcessing`.
 */

/** What a host supplies to turn uploaded videos into ones browsers play. */
export interface VideoPipeline {
  /**
   * Judge a video by what its file says, before it is stored. The author reads
   * a refusal's `reason`.
   */
  accept(probe: VideoProbe): VideoVerdict | Promise<VideoVerdict>;
  /**
   * Begin processing a stored video. Called once per upload. Resolve as soon
   * as the work is under way: the author's upload waits for this. Throwing
   * fails the video.
   */
  start(event: VideoProcessingEvent): void | Promise<void>;
}

export type VideoVerdict = { ok: true } | { ok: false; reason: string };

/** One attempt at processing one video. */
export interface VideoRun {
  tenantId: string;
  /** The source video's media id. */
  mediaId: string;
  /** Random id of this attempt, and part of the keys its files live at. */
  run: string;
}

export interface VideoProcessingEvent extends VideoRun {
  /** The host's media key prefix, as given to the admin routes. */
  keyPrefix: string;
  /** Where the uploaded video is stored. */
  storageKey: string;
  mimeType: string;
  size: number;
  probe: VideoProbe;
}

export interface ProcessedVideo extends VideoRun {
  keyPrefix: string;
  /** Of what readers will play, as displayed. */
  width: number;
  height: number;
  durationSeconds: number | null;
  /**
   * Bytes of the MP4 stored at `videoDerivedKeys().playback`. Leave it out
   * when the uploaded file is what readers play.
   */
  playbackSize?: number;
  /** Bytes of the JPEG stored at `videoDerivedKeys().poster`, if there is one. */
  posterSize?: number;
}

/** How long a video may take to process when the host doesn't say. */
export const DEFAULT_VIDEO_PROCESSING_LIMIT_MS = 6 * 60 * 60 * 1000;

/**
 * Where a run stores the files it makes from a video.
 *
 * Fixed by the source and the run, so deleting a video finds its files even if
 * the run died before reporting them. A new run gets new keys, so a file can be
 * cached forever: nothing is rewritten once something points at it.
 */
export function videoDerivedKeys(
  keyPrefix: string,
  sourceId: string,
  run: string,
): { playback: string; poster: string } {
  const dir = `${keyPrefix}video/${sourceId}/${run}`;
  return { playback: `${dir}/playback.mp4`, poster: `${dir}/poster.jpg` };
}

/** Media id of a file a run made. Fixed too, so a result reported twice is stored once. */
function derivedMediaId(run: string, role: "playback" | "poster"): string {
  return `${run}-${role}`;
}

/** Epoch seconds, as `processing_deadline` is stored. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * What state a media row is in, and why if it failed.
 *
 * A run can die without a word (a timeout, a killed process), so a deadline
 * set when it starts decides instead: past it, "processing" reads as failed.
 * That happens here, on read; nothing needs to sweep for it.
 */
export function mediaStatus(
  row: Pick<typeof media.$inferSelect, "status" | "failureReason" | "processingDeadline">,
): { status: MediaStatus; failureReason: string | null } {
  if (row.status === "failed") return { status: "failed", failureReason: row.failureReason };
  if (row.status !== "processing") return { status: "ready", failureReason: null };
  return (row.processingDeadline ?? 0) > nowSeconds()
    ? { status: "processing", failureReason: null }
    : { status: "failed", failureReason: "This video took too long to process. Upload it again." };
}

/**
 * Record an uploaded video as this tenant's and hand it to the pipeline. The
 * row exists, as `processing` with its deadline set, before the pipeline hears
 * of it, so a run may report back at any speed.
 */
export async function beginVideoProcessing(
  db: Database,
  pipeline: VideoPipeline,
  limitMs: number,
  video: Omit<VideoProcessingEvent, "run"> & { originalName: string },
): Promise<void> {
  const { originalName, ...upload } = video;
  const run = randomUUID();
  await db.insert(media).values({
    mediaId: upload.mediaId,
    tenantId: upload.tenantId,
    storageKey: upload.storageKey,
    originalName,
    mimeType: upload.mimeType,
    size: upload.size,
    durationSeconds: upload.probe.durationSeconds,
    width: upload.probe.width,
    height: upload.probe.height,
    role: "source",
    status: "processing",
    processingRun: run,
    processingDeadline: nowSeconds() + Math.ceil(limitMs / 1000),
  });
  try {
    await pipeline.start({ ...upload, run });
  } catch (err) {
    console.error(`video ${upload.mediaId}: processing did not start:`, err);
    await failVideoProcessing(db, {
      tenantId: upload.tenantId,
      mediaId: upload.mediaId,
      run,
      reason: "We couldn't start processing this video.",
    });
  }
}

/**
 * A run finished: its files are stored at `videoDerivedKeys()`, so point the
 * video at them and mark it ready. Safe to call again with the same result.
 *
 * Returns false when the result came too late to use: the video was deleted,
 * failed, ran past its deadline or moved on to another run. The run's files are
 * deleted then, or logged when they won't go, and nothing else changes.
 */
export async function completeVideoProcessing(
  db: Database,
  storage: MediaStorage,
  done: ProcessedVideo,
): Promise<boolean> {
  const { tenantId, mediaId, run } = done;
  const keys = videoDerivedKeys(done.keyPrefix, mediaId, run);
  const made = [
    { role: "playback", size: done.playbackSize, originalName: "playback.mp4", mimeType: "video/mp4" },
    { role: "poster", size: done.posterSize, originalName: "poster.jpg", mimeType: "image/jpeg" },
  ] as const;
  const files = made.flatMap(({ role, size, ...file }) =>
    size === undefined
      ? []
      : [{ ...file, role, size, tenantId, sourceMediaId: mediaId, mediaId: derivedMediaId(run, role), storageKey: keys[role] }],
  );
  const fileIds = files.map((f) => f.mediaId);

  const thisRun = and(
    eq(media.mediaId, mediaId),
    eq(media.tenantId, tenantId),
    eq(media.processingRun, run),
  );
  const markReady = db
    .update(media)
    .set({
      status: "ready",
      width: done.width,
      height: done.height,
      durationSeconds: done.durationSeconds,
    })
    .where(and(thisRun, eq(media.status, "processing"), gt(media.processingDeadline, nowSeconds())))
    .returning({ mediaId: media.mediaId });

  // One transaction, so no reader finds a ready video without its files.
  const [marked] =
    files.length > 0
      ? await db.batch([markReady, db.insert(media).values(files).onConflictDoNothing()])
      : [await markReady];

  if (marked.length === 0) {
    const [current] = await db.select({ status: media.status }).from(media).where(thisRun).limit(1);
    if (current?.status !== "ready") {
      await db
        .delete(media)
        .where(and(inArray(media.mediaId, fileIds), eq(media.tenantId, tenantId)));
      await deleteLeftovers(storage, files.map((f) => f.storageKey));
      return false;
    }
    // Reported before; the first report stands.
  }

  // Files of an earlier run: nothing points at them any more.
  const replaced = await db
    .delete(media)
    .where(
      and(
        eq(media.sourceMediaId, mediaId),
        eq(media.tenantId, tenantId),
        notInArray(media.mediaId, fileIds),
      ),
    )
    .returning({ storageKey: media.storageKey });
  await deleteLeftovers(storage, replaced.map((f) => f.storageKey));
  return true;
}

/**
 * A run failed. The author reads `reason`. Only a video still processing on
 * this run takes it, so repeating the call, or calling it late, is harmless.
 */
export async function failVideoProcessing(
  db: Database,
  { tenantId, mediaId, run, reason }: VideoRun & { reason: string },
): Promise<void> {
  await db
    .update(media)
    .set({ status: "failed", failureReason: reason })
    .where(
      and(
        eq(media.mediaId, mediaId),
        eq(media.tenantId, tenantId),
        eq(media.processingRun, run),
        eq(media.status, "processing"),
      ),
    );
}

/** A file and, for a video, what its current run made. */
export interface SelectedFile {
  file: typeof media.$inferSelect;
  playback: { storageKey: string; mimeType: string } | null;
  poster: { storageKey: string } | null;
}

/**
 * Selects a `SelectedFile` for each row; the caller adds the `where`. What a run
 * made is found by primary key: every view of a video post runs this.
 */
export function selectFiles(db: Database) {
  const playback = alias(media, "playback");
  const poster = alias(media, "poster");
  // The id `derivedMediaId` gives the file. No run, no match.
  const madeBy = (file: typeof playback | typeof poster, role: "playback" | "poster") =>
    and(
      eq(file.mediaId, sql`${media.processingRun} || ${derivedMediaId("", role)}`),
      eq(file.tenantId, media.tenantId),
    );
  return db
    .select({
      file: media,
      playback: { storageKey: playback.storageKey, mimeType: playback.mimeType },
      poster: { storageKey: poster.storageKey },
    })
    .from(media)
    .leftJoin(playback, madeBy(playback, "playback"))
    .leftJoin(poster, madeBy(poster, "poster"));
}

/**
 * The file to point people at: a library file itself or, for a video, what
 * readers play. Null for a video that isn't ready.
 *
 * Never give out where a video's `file` is instead: a phone writes the place of
 * recording into one. Only a pipeline that makes no file of its own has readers
 * play that.
 */
export function servedFile({ file, playback }: SelectedFile) {
  return mediaStatus(file).status === "ready" ? (playback ?? file) : null;
}

/** One library file, with what `selectFiles` finds. */
async function findWithDerived(db: Database, tenantId: string, mediaId: string) {
  const [found] = await selectFiles(db)
    .where(
      and(eq(media.mediaId, mediaId), eq(media.tenantId, tenantId), isNull(media.sourceMediaId)),
    )
    .limit(1);
  return found;
}

/**
 * An uploaded video as a player needs it: what the pipeline made of it, or the
 * upload itself when that is what readers play. Null until it is ready, and
 * when this tenant has no such video.
 */
export async function getPlayableVideo(
  db: Database,
  tenantId: string,
  mediaId: string,
  urlFn: (key: string) => string,
): Promise<PlayableVideo | null> {
  const found = await findWithDerived(db, tenantId, mediaId);
  if (found?.file.role !== "source") return null;
  const { file, poster } = found;
  const plays = servedFile(found);
  return (
    plays && {
      url: urlFn(plays.storageKey),
      mimeType: plays.mimeType,
      width: file.width,
      height: file.height,
      durationSeconds: file.durationSeconds,
      posterUrl: poster && urlFn(poster.storageKey),
    }
  );
}

/** What the editor shows while a video is on its way. */
export interface MediaProgress {
  id: string;
  status: MediaStatus;
  failureReason: string | null;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  posterUrl: string | null;
}

/** One library file's state, or null when this tenant has no such file. */
export async function getMediaProgress(
  db: Database,
  tenantId: string,
  mediaId: string,
  urlFn: (key: string) => string,
): Promise<MediaProgress | null> {
  const found = await findWithDerived(db, tenantId, mediaId);
  if (!found) return null;
  const { durationSeconds, width, height } = found.file;
  const { status, failureReason } = mediaStatus(found.file);
  const posterUrl = status === "ready" && found.poster ? urlFn(found.poster.storageKey) : null;
  return { id: mediaId, status, failureReason, durationSeconds, width, height, posterUrl };
}

/**
 * Delete a library file for good: the stored object, its row and, for a video,
 * everything made from it. Returns false, having done nothing, when this tenant
 * has no such file. Takes every key from the tenant's own rows, never from the
 * request.
 *
 * What is stored goes first, so a storage failure throws and leaves the row to
 * try again with. It goes one after the other, and what readers play last, so a
 * video that is still there still plays.
 *
 * A run reporting back meanwhile either finds the row gone and deletes its own
 * files, or wrote them in time to be deleted here, once more at the end. One that
 * won't go then is only logged: the row is gone.
 */
export async function deleteMedia(
  db: Database,
  storage: MediaStorage,
  keyPrefix: string,
  tenantId: string,
  mediaId: string,
): Promise<boolean> {
  const found = await findWithDerived(db, tenantId, mediaId);
  if (!found) return false;
  const { file } = found;

  const made: string[] = [];
  if (file.processingRun) {
    // By name and not by row: a run that died after storing them left no rows.
    const { playback, poster } = videoDerivedKeys(keyPrefix, mediaId, file.processingRun);
    made.push(poster, playback);
  }
  const plays = servedFile(found)?.storageKey;
  for (const key of [file.storageKey, ...made]) if (key !== plays) await storage.delete(key);
  if (plays) await storage.delete(plays);

  const [derived] = await db.batch([
    db
      .delete(media)
      .where(and(eq(media.sourceMediaId, mediaId), eq(media.tenantId, tenantId)))
      .returning({ storageKey: media.storageKey }),
    db.delete(media).where(and(eq(media.mediaId, mediaId), eq(media.tenantId, tenantId))),
  ]);

  await deleteLeftovers(storage, new Set([...made, ...derived.map((f) => f.storageKey)]));
  return true;
}
