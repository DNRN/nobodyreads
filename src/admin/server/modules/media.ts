import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { insertMedia, listMedia } from "../../../content/db.js";
import { POST_FORMATS } from "../../../content/formats.js";
import { UnreadableFileError } from "../../../media/upload/bytes.js";
import { cleanPicture } from "../../../media/upload/picture.js";
import { deleteMedia, getMediaProgress } from "../../../media/video-processing.js";
import { resolveEffectiveComfyConfig, isComfyConfigured } from "../../../api/ai/comfy/config.js";
import { generateImage } from "../../../api/ai/generate-image.js";
import { recordImageGeneration } from "../../../api/ai/metering.js";
import { fireMediaUploaded, resolveOfferedFormats, type AdminModuleContext } from "./types.js";

const AUDIO_EXTENSION = /^\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/;
const VIDEO_EXTENSION = /^\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g|m2ts|mts|3gp|ogv)$/;

export function createMediaRoutes(ctx: AdminModuleContext): Hono {
  const { db, storage, tenantId, adminBase, comfy } = ctx;
  const keyPrefix = ctx.keyPrefix ?? "";
  const app = new Hono();

  if (!storage) return app;

  app.get("/media/list", async (c) => {
    const items = await listMedia(db, tenantId, (key) => storage.url(key));
    return c.json(items);
  });

  app.post("/media/upload", async (c) => {
    const body = await c.req.parseBody();
    const file = body.file;

    if (!(file instanceof File)) {
      return c.json({ error: "No file uploaded" }, 400);
    }

    const mediaId = randomUUID();
    const ext = extname(file.name).toLowerCase() || "";

    // Audio and video only enter through the chunked upload session, which
    // checks the bytes, records what a post needs to know, and has a video
    // made playable. Checked by extension too: a browser's declared type is a
    // guess, and drag-and-drop skips the file picker's filter.
    const isAudio = file.type.startsWith("audio/") || AUDIO_EXTENSION.test(ext);
    if (isAudio || file.type.startsWith("video/") || VIDEO_EXTENSION.test(ext)) {
      const format = isAudio ? "audio" : "video";
      const subject = isAudio ? "Audio" : "Video";
      const offered = await resolveOfferedFormats(ctx, c);
      // Point at the create menu only when its entry is there.
      const entry = offered.includes(format) && POST_FORMATS.find((f) => f.id === format);
      const error = entry
        ? `${subject} is uploaded in a post of its own (New post ▾ → ${entry.createLabel}), where it is checked and timed.`
        : `${subject} can't be uploaded here.`;
      return c.json({ error }, 415);
    }

    let buffer: Buffer;
    try {
      buffer = await cleanPicture(Buffer.from(await file.arrayBuffer()));
    } catch (err) {
      if (err instanceof UnreadableFileError) return c.json({ error: err.message }, 422);
      throw err;
    }
    const storageKey = `${keyPrefix}${mediaId}${ext}`;
    const stored = await storage.put(storageKey, buffer, file.type);

    await insertMedia(
      db,
      {
        id: mediaId,
        storageKey,
        originalName: file.name,
        mimeType: file.type,
        size: buffer.length,
      },
      tenantId
    );

    // Fire-and-forget, like the publish hook: an upload must not fail because
    // the host's screening provider is having a bad day.
    fireMediaUploaded(ctx, {
      tenantId,
      mediaId,
      storageKey: stored.key,
      filename: file.name,
      mimeType: file.type,
      size: buffer.length,
      data: buffer,
    });

    const accept = c.req.header("accept") || "";
    if (accept.includes("application/json")) {
      return c.json({
        id: mediaId,
        url: stored.url,
        storageKey: stored.key,
        filename: file.name,
      });
    }
    return c.redirect(`${adminBase}/media`);
  });

  // Generate an image with AI straight into the library — same generator the
  // post editor's cover-image panel uses (`generate-cover-image.ts`), minus
  // the "cover" filename framing.
  app.post("/media/generate", async (c) => {
    const effectiveComfy = await resolveEffectiveComfyConfig(db, tenantId, comfy);
    if (!isComfyConfigured(effectiveComfy)) {
      return c.json({ error: "Image generation is not configured" }, 503);
    }

    const body = await c
      .req.json<{ prompt?: string; width?: number; height?: number }>()
      .catch(() => ({}) as { prompt?: string; width?: number; height?: number });
    const prompt = body.prompt?.trim();
    if (!prompt) {
      return c.json({ error: "A prompt is required" }, 400);
    }

    try {
      const result = await generateImage({
        db,
        storage,
        tenantId,
        comfy: effectiveComfy,
        keyPrefix,
        prompt,
        width: body.width,
        height: body.height,
      });
      await recordImageGeneration(tenantId);
      return c.json(result);
    } catch (err) {
      console.error("Media image generation failed:", err);
      return c.json(
        { error: err instanceof Error ? err.message : "Image generation failed" },
        502,
      );
    }
  });

  // How a video's processing is going, for the editor to poll. Under a path of
  // its own because `/media/:id` would also match `/media/list`.
  app.get("/media/:id/status", async (c) => {
    const progress = await getMediaProgress(db, tenantId, c.req.param("id"), (key) =>
      storage.url(key)
    );
    return progress ? c.json(progress) : c.json({ error: "No such file" }, 404);
  });

  app.post("/media/delete/:id", async (c) => {
    try {
      await deleteMedia(db, storage, keyPrefix, tenantId, c.req.param("id"));
    } catch (err) {
      console.error("media delete failed:", err);
      return c.redirect(`${adminBase}/media?error=delete`);
    }
    return c.redirect(`${adminBase}/media`);
  });

  return app;
}
