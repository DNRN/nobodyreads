-- Canonical schema, run at startup via executeMultiple() in shared/db.ts.
-- This file (not the Drizzle slices) is the runtime source of truth.
--
-- Adding or altering a table is a THREE-file change:
--   1. the feature's Drizzle slice (e.g. src/content/schema.ts) — typed queries
--   2. this file — the DDL that actually creates tables on a fresh database
--   3. migrateColumns() in src/shared/db.ts — an ALTER so existing DBs catch up
-- Keep all three in sync. Drizzle Kit is configured but not used for migrations.

-- Tenants (only used in platform mode)
CREATE TABLE IF NOT EXISTS tenant (
  id           TEXT PRIMARY KEY,
  nickname     TEXT UNIQUE NOT NULL,
  email        TEXT UNIQUE NOT NULL,
  password     TEXT NOT NULL,
  display_name TEXT,
  avatar_url   TEXT,
  avatar_color TEXT,
  bio          TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Pages (blog content)
-- tenant_id defaults to '_default' for single-user (self-hosted) mode
CREATE TABLE IF NOT EXISTS page (
  page_id    TEXT NOT NULL,
  tenant_id  TEXT NOT NULL DEFAULT '_default',
  slug       TEXT NOT NULL,
  title      TEXT NOT NULL,
  content    TEXT NOT NULL DEFAULT '',
  excerpt    TEXT NOT NULL DEFAULT '',
  tags       TEXT NOT NULL DEFAULT '[]',
  date       TEXT NOT NULL,
  updated    TEXT,
  published  INTEGER NOT NULL DEFAULT 0,
  scripts    TEXT,
  seo        TEXT,
  kind       TEXT NOT NULL CHECK(kind IN ('home','page','post')),
  nav_label  TEXT,
  nav_order  INTEGER,
  comments_enabled INTEGER NOT NULL DEFAULT 1,
  in_feed          INTEGER NOT NULL DEFAULT 1,
  -- 'public' | 'members' | 'paid'. Deliberately no CHECK: SQLite cannot ALTER
  -- one in, so a migrated DB would lack it while a fresh DB had it. Validated
  -- in pageFormSchema and coerced in toPage() instead.
  access_tier      TEXT NOT NULL DEFAULT 'public',
  price_amount     INTEGER,
  -- NULL (a plain post) | 'audio' (an episode) | 'video'. No CHECK, same
  -- reason as access_tier; toPage() only treats a row as an episode when this
  -- says 'audio' AND audio_media_id is set, and as a video likewise.
  content_type     TEXT,
  audio_media_id TEXT,
  episode_number   INTEGER,
  season_number    INTEGER,
  video_media_id TEXT,
  -- When subscribers were emailed about this post (ISO); NULL = never. Written
  -- only by claimNotification so a post is emailed at most once.
  notified_at      TEXT,
  PRIMARY KEY (page_id, tenant_id),
  UNIQUE (slug, kind, tenant_id)
);

-- Old public paths of published content that moved (post <-> page, slug
-- rename). The public 404 path looks a miss up here and answers 301 to the
-- item's *current* URL, resolved from page_id at request time, so a chain of
-- moves is always one hop. Written by the editor's save (ADR 0003); removed
-- with the page and when live content claims the path again.
CREATE TABLE IF NOT EXISTS page_redirect (
  tenant_id  TEXT NOT NULL DEFAULT '_default',
  -- In-site path without any URL prefix: '/posts/hello' or '/hello'.
  from_path  TEXT NOT NULL,
  page_id    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, from_path)
);
CREATE INDEX IF NOT EXISTS idx_page_redirect_page ON page_redirect (tenant_id, page_id);

-- Reusable content views (embeddable via {{collection:slug}} tokens)
CREATE TABLE IF NOT EXISTS content_view (
  content_view_id TEXT NOT NULL,
  tenant_id       TEXT NOT NULL DEFAULT '_default',
  slug            TEXT NOT NULL,
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK(kind IN ('post_list', 'custom')),
  config          TEXT NOT NULL DEFAULT '{}',
  published       INTEGER NOT NULL DEFAULT 0,
  updated         TEXT,
  PRIMARY KEY (content_view_id, tenant_id),
  UNIQUE (slug, tenant_id)
);

