import { crc32 } from "node:zlib";
import { UnreadableFileError, type ByteSource } from "./bytes.js";
import { boxes, type Box, type Span } from "./mp4.js";

/**
 * Takes out of a picture what a camera or an app wrote into it. Readers get the
 * file itself, so all of that is public, and a phone writes where it was taken.
 *
 * Each format below lists what stays, not what goes, because a place can be
 * written in many ways, some of them one maker's own. What stays is what it
 * takes to show the picture as before: the pixels, untouched, the colour profile,
 * and from its Exif which way up it goes and how large. The time, the camera, the
 * author's name and the small copy from before it was cropped go as well.
 */

/** What a PNG is drawn from (W3C PNG, third edition), an animated one included. */
const PNG_CHUNKS = [
  "IHDR", "PLTE", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "mDCV", "cLLI",
  "sBIT", "bKGD", "pHYs", "acTL", "fcTL", "IDAT", "fdAT", "IEND",
];

/** The same for WebP (RFC 9649). */
const WEBP_CHUNKS = ["VP8X", "ICCP", "ANIM", "ANMF", "ALPH", "VP8 ", "VP8L"];

/** Bits in the first byte of a `VP8X` chunk: the file has such a chunk, too. */
const WEBP_HAS_EXIF = 0x08;
const WEBP_HAS_XMP = 0x04;

/** The same for HEIC and AVIF, by the box they are in. */
const HEIF_BOXES: Record<string, string[]> = {
  file: ["ftyp", "meta", "mdat", "moov"],
  meta: ["hdlr", "pitm", "iinf", "iloc", "iref", "iprp", "idat", "dinf", "grpl"],
  iprp: ["ipco", "ipma"],
  moov: ["mvhd", "mvex", "trak"],
  trak: ["tkhd", "tref", "edts", "mdia", "meta"],
};

/**
 * The exception is `ipco`, the properties of a picture: most say how to draw it,
 * and new ones keep coming. These are the ones that don't: descriptions, and when
 * it was made.
 */
const HEIF_NOTES = ["udes", "altt", "crtt", "mdft", "itai", "taic"];

/** Every HEIC and AVIF names one of these among its brands. */
const HEIF_BRANDS = /mif1|msf1|heic|avif|avis/;

const EMPTY_XMP = Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>');

/**
 * How the other formats begin that have room for what a camera writes: TIFF, the
 * RAW files of cameras, most of which are TIFFs, JPEG XL and JPEG 2000.
 */
const NOT_CLEANED = /^(II[*+U\x1a]\0|IIR[OS]|MM\0[*+]|MMOR|\0MRM|FOVb|FUJIFILM|.{4}ftypcrx |\0\0\0\x0c(JXL |jP {2}))/s;

/** A real picture has a few thousand. One built to keep us counting is given up on. */
const MAX_PIECES = 100_000;

const TOO_ODD = "This picture is put together in a way we can't read. Export it as a JPEG and upload that.";

/**
 * The picture without what was written into it. Any other file comes back as it
 * is, and so do formats no camera makes, such as GIF and SVG.
 *
 * Throws an {@link UnreadableFileError} for a picture that can't be cleaned.
 */
export async function cleanPicture(file: Buffer): Promise<Buffer> {
  const head = file.toString("latin1", 0, 12);
  if (head.startsWith("\xff\xd8")) return cleanJpeg(file);
  if (head.startsWith("\x89PNG")) return cleanPng(file);
  if (head.startsWith("RIFF") && head.endsWith("WEBP")) return cleanWebp(file);
  if (head.startsWith("ftyp", 4) && HEIF_BRANDS.test(file.toString("latin1", 8, file.readUInt32BE(0)))) {
    return cleanHeif(file);
  }
  if (NOT_CLEANED.test(head)) {
    throw new UnreadableFileError("Most browsers can't show this kind of picture. Export it as a JPEG and upload that.");
  }
  return file;
}

function cleanJpeg(file: Buffer): Buffer {
  const kept: Buffer[] = [];
  let written: Buffer | undefined;
  for (const segment of limited(jpegSegments(file))) {
    const label = segment.toString("latin1", 4, 16);
    if (segment[1] === 0xe1 && label.startsWith("Exif\0\0")) written ??= segment.subarray(4);
    else if (segment[1] === 0xe0 && label.startsWith("JFIF\0")) kept.push(jfifHeader(segment));
    else if (drawsJpeg(segment[1], label)) kept.push(segment);
  }
  const exif = displayExif(written);
  if (exif) {
    const head = Buffer.from("\xff\xe1\0\0Exif\0\0", "latin1");
    head.writeUInt16BE(head.length - 2 + exif.length, 2);
    kept.unshift(head, exif);
  }
  // Nothing past the end is kept. A phone puts the clip of a moving photo there,
  // or more pictures, each with notes of its own.
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...kept, Buffer.from([0xff, 0xd9])]);
}

