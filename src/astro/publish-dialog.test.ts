import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import PublishDialog from "../../astro/components/admin/PublishDialog.svelte";

function props(accessTier: "members" | "paid") {
  return {
    open: true,
    phase: "confirm" as const,
    busy: false,
    error: "",
    kind: "post" as const,
    onKindChange: () => {},
    format: "text" as const,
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