-- Site template (structured JSON template definition)
CREATE TABLE IF NOT EXISTS site_template (
  tenant_id  TEXT PRIMARY KEY DEFAULT '_default',
  template   TEXT NOT NULL DEFAULT '{}',
  current_revision_id INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Site template revisions (append-only history)
CREATE TABLE IF NOT EXISTS site_template_revision (
  revision_id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL DEFAULT '_default',
  template    TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Saved theme trials (a look banked under a name, distinct from revision history)
CREATE TABLE IF NOT EXISTS site_template_trial (
  trial_id   TEXT NOT NULL,
  tenant_id  TEXT NOT NULL DEFAULT '_default',
  name       TEXT NOT NULL,
  template   TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (trial_id, tenant_id)
);

-- Key-value settings per tenant
CREATE TABLE IF NOT EXISTS site_settings (
  tenant_id TEXT NOT NULL DEFAULT '_default',
  key       TEXT NOT NULL,
  value     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, key)
);

-- Media uploads
CREATE TABLE IF NOT EXISTS media (
  media_id      TEXT NOT NULL,
  tenant_id     TEXT NOT NULL DEFAULT '_default',
  storage_key   TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  size          INTEGER NOT NULL,
  -- Whole seconds from the file's own headers; NULL for non-time media.
  duration_seconds INTEGER,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  -- Video processing (ADR 0008). No CHECKs, same reason as page.access_tier.
  -- status: 'ready' | 'processing' | 'failed'; a row still 'processing' past
  -- processing_deadline (epoch seconds) reads as failed.
  -- role: NULL = library file | 'source' = a post's uploaded video |
  -- 'playback', 'poster' = made from source_media_id, and deleted with it.
  status              TEXT NOT NULL DEFAULT 'ready',
  failure_reason      TEXT,
  width               INTEGER,
  height              INTEGER,
  source_media_id     TEXT,
  role                TEXT,
  processing_run      TEXT,
  processing_deadline INTEGER,
  PRIMARY KEY (media_id, tenant_id)
);

-- Chunked upload sessions: a file too large for one request arrives as
-- fixed-size parts stored as separate objects until `complete` assembles them.
-- Which parts arrived lives in its own table so concurrent part uploads cannot
-- overwrite each other's bookkeeping. created_at is epoch seconds (compared
-- numerically by the stale-session sweep).
CREATE TABLE IF NOT EXISTS upload_session (
  session_id    TEXT NOT NULL,
  tenant_id     TEXT NOT NULL DEFAULT '_default',
  original_name TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  size          INTEGER NOT NULL,
  chunk_bytes   INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open',
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (session_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS upload_session_part (
  session_id  TEXT NOT NULL,
  tenant_id   TEXT NOT NULL DEFAULT '_default',
  part_number INTEGER NOT NULL,
  PRIMARY KEY (session_id, tenant_id, part_number)
);

-- Members (local accounts; self-hosted mode)
CREATE TABLE IF NOT EXISTS member (
  member_id     TEXT PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name  TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Plot memberships
-- Members are identified by (issuer, subject) so identities can come from
-- local accounts, a hosting platform, or (later) federated sign-in.
CREATE TABLE IF NOT EXISTS plot_membership (
  tenant_id      TEXT NOT NULL DEFAULT '_default',
  member_issuer  TEXT NOT NULL,
  member_subject TEXT NOT NULL,
  display_name   TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, member_issuer, member_subject)
);

-- Space memberships (legacy name, kept for existing databases)
CREATE TABLE IF NOT EXISTS space_membership (
  tenant_id      TEXT NOT NULL DEFAULT '_default',
  member_issuer  TEXT NOT NULL,
  member_subject TEXT NOT NULL,
  display_name   TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, member_issuer, member_subject)
);

-- Post likes
CREATE TABLE IF NOT EXISTS post_like (
  tenant_id      TEXT NOT NULL DEFAULT '_default',
  page_id        TEXT NOT NULL,
  member_issuer  TEXT NOT NULL,
  member_subject TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, page_id, member_issuer, member_subject)
);

-- Comments (threaded discussion on posts)
-- Authored by a member identity (issuer, subject) like post_like. Soft-deleted
-- via deleted_at so a removed comment keeps its place in the thread.
CREATE TABLE IF NOT EXISTS comment (
  comment_id     TEXT NOT NULL,
  tenant_id      TEXT NOT NULL DEFAULT '_default',
  page_id        TEXT NOT NULL,
  parent_id      TEXT,
  member_issuer  TEXT NOT NULL,
  member_subject TEXT NOT NULL,
  author_name    TEXT NOT NULL,
  body           TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT,
  deleted_at     TEXT,
  pinned_at      TEXT,
  held_at        TEXT,
  PRIMARY KEY (comment_id, tenant_id)
);
CREATE INDEX IF NOT EXISTS comment_page_idx ON comment (tenant_id, page_id, created_at);
CREATE INDEX IF NOT EXISTS comment_parent_idx ON comment (parent_id);

