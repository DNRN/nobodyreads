import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import PublishDialog from "../../astro/components/admin/PublishDialog.svelte";
import type { PostFormat } from "../content/types.js";

function props(accessTier: "members" | "paid", format: PostFormat = "text") {
  return {
    open: true,
    phase: "confirm" as const,
    busy: false,
    error: "",
    kind: "post" as const,
    onKindChange: () => {},
    format,
    postHint: "On your plot.",
    pageHint: "Standalone.",
    siteNoun: "plot",
    membersLabel: "Followers",
    supportersLabel: "Patrons",
    title: "A post",
    url: "https://alice.example.com/posts/a-post",
    subscriberCount: 2,
    emailEnabled: true,
    notifiedAt: null,
    accessTier,
    inFeed: true,
    navLabel: "",
    notify: true,
    emailed: false,
    onPublish: () => {},
    onClose: () => {},
  };
}

describe("PublishDialog host vocabulary", () => {
  it("uses Followers in both the access choice and the selected-tier email explanation", () => {
    const { body } = render(PublishDialog, { props: props("members") });

    expect(body).toContain("Followers");
    expect(body).toContain("the rest stays for followers. Goes out once.");
    expect(body).not.toContain("Members");
    expect(body).not.toContain("the rest stays for members.");
  });

  it("uses the host's paid label in the selected-tier email explanation", () => {
    const { body } = render(PublishDialog, { props: props("paid") });

    expect(body).toContain("Patrons");
    expect(body).toContain("the rest stays for patrons. Goes out once.");
    expect(body).not.toContain("Supporters");
  });
});

describe("PublishDialog for each format", () => {
  it.each([
    ["text", "Post", "Feed apps (RSS)"],
    ["audio", "Episode", "Podcast apps (Apple, Spotify…)"],
    ["video", "Video", "Feed apps (RSS)"],
  ] as const)("publishes %s as what it is, to the feed that takes it", (format, title, feed) => {
    const { body } = render(PublishDialog, { props: props("members", format) });

    expect(body).toMatch(new RegExp(`typecard-title">${title}<`));
    expect(body).toContain(feed);
    // Pages are text-only.
    expect(body.includes("Switch the format to text first")).toBe(format !== "text");
    // Podcast directories list public episodes only; feed.xml lists the teaser.
    expect(body.includes("Only public episodes appear in podcast apps")).toBe(format === "audio");
  });
});
