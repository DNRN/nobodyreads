import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { createTestDb } from "../test/db.js";
import { GcsMediaStorage, S3MediaStorage } from "./storage.js";
import {
  UPLOAD_CHUNK_BYTES,
  createUploadSession,
  discardUploadSessions,
  partKey,
} from "./upload/session.js";

/**
 * The cloud backends against in-memory buckets that keep the providers' rules:
 * GCS joins at most 32 objects a call, and neither forgives a missing one. The
 * clients are optional and loaded at runtime, so they are replaced whole.
 */

interface StoredObject {
  data: Buffer;
  contentType?: string;
  cacheControl?: string;
}

const objects = new Map<string, StoredObject>();
/** Every compose call: what went in, in order, and what came out. */
let combines: { sources: string[]; dest: string }[] = [];
/** Makes composing into this object fail. */
let brokenDest: string | null = null;
/** Makes deleting this object fail, as when the bucket won't have it or can't be reached. */
let undeletable: string | null = null;

class FakeGcsFile {
  metadata: Omit<StoredObject, "data"> = {};
  constructor(readonly name: string) {}
  async exists() {
    return [objects.has(this.name)];
  }
  async save(data: Buffer, { metadata }: { metadata: Omit<StoredObject, "data"> }) {
    objects.set(this.name, { data, ...metadata });
  }
  async setMetadata(metadata: Omit<StoredObject, "data">) {
    Object.assign(objects.get(this.name)!, metadata);
  }
  async delete({ ignoreNotFound = false }: { ignoreNotFound?: boolean } = {}) {
    if (this.name === undeletable) throw new Error("403");
    if (!objects.delete(this.name) && !ignoreNotFound) throw new Error("404");
  }
  createReadStream({ start = 0, end = Infinity }: { start?: number; end?: number } = {}) {
    return Readable.from([objects.get(this.name)!.data.subarray(start, end + 1)]);
  }
}

class FakeGcsBucket {
  file(name: string) {
    return new FakeGcsFile(name);
  }
  async upload(path: string, options: { destination: string; metadata: Omit<StoredObject, "data"> }) {
    objects.set(options.destination, { data: await readFile(path), ...options.metadata });
  }
  async combine(sources: string[], dest: FakeGcsFile) {
    combines.push({ sources: [...sources], dest: dest.name });
    if (sources.length > 32) throw new Error("compose takes at most 32 objects");
    if (dest.name === brokenDest) throw new Error("503");
    const data = sources.map((name) => {
      const source = objects.get(name);
      if (!source) throw new Error(`no such object: ${name}`);
      return source.data;
    });
    // Like the real client, only the type is sent along.
    objects.set(dest.name, { data: Buffer.concat(data), contentType: dest.metadata.contentType });
  }
}

vi.mock("@google-cloud/storage", () => ({
  Storage: class {
    bucket() {
      return new FakeGcsBucket();
    }
  },
}));

