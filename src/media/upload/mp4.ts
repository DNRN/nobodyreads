import { UnreadableFileError, type ByteSource } from "./bytes.js";
import type { VideoProbe } from "./video.js";

/**
 * Reads what a video is from an MP4, M4V or QuickTime file (ISO/IEC 14496-12
 * and its ancestor, the QuickTime File Format): nested boxes, each a size, a
 * four-letter type and a payload. Only box headers and a handful of small
 * boxes are read; the media data and its sample tables are skipped over.
 */

/** A box, which begins at `at`, and its payload, `[start, end)` in the file. */
export interface Box {
  type: string;
  at: number;
  start: number;
  end: number;
}

export type Span = Pick<Box, "start" | "end">;

/** Sample entry types → our codec names. Anything else keeps its own four letters. */
const CODECS: Record<string, string> = {
  avc1: "h264",
  avc3: "h264",
  hvc1: "hevc",
  hev1: "hevc",
  // Dolby Vision in an HEVC stream: phones label it so instead of `hvc1`.
  dvh1: "hevc",
  dvhe: "hevc",
  vp08: "vp8",
  vp09: "vp9",
  av01: "av1",
  mp4v: "mpeg4",
  jpeg: "mjpeg",
  mjpa: "mjpeg",
  mjpb: "mjpeg",
  apch: "prores",
  apcn: "prores",
  apcs: "prores",
  apco: "prores",
  ap4h: "prores",
  ap4x: "prores",
  // Can also label MP3, rarely. Browsers play that too, so it isn't told apart.
  mp4a: "aac",
  Opus: "opus",
  fLaC: "flac",
  alac: "alac",
  "ac-3": "ac3",
  "ec-3": "eac3",
  ".mp3": "mp3",
  lpcm: "pcm",
  sowt: "pcm",
  twos: "pcm",
  in24: "pcm",
  fl32: "pcm",
};

/** The way from a track down to its sample entry: each box sits in the one before. */
const TO_SAMPLE_TABLE = ["mdia", "minf", "stbl"];

/** Bytes of a visual sample entry before its own child boxes. */
const VISUAL_ENTRY_BYTES = 78;

interface Track {
  /** `vide`, `soun`, or one of many others (timecode, metadata, captions). */
  kind: string;
  /** Players skip disabled tracks: chapter images, an alternative sound mix. */
  enabled: boolean;
  /** As displayed, after the track's rotation. */
  width: number;
  height: number;
  codec: string;
  h264Profile: number | null;
}

export async function readMp4(file: ByteSource): Promise<VideoProbe> {
  let brand = "";
  let moov: Box | null = null;
  // `moov` may come before or after the media data; its header is one hop away
  // either way, however large that data is.
  for await (const box of boxes(file, { start: 0, end: file.size })) {
    if (box.type === "ftyp") brand = (await file.read(box.start, 4)).toString("latin1");
    if (box.type === "moov") {
      moov = box;
      break;
    }
  }
  if (!moov) throw new UnreadableFileError("This video is cut short or damaged. Export it again.");

  let durationSeconds: number | null = null;
  const tracks: Track[] = [];
  for await (const box of boxes(file, moov)) {
    if (box.type === "mvhd") durationSeconds = await readDuration(file, box);
    if (box.type === "trak") {
      const track = await readTrack(file, box);
      if (track) tracks.push(track);
    }
  }

  const pick = (kind: string) => {
    const ofKind = tracks.filter((t) => t.kind === kind);
    return ofKind.find((t) => t.enabled) ?? ofKind[0];
  };
  const video = pick("vide");
  if (!video) throw new UnreadableFileError("This file has no video in it.");

  return {
    container: brand === "qt  " ? "quicktime" : "mp4",
    videoCodec: video.codec,
    h264Profile: video.h264Profile,
    audioCodec: pick("soun")?.codec ?? null,
    width: video.width,
    height: video.height,
    durationSeconds,
  };
}

