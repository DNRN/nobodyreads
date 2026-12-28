import type { Database } from "../db/index.js";
import type { MediaStatus } from "../content/types.js";
import type { MediaStorage } from "../media/storage.js";
import {
  beginVideoProcessing,
  completeVideoProcessing,
  failVideoProcessing,
  videoDerivedKeys,
} from "../media/video-processing.js";

/**
 * A 12-second upright video as an upload and its processing leave it. Returns
 * the storage keys of the files a transcoder made from it.
 */
export async function seedVideo(
  db: Database,
  tenantId: string,
  mediaId: string,
  status: MediaStatus = "ready",
): Promise<{ playback: string; poster: string }> {
  const size = { width: 1080, height: 1920 };
  let run = "";
  await beginVideoProcessing(
    db,
    { accept: () => ({ ok: true }), start: (event) => void (run = event.run) },
    60_000,
    {
      tenantId,
      mediaId,
      keyPrefix: "",
      storageKey: `original-of-${mediaId}.mp4`,
      originalName: "IMG_1.MOV",
      mimeType: "video/mp4",
      size: 100,
      probe: {
        ...size,
        container: "quicktime",
        videoCodec: "hevc",
        h264Profile: null,
        audioCodec: "aac",
        durationSeconds: 12,
      },
    },
  );
  if (status === "failed") {
    await failVideoProcessing(db, { tenantId, mediaId, run, reason: "We couldn't process this video." });
  }
  if (status === "ready") {
    const done = { ...size, tenantId, mediaId, run, keyPrefix: "", durationSeconds: 12, playbackSize: 50, posterSize: 5 };
    // Storage is only used to delete files, and there are none to delete.
    await completeVideoProcessing(db, {} as MediaStorage, done);
  }
  return videoDerivedKeys("", mediaId, run);
}
