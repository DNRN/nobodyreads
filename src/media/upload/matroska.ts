import { UnreadableFileError, type ByteSource } from "./bytes.js";
import type { VideoProbe } from "./video.js";

/**
 * Reads what a video is from a WebM or Matroska file (RFC 8794 and RFC 9559):
 * nested elements, each an id, a size and a payload. The facts we need come
 * before the first cluster of media data, so reading stops there.
 */

/** The first four bytes of every WebM and Matroska file. */
export const EBML_HEADER = 0x1a45dfa3;
const DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const CODEC_ID = 0x86;
const VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;

const VIDEO_TRACK = 1;
const AUDIO_TRACK = 2;

/** Codec ids → our codec names, by prefix. Anything else keeps its own id. */
const CODECS: [prefix: string, name: string][] = [
  ["V_VP8", "vp8"],
  ["V_VP9", "vp9"],
  ["V_AV1", "av1"],
  ["V_MPEG4/ISO/AVC", "h264"],
  ["V_MPEGH/ISO/HEVC", "hevc"],
  ["V_MPEG4/", "mpeg4"],
  ["V_PRORES", "prores"],
  ["V_MJPEG", "mjpeg"],
  ["A_OPUS", "opus"],
  ["A_VORBIS", "vorbis"],
  ["A_AAC", "aac"],
  ["A_MPEG/L3", "mp3"],
  ["A_EAC3", "eac3"],
  ["A_AC3", "ac3"],
  ["A_FLAC", "flac"],
  ["A_PCM", "pcm"],
];

/** An element's payload, `[start, end)` in the file. */
interface Element {
  id: number;
  start: number;
  end: number;
}

type Span = Pick<Element, "start" | "end">;

interface Track {
  type: number;
  codec: string;
  width: number;
  height: number;
}

export async function readMatroska(file: ByteSource): Promise<VideoProbe> {
  let docType = "";
  let durationSeconds: number | null = null;
  const tracks: Track[] = [];

  for await (const top of elements(file, { start: 0, end: file.size })) {
    if (top.id === EBML_HEADER) {
      for await (const el of elements(file, top)) {
        if (el.id === DOC_TYPE) docType = await text(file, el);
      }
    }
    if (top.id !== SEGMENT) continue;
    for await (const el of elements(file, top)) {
      if (el.id === CLUSTER) break;
      if (el.id === INFO) durationSeconds = await readDuration(file, el);
      if (el.id === TRACKS) {
        for await (const entry of elements(file, el)) {
          if (entry.id !== TRACK_ENTRY) continue;
          const track = await readTrack(file, entry);
          if (track.type === VIDEO_TRACK || track.type === AUDIO_TRACK) tracks.push(track);
        }
      }
    }
    break;
  }

  const video = tracks.find((t) => t.type === VIDEO_TRACK);
  if (!video) throw new UnreadableFileError("This file has no video in it.");
  return {
    container: docType === "webm" ? "webm" : "matroska",
    videoCodec: video.codec,
    h264Profile: null,
    audioCodec: tracks.find((t) => t.type === AUDIO_TRACK)?.codec ?? null,
    width: video.width,
    height: video.height,
    durationSeconds,
  };
}

/** The elements directly inside `within`, in file order. */
async function* elements(file: ByteSource, within: Span): AsyncGenerator<Element> {
  for (let at = within.start; at < within.end; ) {
    // An id takes up to 4 bytes and a size up to 8. Leading zero bits in the
    // first byte of each say how many.
    const head = await file.read(at, 12);
    const idBytes = Math.clz32(head[0]) - 23;
    const sizeBytes = Math.clz32(head[idBytes]) - 23;
    if (idBytes > 4 || sizeBytes > 8) return;

    const id = head.readUIntBE(0, idBytes);
    const start = at + idBytes + sizeBytes;
    let size = head[idBytes] & (0xff >> sizeBytes);
    // All ones: a live recorder did not know yet, so it runs to the end.
    let unknown = size === 0xff >> sizeBytes;
    for (const byte of head.subarray(idBytes + 1, idBytes + sizeBytes)) {
      size = size * 256 + byte;
      unknown &&= byte === 0xff;
    }
    const end = unknown ? within.end : Math.min(start + size, within.end);
    yield { id, start, end };
    at = end;
  }
}

/** Seconds, or null when the recorder never went back to fill them in. */
async function readDuration(file: ByteSource, info: Element): Promise<number | null> {
  let nanosecondsPerUnit = 1_000_000;
  let units = 0;
  for await (const el of elements(file, info)) {
    if (el.id === TIMESTAMP_SCALE) nanosecondsPerUnit = await uint(file, el);
    if (el.id === DURATION) {
      const b = await file.read(el.start, el.end - el.start);
      units = b.length === 4 ? b.readFloatBE(0) : b.readDoubleBE(0);
    }
  }
  const seconds = (units * nanosecondsPerUnit) / 1e9;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

async function readTrack(file: ByteSource, entry: Element): Promise<Track> {
  const track: Track = { type: 0, codec: "", width: 0, height: 0 };
  for await (const el of elements(file, entry)) {
    if (el.id === TRACK_TYPE) track.type = await uint(file, el);
    if (el.id === CODEC_ID) {
      const id = await text(file, el);
      track.codec = CODECS.find(([prefix]) => id.startsWith(prefix))?.[1] ?? id;
    }
    if (el.id === VIDEO) {
      for await (const field of elements(file, el)) {
        if (field.id === PIXEL_WIDTH) track.width = await uint(file, field);
        if (field.id === PIXEL_HEIGHT) track.height = await uint(file, field);
      }
    }
  }
  return track;
}

/** A big-endian unsigned integer of up to 8 bytes; none means zero. */
async function uint(file: ByteSource, el: Element): Promise<number> {
  const b = await file.read(el.start, Math.min(el.end - el.start, 8));
  return b.reduce((n, byte) => n * 256 + byte, 0);
}

/** A short string, which may be padded with zero bytes. */
async function text(file: ByteSource, el: Element): Promise<string> {
  const b = await file.read(el.start, Math.min(el.end - el.start, 64));
  return b.toString("latin1").replace(/\0+$/, "");
}