vi.mock("@aws-sdk/client-s3", () => {
  class Command {
    constructor(readonly input: Record<string, unknown>) {}
  }
  class PutObjectCommand extends Command {}
  class GetObjectCommand extends Command {}
  class DeleteObjectCommand extends Command {}
  class CreateMultipartUploadCommand extends Command {}
  class UploadPartCopyCommand extends Command {}
  class CompleteMultipartUploadCommand extends Command {}
  class S3Client {
    /** The one multipart upload in progress. */
    private upload: { object: StoredObject; copied: Map<string, Buffer> } | undefined;

    async send(command: Command) {
      const { Key, Range, Body, ContentLength, ContentType, CacheControl } = command.input;
      if (command instanceof DeleteObjectCommand) {
        if (Key === undeletable) throw new Error("403");
        if (!objects.delete(Key as string)) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return {};
      }
      if (command instanceof CreateMultipartUploadCommand) {
        const object = { data: Buffer.alloc(0), contentType: ContentType as string, cacheControl: CacheControl as string };
        this.upload = { object, copied: new Map() };
        return { UploadId: "u1" };
      }
      if (command instanceof UploadPartCopyCommand) {
        const source = decodeURIComponent(command.input.CopySource as string).replace(/^b\//, "");
        const ETag = `etag-${command.input.PartNumber}`;
        this.upload!.copied.set(ETag, objects.get(source)!.data);
        return { CopyPartResult: { ETag } };
      }
      if (command instanceof CompleteMultipartUploadCommand) {
        const { Parts } = command.input.MultipartUpload as { Parts: { ETag: string }[] };
        const data = Buffer.concat(Parts.map((part) => this.upload!.copied.get(part.ETag)!));
        objects.set(Key as string, { ...this.upload!.object, data });
        return {};
      }
      if (command instanceof PutObjectCommand) {
        const data = Buffer.isBuffer(Body) ? Body : Buffer.from(await text(Body as Readable));
        if (!Buffer.isBuffer(Body) && ContentLength !== data.length) throw new Error("length required");
        objects.set(Key as string, {
          data,
          contentType: ContentType as string,
          cacheControl: CacheControl as string | undefined,
        });
        return {};
      }
      const found = objects.get(Key as string);
      if (!found) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec((Range as string) ?? "") ?? [];
      return { Body: Readable.from([found.data.subarray(Number(start ?? 0), end ? Number(end) + 1 : undefined)]) };
    }
  }
  return {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand,
    CreateMultipartUploadCommand,
    UploadPartCopyCommand,
    CompleteMultipartUploadCommand,
  };
});

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nr-cloud-"));
  objects.clear();
  combines = [];
  brokenDest = null;
  undeletable = null;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe.each([
  ["GCS", () => new GcsMediaStorage({ bucket: "b", publicUrl: "https://files.example" })],
  ["S3", () => new S3MediaStorage({ bucket: "b", publicUrl: "https://files.example" })],
])("%s storage", (_name, create) => {
  it("uploads a file from disk with its type and cache rule", async () => {
    const path = join(dir, "playback.mp4");
    await writeFile(path, "a transcoded video");

    const result = await create().putFile("v/playback.mp4", path, "video/mp4", {
      cacheControl: "public, immutable",
    });

    expect(result).toEqual({ key: "v/playback.mp4", url: "https://files.example/v/playback.mp4" });
    expect(objects.get("v/playback.mp4")).toEqual({
      data: Buffer.from("a transcoded video"),
      contentType: "video/mp4",
      cacheControl: "public, immutable",
    });
  });

  it("stores a buffer with its type and cache rule", async () => {
    await create().put("a.jpg", Buffer.from("jpeg"), "image/jpeg", { cacheControl: "immutable" });

    expect(objects.get("a.jpg")).toEqual({
      data: Buffer.from("jpeg"),
      contentType: "image/jpeg",
      cacheControl: "immutable",
    });
  });

  it("joins parts in order, with the type and cache rule, and removes them", async () => {
    const storage = create();
    for (const n of [0, 1, 2]) await storage.put(`parts/${n}`, Buffer.from(`${n},`), "application/octet-stream");

    await storage.assemble(["parts/0", "parts/1", "parts/2"], "out.mp3", "audio/mpeg", {
      cacheControl: "immutable",
    });

    expect([...objects]).toEqual([
      ["out.mp3", { data: Buffer.from("0,1,2,"), contentType: "audio/mpeg", cacheControl: "immutable" }],
    ]);
  });

  it("deletes a file for good, and takes one that isn't there as deleted", async () => {
    const storage = create();
    await storage.put("a.jpg", Buffer.from("jpeg"), "image/jpeg");

    await storage.delete("a.jpg");
    await storage.delete("a.jpg");

    expect(objects.size).toBe(0);
  });

  it("says so when a file may still be there", async () => {
    const storage = create();
    await storage.put("a.jpg", Buffer.from("jpeg"), "image/jpeg");
    undeletable = "a.jpg";

    await expect(storage.delete("a.jpg")).rejects.toThrow("403");
  });

  it("has joined a file even when one of its parts won't go", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const storage = create();
    for (const n of [0, 1, 2]) await storage.put(`parts/${n}`, Buffer.from(`${n},`), "application/octet-stream");
    undeletable = "parts/1";

    await storage.assemble(["parts/0", "parts/1", "parts/2"], "out.mp3", "audio/mpeg");

    expect([...objects.keys()].sort()).toEqual(["out.mp3", "parts/1"]);
    expect(log.mock.calls.join()).toContain("parts/1");
  });

  it("reads exactly the asked-for bytes, both ends included", async () => {
    const storage = create();
    await storage.put("k", Buffer.from("0123456789"), "text/plain");

    expect(await text((await storage.openRead("k", { start: 2, end: 5 }))!)).toBe("2345");
    expect(await text((await storage.openRead("k"))!)).toBe("0123456789");
    expect(await storage.openRead("missing", { start: 0, end: 1 })).toBeNull();
  });
});

