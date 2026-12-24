import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { parseHTML } from "linkedom";
import { createMediaModal, uploadFile } from "./media.js";

/**
 * What the Markdown editor's media tools put in a text. An image tag around
 * anything but an image renders as a broken picture, and audio and video play
 * in posts of their own, so the library here offers neither.
 */

const LIBRARY = [
  { url: "/media/a.jpg", originalName: "sunset.jpg", mimeType: "image/jpeg" },
  { url: "/media/b.pdf", originalName: "menu [final].pdf", mimeType: "application/pdf" },
  { url: "/media/c.mp3", originalName: "episode.mp3", mimeType: "audio/mpeg" },
  { url: "/media/d.mp4", originalName: "holiday.mp4", mimeType: "video/mp4" },
];

let state: EditorState;
/** As much of an editor as inserting text needs. */
const view = {
  get state() {
    return state;
  },
  dispatch(change: TransactionSpec) {
    state = state.update(change).state;
  },
  focus() {},
} as unknown as EditorView;

beforeEach(() => {
  state = EditorState.create({ doc: "" });
  vi.stubGlobal("document", parseHTML("<!doctype html><html><body></body></html>").document);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the media modal", () => {
  async function openModal() {
    vi.stubGlobal("fetch", async () => Response.json(LIBRARY));
    createMediaModal({ view, uploadUrl: "/upload", mediaListUrl: "/list" }).open();
    const cards = () => [...document.querySelectorAll<HTMLElement>(".media-modal-card")];
    await vi.waitFor(() => expect(cards().length).toBeGreaterThan(0));
    return cards();
  }

  it("lists images and documents, not audio or video", async () => {
    expect((await openModal()).map((card) => card.title)).toEqual(["sunset.jpg", "menu [final].pdf"]);
  });

  it("inserts an image as an image and any other file as a link", async () => {
    const [image, pdf] = await openModal();

    image.click();
    expect(state.doc.toString()).toBe("![sunset|600px](/media/a.jpg)");

    state = EditorState.create({ doc: "" });
    pdf.click();
    expect(state.doc.toString()).toBe("[menu \\[final\\].pdf](/media/b.pdf)");
  });
});

describe("uploadFile", () => {
  it("links an uploaded document", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ url: "/media/new.pdf" }));

    await uploadFile(view, new File(["%PDF"], "menu.pdf", { type: "application/pdf" }), "/upload");

    expect(state.doc.toString()).toBe("[menu.pdf](/media/new.pdf)");
  });

  it("passes on why the server refused, and leaves the text as it was", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "Video can't be uploaded here." }, { status: 415 }),
    );

    await uploadFile(view, new File(["…"], "clip.mov", { type: "video/quicktime" }), "/upload");

    expect(alert).toHaveBeenCalledWith("Video can't be uploaded here.");
    expect(state.doc.toString()).toBe("");
  });
});
