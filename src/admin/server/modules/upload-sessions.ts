import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { z } from "zod";
import { insertMedia } from "../../../content/db.js";
import type { MediaStorage } from "../../../media/storage.js";
import { normalizeAudioMime, probeAudio } from "../../../media/upload/audio.js";
import { uploadedParts } from "../../../media/upload/bytes.js";
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_MAX_VIDEO_UPLOAD_BYTES,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_SESSION_TTL_SECONDS,
  claimSession,
  createUploadSession,
  deleteSessionRows,
  discardSession,
  getOpenSession,
  listReceivedParts,
  partCount,
  partKey,
  recordPart,
  releaseSession,
  discardUploadSessions,
  type UploadSession,
} from "../../../media/upload/session.js";
import { normalizeVideoMime, probeVideo, type VideoProbe } from "../../../media/upload/video.js";
import {
  DEFAULT_VIDEO_PROCESSING_LIMIT_MS,
  beginVideoProcessing,
  getMediaProgress,
} from "../../../media/video-processing.js";
import { formatBytes } from "../../../shared/bytes.js";
import { fireMediaUploaded, resolveOfferedFormats, type AdminModuleContext } from "./types.js";

const createSessionSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string(),
  size: z.number().int().positive(),
});

/** What an upload turned out to be, from its own bytes. */
type CheckedUpload =
  | {
      ok: true;
      type: { mimeType: string; ext: string };
      durationSeconds: number | null;
      /** Set for a video, which goes on to the pipeline. */
      video?: VideoProbe;
    }
  | { ok: false; reason: string };

/**
 * Chunked uploads for files too large for one request (see
 * `docs/adr/0001-chunked-uploads-through-the-app.md`):
 *
 *   GET    /media/upload-session                 what may be uploaded, and how large
 *   POST   /media/upload-session                 { filename, mimeType, size }
 *   PUT    /media/upload-session/:id/parts/:n    raw bytes, exactly the part's size
 *   GET    /media/upload-session/:id             which parts have arrived
 *   POST   /media/upload-session/:id/complete    → the new media item
 *   DELETE /media/upload-session/:id             abort
 *
 * Parts are numbered from 0. Every part but the last is `chunkBytes` long.
 * Re-sending a part is safe, so a client retries a failed PUT by sending it
 * again, and resumes after a reload by sending what GET says is missing.
 * Nothing reaches the media library until `complete` has checked the bytes
 * against what was declared. `media/upload/client.ts` is the browser's end.
 *
 * Takes the media of the formats the site offers: audio, and video, which
 * `complete` hands to the host's pipeline (ADR 0008). A video's `complete`
 * answers as soon as processing has started; `/media/:id/status` tells how it
 * goes from there.
 */
