import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UnreadableFileError } from "./bytes.js";
import { cleanPicture } from "./picture.js";

/**
 * Readers get the file itself, so what a phone wrote into it has to be gone, and
 * the picture must not change. Each `phone` fixture is a `plain` one into which
 * ExifTool wrote where it was taken (Exif, XMP, and in `phone.jpg` IPTC and a
 * comment), when, with what and by whom. `phone.jpg` also has a thumbnail in it
 * and the clip of a moving photo behind it. The HEIC and the AVIF were encoded
 * from that one, notes and all.
 */

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name));

const TRACES = ["Rundetaarn", "+55.68", "WGS-84", "iPhone", "Ada Author", "+02:00", "2026:07:12"];
const traces = (file: Buffer) => TRACES.filter((trace) => file.includes(trace));

/** An Exif block of one field: which way up. 6 is an upright photo from a phone, stored lying down. */
const TURNED = Buffer.from("4d4d002a00000008" + "0001" + "0112000300000001" + "00060000" + "00000000", "hex");
/** The same for a picture that is shown as it is stored. */
const AS_STORED = Buffer.from("4d4d002a00000008" + "0001" + "0112000300000001" + "00010000" + "00000000", "hex");

/** The segment of a JPEG that holds Exif. */
function exifSegment(exif: Buffer): Buffer {
  const head = Buffer.from("\xff\xe1\0\0Exif\0\0", "latin1");
  head.writeUInt16BE(exif.length + 8, 2);
  return Buffer.concat([head, exif]);
}

/** A JPEG with more segments right after its start. */
const withSegments = (jpeg: Buffer, ...segments: Buffer[]) =>
  Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);

/** The same picture as a phone stores it when it is held upright. */
function turned(name: string): Buffer {
  const file = fixture(name);
  const field = file.indexOf(Buffer.from("01120003000000010001", "hex"));
  file.writeUInt16BE(6, field + 8);
  return file;
}

/** An MP4-style box, as HEIC and AVIF are made of. */
function box(type: string, ...payload: (string | Buffer)[]): Buffer {
  const bytes = Buffer.concat(payload.map((p) => (typeof p === "string" ? Buffer.from(p, "hex") : p)));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(bytes.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, bytes]);
}

const AVIF = box("ftyp", Buffer.from("avif\0\0\0\0mif1"));

/** An AVIF with one Exif item, and `places` for where it says the item is. */
const avifWithExifAt = (places: string) =>
  Buffer.concat([
    AVIF,
    box("meta", "00000000",
      box("iinf", "00000000" + "0001", box("infe", "02000000" + "0001" + "0000", Buffer.from("Exif\0"))),
      box("iloc", places)),
    box("mdat", TURNED),
  ]);

