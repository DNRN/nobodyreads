import { describe, it, expect, beforeEach, vi } from "vitest";
import { createTestDb, type TestDb } from "../test/db.js";
import type { Page, ContentView } from "../content/types.js";
import type { SiteTemplateDefinition } from "../template/types.js";

vi.mock("../shared/db.js", () => ({
  getRawClient: () => testClient,
}));

import { resolvePageView } from "./page.js";
import { previewSurface, type SiteContext, type Viewer } from "./context.js";
import { upsertPage, upsertContentView, insertMedia, recordRedirect, getPageById } from "../content/db.js";
import { buildMetaTags } from "../shared/seo.js";
import { seedVideo } from "../test/video.js";
import { DEFAULT_TEMPLATE } from "../template/defaults.js";

const TENANT = "_default";

let t: TestDb;
let testClient: import("@libsql/client").Client;

/** A context for the live surface. The draft surface differs by `urlPrefix`. */
function context(overrides: Partial<SiteContext> = {}): SiteContext {
  return {
    tenantId: TENANT,
    siteName: "Alice's plot",
    siteTagline: "Notes from a shed",
    siteUrl: "https://alice.example.com",
    urlPrefix: "",
    publicUrlPrefix: "",
    brandHref: "/",
    loginHref: "https://example.com/login",
    spaceNoun: "plot",
    heroEyebrow: "alice.example.com",
    composeHref: "/admin/editor/new",
    feedHref: "/feed.xml",
    apiBase: "/api",
    buildMenu: () => ({ menuHeader: "@alice", menuItems: [{ label: "Settings", href: "/s" }] }),
    ...overrides,
  };
}

const reader: Viewer = { isOwner: false, member: null, previewAs: null };
const owner: Viewer = { isOwner: true, member: null, previewAs: null };

const withVariant = (variant: string) =>
  ({ ...DEFAULT_TEMPLATE, components: { postPreview: { variant } } }) as unknown as SiteTemplateDefinition;

beforeEach(async () => {
  t = await createTestDb();
  testClient = t.client;

  await upsertPage(
    t.db,
    {
      id: "home",
      slug: "home",
      title: "Home",
      content: "Welcome.\n\n{{collection:latest-posts}}",
      excerpt: "",
      tags: [],
      date: "2026-08-01",
      published: true,
      kind: "home",
    } as Page,
    TENANT,
  );

  await upsertPage(
    t.db,
    {
      id: "p1",
      slug: "a-post",
      title: "A Post",
      content: "Body text.",
      excerpt: "About a thing.",
      tags: ["shed"],
      date: "2026-08-02",
      published: true,
      kind: "post",
    } as Page,
    TENANT,
  );

  await upsertContentView(
    t.db,
    {
      id: "v1",
      slug: "latest-posts",
      title: "Latest posts",
      kind: "post_list",
      config: { order: "newest" },
      published: true,
    } as ContentView,
    TENANT,
  );
});

