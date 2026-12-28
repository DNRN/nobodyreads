import type { Database } from "../db/index.js";
import { createMediaStorage } from "../media/storage.js";
import { getPlayableVideo } from "../media/video-processing.js";
import { resolveMediaValue } from "../shared/site-settings.js";
import type { Page, PlayableVideo } from "./types.js";

/**
 * The video a post plays. Null when it has none, or one that isn't ready or was
 * deleted: the post then reads as text rather than showing a dead player.
 *
 * The poster is the author's share image when there is one, else the frame the
 * pipeline took.
 *
 * Nothing here knows about paywalls. Pass the page this reader may see: a gated
 * one has already lost its video (`redactPage`).
 */
export async function resolvePostVideo(
  db: Database,
  tenantId: string,
  post: Pick<Page, "video" | "seo">,
): Promise<PlayableVideo | null> {
  if (!post.video) return null;
  const storage = createMediaStorage();
  const urlFn = (key: string) => storage.url(key);
  const video = await getPlayableVideo(db, tenantId, post.video.mediaId, urlFn);
  return video && { ...video, posterUrl: resolveMediaValue(post.seo?.ogImage, urlFn) ?? video.posterUrl };
}
