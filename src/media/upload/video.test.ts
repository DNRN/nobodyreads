import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { MediaStorage } from "../storage.js";
import { uploadedParts, type ByteSource } from "./bytes.js";
import { normalizeVideoMime, probeVideo } from "./video.js";

/**
 * The probe decides which videos enter and what the pipeline is told about
 * them, so it runs on real encodes (3 s clips from ffmpeg). They are read the
 * way an upload is: cut into parts, through ranged storage reads.
 */

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name));

const PART = 16 * 1024 * 1024;

/**
 * A file of `size` bytes in storage, whose content `at` makes up on demand, so
 * a 2 GB one costs nothing. Counts what reading it takes.
 */
function stored(size: number, at: (from: number, to: number) => Buffer, chunkBytes = PART) {
  const cost = { reads: 0, bytes: 0 };
  const storage = {
    async openRead(key: string, range: { start: number; end: number }) {
      const base = Number(key) * chunkBytes;
      const bytes = at(base + range.start, base + range.end + 1);
      cost.reads++;
      cost.bytes += bytes.length;
      return Readable.from([bytes]);
    },
  } as unknown as MediaStorage;
  const keys = Array.from({ length: Math.ceil(size / chunkBytes) }, (_, n) => String(n));
  return { file: uploadedParts(storage, keys, chunkBytes, size), cost };
}

/** Parts far smaller than the headers, so reads have to cross them. */
function inSmallParts(bytes: Buffer): ByteSource {
  return stored(bytes.length, (from, to) => bytes.subarray(from, to), 1000).file;
}

function probe(bytes: Buffer, declared: string) {
  return probeVideo(inSmallParts(bytes), normalizeVideoMime(declared)!);
}

const MP4 = { mimeType: "video/mp4", ext: ".mp4" };

