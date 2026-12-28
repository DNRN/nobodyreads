import { describe, it, expect } from "vitest";
import { carriedMedia, mediaBadge } from "./formats.js";

describe("the file a post carries while its author picks another", () => {
  it.each([
    ["a draft takes one that plays", "ready", "old", false, "new"],
    ["a draft takes one still being processed, so the tab can be closed", "processing", "old", false, "new"],
    ["a draft doesn't take one that failed", "failed", "old", false, "old"],
    ["a live post takes one that plays", "ready", "old", true, "new"],
    ["readers of a live post keep theirs while the new one is processed", "processing", "old", true, "old"],
    ["readers of a live post keep theirs when the new one failed", "failed", "old", true, "old"],
    ["a live post lets go of one it can't be saved with", "processing", "new", true, ""],
    ["a draft keeps the one it had when that fails, to say why", "failed", "new", false, "new"],
  ] as const)("%s", (_label, status, current, live, carries) => {
    expect(carriedMedia({ id: "new", status }, current, live)).toBe(carries);
  });

  it("changes nothing while the library is loading", () => {
    expect(carriedMedia(undefined, "old", true)).toBe("old");
  });
});

describe("what the content list says about a post's file", () => {
  it.each([
    ["a text post", "text", undefined, null],
    ["an episode", "audio", { status: "ready", durationSeconds: 2700 }, "45 min"],
    ["an episode still to be recorded, or whose file was deleted", "audio", undefined, "needs audio"],
    ["a video", "video", { status: "ready", durationSeconds: 90 }, "2 min"],
    ["a video whose file doesn't say its length", "video", { status: "ready", durationSeconds: null }, null],
    ["a video still to be filmed", "video", undefined, "needs video"],
    // Its length is known from the upload, but it isn't what matters yet.
    ["a video being processed", "video", { status: "processing", durationSeconds: 90 }, "processing"],
    ["a video that failed", "video", { status: "failed", durationSeconds: 90 }, "failed"],
  ] as const)("%s", (_label, format, file, badge) => {
    expect(mediaBadge({ format }, file)).toBe(badge);
  });
});
