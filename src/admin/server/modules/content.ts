import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { randomUUID } from "node:crypto";
import { pageFormSchema } from "../../../db/validation.js";
import {
  getPageById,
  findPageByKind,
  deletePage,
  upsertPage,
  getMediaById,
  listLinkTargets,
  findSlugConflict,
  recordRedirect,
  releaseRedirect,
} from "../../../content/db.js";
import {
  formatFromContentType,
  missingMediaMessage,
  postFormat,
  unreadyMediaMessage,
} from "../../../content/formats.js";
import { renderContent, listUnresolvedViews } from "../../../content/render.js";
import { pagePath } from "../../../render/context.js";
import type { Page, PageKind, PostFormat } from "../../../content/types.js";
import { notifySubscribersOnce } from "../../../subscription/once.js";
import { countSubscribers } from "../../../subscription/db.js";
import { resolveEmailProvider } from "../../../subscription/email.js";
import { resolveOfferedFormats, type AdminModuleContext } from "./types.js";

/**
 * Parse a price the author typed ("3", "3.50", "3,50") into minor units.
 *
 * Money is stored as integer cents, never a float — 0.1 + 0.2 is not 0.3, and a
 * price that drifts by a cent is a support ticket. Returns null for anything
 * unparseable or non-positive, which means "not sold separately".
 */
function parseMinorUnits(input: string | undefined): number | null {
  if (!input) return null;
  const value = Number.parseFloat(input.replace(",", "."));
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100);
}

