/**
 * The browser's end of an upload into the media library: a picture in one
 * request, audio and video in parts
 * (`docs/adr/0001-chunked-uploads-through-the-app.md`). The server's end is
 * `admin/server/modules/media.ts` and `upload-sessions.ts`.
 *
 * What has been uploaded stays uploaded. The session's id is kept in
 * `localStorage` under the file it is for, so after a dropped connection or a
 * closed tab the author chooses the same file again and only the missing parts
 * are sent. The id goes once the file is stored, the server turns it down, or
 * the author cancels.
 */

import { z } from "zod";
import { formatBytes } from "../../shared/bytes.js";

const Session = z.object({
  sessionId: z.string(),
  chunkBytes: z.number(),
  partCount: z.number(),
  /** Absent from a session that has just been opened. */
  receivedParts: z.array(z.number()).default([]),
});

const Uploaded = z.object({
  /** The file's id in the media library. */
  id: z.string(),
  /** Absent for audio, which is ready once it is stored. */
  status: z.enum(["ready", "processing", "failed"]).default("ready"),
});
export type UploadedFile = z.infer<typeof Uploaded>;

const Picture = z.object({ url: z.string() });

const Limits = z.object({
  maxBytes: z.object({ audio: z.number().optional(), video: z.number().optional() }),
});

const Failure = z.object({ error: z.string() });

/** How often a request is tried when the network or the server fails it. */
const ATTEMPTS = 3;

/** The server said no to this upload, so sending the same file on won't help. */
class UploadRefused extends Error {}

/** Ask until the server answers: a network error or a 5xx is tried again. */
async function request(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let res: Response | null = null;
    try {
      res = await fetch(url, { credentials: "same-origin", redirect: "manual", ...init });
    } catch (err) {
      if (init.signal?.aborted) throw err;
    }
    // These routes never redirect; the login check in front of them does. That
    // says nothing about the upload, so the session is kept.
    if (res?.type === "opaqueredirect" || res?.status === 401) {
      throw new Error("You're signed out. Sign in, then choose the same file again to continue.");
    }
    if (res && res.status < 500) return res;
    if (attempt === ATTEMPTS) {
      throw new Error("The upload was interrupted. Choose the same file again to continue where it stopped.");
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
}

/** The answer to a request the server went along with. Throws its reason if it didn't. */
async function answer(res: Response): Promise<unknown> {
  const body: unknown = await res.json().catch(() => null);
  if (res.ok) return body;
  const failure = Failure.safeParse(body);
  if (res.status !== 404 && failure.success) throw new UploadRefused(failure.data.error);
  // Expired, or finished without us hearing of it: the answer to an earlier
  // `complete` can get lost on the way.
  throw new UploadRefused("This upload is no longer open. If the file isn't in your library, upload it again.");
}

/**
 * Upload a picture, and answer with its address. Errors carry a message for the
 * author. Never tried twice: an answer that got lost would leave a second copy.
 */
export async function uploadPicture(file: File, adminBase: string): Promise<string> {
  const body = new FormData();
  body.append("file", file);
  const res = await fetch(`${adminBase}/media/upload`, {
    method: "POST",
    headers: { Accept: "application/json" },
    credentials: "same-origin",
    body,
  });
  const stored: unknown = await res.json().catch(() => null);
  const picture = Picture.safeParse(stored);
  if (res.ok && picture.success) return picture.data.url;
  throw new Error(Failure.safeParse(stored).data?.error ?? `${file.name} couldn't be uploaded. Try again.`);
}

/** The largest file this site takes in each format, as in "2 GB". A missing one can't be uploaded. */
export async function uploadLimits(adminBase: string): Promise<{ audio?: string; video?: string }> {
  const { maxBytes } = Limits.parse(await answer(await request(`${adminBase}/media/upload-session`, {})));
  return {
    ...(maxBytes.audio && { audio: formatBytes(maxBytes.audio) }),
    ...(maxBytes.video && { video: formatBytes(maxBytes.video) }),
  };
}

/**
 * Upload a file into the media library, picking up an earlier upload of it that
 * was interrupted. `onProgress` hears the share sent so far, 0 to 1. Aborting
 * `signal` cancels the upload for good.
 *
 * Errors carry a message for the author.
 */
export async function uploadInParts(
  file: File,
  options: { adminBase: string; onProgress?: (share: number) => void; signal?: AbortSignal },
): Promise<UploadedFile> {
  const { adminBase, onProgress, signal } = options;
  const base = `${adminBase}/media/upload-session`;
  const key = `nbr-upload:${base}:${file.name}:${file.size}:${file.lastModified}`;

  let session: z.infer<typeof Session> | null = null;
  const earlier = localStorage.getItem(key);
  if (earlier) {
    const res = await request(`${base}/${earlier}`, { signal });
    if (res.ok) session = Session.parse(await res.json());
  }
  if (!session) {
    const res = await request(base, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: file.name, mimeType: file.type, size: file.size }),
      signal,
    });
    session = Session.parse(await answer(res));
    localStorage.setItem(key, session.sessionId);
  }

  const { sessionId, chunkBytes, partCount } = session;
  const url = `${base}/${sessionId}`;
  const received = new Set(session.receivedParts);
  try {
    for (let n = 0; n < partCount; n++) {
      if (!received.has(n)) {
        const body = file.slice(n * chunkBytes, (n + 1) * chunkBytes);
        await answer(await request(`${url}/parts/${n}`, { method: "PUT", body, signal }));
        received.add(n);
      }
      onProgress?.(received.size / partCount);
    }
    const uploaded = Uploaded.parse(await answer(await request(`${url}/complete`, { method: "POST", signal })));
    localStorage.removeItem(key);
    return uploaded;
  } catch (err) {
    if (signal?.aborted || err instanceof UploadRefused) localStorage.removeItem(key);
    // Frees the stored parts now. Failing that, the server's sweep does. A file
    // that `complete` turned down has been discarded by then, or left to the sweep.
    if (signal?.aborted) fetch(url, { method: "DELETE", credentials: "same-origin" }).catch(() => {});
    throw err;
  }
}