describe("GcsMediaStorage.assemble", () => {
  const storage = () => new GcsMediaStorage({ bucket: "b" });

  /** `count` stored parts that say which they are. */
  function storeParts(count: number): string[] {
    const keys = Array.from({ length: count }, (_, n) => `upload-sessions/s1/${n}`);
    for (const [n, key] of keys.entries()) objects.set(key, { data: Buffer.from(`${n},`) });
    return keys;
  }

  const inOrder = (count: number) => Array.from({ length: count }, (_, n) => `${n},`).join("");

  it("joins up to 32 parts in one call", async () => {
    await storage().assemble(storeParts(32), "out.mp3", "audio/mpeg");

    expect(combines).toHaveLength(1);
    expect(objects.get("out.mp3")!.data.toString()).toBe(inOrder(32));
  });

  it("joins 100 parts in order over two rounds, and leaves only the result", async () => {
    await storage().assemble(storeParts(100), "out.mp4", "video/mp4", { cacheControl: "immutable" });

    expect(combines.map((c) => c.sources.length)).toEqual([32, 32, 32, 4, 4]);
    expect([...objects.keys()]).toEqual(["out.mp4"]);
    expect(objects.get("out.mp4")).toEqual({
      data: Buffer.from(inOrder(100)),
      contentType: "video/mp4",
      cacheControl: "immutable",
    });
  });

  it.each([
    ["the last round", "out.mp4"],
    ["an earlier one", "upload-sessions/s1/32.joined"],
  ])("keeps every part, and nothing else, when %s fails; then a retry works", async (_label, dest) => {
    const parts = storeParts(100);
    brokenDest = dest;
    await expect(storage().assemble(parts, "out.mp4", "video/mp4")).rejects.toThrow("503");
    expect([...objects.keys()].sort()).toEqual([...parts].sort());

    brokenDest = null;
    await storage().assemble(parts, "out.mp4", "video/mp4");
    expect(objects.get("out.mp4")!.data.toString()).toBe(inOrder(100));
  });

  it("reports why joining failed, not that cleaning up after it did too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    brokenDest = "out.mp4";
    undeletable = "upload-sessions/s1/0.joined";

    await expect(storage().assemble(storeParts(100), "out.mp4", "video/mp4")).rejects.toThrow("503");
  });

  it("leaves nothing behind when a crash cuts it short and the upload is then discarded", async () => {
    const { db } = await createTestDb();
    const session = await createUploadSession(db, {
      tenantId: "t1", originalName: "a.mp4", mimeType: "video/mp4", size: 70 * UPLOAD_CHUNK_BYTES, now: 0,
    });
    const parts = Array.from({ length: 70 }, (_, n) => partKey("tenants/t1/", session.sessionId, n));
    for (const key of parts) objects.set(key, { data: Buffer.from("part") });
    const gcs = storage();
    // The process dies in the last round: nothing it would have deleted goes.
    brokenDest = "out.mp4";
    const crash = vi.spyOn(gcs, "delete").mockResolvedValue();
    await expect(gcs.assemble(parts, "out.mp4", "video/mp4")).rejects.toThrow();
    crash.mockRestore();
    expect(objects.size).toBeGreaterThan(parts.length);

    await discardUploadSessions(db, gcs, "tenants/t1/", "t1");

    expect([...objects.keys()]).toEqual([]);
  });

  it("takes as many parts as it says it does", async () => {
    const gcs = storage();
    await gcs.assemble(storeParts(gcs.maxParts), "out.mp4", "video/mp4");

    expect(objects.get("out.mp4")!.data.toString()).toBe(inOrder(gcs.maxParts));
  });
});
