import { describe, expect, it } from "vitest";
import { joinCopy } from "./widget-copy.js";

/** A widget root carrying only the given data attributes. */
const root = (attrs: Record<string, string>) => ({
  getAttribute: (name: string) => attrs[name] ?? null,
});

describe("joinCopy", () => {
  it("uses the host's words for every label and hint it sets", () => {
    expect(
      joinCopy(
        root({
          "data-space-noun": "plot",
          "data-join-label": "Follow",
          "data-joined-label": "Following",
          "data-join-site-label": "Follow this plot",
          "data-owner-hint": "You can't follow your own plot",
          "data-joined-hint": "Click to unfollow this plot",
        }),
      ),
    ).toEqual({
      joinLabel: "Follow",
      joinedLabel: "Following",
      joinSiteLabel: "Follow this plot",
      ownerHint: "You can't follow your own plot",
      joinedHint: "Click to unfollow this plot",
    });
  });

  it("names the site by its noun where the host sets no words", () => {
    expect(joinCopy(root({ "data-space-noun": "plot" }))).toMatchObject({
      joinSiteLabel: "Join this plot",
      ownerHint: "You can't join your own plot",
      joinedHint: "Click to leave this plot",
    });
  });

  it("falls back to the engine's words, treating an empty attribute as unset", () => {
    expect(joinCopy(root({ "data-owner-hint": "", "data-joined-hint": "" }))).toEqual({
      joinLabel: "Join",
      joinedLabel: "Joined",
      joinSiteLabel: "Join this blog",
      ownerHint: "You can't join your own blog",
      joinedHint: "Click to leave this blog",
    });
  });
});