describe("resolvePageView", () => {
  it("gives the live page and the draft preview the same layout", async () => {
    const template = withVariant("grid");

    const live = await resolvePageView(t.db, context(), reader, { kind: "home" }, template);
    const draft = await resolvePageView(
      t.db,
      context({ urlPrefix: "/preview" }),
      owner,
      { kind: "home" },
      template,
    );

    // The preview differs by the prefix its links are built under and nothing
    // else. Every field that used to be hand-written per call site — and so
    // drifted — is compared here.
    const { pathname: livePath, urlPrefix: livePrefix, ...liveRest } = live.layout;
    const { pathname: draftPath, urlPrefix: draftPrefix, ...draftRest } = draft.layout;

    expect(liveRest).toEqual(draftRest);
    expect(livePath).toBe("/");
    expect(draftPath).toBe("/preview");
    expect(livePrefix).toBe("");
    expect(draftPrefix).toBe("/preview");
  });

  it("carries the site's own identity, not the engine's", async () => {
    const view = await resolvePageView(t.db, context(), reader, { kind: "home" }, null);

    // A missing tagline is what made every preview introduce itself as a blog
    // engine, so the context supplies one and the layout must carry it through.
    expect(view.layout.siteName).toBe("Alice's plot");
    expect(view.layout.siteTagline).toBe("Notes from a shed");
    expect(view.layout.heroEyebrow).toBe("alice.example.com");
    expect(view.layout.siteUrl).toBe("https://alice.example.com");
    expect(view.layout.spaceNoun).toBe("plot");
    expect(view.layout.menuHeader).toBe("@alice");
    expect(view.layout.menuItems).toHaveLength(1);
  });

  it("gives only the owner a dashboard and an editor link for the current post", async () => {
    const ctx = context({
      ownerActions: {
        dashboardHref: "/admin",
        editHref: (page) => `/admin/editor/${page.id}`,
      },
    });

    const ownerView = await resolvePageView(t.db, ctx, owner, { kind: "post", slug: "a-post" }, null);
    const readerView = await resolvePageView(t.db, ctx, reader, { kind: "post", slug: "a-post" }, null);

    expect(ownerView.layout.ownerDashboardHref).toBe("/admin");
    expect(ownerView.layout.ownerEditHref).toBe("/admin/editor/p1");
    expect(readerView.layout.ownerDashboardHref).toBeUndefined();
    expect(readerView.layout.ownerEditHref).toBeUndefined();
  });

  it("shows owner actions on the draft preview only when viewing as the owner", async () => {
    const ctx = previewSurface(context({
      ownerActions: {
        dashboardHref: "/admin",
        editHref: (page) => `/admin/editor/${page.id}`,
      },
    }));

    for (const previewAs of [null, "owner"] as const) {
      const view = await resolvePageView(
        t.db,
        ctx,
        { ...owner, previewAs },
        { kind: "post", slug: "a-post" },
        null,
      );
      expect(view.layout.ownerDashboardHref).toBe("/admin");
      expect(view.layout.ownerEditHref).toBe("/admin/editor/p1");
    }

    for (const previewAs of ["public", "member"] as const) {
      const view = await resolvePageView(
        t.db,
        ctx,
        { ...owner, previewAs },
        { kind: "post", slug: "a-post" },
        null,
      );
      expect(view.layout.ownerDashboardHref).toBeUndefined();
      expect(view.layout.ownerEditHref).toBeUndefined();
    }
  });

  it("keeps every viewer variant with owner actions out of shared caches", async () => {
    const ctx = context({
      ownerActions: {
        dashboardHref: "/admin",
        editHref: (page) => `/admin/editor/${page.id}`,
      },
    });

    for (const [viewer, target] of [
      [owner, { kind: "post", slug: "a-post" } as const],
      [reader, { kind: "post", slug: "a-post" } as const],
      [owner, { kind: "post", slug: "missing" } as const],
    ]) {
      const response = new Response();
      await resolvePageView(t.db, ctx, viewer, target, null, response);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    }
  });

  it("renders a listing with the theme it is handed", async () => {
    const view = await resolvePageView(
      t.db,
      context(),
      reader,
      { kind: "home" },
      withVariant("card"),
    );

    expect(view.bodyHtml).toContain("post-list--card");
  });

  it("titles the home page after the site and a post after itself", async () => {
    const home = await resolvePageView(t.db, context(), reader, { kind: "home" }, null);
    const post = await resolvePageView(
      t.db,
      context(),
      reader,
      { kind: "post", slug: "a-post" },
      null,
    );

    expect(home.layout.title).toBe("Alice's plot");
    expect(home.layout.ogType).toBe("website");
    expect(post.layout.title).toBe("A Post — Alice's plot");
    expect(post.layout.ogType).toBe("article");
    expect(post.layout.pathname).toBe("/posts/a-post");
  });

  describe("meta description", () => {
    async function seedPost(id: string, extra: Partial<Page>) {
      await upsertPage(
        t.db,
        {
          id,
          slug: id,
          title: id,
          content: "",
          excerpt: "",
          tags: [],
          date: "2026-08-03",
          published: true,
          kind: "post",
          ...extra,
        } as Page,
        TENANT,
      );
    }
    const describeOf = async (slug: string) =>
      (await resolvePageView(t.db, context(), reader, { kind: "post", slug }, null)).layout.description;

    it("uses the author's excerpt when there is one", async () => {
      expect(await describeOf("a-post")).toBe("About a thing.");
    });

    it("summarises the opening of a post with no excerpt", async () => {
      await seedPost("bare", { content: "# Heading\n\nThe **first** line, with [a link](https://x.example)." });
      expect(await describeOf("bare")).toBe("Heading The first line, with a link.");
    });

    it("summarises only the teaser of a gated post", async () => {
      await seedPost("paid", {
        content: "Free opening.\n\n<!--paywall-->\n\nPaid secret.",
        accessTier: "paid",
        priceAmount: 300,
      });
      const description = await describeOf("paid");
      expect(description).toBe("Free opening.");
      expect(description).not.toContain("secret");
    });

    it("describes the home page by the site's tagline", async () => {
      const home = await resolvePageView(t.db, context(), reader, { kind: "home" }, null);
      expect(home.layout.description).toBe("Notes from a shed");
    });
  });

  it("reports a missing page as a 404 view rather than throwing", async () => {
    const view = await resolvePageView(
      t.db,
      context(),
      reader,
      { kind: "post", slug: "no-such-post" },
      null,
    );

    expect(view.page).toBeNull();
    expect(view.layout.seo?.noIndex).toBe(true);
    // Still the site's own chrome: a 404 on a plot is not a 404 on the engine.
    expect(view.layout.siteName).toBe("Alice's plot");
    expect(view.layout.spaceNoun).toBe("plot");
    expect(view.layout.menuHeader).toBe("@alice");
  });
});