/** JFIF's header, without the thumbnail that can follow in the same segment. */
function jfifHeader(segment: Buffer): Buffer {
  const header = Buffer.alloc(18);
  header.write("ffe00010", "hex");
  segment.copy(header, 4, 4, 16);
  return header;
}

/** Frames, scans and their tables, a colour profile, and Adobe's note on how colours are stored. */
function drawsJpeg(type: number, label: string): boolean {
  if (type === 0xe2) return label.startsWith("ICC_PROFILE\0");
  if (type === 0xee) return label.startsWith("Adobe");
  return type >= 0xc0 && type <= 0xdf;
}

/** Each is `FF`, a type, and a length that counts itself. After the header of a scan, `DA`, come its pixels. */
function* jpegSegments(file: Buffer): Generator<Buffer> {
  let at = nextMarker(file, 2);
  while (at < file.length && file[at + 1] !== 0xd9) {
    const header = at + 2 + ((file[at + 2] << 8) | file[at + 3]);
    const end = file[at + 1] === 0xda ? nextMarker(file, header) : header;
    yield file.subarray(at, end);
    at = nextMarker(file, end);
  }
}

/**
 * Where the next segment starts, at or after `at`. Types begin at `C0`, and `D0`
 * to `D7` only mark a spot among the pixels. Anything else after an `FF` belongs
 * to them, or is damage that a browser steps over.
 */
function nextMarker(file: Buffer, at: number): number {
  for (; at + 1 < file.length; at++) {
    const type = file[at + 1];
    if (file[at] === 0xff && type >= 0xc0 && type !== 0xff && (type < 0xd0 || type > 0xd8)) return at;
  }
  return file.length;
}

function cleanPng(file: Buffer): Buffer {
  const kept: Buffer[] = [];
  let written: Buffer | undefined;
  for (const chunk of limited(pngChunks(file))) {
    const type = chunk.toString("latin1", 4, 8);
    if (type === "eXIf") written ??= chunk.subarray(8, -4);
    else if (PNG_CHUNKS.includes(type)) kept.push(chunk);
  }
  const exif = displayExif(written);
  if (exif) {
    const body = Buffer.concat([Buffer.from("eXIf"), exif]);
    const chunk = Buffer.alloc(body.length + 8);
    chunk.writeUInt32BE(body.length - 4, 0);
    body.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(body), body.length + 4);
    kept.splice(1, 0, chunk);
  }
  return Buffer.concat([file.subarray(0, 8), ...kept]);
}

/** Each is a length, a type, the data and a checksum. */
function* pngChunks(file: Buffer): Generator<Buffer> {
  for (let at = 8; at + 8 <= file.length; ) {
    const end = at + 12 + file.readUInt32BE(at);
    yield file.subarray(at, end);
    if (file.toString("latin1", at + 4, at + 8) === "IEND") return;
    at = end;
  }
}

function cleanWebp(file: Buffer): Buffer {
  const kept = [file.subarray(0, 12)];
  let written: Buffer | undefined;
  for (const chunk of limited(webpChunks(file))) {
    const type = chunk.toString("latin1", 0, 4);
    if (type === "EXIF") written ??= chunk.subarray(8);
    else if (WEBP_CHUNKS.includes(type)) kept.push(chunk);
  }
  const exif = displayExif(written);
  if (exif) {
    const head = Buffer.from("EXIF\0\0\0\0", "latin1");
    head.writeUInt32LE(exif.length, 4);
    kept.push(head, exif);
  }

  const out = Buffer.concat(kept);
  out.writeUInt32LE(out.length - 8, 4);
  if (out.toString("latin1", 12, 16) === "VP8X") {
    out[20] &= ~(WEBP_HAS_EXIF | WEBP_HAS_XMP);
    if (exif) out[20] |= WEBP_HAS_EXIF;
  }
  return out;
}

/** Each is a type, a length and the data, filled up to an even number of bytes. */
function* webpChunks(file: Buffer): Generator<Buffer> {
  for (let at = 12; at + 8 <= file.length; ) {
    const size = file.readUInt32LE(at + 4);
    const end = at + 8 + size + (size % 2);
    yield file.subarray(at, end);
    at = end;
  }
}

/**
 * HEIC and AVIF (ISO/IEC 23008-12) are nested boxes, as MP4 is, that find each
 * other by their place in the file. So nothing in it may move, and what goes is
 * blanked where it is.
 */
