import type { Database } from "../db/index.js";
import type { MediaStorage } from "./storage.js";
import type { VideoProbe } from "./upload/video.js";
import { completeVideoProcessing, type VideoPipeline } from "./video-processing.js";

/**
 * A pipeline for hosts that cannot transcode: it takes the videos browsers
 * already play, exactly as uploaded, and refuses the rest with a way to fix
 * them. What the standalone server uses.
 */
export function passthroughVideoPipeline(deps: {
  db: Database;
  storage: MediaStorage;
}): VideoPipeline {
  return {
    accept(probe) {
      const reason = whyNotPlayable(probe);
      return reason === null ? { ok: true } : { ok: false, reason };
    },
    async start({ tenantId, mediaId, run, keyPrefix, probe }) {
      const { width, height, durationSeconds } = probe;
      await completeVideoProcessing(deps.db, deps.storage, {
        tenantId,
        mediaId,
        run,
        keyPrefix,
        width,
        height,
        durationSeconds,
      });
    },
  };
}

/**
 * Baseline, Main and High: H.264's 8-bit 4:2:0 profiles, the only ones every
 * browser decodes. High 10, High 4:2:2 and up are what cameras and editors use.
 */
const PLAYABLE_H264_PROFILES = [66, 77, 100];

const CODEC_LABELS: Record<string, string> = {
  hevc: "HEVC",
  av1: "AV1",
  vp8: "VP8",
  vp9: "VP9",
  h264: "H.264",
  prores: "ProRes",
  mpeg4: "MPEG-4 Part 2",
  mjpeg: "Motion JPEG",
  aac: "AAC",
  opus: "Opus",
  mp3: "MP3",
  pcm: "uncompressed audio",
  alac: "Apple Lossless",
  flac: "FLAC",
  ac3: "Dolby Digital",
  eac3: "Dolby Digital Plus",
};

/** Why a browser may not play this file as it is, in words for its author. */
function whyNotPlayable(probe: VideoProbe): string | null {
  const { container, videoCodec, h264Profile, audioCodec } = probe;
  const label = (codec: string) =>
    Object.hasOwn(CODEC_LABELS, codec) ? CODEC_LABELS[codec] : codec;

  if (container === "matroska") {
    return "Browsers can't play MKV files. Export it as MP4, with H.264 video and AAC sound.";
  }

  const webm = container === "webm";
  const videoPlays = webm ? videoCodec === "vp8" || videoCodec === "vp9" : videoCodec === "h264";
  if (!videoPlays) {
    const iphone =
      videoCodec === "hevc"
        ? " On an iPhone: Settings → Camera → Formats → Most Compatible."
        : "";
    return `This video uses ${label(videoCodec)}, which many browsers can't play. Export it as H.264.${iphone}`;
  }
  if (!webm && !PLAYABLE_H264_PROFILES.includes(h264Profile ?? 0)) {
    return "This video uses a professional kind of H.264 that browsers can't play. Export it as 8-bit 4:2:0 H.264.";
  }

  const audioPlays =
    audioCodec === null ||
    (webm ? audioCodec === "opus" || audioCodec === "vorbis" : audioCodec === "aac");
  if (!audioPlays) {
    return `This video's sound uses ${label(audioCodec)}, which many browsers can't play. Export it with ${webm ? "Opus" : "AAC"} sound.`;
  }
  return null;
}