describe("an address whose content moved", () => {
  const target = { kind: "post", slug: "old-name" } as const;

  it("resolves to the item's current URL, under the context's prefix", async () => {
    await recordRedirect(t.db, TENANT, "/posts/old-name", "p1");

    expect((await resolvePageView(t.db, context(), reader, target, null)).redirectTo).toBe("/posts/a-post");
    expect(
      (await resolvePageView(t.db, context({ urlPrefix: "/alice" }), reader, target, null)).redirectTo,
    ).toBe("/alice/posts/a-post");
  });

  it("follows the item, not the path: one hop however often it moved", async () => {
    await recordRedirect(t.db, TENANT, "/posts/old-name", "p1");
    await upsertPage(t.db, { ...(await getPageById(t.db, "p1", TENANT))!, kind: "page", slug: "moved" }, TENANT);

    expect((await resolvePageView(t.db, context(), reader, target, null)).redirectTo).toBe("/moved");
  });

  it("is a plain 404 once the item is unpublished", async () => {
    await recordRedirect(t.db, TENANT, "/posts/old-name", "p1");
    await upsertPage(t.db, { ...(await getPageById(t.db, "p1", TENANT))!, published: false }, TENANT);

    const view = await resolvePageView(t.db, context(), reader, target, null);
    expect(view.redirectTo).toBeNull();
    expect(view.page).toBeNull();
  });

  it("never redirects another site's visitors", async () => {
    await recordRedirect(t.db, "someone-else", "/posts/old-name", "p1");

    expect((await resolvePageView(t.db, context(), reader, target, null)).redirectTo).toBeNull();
  });
});