describe("probeVideo", () => {
  const h264 = { container: "mp4", videoCodec: "h264", h264Profile: 100, audioCodec: "aac", width: 96, height: 54, durationSeconds: 3 };
  it.each([
    ["an MP4 with its index first", "h264-moov-first.mp4", "video/mp4", MP4, h264],
    ["an MP4 with its index last", "h264-moov-last.mp4", "video/mp4", MP4, h264],
    ["a silent screen recording", "silent.mp4", "video/mp4", MP4, { ...h264, audioCodec: null }],
    ["an HEVC MOV, as an iPhone records", "hevc.mov", "video/quicktime", MP4, { ...h264, container: "quicktime", videoCodec: "hevc", h264Profile: null }],
    ["an upright phone video, stored sideways", "portrait.mov", "video/quicktime", MP4, { ...h264, container: "quicktime", audioCodec: null, width: 54, height: 96 }],
    ["a WebM", "vp9.webm", "video/webm", { mimeType: "video/webm", ext: ".webm" }, { ...h264, container: "webm", videoCodec: "vp9", h264Profile: null, audioCodec: "opus" }],
    ["a Matroska file", "h264.mkv", "video/x-matroska", { mimeType: "video/x-matroska", ext: ".mkv" }, { ...h264, container: "matroska", h264Profile: null }],
  ])("reads %s", async (_label, name, declared, type, video) => {
    expect(await probe(fixture(name), declared)).toEqual({ ok: true, type, video });
  });

  it("takes a MOV called .mp4: phones and editors mix the two", async () => {
    expect(await probe(fixture("hevc.mov"), "video/mp4")).toMatchObject({ ok: true, type: MP4 });
  });

  it.each([
    ["audio in an MP4", fixture("tone.m4a"), "video/mp4", /no video in it/],
    ["a PNG called .mp4", Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex"), "video/mp4", /isn't a video file/],
    ["an empty-ish file", Buffer.from("hi"), "video/mp4", /isn't a video file/],
    ["a WebM called .mp4", fixture("vp9.webm"), "video/mp4", /really a \.webm video/],
    ["an MP4 cut off before its index", fixture("h264-moov-last.mp4").subarray(0, 9000), "video/mp4", /cut short or damaged/],
  ])("refuses %s, and says why", async (_label, bytes, declared, reason) => {
    const result = await probe(bytes, declared);

    expect(result).toEqual({ ok: false, reason: expect.stringMatching(reason) });
  });

  it("does not know how long a video is when its recorder never wrote it down", async () => {
    // A live recorder's WebM: the same file with its duration element voided.
    const bytes = Buffer.from(fixture("vp9.webm"));
    bytes[bytes.indexOf(Buffer.from("4489", "hex")) + 1] = 0x88;

    expect(await probe(bytes, "video/webm")).toMatchObject({ ok: true, video: { durationSeconds: null, width: 96 } });
  });

  it("finds the index at the end of a 2 GB file in a few small reads", async () => {
    const small = fixture("h264-moov-last.mp4");
    const moov = small.subarray(small.indexOf("moov") - 4);
    const ftyp = small.subarray(0, small.readUInt32BE(0));
    const size = 2_000_000_000;
    // The media data in between needs a 64-bit size, as real files this big do.
    const mdat = Buffer.alloc(16);
    mdat.writeUInt32BE(1, 0);
    mdat.write("mdat", 4, "latin1");
    mdat.writeBigUInt64BE(BigInt(size - ftyp.length - moov.length), 8);
    const head = Buffer.concat([ftyp, mdat]);
    const moovAt = size - moov.length;

    const { file, cost } = stored(size, (from, to) => {
      const out = Buffer.alloc(to - from);
      if (from < head.length) head.copy(out, 0, from);
      if (to > moovAt) moov.copy(out, Math.max(moovAt - from, 0), Math.max(from - moovAt, 0));
      return out;
    });
    const result = await probeVideo(file, MP4);

    expect(result).toMatchObject({ ok: true, video: { videoCodec: "h264", audioCodec: "aac", durationSeconds: 3 } });
    expect(cost.reads).toBeLessThan(10);
    expect(cost.bytes).toBeLessThan(1_000_000);
  });

  it("gives up on a file made of nothing but empty boxes", async () => {
    const box = Buffer.from("0000000866726565", "hex"); // 8 bytes, "free"
    const ftyp = Buffer.from("0000000866747970", "hex");
    const { file, cost } = stored(2_000_000_000, (from, to) => {
      const out = Buffer.alloc(to - from, box);
      if (from === 0) ftyp.copy(out);
      return out;
    });

    expect(await probeVideo(file, MP4)).toMatchObject({ ok: false });
    expect(cost.reads).toBeLessThan(100);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("503"))],
    ["loses a part", async () => null],
    ["returns fewer bytes than it was asked for", async () => Readable.from([Buffer.alloc(10)])],
  ])("throws when storage %s, rather than blaming the file", async (_label, openRead) => {
    const file = uploadedParts({ openRead } as unknown as MediaStorage, ["0"], PART, 1000);

    await expect(probeVideo(file, MP4)).rejects.toThrow();
  });
});

describe("normalizeVideoMime", () => {
  it("folds MOV and M4V into MP4, which browsers know", () => {
    for (const declared of ["video/mp4", "video/quicktime", "video/x-m4v", "Video/MP4; codecs=avc1"]) {
      expect(normalizeVideoMime(declared)).toEqual(MP4);
    }
  });

  it("goes by the name when the browser declared nothing", () => {
    expect(normalizeVideoMime("", "Holiday.MKV")?.ext).toBe(".mkv");
    expect(normalizeVideoMime("application/octet-stream", "clip.mov")?.ext).toBe(".mp4");
    expect(normalizeVideoMime("", "notes.txt")).toBeNull();
  });

  it("rejects other types, whatever the name says", () => {
    expect(normalizeVideoMime("video/x-msvideo", "clip.mp4")).toBeNull();
    expect(normalizeVideoMime("audio/mp4", "clip.mp4")).toBeNull();
    expect(normalizeVideoMime("constructor")).toBeNull();
  });
});
