// The join button's words. A host supplies them as data attributes on the
// widget (SiteLayout writes them from SiteContext.communityVocabulary); an
// absent or empty one falls back to the engine's sentence, which names the
// site by its noun.

export interface JoinCopy {
  joinLabel: string;
  joinedLabel: string;
  joinSiteLabel: string;
  /** Hover hint on the owner's own, disabled, button. */
  ownerHint: string;
  /** Hover hint once joined: a click undoes it. */
  joinedHint: string;
}

export function joinCopy(root: Pick<Element, "getAttribute">): JoinCopy {
  // What the site calls itself ("blog" by default); the host sets it.
  const noun = root.getAttribute("data-space-noun") || "blog";
  return {
    joinLabel: root.getAttribute("data-join-label") || "Join",
    joinedLabel: root.getAttribute("data-joined-label") || "Joined",
    joinSiteLabel: root.getAttribute("data-join-site-label") || `Join this ${noun}`,
    ownerHint: root.getAttribute("data-owner-hint") || `You can't join your own ${noun}`,
    joinedHint: root.getAttribute("data-joined-hint") || `Click to leave this ${noun}`,
  };
}