export function createContentRoutes(ctx: AdminModuleContext): Hono {
  const { db, tenantId, urlPrefix, editorBase } = ctx;
  const app = new Hono();

  // Server-side render of unsaved markdown for the editor's live preview.
  // Mirrors the public page pipeline so {{collection:slug}} embeds and [[id]]
  // links render exactly as they will for a reader — which the client-side
  // `marked` pass cannot do (no DB, no SQL, no template language).
  app.post("/editor/preview", async (c) => {
    let content = "";
    let pageTitle: string | undefined;
    try {
      const body = (await c.req.json()) as { content?: unknown; title?: unknown };
      if (typeof body.content === "string") content = body.content;
      // Sent so the preview applies the same H1 normalisation as the live page.
      if (typeof body.title === "string") pageTitle = body.title;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    try {
      const html = await renderContent(db, content, tenantId, urlPrefix, { pageTitle });
      // Reported rather than rendered: a collection that no longer resolves is
      // the author's problem to fix, not a message to put on the page.
      const unresolvedViews = await listUnresolvedViews(db, content, tenantId);
      return c.json({ html, unresolvedViews });
    } catch (err) {
      console.error("Editor preview render error:", err);
      return c.json({ error: "Failed to render preview" }, 500);
    }
  });

  /**
   * Posts and pages as JSON, for the editor's internal-link picker. Drafts
   * included and flagged — an author can link work in progress; the link
   * renders as broken for readers until the target is published.
   */
  app.get("/editor/link-targets", async (c) => {
    return c.json(await listLinkTargets(db, tenantId));
  });

  app.post(
    "/editor/save",
    zValidator("form", pageFormSchema, (result, c) => {
      if (!result.success) {
        return c.json({ error: "Validation failed", details: result.error.issues }, 400);
      }
    }),
    async (c) => {
      const data = c.req.valid("form");

      const isNew = !data.id || data.id.trim() === "";
      const pageId = isNew ? randomUUID() : data.id!.trim();
      const now = new Date().toISOString();

      // A site has exactly one home page.
      if (data.kind === "home") {
        const existingHome = await findPageByKind(db, "home", tenantId);
        if (existingHome && existingHome.id !== pageId) {
          return c.json(
            { error: "A home page already exists", id: existingHome.id },
            409
          );
        }
      }

      let before: Page | null = null;
      let wasPreviouslyPublished = false;
      let existingCommentsEnabled: boolean | undefined;
      let existingInFeed: boolean | undefined;
      let existingSeo: Page["seo"] | undefined;
      let existingFormat: PostFormat = "text";
      let existingNotifiedAt: string | null = null;
      let content = data.content;
      if (!isNew) {
        before = await getPageById(db, pageId, tenantId);
        wasPreviouslyPublished = before?.published ?? false;
        existingCommentsEnabled = before?.commentsEnabled;
        existingInFeed = before?.inFeed;
        existingSeo = before?.seo;
        existingFormat = before?.format ?? "text";
        existingNotifiedAt = before?.notifiedAt ?? null;
        if (!content && before?.content) content = before.content;
      }

      // Posts and pages can trade places (ADR 0003); the home page is neither
      // and nothing becomes it. Pages are text-only (ADR 0004), so an episode or
      // a video has to become a text post before it can become a page — dropping
      // its file here would lose it without the author asking.
      if (before && before.kind !== data.kind) {
        if (before.kind === "home" || data.kind === "home") {
          return c.json({ error: "The home page can't become a post or a page." }, 400);
        }
        if (existingFormat !== "text") {
          const { noun } = postFormat(existingFormat);
          return c.json({ error: `Switch the ${noun} to text before making it a page.` }, 400);
        }
      }

      // The database would refuse this with a constraint error; say which page
      // holds the address instead.
      if (data.kind !== "home") {
        const conflict = await findSlugConflict(db, tenantId, data.slug, data.kind as PageKind, pageId);
        if (conflict) {
          return c.json(
            {
              error: `“${conflict.title}” already uses this address. Choose another one.`,
              field: "slug",
              id: conflict.id,
            },
            409
          );
        }
      }

      // Merge per-post social fields into the existing seo JSON, preserving
      // all other seo fields (author, tldr, faq, etc.) set via other tools.
      const seoUpdate: Page["seo"] = { ...existingSeo };
      if (data.seo_og_image !== undefined) {
        if (data.seo_og_image) {
          seoUpdate.ogImage = data.seo_og_image;
        } else {
          delete seoUpdate.ogImage;
        }
      }
      if (data.seo_twitter_card) {
        seoUpdate.twitterCard = data.seo_twitter_card;
      }
      const seo = Object.keys(seoUpdate).length > 0 ? seoUpdate : undefined;

      // Only posts have a format. A form without the control keeps what the
      // post already is. "audio" or "video" without a file is a draft of one —
      // the format is the author's intent and survives while the upload is
      // pending. A file, when named, must be this tenant's and fit: for an
      // episode audio with a known duration, since the podcast feed cannot list
      // one without, and for a video an uploaded video.
      let format: PostFormat = "text";
      let episode: Page["episode"] = null;
      let video: Page["video"] = null;
      if (data.kind === "post") {
        format =
          data.content_type === undefined
            ? existingFormat
            : formatFromContentType(data.content_type);
        // A site may not offer every format, or may stop offering one. Posts
        // already in it stay as they are; no other post can switch to it.
        if (format !== existingFormat && !(await resolveOfferedFormats(ctx, c)).includes(format)) {
          return c.json({ error: `${postFormat(format).label} posts aren't available on this site.` }, 400);
        }
        const audioMediaId = data.audio_media_id ?? "";
        if (data.content_type === undefined) {
          episode = before?.episode;
          video = before?.video;
        } else if (format === "video" && data.video_media_id) {
          video = { mediaId: data.video_media_id };
        } else if (format === "audio" && audioMediaId) {
          const audio = await getMediaById(db, audioMediaId, tenantId, (key) => key);
          if (!audio?.mimeType.startsWith("audio/") || audio.durationSeconds === null) {
            return c.json(
              { error: "That file can't be an episode's audio — choose or upload another." },
              400
            );
          }
          episode = {
            audioMediaId,
            // Blank or 0 means "unnumbered"; feeds omit the tag rather than say 0.
            number: Number(data.episode_number) || null,
            season: Number(data.season_number) || null,
          };
        }
      }
      // The publish transition is the gate, not every save: a live post
      // switched to audio or video keeps saving while its file uploads, and reads
      // as text to the public until the file exists (see `toPage`).
      const goesLive = data.published === "on" && !wasPreviouslyPublished;
      if (goesLive && postFormat(format).needs && !episode && !video) {
        return c.json({ error: missingMediaMessage(format) }, 400);
      }
      if (video) {
        const file = await getMediaById(db, video.mediaId, tenantId, (key) => key);
        if (file?.role === "source") {
          // A video takes a while to process, so a draft may name one that isn't
          // ready. A live post may not, whether it is going live now or getting a
          // new video: readers would lose the player.
          const unready = data.published === "on" && unreadyMediaMessage(file);
          if (unready) return c.json({ error: unready }, 400);
        } else if (goesLive || video.mediaId !== before?.video?.mediaId) {
          return c.json({ error: "That file can't be a post's video — choose or upload another." }, 400);
        } else {
          // Deleted from the library since the last save. The post reads as text
          // already; it must still be possible to edit it, or take it down.
          video = null;
        }
      }

      const p: Page = {
        id: pageId,
        slug: data.slug,
        title: data.title,
        content,
        excerpt: data.excerpt,
        tags: data.tags
          .split(",")
          .map((t: string) => t.trim())
          .filter(Boolean),
        date: data.date || now.slice(0, 10),
        updated: isNew ? undefined : now.slice(0, 10),
        published: data.published === "on",
        kind: data.kind as PageKind,
        nav:
          data.nav_label && data.nav_label.trim()
            ? {
                label: data.nav_label.trim(),
                order: parseInt(data.nav_order || "0", 10),
              }
            : undefined,
        // Comments default on; preserve the existing value when the form omits
        // the control (non-post kinds), otherwise honor the submitted on/off.
        commentsEnabled:
          data.comments_enabled === undefined
            ? existingCommentsEnabled ?? true
            : data.comments_enabled === "on",
        inFeed:
          data.in_feed === undefined
            ? existingInFeed ?? true
            : data.in_feed === "on",
        accessTier: data.access_tier,
        // Only meaningful on a paid page. Clearing the tier clears the price so
        // a stale amount cannot resurface if the page is paywalled again later.
        priceAmount:
          data.access_tier === "paid" ? parseMinorUnits(data.price_amount) : null,
        seo,
        format,
        episode,
        video,
      };

      await upsertPage(db, p, tenantId);

      // Readers, inboxes and feed readers hold the old URL of anything that
      // was live, so a move leaves a redirect behind; and an address that live
      // content answers at again stops redirecting (ADR 0003).
      if (before?.published && pagePath(before, "") !== pagePath(p, "")) {
        await recordRedirect(db, tenantId, pagePath(before, ""), pageId);
      }
      if (p.published && p.kind !== "home") {
        await releaseRedirect(db, tenantId, pagePath(p, ""));
      }

      // The publish transition, not every save. Screening and notification hang
      // off the same moment for the same reason: this is when the content stops
      // being the author's draft and starts being something readers can reach.
      if (p.published && !wasPreviouslyPublished && ctx.onContentPublished) {
        const event = {
          tenantId,
          pageId,
          kind: p.kind,
          slug: p.slug,
          title: p.title,
          content: p.content,
          excerpt: p.excerpt,
          accessTier: p.accessTier ?? "public",
        };
        // Fire-and-forget: a host's screening must never fail an author's save.
        Promise.resolve()
          .then(() => ctx.onContentPublished!(event))
          .catch((err) => console.error("onContentPublished hook failed:", err));
      }

      // Email only when the author ticked it in the publish dialog, and only
      // on the publish transition; `claimNotification` makes it once per post.
      const notifiedAt =
        data.notify === "on" && p.kind === "post" && p.published && !wasPreviouslyPublished
          ? await emailSubscribers(p)
          : null;

      // AJAX saves (editor autosave / save button) ask for JSON and stay on the
      // page; plain form posts (no-JS fallback) get the usual redirect.
      if (c.req.header("accept")?.includes("application/json")) {
        return c.json({ ok: true, id: pageId, published: p.published, notifiedAt: notifiedAt ?? existingNotifiedAt });
      }

      return c.redirect(`${editorBase}/${pageId}`);
    }
  );

  /**
   * Which {{collection:slug}} embeds in a draft resolve to nothing.
   *
   * Its own route because the editor is a WYSIWYG that renders its own text —
   * it never asks the server for HTML, so there is no render response to carry
   * this back on. Answering it separately keeps the check available to an
   * author while they write, which is the only time it is actionable.
   */
  app.post("/editor/lint", async (c) => {
    let content = "";
    try {
      const body = (await c.req.json()) as { content?: unknown };
      if (typeof body.content === "string") content = body.content;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    try {
      return c.json({
        unresolvedViews: await listUnresolvedViews(db, content, tenantId),
      });
    } catch (err) {
      console.error("Editor lint error:", err);
      return c.json({ error: "Failed to check collections" }, 500);
    }
  });

  app.post("/editor/delete/:id", async (c) => {
    const pageId = c.req.param("id");
    await deletePage(db, pageId, tenantId);
    return c.redirect(editorBase);
  });

  /**
   * "Email subscribers now" — for a published post that was never emailed
   * (published quietly, or before anyone subscribed). Same once-only claim as
   * publishing with the box ticked.
   */
  app.post("/editor/notify/:id", async (c) => {
    const existing = await getPageById(db, c.req.param("id"), tenantId);
    if (!existing) return c.json({ error: "Not found" }, 404);
    if (existing.kind !== "post" || !existing.published) {
      return c.json({ error: "Only published posts are emailed to subscribers." }, 400);
    }
    if (existing.notifiedAt) {
      return c.json({ error: "Subscribers were already emailed about this post." }, 409);
    }
    if (!resolveEmailProvider(ctx.email)) {
      return c.json({ error: "Email isn't set up for this site." }, 400);
    }
    if ((await countSubscribers(db, tenantId)).verified === 0) {
      return c.json({ error: "Nobody has subscribed yet." }, 409);
    }
    const sent = await emailSubscribers(existing);
    if (!sent) {
      return c.json({ error: "Subscribers were already emailed about this post." }, 409);
    }
    return c.json({ ok: true, notifiedAt: sent });
  });

  /**
   * The post's one email; the send runs on without the response waiting for
   * the provider (`notifySubscribers` logs its own failures). Returns the
   * claim's timestamp, or null when nothing was sent.
   */
  async function emailSubscribers(p: Page): Promise<string | null> {
    const sent = await notifySubscribersOnce(db, tenantId, p, {
      email: ctx.email,
      siteUrl: ctx.siteUrl,
      siteName: ctx.siteName,
    });
    return sent?.notifiedAt ?? null;
  }

  return app;
}
