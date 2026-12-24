import { Hono, type Context } from "hono";
import { DEFAULT_TENANT_ID } from "../../shared/types.js";
import type { PostFormat } from "../../content/types.js";
import type { Database } from "../../db/index.js";
import type { MediaStorage } from "../../media/storage.js";
import type { VideoPipeline } from "../../media/video-processing.js";
import type { EmailResolvable } from "../../subscription/email.js";
import type {
  AdminModuleContext,
  AiProviderConfig,
  ContentPublishedEvent,
  MediaUploadedEvent,
} from "./modules/types.js";
import type { ComfyProviderConfig } from "../../api/ai/comfy/config.js";
import { mountAuthRoutes } from "./modules/auth-routes.js";
import { createContentRoutes } from "./modules/content.js";
import { createThemeRoutes } from "./modules/theme.js";
import { createAiRoutes } from "./modules/ai.js";
import { createCoverImageRoutes } from "./modules/cover-image.js";
import { createModerationRoutes } from "./modules/moderation.js";
import { createMediaRoutes } from "./modules/media.js";
import { createUploadSessionRoutes } from "./modules/upload-sessions.js";
import { createViewRoutes } from "./modules/views.js";
import { createPaymentsAdminRoutes } from "./modules/payments.js";
import { createImportRoutes } from "./modules/import.js";

export interface AdminRouterOptions {
  db: Database;
  storage?: MediaStorage;
  tenantId?: string;
  urlPrefix?: string;
  /**
   * Prefix prepended to generated media storage keys. Lets a host organize
   * uploads into per-tenant folders within a shared bucket, e.g.
   * `tenants/<id>/`. Defaults to "" (no prefix).
   */
  keyPrefix?: string;
  /**
   * Largest audio file a chunked upload session accepts, in bytes. Defaults to
   * 500 MB. Whatever the cap, sessions refuse files the storage backend cannot
   * assemble (`MediaStorage.maxParts` × 16 MiB: 16 GiB on GCS).
   */
  maxUploadBytes?: number;
  /** Largest video a chunked upload session accepts, in bytes. Defaults to 2 GB. */
  maxVideoUploadBytes?: number;
  /**
   * Turns uploaded videos into ones browsers play (ADR 0008). Sites offer
   * video only when there is one. `passthroughVideoPipeline()` serves hosts
   * that cannot transcode.
   */
  videoPipeline?: VideoPipeline;
  /**
   * How long processing one video may take, in milliseconds. A video that
   * isn't ready by then has failed, and a later result is thrown away. Set it
   * above the pipeline's own timeout, retries included. Defaults to 6 hours.
   */
  videoProcessingLimitMs?: number;
  /**
   * The post formats the site behind a request offers, asked on every request
   * that depends on it. Where a format isn't offered no post can switch to it
   * and nothing can be uploaded for it; posts already in it stay editable.
   * Text is always offered, and video never is without a `videoPipeline`.
   * Defaults to every format the site can handle.
   *
   * The admin pages read their own copy, `NobodyreadsAdminContext.offeredFormats`:
   * give both the same answer.
   */
  offeredFormats?: (c: Context) => readonly PostFormat[] | Promise<readonly PostFormat[]>;
  /**
   * Email provider/config used for new-post notifications. When omitted, the
   * file-based config is used. Multi-tenant hosts pass a per-tenant config.
   */
  email?: EmailResolvable;
  /** Absolute base URL used in notification emails (e.g. per-tenant site URL). */
  siteUrl?: string;
  /** Display name used in notification email branding. */
  siteName?: string;
  /**
   * OpenAI-compatible provider config for AI theming. The host owns the key and
   * endpoint; when omitted, AI routes return 503 and the AI panel is hidden.
   */
  ai?: AiProviderConfig;
  /**
   * AI config for the import agent. Quality over latency by default: this
   * wants the best writer available (see `AI_IMPORT_MODEL`). Falls back to
   * `ai` when unset.
   */
  importAi?: AiProviderConfig;
  /**
   * Comfy Cloud config for AI cover-image generation. The host owns the key;
   * when omitted, cover-image routes return 503 and the generate UI is hidden.
   */
  comfy?: ComfyProviderConfig;
  /**
   * Fired (never awaited) when a post or page is first published — for hosts
   * that screen, index or announce content they did not write. Errors are
   * logged and swallowed; this can never fail an author's save.
   */
  onContentPublished?: (event: ContentPublishedEvent) => void | Promise<void>;
  /** Same contract as {@link onContentPublished}, for media library uploads. */
  onMediaUploaded?: (event: MediaUploadedEvent) => void | Promise<void>;
  /**
   * Fired (never awaited) after any write to this tenant's `site_settings` —
   * for hosts that cache things derived from them. Errors are logged and
   * swallowed; this can never fail an owner's save.
   */
  onSiteSettingsChanged?: (tenantId: string) => void | Promise<void>;
}

/** @deprecated Use AdminRouterOptions */
export type EditorRouterOptions = AdminRouterOptions;

function buildModuleContext(options: AdminRouterOptions): AdminModuleContext {
  const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
  const urlPrefix = options.urlPrefix ?? "";
  const adminBase = `${urlPrefix}/admin`;
  const editorBase = `${adminBase}/editor`;
  return {
    db: options.db,
    storage: options.storage,
    tenantId,
    urlPrefix,
    adminBase,
    editorBase,
    keyPrefix: options.keyPrefix,
    maxUploadBytes: options.maxUploadBytes,
    maxVideoUploadBytes: options.maxVideoUploadBytes,
    videoPipeline: options.videoPipeline,
    videoProcessingLimitMs: options.videoProcessingLimitMs,
    offeredFormats: options.offeredFormats,
    email: options.email,
    siteUrl: options.siteUrl,
    siteName: options.siteName,
    ai: options.ai,
    importAi: options.importAi,
    comfy: options.comfy,
    onContentPublished: options.onContentPublished,
    onMediaUploaded: options.onMediaUploaded,
    onSiteSettingsChanged: options.onSiteSettingsChanged,
  };
}

export function createAdminRoutes(options: AdminRouterOptions): Hono {
  const app = new Hono();
  const ctx = buildModuleContext(options);

  mountAuthRoutes(app, ctx);
  app.route("/", createMediaRoutes(ctx));
  app.route("/", createUploadSessionRoutes(ctx));
  app.route("/", createThemeRoutes(ctx));
  app.route("/", createAiRoutes(ctx));
  app.route("/", createCoverImageRoutes(ctx));
  app.route("/", createModerationRoutes(ctx));
  app.route("/", createContentRoutes(ctx));
  app.route("/", createImportRoutes(ctx));
  app.route("/", createViewRoutes(ctx));
  app.route("/", createPaymentsAdminRoutes(ctx));

  return app;
}

/** @deprecated Use createAdminRoutes */
export const createEditorRoutes = createAdminRoutes;
