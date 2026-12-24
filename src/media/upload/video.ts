import { extname } from "node:path";
import { UnreadableFileError, type ByteSource } from "./bytes.js";
import { EBML_HEADER, readMatroska } from "./matroska.js";
import { readMp4 } from "./mp4.js";

/**
 * How an accepted video is stored: the MIME type served for it and the
 * extension its storage key gets.
 */
export interface VideoType {
  mimeType: string;
  ext: string;
}

/**
 * MP4, M4V and MOV are one family of boxes, and MOV is served as MP4 because
 * browsers play the one and not the other's name.
 */
const MP4: VideoType = { mimeType: "video/mp4", ext: ".mp4" };
const WEBM: VideoType = { mimeType: "video/webm", ext: ".webm" };
const MATROSKA: VideoType = { mimeType: "video/x-matroska", ext: ".mkv" };

const DECLARED: Record<string, VideoType> = {
  "video/mp4": MP4,
  "video/x-m4v": MP4,
  "video/quicktime": MP4,
  "video/webm": WEBM,
  "video/x-matroska": MATROSKA,
  "video/matroska": MATROSKA,
};

const BY_EXTENSION: Record<string, VideoType> = {
  ".mp4": MP4,
  ".m4v": MP4,
  ".mov": MP4,
  ".webm": WEBM,
  ".mkv": MATROSKA,
};

/** What a file with each container is stored as. */
const BY_CONTAINER: Record<VideoProbe["container"], VideoType> = {
  mp4: MP4,
  quicktime: MP4,
  webm: WEBM,
  matroska: MATROSKA,
};

/** What an uploaded video is, according to its own headers. */
export interface VideoProbe {
  container: "mp4" | "quicktime" | "webm" | "matroska";
  /** "h264", "hevc", "vp9", "av1"… A codec without a name here keeps the file's own id. */
  videoCodec: string;
  /** H.264's `profile_idc` (100 is High). Null for other codecs, and in Matroska. */
  h264Profile: number | null;
  /** Null when the video is silent. */
  audioCodec: string | null;
  /** As displayed: an upright phone video is taller than it is wide. */
  width: number;
  height: number;
  /** Whole seconds. Null when the file doesn't say, as screen recorders' WebM often doesn't. */
  durationSeconds: number | null;
}

export type VideoProbeResult =
  | { ok: true; type: VideoType; video: VideoProbe }
  | { ok: false; reason: string };

/**
 * The accepted video type a client declared, or null. A browser that doesn't
 * know the extension declares nothing at all (`.mkv`, most often), so the
 * name decides then.
 */
export function normalizeVideoMime(declared: string, filename = ""): VideoType | null {
  const bare = declared.split(";")[0].trim().toLowerCase();
  if (bare === "" || bare === "application/octet-stream") {
    const ext = extname(filename).toLowerCase();
    return Object.hasOwn(BY_EXTENSION, ext) ? BY_EXTENSION[ext] : null;
  }
  // Own keys only, as in `normalizeAudioMime`: this is client input.
  return Object.hasOwn(DECLARED, bare) ? DECLARED[bare] : null;
}

/**
 * Read an uploaded file's headers and decide whether it is the video it claims
 * to be. Like `probeAudio`, the format comes from the bytes alone and is
 * compared with the declared type afterwards.
 *
 * Whether the codecs are any use is the video pipeline's decision, not this
 * one's. Throws when the bytes cannot be fetched: that says nothing about the
 * file, so the upload must survive it.
 */
export async function probeVideo(file: ByteSource, declared: VideoType): Promise<VideoProbeResult> {
  let video: VideoProbe;
  try {
    const head = await file.read(0, 8);
    if (head.toString("latin1", 4, 8) === "ftyp") video = await readMp4(file);
    else if (head.length === 8 && head.readUInt32BE(0) === EBML_HEADER) video = await readMatroska(file);
    else return { ok: false, reason: "This isn't a video file we can read. Upload MP4, MOV, WebM or MKV." };
  } catch (err) {
    if (err instanceof UnreadableFileError) return { ok: false, reason: err.message };
    // A field that ends past the end of the file: damaged, or not what it says.
    if (err instanceof RangeError) {
      return { ok: false, reason: "This video is cut short or damaged. Export it again." };
    }
    throw err;
  }

  if (!(video.width > 0 && video.height > 0)) {
    return { ok: false, reason: "This video doesn't say how large its picture is. Export it again." };
  }

  const type = BY_CONTAINER[video.container];
  // Two families, not four names: a MOV called `.mp4`, or the other way round,
  // is everyday; an MP4 called `.webm` is mislabeled.
  if ((type.mimeType === MP4.mimeType) !== (declared.mimeType === MP4.mimeType)) {
    return {
      ok: false,
      reason: `This is really a ${type.ext} video. Rename it to end in ${type.ext} and upload it again.`,
    };
  }

  const { durationSeconds } = video;
  return {
    ok: true,
    type,
    video: {
      ...video,
      durationSeconds: durationSeconds === null ? null : Math.max(1, Math.round(durationSeconds)),
    },
  };
}