-- Moderation queue (comments flagged by the AI pre-publish check)
CREATE TABLE IF NOT EXISTS moderation_queue (
  queue_id    TEXT NOT NULL,
  tenant_id   TEXT NOT NULL DEFAULT '_default',
  comment_id  TEXT NOT NULL,
  page_id     TEXT NOT NULL,
  verdict     TEXT NOT NULL CHECK(verdict IN ('hold','reject')),
  flag_reason TEXT NOT NULL,
  rule        TEXT,
  confidence  REAL NOT NULL,
  status      TEXT NOT NULL CHECK(status IN ('pending','dismissed','actioned')) DEFAULT 'pending',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  PRIMARY KEY (queue_id, tenant_id)
);
CREATE INDEX IF NOT EXISTS moderation_queue_status_idx ON moderation_queue (tenant_id, status, created_at);

-- Email subscribers
CREATE TABLE IF NOT EXISTS subscriber (
  subscriber_id   TEXT NOT NULL,
  tenant_id       TEXT NOT NULL DEFAULT '_default',
  email           TEXT NOT NULL,
  verified        INTEGER NOT NULL DEFAULT 0,
  verify_token    TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  verified_at     TEXT,
  unsubscribed    INTEGER NOT NULL DEFAULT 0,
  unsubscribed_at TEXT,
  PRIMARY KEY (subscriber_id, tenant_id),
  UNIQUE (email, tenant_id)
);

-- Paid tiers a plot offers. Amounts are minor units (cents), never floats.
CREATE TABLE IF NOT EXISTS paid_tier (
  tier_id        TEXT NOT NULL,
  tenant_id      TEXT NOT NULL DEFAULT '_default',
  name           TEXT NOT NULL,
  description    TEXT,
  currency       TEXT NOT NULL DEFAULT 'eur',
  amount_monthly INTEGER,
  amount_yearly  INTEGER,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tier_id, tenant_id)
);

-- What a member is allowed to read.
--
-- The composite natural primary key mirrors post_like: grants are idempotent
-- upserts and a resubscribe reuses the row.
--
-- expires_at / last_event_at / revoked_at are INTEGER epoch seconds, NOT text.
-- Mixing datetime('now') ('2026-07-29 10:00:00') with toISOString()
-- ('2026-07-29T10:00:00.000Z') in one column mis-orders silently in SQL, which
-- either locks out paying readers or grants expired ones.
CREATE TABLE IF NOT EXISTS entitlement (
  tenant_id      TEXT NOT NULL DEFAULT '_default',
  member_issuer  TEXT NOT NULL,
  member_subject TEXT NOT NULL,
  scope_kind     TEXT NOT NULL,
  scope_ref      TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  source         TEXT NOT NULL DEFAULT 'manual',
  external_ref   TEXT,
  expires_at     INTEGER,
  revoked_at     INTEGER,
  last_event_at  INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, member_issuer, member_subject, scope_kind, scope_ref)
);
CREATE INDEX IF NOT EXISTS entitlement_scope_idx
  ON entitlement (tenant_id, scope_kind, scope_ref);

-- Provider events already processed, for idempotency under webhook replay.
CREATE TABLE IF NOT EXISTS payment_event (
  event_id    TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  tenant_id   TEXT NOT NULL DEFAULT '_default',
  kind        TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Member identity → provider customer id, for the "manage subscription" link.
CREATE TABLE IF NOT EXISTS payment_customer (
  tenant_id      TEXT NOT NULL DEFAULT '_default',
  member_issuer  TEXT NOT NULL,
  member_subject TEXT NOT NULL,
  provider       TEXT NOT NULL,
  customer_ref   TEXT NOT NULL,
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, member_issuer, member_subject, provider)
);

-- Public projection of `page`, for author-written custom view queries.
--
-- Custom views run raw author SQL and render it into public pages, so they may
-- only read tables that are safe to expose wholesale. `page` is not one: it
-- carries the markdown `content`. This view is the same table with `content`
-- projected away.
--
-- Recreated on every boot so it always matches the current `page` shape.
-- ADD ANY NEW `page` COLUMN HERE TOO — the list is explicit on purpose, so a
-- future sensitive column is withheld by default rather than auto-exposed.
-- `audio_media_id` and `video_media_id` are withheld on purpose: joined to
-- `media` they yield the file behind a gated episode or video.
DROP VIEW IF EXISTS page_public;
CREATE VIEW page_public AS
SELECT page_id, tenant_id, slug, title, excerpt, tags, date, updated,
       published, seo, kind, nav_label, nav_order, comments_enabled, in_feed,
       access_tier, price_amount, content_type, episode_number, season_number
FROM page;