async function cleanHeif(file: Buffer): Promise<Buffer> {
  const out = Buffer.from(file);
  let reads = 0;
  let known = false;
  const source: ByteSource = {
    size: file.length,
    async read(offset, length) {
      if (++reads > MAX_PIECES) throw new UnreadableFileError(TOO_ODD);
      return file.subarray(offset, offset + length);
    },
  };

  let blanked = 0;
  let stretches = 0;
  const blank: Blank = (start, end, left) => {
    // All together that's never more than the file, unless it names the same
    // stretch over and over to keep us busy.
    blanked += end - start;
    if (end > file.length || blanked > file.length || ++stretches > MAX_PIECES) {
      throw new UnreadableFileError(TOO_ODD);
    }
    out.fill(" ", start, end);
    if (left && left.length <= end - start) left.copy(out, start);
  };

  async function cleanBoxes(parent: string, within: Span): Promise<void> {
    for await (const box of boxes(source, within)) {
      const stays = parent === "ipco" ? !HEIF_NOTES.includes(box.type) : HEIF_BOXES[parent].includes(box.type);
      if (!stays) {
        out.write("free", box.at + 4, "latin1");
        blank(box.start, box.end);
        continue;
      }
      // A property has no boxes in it. If we looked, a file could nest them without end.
      if (parent === "ipco") continue;
      if (box.type === "meta") {
        known = true;
        const inside = { start: box.start + 4, end: box.end };
        await cleanBoxes("meta", inside);
        await blankNotes(source, file, inside, blank);
      } else if (box.type === "ipco" || box.type in HEIF_BOXES) {
        await cleanBoxes(box.type, box);
      }
    }
  }

  try {
    await cleanBoxes("file", { start: 0, end: file.length });
  } catch (err) {
    // A field that ends past the end of the file.
    if (err instanceof RangeError) throw new UnreadableFileError("This picture is damaged. Export it again.");
    throw err;
  }
  // A newer, smaller form of AVIF packs it all into a single box of its own.
  if (!known) throw new UnreadableFileError(TOO_ODD);
  return out;
}

/** Blanks `[start, end)`, with `left` at its start if that fits. */
type Blank = (start: number, end: number, left?: Buffer) => void;

/**
 * A `meta` box lists what the file is made of, tiles and thumbnails, and with
 * them what was written about it: one list has every item's type (`iinf`),
 * another where it is (`iloc`).
 */
async function blankNotes(source: ByteSource, file: Buffer, meta: Span, blank: Blank): Promise<void> {
  let notes = new Map<number, string>();
  let places: Box | undefined;
  let idat = 0;
  for await (const box of boxes(source, meta)) {
    if (box.type === "iinf") notes = await listNotes(source, file, box);
    if (box.type === "iloc") places = box;
    if (box.type === "idat") idat = box.start;
  }
  if (notes.size === 0) return;
  if (!places) throw new UnreadableFileError(TOO_ODD);

  const list = file.subarray(places.start, places.end);
  let at = 0;
  const next = (bytes: number): number => {
    at += bytes;
    if (bytes === 0) return 0;
    return bytes === 8 ? Number(list.readBigUInt64BE(at - 8)) : list.readUIntBE(at - bytes, bytes);
  };
  const version = next(4) >>> 24;
  const sizes = next(2);
  const [offsetBytes, lengthBytes, baseBytes] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
  const indexBytes = version === 0 ? 0 : sizes & 15;
  const idBytes = version === 2 ? 4 : 2;
  for (let items = next(idBytes); items > 0; items--) {
    const id = next(idBytes);
    const type = notes.get(id);
    const method = version === 0 ? 0 : next(2) & 15;
    const otherFile = next(2);
    const base = next(baseBytes) + (method === 1 ? idat : 0);
    let extents = next(2);
    if (!type) {
      at += extents * (indexBytes + offsetBytes + lengthBytes);
      continue;
    }
    for (; extents > 0; extents--) {
      next(indexBytes);
      const start = base + next(offsetBytes);
      const end = start + next(lengthBytes);
      // Something is written here that we can't tell the whole of.
      if (method > 1 || otherFile !== 0 || end === start) throw new UnreadableFileError(TOO_ODD);
      // Some readers refuse a picture whose notes aren't valid, so leave them the
      // shortest that are, in the first piece of each.
      let left: Buffer | undefined;
      if (notes.delete(id)) {
        left = EMPTY_XMP;
        if (type === "Exif") {
          // The first four bytes say how far on the Exif itself starts.
          const from = start + 4 + file.readUInt32BE(start);
          left = Buffer.concat([Buffer.alloc(4), displayExif(file.subarray(from, end)) ?? rightWayUp(1)]);
        }
      }
      blank(start, end, left);
    }
  }
  if (notes.size > 0) throw new UnreadableFileError(TOO_ODD);
}

