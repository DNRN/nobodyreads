import type { MediaStorage } from "../storage.js";

/** Random access to a file, for readers that want a few small pieces of it. */
export interface ByteSource {
  readonly size: number;
  /** `length` bytes from `offset`, or fewer where the file ends. */
  read(offset: number, length: number): Promise<Buffer>;
}

/**
 * The file itself is the problem, not storage or the network. The message is
 * written for the person who uploaded it.
 */
export class UnreadableFileError extends Error {}

/** Fetched per trip to storage: headers sit close together, so one serves many reads. */
const WINDOW_BYTES = 64 * 1024;

/**
 * Trips one file may cost. A two-hour video takes four, and each extra track a
 * phone adds one more; a file built to send its reader hopping forever is
 * given up on here.
 */
const MAX_FETCHES = 64;

/**
 * An uploaded file that still lies in equal-sized parts, read where needed
 * and never whole. Only the last window is held in memory.
 */
export function uploadedParts(
  storage: MediaStorage,
  keys: readonly string[],
  chunkBytes: number,
  size: number,
): ByteSource {
  let held: Buffer = Buffer.alloc(0);
  let heldFrom = 0;
  let fetches = 0;

  /** The bytes in `[from, to)`, across as many parts as they span. */
  async function fetchBytes(from: number, to: number): Promise<Buffer> {
    if (++fetches > MAX_FETCHES) {
      throw new UnreadableFileError("This file is put together in a way we can't read.");
    }
    const chunks: Buffer[] = [];
    for (let n = Math.floor(from / chunkBytes); n * chunkBytes < to; n++) {
      const partStart = n * chunkBytes;
      const part = await storage.openRead(keys[n], {
        start: Math.max(from - partStart, 0),
        end: Math.min(to - partStart, chunkBytes) - 1,
      });
      if (!part) throw new Error(`upload part missing from storage: ${keys[n]}`);
      for await (const chunk of part) chunks.push(chunk as Buffer);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== to - from) {
      // A reader would take the gap for damage in the file itself.
      throw new Error(`storage returned ${bytes.length} bytes of upload, not ${to - from}`);
    }
    return bytes;
  }

  return {
    size,
    async read(offset, length) {
      const end = Math.min(offset + length, size);
      if (offset >= end) return Buffer.alloc(0);
      if (offset < heldFrom || end > heldFrom + held.length) {
        held = await fetchBytes(offset, Math.min(Math.max(end, offset + WINDOW_BYTES), size));
        heldFrom = offset;
      }
      return held.subarray(offset - heldFrom, end - heldFrom);
    },
  };
}
