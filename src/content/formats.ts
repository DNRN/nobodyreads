import type { Media, Page, PostFormat } from "./types.js";
import { formatDuration } from "../shared/duration.js";

/**
 * Every post format, in the order the create menu offers them. The one place
 * that says how a format is named, started, stored, published and announced:
 * the create menu, the editor, the publish dialog, the content list and the
 * subscriber email all read it. A site may offer fewer (`offeredFormats`,
 * ADR 0008).
 *
 * Imports nothing that needs a server, so the admin's browser code reads it too
 * (`nobodyreads/post-formats`).
 */
export interface PostFormatSpec {
  id: PostFormat;
  /** Name in the editor's format switch and the content list. */
  label: string;
  /** Entry in the "New post" menu. */
  createLabel: string;
  /** Title of its card on the first-run dashboard: "Write", "Record". */
  startLabel: string;
  /** One line under `createLabel` on what this makes and where it goes. */
  createHint: (siteNoun?: string) => string;
  /** Stored `content_type`; NULL is text. */
  contentType: string | null;
  /** What a post in it is called: "New episode: …" in the subscriber email. */
  noun: string;
  /** The email's call to action: "Listen" → "Listen · 45 min". */
  verb: string;
  /** The file a post needs before it can be published, or null: "Add a video before …". */
  needs: string | null;
  /** Who picks it up from a feed. `publicOnly`: gated posts are left out of that feed. */
  feed: { label: string; publicOnly: boolean };
  /** SVG path data, drawn as a line in a 24 × 24 box. */
  icon: string;
}

export const POST_FORMATS: readonly PostFormatSpec[] = [
  {
    id: "text",
    label: "Text",
    createLabel: "Text post",
    startLabel: "Write",
    createHint: (siteNoun = "site") => `Dated. On your ${siteNoun}, by email, in feed apps.`,
    contentType: null,
    noun: "post",
    verb: "Read post",
    needs: null,
    feed: { label: "Feed apps (RSS)", publicOnly: false },
    icon: "M4 6h16M4 12h12M4 18h14",
  },
  {
    id: "audio",
    label: "Audio",
    createLabel: "Audio episode",
    startLabel: "Record",
    createHint: (siteNoun = "site") => `Recording first. On your ${siteNoun}, by email, in podcast apps.`,
    contentType: "audio",
    noun: "episode",
    verb: "Listen",
    needs: "the episode's audio",
    feed: { label: "Podcast apps (Apple, Spotify…)", publicOnly: true },
    icon: "M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4",
  },
  {
    id: "video",
    label: "Video",
    createLabel: "Video",
    startLabel: "Film",
    createHint: (siteNoun = "site") => `Video first. On your ${siteNoun}, by email, in feed apps.`,
    contentType: "video",
    noun: "video",
    verb: "Watch",
    needs: "a video",
    feed: { label: "Feed apps (RSS)", publicOnly: false },
    icon: "M4 6h11v12H4zM15 10.5l5-3v9l-5-3",
  },
];

/** Pages have no format registry entry because they are text-only. */
export const PAGE_CREATE_HINT = "Standalone, like About. Never emailed.";

/** The spec for a format; unknown values fall back to text. */
export function postFormat(id: string | null | undefined): PostFormatSpec {
  return POST_FORMATS.find((f) => f.id === id) ?? POST_FORMATS[0];
}

/** Reads a stored `content_type`. Unknown values read as text, never as a broken format. */
export function formatFromContentType(contentType: string | null | undefined): PostFormat {
  return POST_FORMATS.find((f) => f.contentType !== null && f.contentType === contentType)?.id ?? "text";
}

/** Why a post in this format can't be published while its file is missing. */
export function missingMediaMessage(format: PostFormat): string {
  return `Add ${postFormat(format).needs} before publishing — or switch the post to text.`;
}

/** Why a post can't be published with this file yet, or null when it can. */
export function unreadyMediaMessage(file: Pick<Media, "status" | "failureReason">): string | null {
  if (file.status === "ready") return null;
  return file.failureReason ?? "Wait for your video to finish processing before you publish.";
}

/**
 * The file a post carries, given the one its author has picked: that one, or
 * still the `current` one.
 *
 * A draft takes a video that is being processed. A live post waits until it
 * plays, because `/editor/save` refuses it one that doesn't. A video that failed
 * is never taken. `picked` is undefined while the library is loading.
 */
export function carriedMedia(
  picked: Pick<Media, "id" | "status"> | undefined,
  current: string,
  live: boolean,
): string {
  if (!picked) return current;
  if (picked.status === "ready" || (picked.status === "processing" && !live)) return picked.id;
  // Went live as text, with a video from its draft days that isn't ready.
  if (live && picked.id === current) return "";
  return current;
}

/**
 * What the content list says about a post's file: how long it is, or what still
 * stands between the post and publishing. Null for text, and for a video whose
 * file doesn't say its length. `file` is undefined when the post has none, or
 * one that was deleted.
 */
export function mediaBadge(
  post: Pick<Page, "format">,
  file: Pick<Media, "status" | "durationSeconds"> | undefined,
): string | null {
  const spec = postFormat(post.format);
  if (!spec.needs) return null;
  if (!file) return `needs ${spec.label.toLowerCase()}`;
  if (file.status !== "ready") return file.status;
  return file.durationSeconds ? formatDuration(file.durationSeconds) : null;
}