/** The boxes directly inside `within`, in file order. */
export async function* boxes(file: ByteSource, within: Span): AsyncGenerator<Box> {
  for (let at = within.start; at + 8 <= within.end; ) {
    const head = await file.read(at, 16);
    let size = head.readUInt32BE(0);
    let headerBytes = 8;
    if (size === 1) {
      // Too large for 32 bits: the real size follows the type.
      size = Number(head.readBigUInt64BE(8));
      headerBytes = 16;
    } else if (size === 0) {
      size = within.end - at; // "to the end of the file"
    }
    if (size < headerBytes) return;
    const end = Math.min(at + size, within.end);
    yield { type: head.toString("latin1", 4, 8), at, start: at + headerBytes, end };
    at = end;
  }
}

/** Seconds from the movie header, or null when it leaves them out, as fragmented files do. */
async function readDuration(file: ByteSource, mvhd: Box): Promise<number | null> {
  const b = await file.read(mvhd.start, 32);
  const wide = b[0] === 1;
  const timescale = b.readUInt32BE(wide ? 20 : 12);
  const units = wide ? Number(b.readBigUInt64BE(24)) : b.readUInt32BE(16);
  // All ones means "unknown"; as a double, 64 of them round up to 2^64.
  const unknown = units === (wide ? 2 ** 64 : 2 ** 32 - 1);
  return timescale > 0 && units > 0 && !unknown ? units / timescale : null;
}

async function readTrack(file: ByteSource, trak: Box): Promise<Track | null> {
  const track: Partial<Track> = {};

  /** Returns true once the sample entry is read: the tables after it are large. */
  async function visit(within: Span, depth: number): Promise<boolean> {
    for await (const box of boxes(file, within)) {
      if (box.type === TO_SAMPLE_TABLE[depth]) {
        if (await visit(box, depth + 1)) return true;
      } else if (box.type === "tkhd") {
        Object.assign(track, await readTrackHeader(file, box));
      } else if (box.type === "hdlr") {
        // QuickTime has a second one under `minf`, for the data; the first is the media's.
        track.kind ??= (await file.read(box.start + 8, 4)).toString("latin1");
      } else if (box.type === "stsd") {
        await readSampleEntry(file, box, track);
        return true;
      }
    }
    return false;
  }

  await visit(trak, 0);
  const { kind, enabled = true, width = 0, height = 0, codec, h264Profile = null } = track;
  return kind && codec ? { kind, enabled, width, height, codec, h264Profile } : null;
}

async function readTrackHeader(
  file: ByteSource,
  tkhd: Box,
): Promise<Pick<Track, "enabled" | "width" | "height">> {
  const b = await file.read(tkhd.start, 96);
  const matrix = b[0] === 1 ? 52 : 40;
  /** 16.16 fixed point, unsigned: the signs only say which way it turned. */
  const fixed = (at: number) => Math.abs(b.readInt32BE(at)) / 65536;
  const [a, bb, c, d] = [fixed(matrix), fixed(matrix + 4), fixed(matrix + 12), fixed(matrix + 16)];
  const w = b.readUInt32BE(matrix + 36) / 65536;
  const h = b.readUInt32BE(matrix + 40) / 65536;
  return {
    enabled: (b[3] & 1) === 1,
    // A quarter turn is a = d = 0, b = c = 1, which swaps the two.
    width: Math.round(a * w + c * h),
    height: Math.round(bb * w + d * h),
  };
}

/** The first sample entry says which codec the track holds. */
async function readSampleEntry(file: ByteSource, stsd: Box, track: Partial<Track>): Promise<void> {
  // Version, flags and an entry count, then entries shaped like boxes.
  for await (const entry of boxes(file, { start: stsd.start + 8, end: stsd.end })) {
    track.codec = Object.hasOwn(CODECS, entry.type) ? CODECS[entry.type] : entry.type.trim();
    if (track.codec === "h264") {
      const children = { start: entry.start + VISUAL_ENTRY_BYTES, end: entry.end };
      for await (const box of boxes(file, children)) {
        if (box.type !== "avcC") continue;
        track.h264Profile = (await file.read(box.start, 2))[1];
        break;
      }
    }
    return;
  }
}