export function createUploadSessionRoutes(ctx: AdminModuleContext): Hono {
  const { db, storage, tenantId, videoPipeline } = ctx;
  const keyPrefix = ctx.keyPrefix ?? "";
  const app = new Hono();

  if (!storage) return app;

  // The host's cap, or less when its storage can't join that many parts.
  const ceiling = (storage.maxParts ?? Infinity) * UPLOAD_CHUNK_BYTES;
  const maxBytes = {
    audio: Math.min(ctx.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES, ceiling),
    video: Math.min(ctx.maxVideoUploadBytes ?? DEFAULT_MAX_VIDEO_UPLOAD_BYTES, ceiling),
  };

  /** When storage won't let go of the parts now, the sweep tries again a day on. */
  const discard = (session: UploadSession) =>
    discardSession(db, storage, keyPrefix, session).catch((err) =>
      console.error(`upload session ${session.sessionId} is left to the sweep:`, err),
    );

  /**
   * What the uploaded parts really are, before the file exists at any public
   * key. Throws when they can't be read.
   */
  const checkUpload = async (
    session: UploadSession,
    keys: readonly string[],
  ): Promise<CheckedUpload> => {
    // The session stores a normalized type, so exactly one of the two knows it.
    const audio = normalizeAudioMime(session.mimeType);
    if (audio) return probeAudio(readPartsInOrder(storage, keys), session.size, audio);

    const declared = normalizeVideoMime(session.mimeType);
    if (!declared || !videoPipeline) return { ok: false, reason: "Video can't be uploaded here." };
    const parts = uploadedParts(storage, keys, session.chunkBytes, session.size);
    const probe = await probeVideo(parts, declared);
    if (!probe.ok) return probe;
    const verdict = await videoPipeline.accept(probe.video);
    return verdict.ok ? { ...probe, durationSeconds: probe.video.durationSeconds } : verdict;
  };

  // A format that isn't listed can't be uploaded here.
  app.get("/media/upload-session", async (c) => {
    const offered = await resolveOfferedFormats(ctx, c);
    return c.json({
      maxBytes: {
        audio: offered.includes("audio") ? maxBytes.audio : undefined,
        video: offered.includes("video") ? maxBytes.video : undefined,
      },
    });
  });

  app.post("/media/upload-session", async (c) => {
    const parsed = createSessionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Expected { filename, mimeType, size }" }, 400);
    }
    const { filename, mimeType, size } = parsed.data;

    const offered = await resolveOfferedFormats(ctx, c);
    const audio = offered.includes("audio") ? normalizeAudioMime(mimeType) : null;
    const video = offered.includes("video") ? normalizeVideoMime(mimeType, filename) : null;
    const type = audio ?? video;
    if (!type) {
      const accepted = [
        ...(offered.includes("audio") ? ["mp3", "m4a", "ogg", "wav"] : []),
        ...(offered.includes("video") ? ["mp4", "mov", "m4v", "webm", "mkv"] : []),
      ];
      const hint = accepted.length > 0 ? ` Upload one of these: ${accepted.join(", ")}.` : "";
      return c.json({ error: `Unsupported file type: ${mimeType || filename}.${hint}` }, 415);
    }
    const maxUploadBytes = audio ? maxBytes.audio : maxBytes.video;
    if (size > maxUploadBytes) {
      return c.json(
        { error: `This file is larger than the ${formatBytes(maxUploadBytes)} limit.`, maxUploadBytes },
        413,
      );
    }

    const now = Math.floor(Date.now() / 1000);
    // Opportunistic cleanup; a failure here must not block a new upload.
    await discardUploadSessions(db, storage, keyPrefix, tenantId, {
      createdBefore: now - UPLOAD_SESSION_TTL_SECONDS,
    }).catch((err) => console.error("upload session sweep failed:", err));

    const session = await createUploadSession(db, {
      tenantId,
      originalName: filename,
      mimeType: type.mimeType,
      size,
      now,
    });
    return c.json(
      { sessionId: session.sessionId, chunkBytes: session.chunkBytes, partCount: partCount(session) },
      201,
    );
  });

  app.put(
    "/media/upload-session/:id/parts/:n",
    // Reject an oversized body while it streams in, not after buffering it.
    bodyLimit({
      maxSize: UPLOAD_CHUNK_BYTES,
      onError: (c) => c.json({ error: `A part may not exceed ${UPLOAD_CHUNK_BYTES} bytes` }, 413),
    }),
    async (c) => {
      const session = await getOpenSession(db, tenantId, c.req.param("id"));
      if (!session) return c.json({ error: "No open upload session" }, 404);

      const n = Number(c.req.param("n"));
      const total = partCount(session);
      if (!Number.isInteger(n) || n < 0 || n >= total) {
        return c.json({ error: `Part number must be 0–${total - 1}` }, 400);
      }

      const expected =
        n < total - 1 ? session.chunkBytes : session.size - (total - 1) * session.chunkBytes;
      const data = Buffer.from(await c.req.arrayBuffer());
      if (data.length !== expected) {
        return c.json(
          { error: `Part ${n} must be exactly ${expected} bytes, got ${data.length}` },
          400,
        );
      }

      await storage.put(partKey(keyPrefix, session.sessionId, n), data, "application/octet-stream");
      await recordPart(db, tenantId, session.sessionId, n);
      return c.json({ part: n });
    },
  );

  app.get("/media/upload-session/:id", async (c) => {
    const session = await getOpenSession(db, tenantId, c.req.param("id"));
    if (!session) return c.json({ error: "No open upload session" }, 404);
    return c.json({
      sessionId: session.sessionId,
      chunkBytes: session.chunkBytes,
      partCount: partCount(session),
      receivedParts: await listReceivedParts(db, tenantId, session.sessionId),
    });
  });

  app.post("/media/upload-session/:id/complete", async (c) => {
    const session = await claimSession(db, tenantId, c.req.param("id"));
    if (!session) return c.json({ error: "No open upload session" }, 404);

    const total = partCount(session);
    const received = await listReceivedParts(db, tenantId, session.sessionId);
    if (received.length !== total) {
      await releaseSession(db, tenantId, session.sessionId);
      return c.json({ error: `Upload incomplete: ${received.length} of ${total} parts received` }, 409);
    }

    const keys = Array.from({ length: total }, (_, n) => partKey(keyPrefix, session.sessionId, n));
    let checked: CheckedUpload;
    try {
      checked = await checkUpload(session, keys);
    } catch (err) {
      // The parts couldn't be read, which says nothing about the file: keep
      // them, so gigabytes needn't be sent again over a passing failure.
      console.error("upload session check failed:", err);
      await releaseSession(db, tenantId, session.sessionId);
      return c.json({ error: "Could not check the file; try finishing the upload again" }, 502);
    }
    if (!checked.ok) {
      await discard(session);
      return c.json({ error: checked.reason }, 422);
    }

    const { type, durationSeconds, video } = checked;
    const mediaId = randomUUID();
    // A name of its own, not the media id: the URL of what a video is processed
    // into contains that id, and nobody should be able to tell from it where the
    // original is. A phone writes the place of recording into one.
    const storageKey = `${keyPrefix}${randomUUID()}${type.ext}`;
    try {
      await storage.assemble(keys, storageKey, type.mimeType);
    } catch (err) {
      // Parts are untouched on failure; let the client retry `complete`.
      console.error("upload session assemble failed:", err);
      await releaseSession(db, tenantId, session.sessionId);
      return c.json({ error: "Could not store the file; try finishing the upload again" }, 502);
    }

    const { originalName, size } = session;
    const { mimeType } = type;
    if (video && videoPipeline) {
      const limitMs = ctx.videoProcessingLimitMs ?? DEFAULT_VIDEO_PROCESSING_LIMIT_MS;
      await beginVideoProcessing(db, videoPipeline, limitMs, {
        tenantId,
        mediaId,
        keyPrefix,
        storageKey,
        originalName,
        mimeType,
        size,
        probe: video,
      });
    } else {
      await insertMedia(
        db,
        { id: mediaId, storageKey, originalName, mimeType, size, durationSeconds },
        tenantId,
      );
    }
    await deleteSessionRows(db, tenantId, session.sessionId);

    fireMediaUploaded(ctx, {
      tenantId,
      mediaId,
      storageKey,
      filename: originalName,
      mimeType,
      size,
      durationSeconds: durationSeconds ?? undefined,
    });

    return c.json(
      {
        id: mediaId,
        mimeType,
        size,
        durationSeconds,
        // A video says where processing stands, and not where the upload is: a
        // pipeline with nothing to do is finished by now, and one that couldn't
        // start has failed.
        ...(video
          ? await getMediaProgress(db, tenantId, mediaId, (key) => storage.url(key))
          : { url: storage.url(storageKey) }),
      },
      201,
    );
  });

  app.delete("/media/upload-session/:id", async (c) => {
    const session = await getOpenSession(db, tenantId, c.req.param("id"));
    if (!session) return c.json({ error: "No open upload session" }, 404);
    await discard(session);
    return c.body(null, 204);
  });

  return app;
}

/**
 * The parts as one continuous stream, opened lazily one at a time. Destroying
 * the result (the probe does once it has read enough) closes the part being
 * read and never opens the rest.
 */
function readPartsInOrder(storage: MediaStorage, keys: readonly string[]): Readable {
  return Readable.from(
    (async function* () {
      for (const key of keys) {
        const part = await storage.openRead(key);
        if (!part) throw new Error(`upload part missing from storage: ${key}`);
        try {
          for await (const chunk of part) yield chunk as Buffer;
        } finally {
          part.destroy();
        }
      }
    })(),
    // Bytes, not objects: `Readable.from` defaults to object mode, where
    // `read(n)` hands back whole chunks and overruns the parser's buffers.
    { objectMode: false },
  );
}