describe("episodes", () => {
  async function seedEpisode(id: string, slug: string, accessTier: string) {
    await upsertPage(
      t.db,
      {
        id,
        slug,
        title: "An episode",
        content: "Show notes.",
        excerpt: "Notes.",
        tags: [],
        date: "2026-08-03",
        published: true,
        kind: "post",
        commentsEnabled: true,
        inFeed: true,
        accessTier,
        seo: { ogImage: "https://cdn.example.com/art.png" },
        episode: { audioMediaId: "m-ep", number: 7, season: 2 },
      },
      TENANT,
    );
  }

  beforeEach(async () => {
    await insertMedia(
      t.db,
      {
        id: "m-ep",
        storageKey: "tenants/t/m-ep.mp3",
        originalName: "ep7.mp3",
        mimeType: "audio/mpeg",
        size: 1000,
        durationSeconds: 2700,
      },
      TENANT,
    );
  });

  it("resolves a public episode to a player with its file, length, numbers and art", async () => {
    await seedEpisode("e1", "open-ep", "public");

    const view = await resolvePageView(t.db, context(), reader, { kind: "post", slug: "open-ep" }, null);

    expect(view.episode).toMatchObject({
      mimeType: "audio/mpeg",
      durationSeconds: 2700,
      number: 7,
      season: 2,
      artUrl: "https://cdn.example.com/art.png",
    });
    // The URL comes from whichever storage backend is configured; its key is
    // the part this module is responsible for.
    expect(view.episode!.audioUrl).toContain("tenants/t/m-ep.mp3");
  });

  it("gives no player — and no audio reference — to a reader outside a gated episode", async () => {
    await seedEpisode("e2", "members-ep", "members");

    const view = await resolvePageView(t.db, context(), reader, { kind: "post", slug: "members-ep" }, null);

    expect(view.gated).toBe(true);
    expect(view.episode).toBeNull();
    expect(view.page!.episode).toBeNull();
    // Nor may the share metadata hand out the file the player withholds.
    expect(view.layout.audio).toBeUndefined();
  });

  it("gives the owner the player on their own gated episode", async () => {
    await seedEpisode("e3", "members-ep-own", "members");

    const view = await resolvePageView(t.db, context(), owner, { kind: "post", slug: "members-ep-own" }, null);

    expect(view.episode?.durationSeconds).toBe(2700);
  });

  it("renders a plain post when the episode's file has been deleted", async () => {
    await seedEpisode("e4", "orphan-ep", "public");
    await testClient.execute("DELETE FROM media");

    const view = await resolvePageView(t.db, context(), reader, { kind: "post", slug: "orphan-ep" }, null);

    expect(view.page).not.toBeNull();
    expect(view.episode).toBeNull();
  });
});

describe("videos", () => {
  const watch = async (viewer: Viewer, overrides: Partial<Page> = {}) => {
    const clip: Page = {
      id: "clip",
      slug: "clip",
      title: "A video",
      content: "Filmed in the shed.",
      excerpt: "About.",
      tags: [],
      date: "2026-08-04",
      published: true,
      kind: "post",
      commentsEnabled: true,
      inFeed: true,
      accessTier: "public",
      priceAmount: null,
      video: { mediaId: "m-clip" },
      ...overrides,
    };
    await upsertPage(t.db, clip, TENANT);
    return resolvePageView(t.db, context(), viewer, { kind: "post", slug: "clip" }, null);
  };

  it("plays what processing made of a public video, for the page and for link previews", async () => {
    const { playback, poster } = await seedVideo(t.db, TENANT, "m-clip");

    const view = await watch(reader);

    expect(view.video).toEqual({
      url: expect.stringContaining(playback),
      mimeType: "video/mp4",
      width: 1080,
      height: 1920,
      durationSeconds: 12,
      posterUrl: expect.stringContaining(poster),
    });
    expect(view.layout.video).toEqual(view.video);
  });

  it("uses the author's share image as the poster", async () => {
    await seedVideo(t.db, TENANT, "m-clip");

    const view = await watch(reader, { seo: { ogImage: "https://cdn.example.com/art.png" } });

    expect(view.video?.posterUrl).toBe("https://cdn.example.com/art.png");
  });

  it("gives a reader outside a gated post no trace of its video, not even the poster", async () => {
    const { playback } = await seedVideo(t.db, TENANT, "m-clip");

    const view = await watch(reader, { accessTier: "paid" });

    expect(view).toMatchObject({ gated: true, video: null, page: { video: null } });
    // The poster lies beside the video, so its address would give the video's away.
    const folder = playback.slice(0, playback.lastIndexOf("/"));
    expect(buildMetaTags(view.layout) + JSON.stringify(view)).not.toContain(folder);
    expect((await watch(owner, { accessTier: "paid" })).video?.url).toContain(folder);
  });

  it.each(["processing", "failed"] as const)("reads as text while its video is %s", async (status) => {
    await seedVideo(t.db, TENANT, "m-clip", status);

    const view = await watch(reader);

    expect(view.bodyHtml).toContain("Filmed in the shed.");
    expect(view.video).toBeNull();
  });

  it("reads as text once its video has been deleted", async () => {
    expect((await watch(reader)).video).toBeNull();
  });
});