describe("cleanPicture", () => {
  it.each(["jpg", "png", "webp"])("gives back a %s as it was before anything was written into it", async (ext) => {
    expect(traces(fixture(`phone.${ext}`))).not.toEqual([]);

    expect((await cleanPicture(fixture(`phone.${ext}`))).equals(fixture(`plain.${ext}`))).toBe(true);
    expect((await cleanPicture(fixture(`plain.${ext}`))).equals(fixture(`plain.${ext}`))).toBe(true);
  });

  it.each(["heic", "avif"])("blanks what was written into a %s, and nothing around it", async (ext) => {
    const phone = fixture(`phone.${ext}`);
    // The encoders put the Exif and then the XMP next to each other.
    const from = phone.indexOf("MM\0*") - 10;
    const to = phone.lastIndexOf("<?xpacket end") + "<?xpacket end='w'?>".length;

    const cleaned = await cleanPicture(phone);

    expect(traces(phone)).not.toEqual([]);
    expect(traces(cleaned)).toEqual([]);
    expect(cleaned.length).toBe(phone.length);
    expect(cleaned.subarray(0, from).equals(phone.subarray(0, from))).toBe(true);
    expect(cleaned.subarray(to).equals(phone.subarray(to))).toBe(true);
    // Some readers turn down a picture whose notes aren't valid.
    expect(cleaned.includes(AS_STORED)).toBe(true);
    expect(cleaned.includes('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>')).toBe(true);
  });

  it("blanks what is in a box of its own, like the clip of a moving photo", async () => {
    const clip = box("mpvd", Buffer.from("+55.6814+012.5758/ Rundetaarn"));
    const phone = fixture("phone.heic");

    const cleaned = await cleanPicture(Buffer.concat([phone, clip]));

    expect(traces(cleaned)).toEqual([]);
    expect(cleaned.length).toBe(phone.length + clip.length);
  });

  it("blanks a description kept as a property of the picture, but not its size", async () => {
    const size = box("ispe", "00000000" + "00000030" + "00000020");
    const meta = (description: Buffer) => box("meta", "00000000", box("iprp", box("ipco", description, size)));
    const words = Buffer.from("taken at Rundetaarn");

    const cleaned = await cleanPicture(Buffer.concat([AVIF, meta(box("udes", words))]));

    // Properties are counted, so it leaves an empty box in its place.
    expect(cleaned.equals(Buffer.concat([AVIF, meta(box("free", Buffer.alloc(words.length, " ")))]))).toBe(true);
  });

  it("drops the thumbnail in a JPEG's own header", async () => {
    const plain = fixture("plain.jpg");
    const [start, rest] = [plain.subarray(0, 2), plain.subarray(2)];
    const jfif = (length: string, size: string) => Buffer.from(`ffe0${length}4a4649460001020100480048${size}`, "hex");
    const thumbnail = Buffer.from("Rundetaarn, "); // 2 by 2 pixels of 3 bytes

    const cleaned = await cleanPicture(Buffer.concat([start, jfif("001c", "0202"), thumbnail, rest]));

    expect(cleaned.equals(Buffer.concat([start, jfif("0010", "0000"), rest]))).toBe(true);
  });

  it.each([
    ["a list of the pictures behind it", "ffe2", "MPF\0"],
    ["the rest of a long XMP", "ffe1", "http://ns.adobe.com/xmp/extension/\0"],
    ["content credentials", "ffeb", "JP"],
  ])("drops %s from a JPEG", async (_label, marker, label) => {
    const plain = fixture("plain.jpg");
    const body = Buffer.from(`${label} Rundetaarn`);
    const segment = Buffer.concat([Buffer.from(marker, "hex"), Buffer.from([0, body.length + 2]), body]);

    expect((await cleanPicture(withSegments(plain, segment))).equals(plain)).toBe(true);
  });

  it("keeps which way up a JPEG goes, in either byte order", async () => {
    const plain = fixture("plain.jpg");
    const upright = withSegments(plain, exifSegment(TURNED));
    const littleEndian = Buffer.from("49492a0008000000" + "0100" + "1201030001000000" + "06000000" + "00000000", "hex");

    expect((await cleanPicture(turned("phone.jpg"))).equals(upright)).toBe(true);
    expect((await cleanPicture(withSegments(plain, exifSegment(littleEndian)))).equals(upright)).toBe(true);
  });

  it("goes by the first Exif there is, as browsers do", async () => {
    const plain = fixture("plain.jpg");

    const cleaned = await cleanPicture(withSegments(plain, exifSegment(AS_STORED), exifSegment(TURNED)));

    expect(cleaned.equals(plain)).toBe(true);
  });

  it("keeps the size a picture asks to be shown at", async () => {
    const plain = fixture("plain.jpg");
    /** To be shown at 24 by 16, which fits 48 by 32 pixels at 144 (hex 90) to the inch. */
    const at = (perInch: string) => {
      const list = [
        "4d4d002a00000008", "0005",
        "011200030000000100010000", "011a00050000000100000068", "011b00050000000100000070",
        "012800030000000100020000", "87690004000000010000004a", "00000000",
        "0002", "a00200040000000100000018", "a00300040000000100000010", "00000000",
        `000000${perInch}00000001`, `000000${perInch}00000001`,
      ];
      return withSegments(plain, exifSegment(Buffer.from(list.join(""), "hex")));
    };

    expect((await cleanPicture(fixture("phone-half-size.jpg"))).equals(at("90"))).toBe(true);
    expect((await cleanPicture(at("90"))).equals(at("90"))).toBe(true);
    // 72 to the inch, as nearly every photo says, never changes its size.
    expect((await cleanPicture(at("48"))).equals(plain)).toBe(true);
  });

  it.each([
    ["png", Buffer.concat([Buffer.from("0000001a65584966", "hex"), TURNED, Buffer.from("d6674b69", "hex")])],
    ["webp", Buffer.concat([Buffer.from("455849461a000000", "hex"), TURNED])],
    ["heic", TURNED],
    ["avif", TURNED],
  ])("keeps which way up a %s goes, and nothing else", async (ext, block) => {
    const cleaned = await cleanPicture(turned(`phone.${ext}`));

    expect(cleaned.includes(block)).toBe(true);
    expect(traces(cleaned)).toEqual([]);
  });

  it("tells a WebP's reader what is still in it", async () => {
    const flags = async (file: Buffer) => (await cleanPicture(file))[20];
    const profileOnly = fixture("plain.webp")[20];

    expect(await flags(fixture("phone.webp"))).toBe(profileOnly);
    expect(await flags(turned("phone.webp"))).toBe(profileOnly | 0x08);
  });

  it("leaves other files alone", async () => {
    for (const start of ["GIF89a", "%PDF-1.7", '<svg xmlns="http://www.w3.org/2000/svg">', ""]) {
      const file = Buffer.from(start);
      expect(await cleanPicture(file)).toBe(file);
    }
  });

  it.each([
    ["a TIFF, or a RAW file that is one", Buffer.from("49492a0008000000", "hex")],
    ["a TIFF in the other byte order", Buffer.from("4d4d002a00000008", "hex")],
    ["Canon's RAW", box("ftyp", Buffer.from("crx \0\0\0\x01crx isom"))],
    ["Fuji's RAW", Buffer.from("FUJIFILMCCD-RAW 0201")],
    ["Panasonic's RAW", Buffer.from("4949550018000000", "hex")],
    ["Olympus's RAW", Buffer.from("4949524f08000000", "hex")],
    ["a JPEG XL", Buffer.from("0000000c4a584c200d0a870a", "hex")],
    ["a JPEG 2000", Buffer.from("0000000c6a5020200d0a870a", "hex")],
    ["an AVIF in its compact form", Buffer.concat([box("ftyp", Buffer.from("mif3\0\0\0\0avif")), box("mini", TURNED)])],
    ["an Exif it can't find the end of", avifWithExifAt("00000000" + "4000" + "0001" + "0001" + "0000" + "0001" + "00000000")],
    ["an Exif past the end of the file", avifWithExifAt("00000000" + "4400" + "0001" + "0001" + "0000" + "0001" + "00000000" + "00ffffff")],
    ["an Exif whose place is missing", avifWithExifAt("00000000" + "4400" + "0000")],
    ["a list of places that breaks off", avifWithExifAt("00000000" + "4400" + "0001" + "0001" + "0000")],
  ])("refuses %s, as it can't tell that all is gone", async (_label, file) => {
    await expect(cleanPicture(file)).rejects.toThrow(UnreadableFileError);
  });

  it("gives up on a file built to keep it busy", async () => {
    const segments = Buffer.alloc(4_000_000, Buffer.from("ffdd0002", "hex"));
    const boxes = Buffer.alloc(8_000_000, box("free"));
    // Two tracks that both say their Exif is most of the file.
    const track = box("trak", box("meta", "00000000",
      box("iinf", "00000000" + "0001", box("infe", "02000000" + "0001" + "0000", Buffer.from("Exif\0"))),
      box("iloc", "00000000" + "4400" + "0001" + "0001" + "0000" + "0001" + "00000000" + "00000200")));
    const again = Buffer.concat([AVIF, box("meta", "00000000"), box("moov", track, track), box("mdat", Buffer.alloc(500))]);
    // Exif that says it has 65,535 fields, ten thousand times over.
    const endless = Buffer.from("4d4d002a00000008ffff", "hex");
    const segmentsOfExif = Array<Buffer>(10_000).fill(exifSegment(endless));
    const id = (n: number) => n.toString(16).padStart(4, "0");
    const items = Array.from({ length: 10_000 }, (_, n) => n);
    const itemsOfExif = Buffer.concat([
      AVIF,
      box("mdat", ...items.map(() => Buffer.concat([Buffer.alloc(4), endless]))),
      box("meta", "00000000",
        box("iinf", "00000000" + id(items.length),
          ...items.map((n) => box("infe", "02000000" + id(n) + "0000", Buffer.from("Exif\0")))),
        box("iloc", "00000000" + "4400" + id(items.length),
          ...items.map((n) => id(n) + "0000" + "0001" + (AVIF.length + 8 + n * 14).toString(16).padStart(8, "0") + "0000000e"))),
    ]);

    // Two of them, each in 65,535 pieces of one byte.
    const shredded = Buffer.concat([
      AVIF,
      box("mdat", endless),
      box("meta", "00000000",
        box("iinf", "00000000" + "0002",
          ...[1, 2].map((n) => box("infe", "02000000" + id(n) + "0000", Buffer.from("Exif\0")))),
        box("iloc", "00000000" + "0440" + "0002",
          ...[1, 2].flatMap((n) => [id(n) + "0000" + "00000010" + "ffff", Buffer.alloc(65_535 * 4, Buffer.from("00000001", "hex"))]))),
    ]);

    // Properties inside properties, a hundred thousand deep.
    const deep = Buffer.alloc(100_001 * 8, Buffer.from("\0\0\0\0ipco"));
    for (let at = 0; at < deep.length; at += 8) deep.writeUInt32BE(deep.length - at, at);
    const nested = Buffer.concat([AVIF, box("meta", "00000000", box("iprp", deep))]);

    await expect(cleanPicture(Buffer.concat([Buffer.from("ffd8", "hex"), segments]))).rejects.toThrow(UnreadableFileError);
    await expect(cleanPicture(shredded)).rejects.toThrow(UnreadableFileError);
    await expect(cleanPicture(Buffer.concat([AVIF, box("meta", "00000000"), boxes]))).rejects.toThrow(UnreadableFileError);
    await expect(cleanPicture(again)).rejects.toThrow(UnreadableFileError);
    const plain = fixture("plain.jpg");
    expect((await cleanPicture(withSegments(plain, ...segmentsOfExif))).equals(plain)).toBe(true);
    expect((await cleanPicture(itemsOfExif)).includes(endless)).toBe(false);
    // It counts to 100,000 at most, so it hasn't looked at these.
    expect((await cleanPicture(nested)).equals(nested)).toBe(true);
  });
});