/** The items that say something about the picture instead of drawing it: each one's id, and its type. */
async function listNotes(source: ByteSource, file: Buffer, iinf: Box): Promise<Map<number, string>> {
  const notes = new Map<number, string>();
  const items = { start: iinf.start + (file[iinf.start] === 0 ? 6 : 8), end: iinf.end };
  for await (const item of boxes(source, items)) {
    const version = file[item.start];
    const idBytes = version === 3 ? 4 : 2;
    const at = item.start + 4 + idBytes + 2;
    // Before version 2 an item had no type, only a MIME type, as XMP still does.
    const type = version < 2 ? "mime" : file.toString("latin1", at, at + 4);
    if (type === "Exif" || type === "mime" || type === "uri ") notes.set(file.readUIntBE(item.start + 4, idBytes), type);
  }
  return notes;
}

/** Hands on the pieces of a file, until there are more than a real one has. */
function* limited(pieces: Iterable<Buffer>): Generator<Buffer> {
  let count = 0;
  for (const piece of pieces) {
    if (++count > MAX_PIECES) throw new UnreadableFileError(TOO_ODD);
    yield piece;
  }
}

/** The forms of a number in Exif: two bytes, four, or where to find a fraction of two times four. */
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;

/**
 * The shortest Exif with which browsers show a picture as they do with this one,
 * the first in its file, or nothing when they need none. It has a say in two things:
 *
 * - which way up the picture goes;
 * - how large it is. One of 144 pixels to the inch can ask to be shown at half its
 *   pixels, or whatever fits its resolution (HTML, "density-corrected natural
 *   width and height"). At 72 that changes nothing.
 */
function displayExif(exif: Buffer | undefined): Buffer | undefined {
  if (!exif) return undefined;
  const tiff = exif.toString("latin1", 0, 6) === "Exif\0\0" ? exif.subarray(6) : exif;
  const little = tiff.toString("latin1", 0, 2) === "II";
  const read = (at: number, bytes: number): number => {
    if (at + bytes > tiff.length) return 0;
    return little ? tiff.readUIntLE(at, bytes) : tiff.readUIntBE(at, bytes);
  };
  /** A field's value, or 0 when the directory hasn't got it in the form it should have. */
  const field = (directory: number, tag: number, form: number): number => {
    if (directory === 0) return 0;
    // A directory can claim more fields than there is room for.
    const end = Math.min(directory + 2 + read(directory, 2) * 12, tiff.length);
    for (let at = directory + 2; at < end; at += 12) {
      if (read(at, 2) === tag && read(at + 2, 2) === form) return read(at + 8, form === SHORT ? 2 : 4);
    }
    return 0;
  };
  const fraction = (at: number): [number, number] => (at === 0 ? [0, 0] : [read(at, 4), read(at + 4, 4)]);

  const main = read(4, 4);
  const says = field(main, 0x0112, SHORT);
  const turned = says > 8 ? 1 : says;
  const details = field(main, 0x8769, LONG);
  const size = [0xa002, 0xa003].map((tag) => field(details, tag, LONG) || field(details, tag, SHORT));
  const [x, y] = [0x011a, 0x011b].map((tag) => fraction(field(main, tag, RATIONAL)));
  const inches = field(main, 0x0128, SHORT) === 2;

  const sized = inches && [...size, ...x, ...y].every((n) => n > 0) && [x, y].some(([n, d]) => n !== 72 * d);
  if (!sized) return turned > 1 ? rightWayUp(turned) : undefined;

  const out = Buffer.from(
    "4d4d002a00000008" +
      "0005" +
      "011200030000000100010000" + // which way up, at 18
      "011a00050000000100000068" + // pixels to the inch across, at 104
      "011b00050000000100000070" + // and down, at 112
      "012800030000000100020000" +
      "87690004000000010000004a" + // the second list, at 74
      "00000000" +
      "0002" +
      "a00200040000000100000000" + // the width to show it at, at 84
      "a00300040000000100000000" + // and the height, at 96
      "00000000" +
      "00".repeat(16),
    "hex",
  );
  out.writeUInt16BE(turned || 1, 18);
  out.writeUInt32BE(size[0], 84);
  out.writeUInt32BE(size[1], 96);
  for (const [i, n] of [...x, ...y].entries()) out.writeUInt32BE(n, 104 + i * 4);
  return out;
}

/** An Exif that says which way up, and nothing else: 26 bytes. */
function rightWayUp(turned: number): Buffer {
  const exif = Buffer.from("4d4d002a00000008" + "0001" + "011200030000000100000000" + "00000000", "hex");
  exif.writeUInt16BE(turned, 18);
  return exif;
}
