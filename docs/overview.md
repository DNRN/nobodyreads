# nobodyreads — architecture overview

This document describes how **nobodyreads** is put together: what it does, how requests flow through it, and the design decisions that shape the codebase. It is meant as a durable reference for contributors and for hosts that embed the package as a library.

For setup and day-to-day usage, see the [README](../README.md). For agent/CI conventions, see [AGENTS.md](../AGENTS.md).

---

## What it is

nobodyreads is a **minimal, self-hosted plot engine** published as an npm package. It is:

- **Markdown-first** — content is stored as Markdown with YAML frontmatter in SQLite.
- **Server-rendered** — no client-side framework on the public site; Astro SSR for pages, Hono for APIs and admin mutations.
- **Self-hostable** — `npx nobodyreads` runs a complete standalone server.
- **Embeddable** — route factories and an Astro integration let other apps mount the admin UI and APIs under arbitrary URL prefixes and tenants.

The default tenant id for single-user/self-hosted mode is `_default`. A separate `_platform` tenant id exists for multi-tenant platform scenarios.

---

## High-level architecture

Two runtimes cooperate:

| Layer | Technology | Responsibility |
|-------|------------|----------------|
| **HTTP / API** | Hono (`@hono/node-server`) | Static files, media serving, JSON APIs, admin mutation endpoints, auth gate, catch-all to Astro |
| **SSR / UI** | Astro (`@astrojs/node`, middleware mode) | Public pages, admin shell pages, preview routes |

```
                    ┌─────────────────────────────────────┐
                    │         standalone.ts (CLI)         │
                    │  wires Hono + Astro + storage + db  │
                    └─────────────────┬───────────────────┘
                                      │
          ┌───────────────────────────┼───────────────────────────┐
          ▼                           ▼                           ▼
   ┌─────────────┐           ┌─────────────┐            ┌──────────────┐
   │  Hono app   │           │ MediaStorage│            │ SQLite (libSQL)│
   │  (routing)  │           │ local/GCS/S3│            │ via Drizzle    │
   └──────┬──────┘           └─────────────┘            └──────────────┘
          │
   ┌──────┴──────────────────────────────────────────────────────────┐
   │ /robots.txt, /public/*, /media/*, /api/*, /admin/* (Hono APIs) │
   │ catch-all → Astro SSR (prod) or Astro dev proxy (dev)          │
   └─────────────────────────────────────────────────────────────────┘
```

### Development vs production

- **Development:** Hono listens on port 3000 (`npm run dev`). Page requests are proxied to the Astro dev server on port 4321 (`npm run dev:astro`). WebSocket upgrades are proxied for Astro HMR. Hono also serves an SSE live-reload endpoint (`/__reload`) that watches `public/` and `src/`.
- **Production:** `npm run build` produces `dist/` (TypeScript) and `dist/astro/` (Astro SSR bundle). Hono loads `dist/astro/server/entry.mjs` and hands unmatched requests to Astro's Node middleware handler.

---

## Package surface

Published entry points (`package.json` `exports`):

| Import | Purpose |
|--------|---------|
| `nobodyreads` | Main barrel — route factories, DB, content queries, rendering, templates, types |
| `nobodyreads/schema` | Drizzle table definitions |
| `nobodyreads/storage` | Media storage backends and config |
| `nobodyreads/email` | Subscription email providers and config |
| `nobodyreads/editor` | Client-side editor utilities (for custom admin UIs) |
| `nobodyreads/editor/styles` | Shared admin CSS |
| `nobodyreads/astro` | `nobodyreadsAdmin()` Astro integration |
| `nobodyreads/astro/context` | `NobodyreadsAdminContext` helpers for injected admin pages |
| `nobodyreads/community` | Memberships, post likes, local member accounts, `ResolveMember` |
| `nobodyreads/federation` | Federated sign-in client (delegate auth to a community hub) |
| `nobodyreads/post-formats` | `POST_FORMATS` and what goes with it, for browser code |
| `nobodyreads/upload-client` | The browser's end of an upload into the library: `uploadPicture` for a picture, the rest for [large uploads](#large-uploads) |

The CLI binary `nobodyreads` points at `dist/standalone.js`.

---

## Source layout

```
src/
  index.ts              # Public exports
  standalone.ts         # CLI entry — assembles the full server
  paths.ts              # Package resource path helpers

  content/              # Plot content: DB queries, Markdown rendering, public API
  community/            # Memberships, likes, local member accounts, ResolveMember
  federation/           # Federated sign-in client (delegates auth to a hub)
  db/                   # Drizzle schema + Zod validation schemas
  admin/
    server/             # Hono admin route factories (content, views, theme, media, auth)
    client/             # Browser editor bundles (CodeMirror 6), built to public/
  subscription/         # Email subscribers + notification routes
  media/                # Storage backends (local, GCS, S3), picture cleaning, chunked uploads, video processing
  template/             # Site template: design tokens, section components, CSS/HTML generation
  shared/               # DB init, HTTP helpers, SEO, site settings, site template revisions
  astro/                # Astro integration + admin context types

astro/
  pages/                # File-system routes: public site, login, preview
  _injected/admin/      # Admin UI pages (injected via integration, not file-routed)
  layouts/              # SiteLayout (public), AdminLayout (admin shell)
  components/           # Shared Astro components
  middleware.ts         # Populates Astro.locals for admin pages (standalone mode)

public/                 # Static assets + bundled editor JS (esbuild IIFE)
scripts/                # bootstrap-site, publish, utilities
config/                 # Example configs for storage and email (actual files are git-ignored)
schema.sql              # SQLite schema applied on startup
```

---

## Request routing (standalone server)

`standalone.ts` mounts routes in this order:

1. **Dev live-reload** — `GET /__reload` (SSE)
2. **robots.txt + sitemap.xml** — generated from the site's discoverability settings
3. **Static files** — `public/` (editor CSS, public-site JS, etc.)
3a. **Astro client build** — `dist/astro/client` (hashed island/transition assets at `/_astro/*`); production only, dev serves these via the Astro proxy
4. **Media** — `GET /media/:key` via `MediaStorage.serve()`
5. **Public API** — `createBlogApiRoutes` + `createSubscriptionApiRoutes` + `createMemberAuthRoutes` + `createCommunityRoutes` at `/api`; `createFederatedAuthRoutes` is also added at `/api` when federation is configured
6. **Admin auth middleware** — redirects to `/admin/login` when `EDITOR_PASSWORD` is set and session is missing
7. **Admin API** — `createEditorRoutes` + `createSubscriptionAdminRoutes` at `/admin`
8. **Catch-all** — Astro SSR (production) or dev proxy to `ASTRO_DEV_URL`

Anything not handled by Hono falls through to Astro, which renders public pages (`/`, `/:slug`, `/posts/:slug`) and injected admin pages (`/admin/*`).

---

## Data model

SQLite via Drizzle ORM and `@libsql/client`. Schema is in `schema.sql` and mirrored in the Drizzle tables that `src/db/schema/index.ts` collects. On startup, `initDb()` applies the schema and adds what a database from an earlier version lacks, all or nothing. If that fails, the server doesn't start and says why.

With a hosted database (Turso), every request at startup keeps the first visitor of a cold start waiting, so `initDb()` needs three for a database that is up to date. A connection that gets no answer within 2.5 seconds is given up and another one opened, up to three (`src/shared/db-fetch.ts`); this holds for every query, not only at startup.

| Table | Purpose |
|-------|---------|
| `tenant` | Platform-mode user accounts (not used in default single-tenant setup) |
| `page` | All content: posts, static pages, and the home page |
| `site_template_trial` | Named theme trials — a look banked deliberately, separate from revision history |
| `content_view` | Reusable collections embedded in pages via `{{collection:slug}}` |
| `site_template` | Current site template JSON + pointer to active revision |
| `site_template_revision` | Append-only template history |
| `site_settings` | Key-value settings per tenant (site name, logo, favicon, discoverability, etc.) |
| `media` | Uploaded files (storage key, type, size, duration). A post's video also carries its processing state here, and the files made from it are rows of their own (`source_media_id`, `role`) |
| `upload_session`, `upload_session_part` | Large uploads in progress |
| `subscriber` | Email subscription list with verification tokens |

All content tables carry a `tenant_id` column (default `_default`) so the same schema supports multi-tenant hosts.

### Page kinds

- **`home`** — exactly one per tenant; served at `/`
- **`post`** — plot posts; served at `/posts/:slug`
- **`page`** — static pages; served at `/:slug`

Navigation is optional per page via `nav_label` and `nav_order` columns (set from frontmatter `nav:` block or the admin editor).

#### Moving content

A post and a page can trade places at any time (the editor's **Type** switch, or
the publish dialog for a draft); the home page cannot, and an episode or a video
must be switched to text first (pages are text-only). When a **published** item's public
path changes — kind switch or slug rename — `/editor/save` records the old path in
`page_redirect(tenant_id, from_path, page_id)` (paths without any URL prefix, e.g.
`/posts/hello`). `resolvePageView` consults it only on a miss and returns
`redirectTo` — the item's *current* URL under the context's prefix — which the
public `[slug]` routes answer with a 301. Because the target is a page id, a chain
of moves is one hop; an unpublished target is a plain 404; publishing live content
at a redirected path removes that redirect; `deletePage` removes a page's
redirects. A save that would collide on `UNIQUE(slug, kind, tenant_id)` gets a 409
naming the page that holds the address. See ADR 0003. Hosts that render their own
public routes must handle `view.redirectTo` the same way, and a host that deletes a
tenant's rows must clear `page_redirect` too.

#### Titles

`post` and `page` render their `title` as the document's `<h1>`, and `renderMarkdown`
is given that title so a leading `# ` in the body is dropped or demoted — the chrome
heading stays the only `<h1>`.

The home page is the exception: it renders **no chrome title**. The site's name is its
name, the header already carries it, and the visible heading comes from the body —
which is why `index.astro` calls `renderContent` without `pageTitle` and takes its
`<title>` from `resolveSiteName`. The `title` column is therefore vestigial on a home
row: the editor submits it hidden to satisfy `NOT NULL`, and nothing reads it (the
admin content list names the home row after the site too). An author who wants the
name *in* the page writes `{{siteName}}` in the body.

#### Site name resolution

`resolveSiteName(db, tenantId, fallback)` is the one answer to "what is this site
called": **Brand setting → `SITE_NAME` → caller's fallback**. Public pages must use it
rather than reading `process.env` and passing the result to `SiteLayout` as
`options.siteName` — that option outranks the layout's own resolution, which is what
made the Brand field editable but inert. A multi-tenant host names each site itself
(`.me` passes the plot owner's display name) and supplies its own fallback.

### Post formats

A post is made of text, audio or video. `page.content_type` says which (`NULL` is
text), and `audio_media_id` or `video_media_id` names its file. One registry,
`POST_FORMATS` in `src/content/formats.ts`, holds what the admin and the
subscriber email say about each: its names and icon, its entry in the create menu,
the file it needs and the feed that takes it
([ADR 0004](adr/0004-post-formats-are-a-registry-on-content-type.md)). Which of
them a site offers, and what a video goes through before it plays, is
[ADR 0008](adr/0008-video-is-processed-by-a-host-supplied-pipeline.md) (see
[Video processing](#video-processing)).

| | Text | Audio | Video |
|---|---|---|---|
| A post is called | post | episode | video |
| Its file | none | audio of known length | an uploaded video, once it plays |
| On the page | the text | a player above the text | a player above the text |
| `/feed.xml` | listed | listed, without the file | listed, without the file |
| `/podcast.xml` | no | public episodes | no |
| Link previews | the share image | `og:audio` too | `og:video` too; the poster is the share image |

- **A draft keeps its format before its file exists.** Publishing is what needs
  the file: `/editor/save` refuses it until then. It also refuses a live post a
  video that doesn't play yet, so the editor holds a replacement back until it is
  ready (`carriedMedia`).
- **A file that isn't there reads as text.** `resolvePageView` gives no player
  for a file that was deleted or isn't ready, and the post shows its text. A post
  whose video was deleted can still be edited or taken down, but going live again
  needs a new one.
- **A gated post loses the reference to its file** together with its body, in
  `redactPage` and in the JSON API, so neither the page nor its metadata can give
  the file away. A video's poster counts as part of it, because it is stored beside
  the video. So subscribers see it in the email only when the post is public.

---

## Content pipeline

### Authoring

Content can be created two ways:

1. **Admin UI** — browser editors at `/admin/editor` (CodeMirror 6 bundles in `public/`), saving via Hono `POST /admin/editor/save`.
2. **CLI publish** — `npm run post -- content/foo.md` parses Markdown frontmatter with `gray-matter` and upserts into the database. Publishing a file again leaves what only the admin can set, such as a post's access tier, as it is. A post made of an upload can be updated this way, but it is published, and switched to text, in the admin.

The content list shows each post's format, with the length of its audio or video, or what publishing it still waits for. Its row actions open the editor or, once published, the public page and offer **Delete**; deletion asks for confirmation, permanently removes the item and its old-address redirects, and leaves uploaded media in the library.

### Rendering

`src/content/render.ts` is the core renderer:

1. **`resolveLinks`** — replaces `[[page-id]]` and `[[page-id|label]]` wiki-style links with Markdown links, resolved against the DB at render time.
2. **`resolveViews`** — replaces `{{collection:slug}}` with HTML snippets (post lists, custom SQL views, etc.). `src/shared/embed-token.ts` is the single source of the token's syntax.
3. **`renderMarkdown`** — GFM Markdown to HTML via `marked`, with a custom image renderer for size/alignment hints in alt text.

Public Astro pages call `renderContent()` which runs the full pipeline. `SiteLayout.astro` wraps output in the generated site template (CSS + section HTML).

### Editor preview

The admin page editor renders a live preview as you type. Plain Markdown is
rendered client-side with `marked` for instant feedback. When the content
contains server-only tokens (`{{collection:slug}}` or `[[id]]` links), the editor
debounces a request to `POST /admin/editor/preview` (`src/admin/server/modules/content.ts`),
which runs the unsaved Markdown through `renderContent()` with `includeDrafts`
so views — including unpublished ones — and internal links render exactly as
they will on the public page. The endpoint falls back to the client render if
unreachable. This is distinct from the `/preview/*` Astro routes used by the
site-template editor iframe, which render *saved* content from the DB.

### Collections (`content_view`)

A custom collection is two halves: a SQL query (`custom-view-sql.ts`) and a **template** (`src/content/collection-template.ts`). SQLite itself decides which tables a query reads: it looks them up in an empty database that knows only the readable ones. Functions have to be on a list, and when the query runs, each of those tables holds one tenant's rows and its listed columns, with a NULL for the `storage_key` of an uploaded video (see [Large uploads](#large-uploads)). The template is literal HTML plus `{{field}}`, `{{#each rows}}`, `{{#if field}}` and a fixed helper set (`url`, `postUrl`, `date`); values are HTML-escaped and there is no raw-output form. It replaced a JavaScript function body run through `new Function(...)` on the server, which had `process.env` in scope and so had to be disabled behind `CUSTOM_VIEW_JS_TEMPLATES`. Nothing executes now, so that flag is gone and custom collections work on every deployment, multi-tenant included. Templates are parse-checked at save time as well as at render.

With an AI provider configured, **Build it** drafts a collection from the description via `POST {admin}/ai/collection`. It is the third capability on the shared `StructuredCaller` (after theming and moderation): `ai-collection.ts` holds the schema and the prompt — which names every readable table and column and the template grammar — and `generate-collection.ts` puts whatever comes back through `validateCustomQuery` and `validateCollectionTemplate` before any caller sees it, retrying once with the rejection fed back. Nothing is stored; the draft lands in the editor as unsaved work and is saved through the ordinary collection route.

The Collections list shows each collection as a card with its real output rendered in an iframe using the site's own stylesheet, a plain-language rule (`describe-collection.ts`), a copy-ready embed token, and duplicate/edit actions; drafts read as provisional and say "publish to embed". Create/edit is describe-first: a description box, four presets from `collection-presets.ts` (each a real query and template, tested against the same validators a save runs), a live preview via `POST {admin}/collections/preview`, and the SQL and template behind an **Advanced** panel. The preview route enforces exactly what saving enforces, so it can never render something the saved collection could not.

Collections are defined in the admin UI at `/admin/collections` or seeded by `npm run site:bootstrap` (default: `latest-posts`). Kinds include `post_list` (filterable post listing) and `custom` (parameterized SQL). Collections are referenced in page Markdown as `{{collection:slug}}`.

---

## Site template system

The visual design of the public site is data-driven, not hand-coded per deployment.

- **Definition** — JSON `SiteTemplateDefinition` stored in `site_template` with revision history in `site_template_revision`.
- **Tokens** — light/dark design tokens (colors, typography, spacing) compiled to CSS variables.
- **Components** — registered in `src/template/registry.ts` (header, nav, footer, post body, hero, etc.). Each component exposes variants and optional per-instance token overrides.
- **Sections** — ordered, enable/disable-able layout sections that compose components into HTML.
- **Generation** — `generateCss()` and `generateHtml()` in `src/template/generate.ts` produce the stylesheet and structural HTML injected by `SiteLayout.astro`.
- **Editing** — `/admin/layout` is the Design screen: visual tabs over the template, with the raw HTML/CSS/JS/tokens/JSON panes behind *Edit template code* (site-editor bundle).

`DEFAULT_TEMPLATE` in `src/template/defaults.ts` is used when no template exists yet; `site:bootstrap` seeds the first revision.

#### Template tokens

`SiteLayout.astro` substitutes in two passes, and which pass a token belongs to decides
where an author may write it:

1. **Before `{{content}}` is injected** — structural tokens that place chrome:
   `{{nav}}`, `{{hero}}`, `{{subscribe}}`, `{{navToggle}}`, `{{siteBranding}}`,
   `{{communityBlock}}`, `{{authLinksBlock}}`, `{{homeHref}}`, `{{brandHref}}`. These
   mean nothing inside a paragraph, so they are spent before content arrives.
2. **After** — `{{siteName}}`, `{{siteTagline}}`, `{{siteLogo}}`, `{{year}}` and every
   `customTokens` key. Because this pass runs over the assembled page, these work in
   **page bodies as well as the theme** — writing `{{siteName}}` in a post is the
   supported way to put the site's name in content. Values are escaped, so a token can
   never introduce markup.

---

## Admin architecture

The admin UI is split across **two layers** by design:

### Astro pages (read-mostly shell)

Live in `astro/_injected/admin/`. They are **not** file-system-routed in consuming apps; the `nobodyreadsAdmin()` integration injects routes at a configurable pattern (default `/admin`).

Hosts can supply `vocabulary.siteNoun` through `NobodyreadsAdminContext`; the admin shell, dashboard, content editor, Design, Settings, Payments and Moderation use that lowercase noun in their localized copy, defaulting to `"site"`. Optional `membersLabel` and `supportersLabel` localize the access-tier labels without changing the data model. This is copy localization, not a rename of the engine's code or data model. Hosts pass the same noun to `defaultHomePage` when seeding. Post-format destination hints live in `src/content/formats.ts` so the create menu, editor and publish dialog cannot drift. A host can also provide `siteUrl` for a name/address admin header with Open and Copy link actions, plus `dashboardIntro` for a definition shown until the first post is published. Until then, the dashboard also offers one start card per post format the site offers (its `startLabel` and `createHint`, linked to the create menu's path). A host's `upcomingFormats` follow as "soon" notes until the site offers that format ([ADR 0007](adr/0007-first-run-cards-come-from-the-format-registry.md), amended by [ADR 0008](adr/0008-video-is-processed-by-a-host-supplied-pipeline.md)). On the public site, `SiteContext.communityVocabulary` sets the join button's labels and hover hints and the paywall's labels (`joinLabel`, `joinedLabel`, `joinSiteLabel`, `ownerHint`, `joinedHint`, `membersLabel`, `supportersLabel`), and `SiteContext.ownerActions` replaces the join button with owner links for the site owner. Public copy such as the paywall, and the join button's call to action and hover hints where the host sets none, names the site by `SiteContext.spaceNoun` (`"blog"` standalone). See [ADR 0006](adr/0006-hosts-choose-admin-vocabulary-through-context.md).

Site identity is split by where a thing is seen. Name, tagline and logo — visible *on* the site — are Design → Brand. Favicon and the default social image — visible *elsewhere* — are Settings → Sharing & SEO, each with a preview of where it actually turns up (browser-tab chrome, social share card), since neither appears on the site itself. Custom token *values* are in Settings too; their keys are still defined in Design's template code. `{admin}/editor/site` redirects to Design; its `/save` route is unchanged and both screens post to it.

Design (`/admin/layout`) is one shell reused by every tab: controls on the left, a single live preview on the right. Visual edits and hand-written template code render into the same preview. `Edit template code` swaps the visual tabs for the raw HTML/CSS/JS/tokens/JSON panes, which also hold revision history and theme import/export. `createSiteEditor` (`src/admin/client/site-editor.ts`) still owns serialisation, saving and the preview; tabs whose state lives in Svelte contribute through its `templatePatch` hook, and Brand saves its site settings through `beforeSave` so one Save button means one save.

Components is a gallery: a list rail, the selected component's controls, and its specimen rendered in the preview pane with the site's own generated CSS. Sample markup lives on the component definition (`specimen`, beside its CSS) so it cannot drift from the classes it demonstrates; components without one — `base`, `responsive`, `platform` — are global rules with nothing to frame and sit behind a disclosure.

AI is Design's second tab. A generation returns a proposal held client-side and previewed via `previewTemplate` — the editor's own state is untouched until *Apply to Design*, which loads it into the visual controls as unsaved work through the same path saved trials use. `{admin}/ai` redirects to Design.

Fonts come from one catalogue (`src/template/fonts.ts`): each entry pairs a CSS stack with the Google Fonts spec that loads it (or `null` for a stack the browser already has), a role, and a line of character used in the AI prompt — the model chooses from raw stacks, which say nothing about how a face looks, so without it it picks a system stack for every mood. `SiteLayout` builds its font request from the theme's own `font`/`brandFont`/`fontMono` via `fontLinkHref`, so a site asks only for the families it uses and a system-stack theme asks for nothing. The type pairings are built from the catalogue and the AI theme diff is a role-scoped enum over it, so neither guided path can name a family that would silently fall back. A hand-written stack matches no entry, gets no request, and is the author's responsibility.

Theme's named choices — type pairings, density steps, corner steps and which colours lead — are data in `src/template/presets.ts`, shared by the visual controls and (later) the AI proposal so both mean the same thing by "Spacious". Type pairings are limited to faces `SiteLayout.astro` actually loads plus system stacks; offering anything else renders as a silent fallback. Saved trials load into the editor as unsaved work via `loadTemplate`, so banking a look never saves or publishes it.

The navigation is grouped into three areas — **Create** (Home, Content, Media), **Customize** (Design, Collections) and **Manage** (Community, Moderation, Payments, Settings). AI theming is not a nav item: it only ever produced a theme that landed in Design, so Design owns it and carries an "AI" badge on its nav row. See [`designs/admin-editor.md`](designs/admin-editor.md) for the redesign this follows.

The admin editors are interactive **Svelte islands** in `astro/components/admin/` (hydrated with `client:load`), bundled by Astro/Vite:

- `PageEditor.svelte` — a **Milkdown WYSIWYG** editor (Crepe: slash menu, selection toolbar, placeholder). Markdown remains the source of truth — Crepe serializes to Markdown on every change into the form field — with a **Source toggle** to a raw textarea. Saving is AJAX (debounced **draft autosave**, **Ctrl/Cmd+S**, and the Save button) with toast feedback; `POST /editor/save` returns JSON when the request `Accept`s it and otherwise redirects (the no-JS form-post path). Crepe's **ImageBlock feature is disabled** (it rewrites image alt text, which would clobber our `![alt|400px|right]` size/align hints); images are plain commonmark nodes with a drag/paste uploader via `@milkdown/kit/plugin/upload`. The slash menu's **Links** group (`Post link` / `Page link`) opens `LinkPicker.svelte` — a Posts/Pages tabbed, searchable list from `GET /editor/link-targets` (drafts flagged) — and inserts a `[[id|title]]` wiki link, so the URL survives target renames.
- `CollectionEditor.svelte` — the describe-first create/edit screen: presets, live preview, and CodeMirror SQL/HTML panes behind *Advanced*. (The template pane is HTML, not JavaScript — see Collections above.)
- `SiteEditor.svelte` — the Design shell. It owns the tab markup and bootstraps the heavier `createSiteEditor` orchestration via element refs. Tabs whose state lives in Svelte contribute their slice of the template through `templatePatch(base)`; Brand saves its site settings through `beforeSave`, so one Save button still means one save. Revision history and theme import/export live inside its code panel.
- `SharingSettings.svelte` — the favicon and social-image fields in Settings, with the tab-chrome and share-card previews. Saves on change (these are not versioned).

Images use a **NodeView** in the same directory (`image-block.ts`): a hover bar for alignment, width, replace, alt text and delete, plus a soft nudge when alt text is missing. Crepe's own `ImageBlock` feature stays disabled because it stores its aspect ratio in the alt slot, which is where our `![alt|400px|right]` hints live; `parseImageAlt`/`formatImageAlt` in `src/shared/image-markdown.ts` are the single reader and writer of that grammar, shared with the server renderer.

The custom Markdown constructs (`[[wiki]]`, `{{collection:slug}}`) are Milkdown **atom-node** plugins in `src/admin/client/milkdown/` (exported as `nobodyreads/editor/milkdown`): a shared `$remark` transform/serializer plus a `$node` schema and input rule each. Modelling them as dedicated nodes (never plain text) is what keeps the Markdown serializer from escaping them — round-trip fidelity verified end-to-end (`prototype/`). The other editor helpers in `src/admin/client/` are exported as `nobodyreads/editor`.

Svelte powers admin islands only; the public site ships no islands and stays zero-framework. There is no longer a separate `build:editors` step. ProseMirror is deduped via `astro.config.mjs` `vite.resolve.dedupe` (Milkdown breaks with multiple ProseMirror instances).

Pages read runtime context from `Astro.locals.nobodyreadsAdmin`:

```ts
interface NobodyreadsAdminContext {
  tenantId: string;
  adminBase: string;    // e.g. "/admin"
  editorBase: string;   // e.g. "/admin/editor"
  siteBase: string;     // root-relative public prefix for in-site links
  siteUrl?: string;     // absolute public origin for the branded header
  dashboardIntro?: string; // shown until the first published post
  offeredFormats?: PostFormat[]; // what an author can choose; defaults to text and audio (ADR 0008)
  upcomingFormats?: { id: string; label: string; hint: string }[]; // "soon" notes, each until the site offers that format (ADR 0007)
  loginHref: string;
  aiEnabled?: boolean;       // hides AI surfaces when no provider is configured
  paymentsEnabled?: boolean; // hides the Payments panel until money can be taken
  operatorNotes?: boolean;   // false: no server-setup diagnostics (hosted authors)
  vocabulary?: {
    siteNoun: string;       // creator-facing noun; defaults to "site"
    membersLabel?: string;  // free access-tier label; defaults to "Members"
    supportersLabel?: string; // paid access-tier label; defaults to "Supporters"
  };
}
```

`aiEnabled` and `paymentsEnabled` are presentation only — they hide a surface, never gate it. The routes behind them do their own checking.

The host Astro app must populate this via middleware before any admin page renders. In standalone mode, `astro/middleware.ts` does this for paths under `/admin`.

### Hono routes (mutations / APIs)

`createAdminRoutes()` (alias `createEditorRoutes`) mounts modular sub-routers:

| Module | Routes (under `/admin`) | Purpose |
|--------|-------------------------|---------|
| `auth-routes` | login/logout | Password session when `EDITOR_PASSWORD` is set |
| `content` | `/editor/save`, `/editor/delete/:id`, `/editor/notify/:id` | Page CRUD; emails subscribers once per post when the publish dialog asks (`notify=on`), or later via "Email subscribers now" |
| `views` | `/collections/save`, `/collections/delete` | Collection CRUD |
| `theme` | `/layout/*`, `/settings/*` | Template revisions, site settings |
| `media` | `/media/list`, `/media/upload`, `/media/generate`, `/media/:id/status`, `/media/delete/:id` | The library. `/media/upload` takes images and documents in one request, cleans the images (see [Pictures](#pictures)) and refuses audio and video |
| `upload-sessions` | `/media/upload-session/*` | Audio and video, in parts (see [Large uploads](#large-uploads)) |

Admin route factories accept `{ db, storage, tenantId, urlPrefix }` so hosts can mount them anywhere.

### Design invariant: no host-specific auth in admin pages

Injected Astro admin pages **must not** call `guardAuth` or reach into platform session stores. Authentication is the host's responsibility; by the time a request reaches an injected page, middleware has already approved it and set `Astro.locals.nobodyreadsAdmin`. The standalone server applies a simpler password gate in Hono for `/admin/*` when `EDITOR_PASSWORD` is set.

---

## Media storage

Configured via `config/storage.config.json` (or `STORAGE_CONFIG` env var), not environment variables.

| Backend | Class | Notes |
|---------|-------|-------|
| `local` (default) | `LocalMediaStorage` | Files in `media/`; served by Hono at `/media/:key` |
| `gcs` | `GcsMediaStorage` | Google Cloud Storage; `keyFile` is optional on GCP |
| `s3` | `S3MediaStorage` | S3-compatible (R2, MinIO, etc.) via optional `endpoint` |

Upload metadata is recorded in the `media` table. Site settings (logo, favicon, OG image) can reference media keys, resolved to public URLs at render time via `resolveMediaValue()`.

`deleteMedia()` takes a file out of the library only once storage has let go of it
and of what was made from it. Until then the file stays there, with an error, for its
owner to try again. So a backend's `delete` has to fail when the file may still be
there, and only then: one that was never there counts as deleted. Parts of an upload
that won't go wait for the next sweep.

Clean-up nobody can act on logs what is left and carries on (`deleteLeftovers()`):
parts once they are joined, what a failed join left, and the files of a video's run
that was replaced, reported too late, or reported while its video was being deleted.

A host with a backend of its own implements `MediaStorage`. Besides whole-buffer
`put`, it has to stream a file from disk (`putFile`), join uploaded parts
(`assemble`) and read a byte range (`openRead(key, { start, end })`, both ends
included). All three writes take a `cacheControl`. A key is never rewritten once
something points at it, so a host may mark its files immutable.

### Pictures

Readers get a picture's file itself, and a phone writes into it where it was taken.
So before a picture is stored, `cleanPicture` (`src/media/upload/picture.ts`) takes
out what cameras and apps wrote: the place, the time, the camera, the author's name
and copyright, the small copy from before it was cropped, the clip of a moving photo.
What it takes to show the picture stays: the pixels, untouched, the colour profile,
which way up it goes and how large it asks to be. The uploaded file isn't kept.

| File | Becomes |
|---|---|
| JPEG, PNG, WebP | The file without any of that. An HDR JPEG becomes an ordinary one, and a file that stops short is kept as far as it goes |
| HEIC, AVIF | The same file with the notes blanked, because its parts find each other by their place in it. Its own thumbnail stays, and so do the times in the tracks of an animated one. Refused when it can't be read to the end |
| TIFF, camera RAW, JPEG XL, JPEG 2000 | Refused, with a reason for the author |
| GIF, SVG, PDF and the rest | Stored as uploaded |

The library's upload and the HTML import both do this. The import leaves out a
picture that is refused and lists it with the others it couldn't use.

Not cleaned are audio, video on a site that plays it as uploaded, and pictures
uploaded before this existed. To clean one of those, upload it again, use the new one
and delete the old one. A generated picture keeps what its generator wrote, which can
include the prompt.

### Large uploads

Hosting platforms cap request bodies, so audio and video travel in 16 MiB parts
([ADR 0001](adr/0001-chunked-uploads-through-the-app.md)):

| Request, under `/admin/media` | Does |
|---|---|
| `GET /upload-session` | What may be uploaded: `{ maxBytes: { audio, video } }`, without the formats the site doesn't offer |
| `POST /upload-session` with `{ filename, mimeType, size }` | Checks that the site offers the format and that the file isn't too large. Answers `{ sessionId, chunkBytes, partCount }` |
| `PUT /upload-session/:id/parts/:n` | Stores one part, numbered from 0. Sending it again replaces it |
| `GET /upload-session/:id` | The same answer plus `receivedParts`, to resume after a reload |
| `POST /upload-session/:id/complete` | Checks the file, joins the parts and adds it to the library |
| `DELETE /upload-session/:id` | Aborts |

`complete` reads the file's own headers before the file exists at any public
key: audio through `music-metadata`, video through small readers of our own
(`src/media/upload/`) that fetch a few short ranges, however large the file. A
file that isn't what it claims to be gets a 422 with a reason for the author, and
is discarded. A storage failure gets a 502 and keeps the parts, so `complete` can
be called again. Sessions are swept after 24 hours. The caps are `maxUploadBytes`
(audio, 500 MB) and `maxVideoUploadBytes` (2 GB).

`src/media/upload/client.ts` (`nobodyreads/upload-client`) is the browser's end,
used by the editor for audio and video. It keeps a session's id in `localStorage`
under the file's name, size and modification time. After a dropped connection or a
closed tab the author chooses the same file again, and only the missing parts are
sent.

The stored file's name is random and not its media id, which appears in the URL of
whatever a video is processed into. A phone writes the place of recording into a
video, so nobody should be able to work out where the original is. Unless it is
what readers play, nobody is told either, its author included. For a video:

- `Media.url`, as in the answer to `GET /admin/media/list`, is the address of what
  readers play, and null until it is ready.
- `complete` and `GET /admin/media/:id/status` say how processing stands. The only
  address they give is the poster's, once there is one.
- `storage_key` is always NULL in a collection. The files made from the video have
  theirs.

A host finds the original in the `media` table, and in the events it is handed.

### Video processing

Phones record video that many browsers can't play, and making it playable takes
minutes and a transcoder the engine doesn't ship. So the **host** supplies a
`videoPipeline` to `createAdminRoutes`
([ADR 0008](adr/0008-video-is-processed-by-a-host-supplied-pipeline.md)), and the
engine keeps the state:

1. At `complete`, `accept(probe)` may refuse the video, with a reason the author
   reads. The probe holds the container, codecs, dimensions as displayed, and
   duration.
2. The video's `media` row is written with `role = 'source'` and
   `status = 'processing'`, a random run id and a deadline. Then `start(event)`
   runs; if it throws, the video has failed.
3. The pipeline works wherever it likes. It stores its files at
   `videoDerivedKeys(keyPrefix, mediaId, run)` and calls
   `completeVideoProcessing()`, or `failVideoProcessing()` with a reason. Both
   can be repeated safely.
4. `complete` has meanwhile answered with where processing stands; a passthrough
   video is `ready` by then. From there on `GET /admin/media/:id/status` tells,
   poster included.

```mermaid
stateDiagram-v2
    [*] --> processing: complete, once accept() agrees
    processing --> ready: completeVideoProcessing(), same run, in time
    processing --> failed: failVideoProcessing(), start() throws, or the deadline passes
    ready --> [*]: deleteMedia()
    failed --> [*]: deleteMedia()
    processing --> [*]: deleteMedia()
```

A run can die without reporting, so a video still `processing` past its deadline
(`videoProcessingLimitMs`, 6 hours) reads as failed. `mediaStatus(row)` decides
that on read, and `listMedia()` and the status route report it that way; a host
querying `media` itself must use it too, never the `status` column alone. A
result that arrives after that, or for a deleted video or an earlier run, is
thrown away, and its files are deleted.

Derived files never appear in the library, and `deleteMedia()` removes them with
their video, even when a crashed run left no rows for them.

`passthroughVideoPipeline({ db, storage })` serves hosts that cannot transcode,
the standalone server among them: H.264 with AAC in MP4, MOV or M4V, and VP8 or
VP9 with Opus or Vorbis in WebM, play as uploaded; anything else is refused with
a way to fix it. **As uploaded means with everything in the file**, including the
place of recording a phone writes into it. A host that doesn't want readers to
have that needs a pipeline that makes new files.

**Which formats a site offers** is the host's choice, per request.
`offeredFormats` goes to the admin routes, which enforce it, and to the admin
context, which shows it; give both the same answer. Where a format isn't offered
no post can switch to it and nothing can be uploaded for it, but posts already in
it stay editable. Video is never offered without a pipeline.

---

## Email subscriptions

Off by default. Enabled via `config/email.config.json` with a pluggable provider model:

- Built-in: **Mailjet**
- Extensible: `registerEmailProvider(name, factory)` before routes start

Public routes (`/api/subscribe`, verify, unsubscribe) live in `src/subscription/`.
Subscription uses **double opt-in**: `POST /api/subscribe` stores an unverified
row with a one-time token and emails a confirmation link; only after
`GET /api/subscribe/verify` confirms it does the address count as a subscriber.
Each `(email, tenant)` is unique — re-submitting a verified address replies
"already subscribed", while an unconfirmed address gets its link re-sent and is
told to validate. Subscriber emails are notification recipients only; the admin
**Settings** page shows aggregate counts (`countSubscribers`) and never lists
addresses.

Subscriber email is the author's choice, made in the editor's publish dialog,
and goes out **at most once per post** (ADR 0002): `notifySubscribersOnce()`
claims the post's `page.notified_at` with a conditional UPDATE before sending
to verified + active subscribers, so unpublishing and republishing, a second
click, or a concurrent request cannot re-send. Nothing is claimed when email is
off or nobody has subscribed — the post stays emailable later from its
settings. A save without `notify=on` publishes quietly. The `npm run post` CLI
(`scripts/publish.ts`) has no dialog: publishing a post from it emails, through
the same once-only claim.

Hosts that hand the admin a per-request email config (rather than
`config/email.config.json`) set `emailEnabled` on the admin context so the
publish dialog and Community page report email correctly.

`operatorNotes` (default `true`) says whether the person in the admin also runs
the server. A self-host leaves it on and sees setup diagnostics (where email is
configured, a missing key-encryption secret). A host whose authors never touch
the server sets it to `false`: the admin then speaks to authors, hiding forms
that cannot work on that host instead of explaining its configuration.

---

## Community and federation

Community features (space memberships, post likes) identify a reader by a
`MemberIdentity { issuer, subject, displayName }` rather than a single account
table. `spaceMembership` and `postLike` are keyed by `(tenantId, issuer,
subject)`, so identities can come from different sources without schema
changes. A host plugs in a `ResolveMember` that maps a request to the current
member; `createCommunityRoutes` calls it for `join`/`leave`/`like`.

Two built-in issuers:

- **`local`** (`src/community/`) — accounts stored in this instance's `member`
  table, with `member_session` cookies. Routes: `createMemberAuthRoutes`.
- **federated** (`src/federation/`) — the reader signs in through an external
  **community hub** (identity provider). The space is a relying party in an
  OAuth2 authorization-code flow; the hub origin becomes the member `issuer`.

`combineResolvers(...)` layers resolvers so the first match wins, letting a
space accept both local and federated members at once.

### Self-hosting modes and the hub/client split

This package implements the **relying-party (client) side** of federation only.
The hub (OAuth2 authorization server) is the host platform's responsibility.
When this instance is configured with `FEDERATION_ISSUER_URL`, it becomes an
**auxiliary plot** that accepts logins from that hub:

- **Mode 1 — Standalone**: no `FEDERATION_*` vars set. Fully independent.
- **Mode 2 — Auxiliary plot**: `FEDERATION_ISSUER_URL` set. Hub users can
  sign in and participate in the community.
- **Mode 3 — Auxiliary + discovery**: same as Mode 2, plus the instance
  exposes `/.well-known/nobodyreads/catalog` and opts into the hub's Explore
  index (planned).

For nobodyreads.me plots that self-host after exporting their content, the hub
is `https://nobodyreads.me`. The architecture is hub-agnostic — any OAuth2
authorization server at the configured URL will work.

### Federated sign-in flow

Configured via `FEDERATION_*` env vars (see Configuration). When set,
`createFederatedAuthRoutes()` mounts:

- `GET /api/federation/login` — generate CSRF state, remember `next`, redirect
  to the hub's authorize endpoint with this space's `client_id` and callback
  `redirect_uri`.
- `GET /api/federation/callback` — verify state, exchange the `code` for the
  user's identity server-to-server (client credentials), set a signed
  `federated_member_session` cookie, redirect back.
- `POST /api/federation/logout` — clear the federated session.

The package is tenant-agnostic and knows nothing about a specific hub: the hub
URL and client credentials come from configuration only. The callback
`redirect_uri` must exactly match what was registered on the hub. The hub side
of this protocol (space registration, authorize/consent, token issuance) is the
responsibility of the host acting as identity provider, not this package.

---

## SEO

`src/shared/seo.ts` builds meta tags and JSON-LD structured data from page frontmatter (`seo:` block) and site identity settings. `SiteLayout.astro` injects these into the document head. Pages can set `noIndex`, custom OG images, FAQ structured data, and `noAiTraining` (sets `X-Robots-Tag` response header).

The share image is the page's own, else a video's poster, else the first image in the body, else the site's default. An episode or a video this reader may play adds `og:audio` or `og:video`, so a link preview can play it too.

Each JSON-LD block is serialised through `scriptJson`, which escapes `<`, `>` and `&` as `\u00XX`, so a title or FAQ entry containing `</script>` cannot end its element early. Any new inline `<script>` that carries data must go through it too.

---

## Configuration

| Source | What it controls |
|--------|------------------|
| `.env` | Database URL, port, site name/URL, editor password |
| `config/storage.config.json` | Media backend |
| `config/email.config.json` | Subscription email provider |
| Database (`site_settings`, `site_template`) | Runtime site identity and layout |
| `TENANT_ID` / `URL_PREFIX` env | Multi-tenant routing (library hosts) |
| `FEDERATION_*` env | Federated sign-in: hub URL (`FEDERATION_ISSUER_URL`), `FEDERATION_CLIENT_ID`/`FEDERATION_CLIENT_SECRET`, optional `FEDERATION_ISSUER_NAME`, `FEDERATION_SESSION_SECRET` |

---

## Embedding as a library

nobodyreads ships as two deployment modes:

- **Standalone** (`npx nobodyreads` / `standalone.ts`) — a self-contained server. Everything is wired internally; you only supply environment variables and config files.
- **Library / embedded** — your own Hono server imports route factories and mounts them at the paths you choose. You own auth, tenant resolution, and the outer server. This is how `nobodyreads.me` works.

Choose embedded when you need custom auth (e.g. JWT platform sessions), multi-tenancy, or want to mount the engine under an arbitrary URL prefix alongside your own routes.

### 1. Database and storage

```ts
import { initDb, getPublicDir } from "nobodyreads";
import { createMediaStorage, type LocalMediaStorage } from "nobodyreads/storage";

const db = await initDb(); // reads DATABASE_URL env var; applies schema
const storage = createMediaStorage(); // reads config/storage.config.json
if ("init" in storage) {
  await (storage as LocalMediaStorage).init(); // creates local media dir if needed
}
```

`getPublicDir()` returns the path to the package's `public/` directory (editor CSS, client JS bundles). The host is responsible for serving those static files — either by copying them or serving them directly.

### 2. Hono route factories

Mount the route factories on your Hono app, passing `tenantId` and `urlPrefix` so routes generate correct links:

```ts
import {
  createBlogApiRoutes,
  createAdminRoutes,
  createSubscriptionApiRoutes,
  createMemberAuthRoutes,
  createCommunityRoutes,
} from "nobodyreads";

// Public content + subscription API
app.route(`/${nickname}/api`, createBlogApiRoutes({ db, tenantId }));
app.route(`/${nickname}/api`, createSubscriptionApiRoutes({ db, tenantId }));

// Community (memberships, likes)
app.route(`/${nickname}/api`, createMemberAuthRoutes({ db, tenantId }));
app.route(`/${nickname}/api`, createCommunityRoutes({ db, tenantId, resolveMember }));

// Admin mutations (guarded by your own auth middleware before this)
app.route(
  `/${nickname}/admin`,
  createAdminRoutes({ db, storage, tenantId, urlPrefix: `/${nickname}` }),
);
```

`urlPrefix` is prepended to every link the route factories generate (e.g. `/admin/editor/save` becomes `/alice/admin/editor/save`). Omit it and links break in multi-tenant setups.

To take video, also pass a `videoPipeline`. Set `offeredFormats` here if not every site may have it, and on the admin context in every case, since the pages can't see the pipeline and default to text and audio (see [Video processing](#video-processing)).

AI features take an `AiProviderConfig` from the host (`ai`, and `importAi` for the import agent). `extraBody` adds fields to every `openai-compatible` request, for what a gateway adds to the protocol, such as OpenRouter's `{ provider: { zdr: true } }`. `reviewContent` can judge an image only through `openai-compatible` or `anthropic`; the other providers report it as unreviewed.

#### Discoverability: robots.txt and sitemap.xml

`createRobotsRoutes` and `createSitemapRoutes` serve `/robots.txt` and
`/sitemap.xml` for one site, generated from settings the owner controls in
Admin → Settings → Discoverability:

| Setting | Key | Default |
|---|---|---|
| Allow search indexing | `search_indexing` | allowed |
| Allow AI training crawlers | `ai_training` | allowed |
| Custom robots.txt | `robots_txt` | generate one |

Both toggles store a row only when switched **off**, so existing sites stay
indexable with no migration. A custom robots.txt replaces the generated file
entirely rather than merging into it. Turning indexing off also makes
`/sitemap.xml` 404 — publishing a machine-readable index of a site you have
asked crawlers to ignore defeats the point.

Mount both at the site root, and pass `siteUrl` for the same reason the feed
needs it:

```ts
app.route("/", createRobotsRoutes({ db, tenantId, siteUrl }));
app.route("/", createSitemapRoutes({ db, tenantId, siteUrl }));
```

**robots.txt must be served by the host it governs.** Redirecting it to a
shared location is ignored by most crawlers, so a multi-host deployment mounts
these per host rather than answering centrally.

#### Absolute URLs: `siteUrl`

`urlPrefix` covers relative links. Canonical tags, `og:url`, JSON-LD and RSS
entries are **absolute**, and they resolve their origin through `siteUrl`:

| Passed to | Field |
|---|---|
| `buildMetaTags`, `buildStructuredData` (via `LayoutOptions`) | `siteUrl` |
| `createFeedRoutes` | `siteUrl` |
| `createAdminRoutes`, `createSubscriptionApiRoutes`, `createInterfaceApiRoutes` | `siteUrl` |

Omit it and the package falls back to `SITE_URL`, which is what a single-tenant
install wants. A host serving **several sites from one process** must pass it
per request — the environment names one origin, so leaving it unset would give
every site the same canonical and point every feed subscriber at one of them.
This matters most for hosts that give each site its own hostname:

```ts
app.route("/", createFeedRoutes({ db, tenantId, siteUrl: `https://${nickname}.example.com` }));
```

### 3. Authentication

Standalone uses a simple `EDITOR_PASSWORD` session cookie. In embedded mode, **the host owns authentication entirely** — the package does not call any auth helper on your behalf. Apply your own middleware before the admin routes:

```ts
app.use(`/${nickname}/admin/*`, async (c, next) => {
  const session = getSessionFromRequest(c.req.raw);
  if (!session || session.id !== tenantId) {
    return c.redirect("/login");
  }
  return next();
});
```

### 4. Static files

Serve the package's bundled editor assets from the path returned by `getPublicDir()`, and the Astro client build output (`dist/astro/client`) so hashed island/transition assets resolve at `/_astro/*`:

```ts
import { getPublicDir } from "nobodyreads";
const PUBLIC_DIR = getPublicDir();

app.use("*", async (c, next) => {
  // serve PUBLIC_DIR files, fall through on miss
});
app.use("*", async (c, next) => {
  // serve ASTRO_CLIENT_DIR files, fall through on miss
});
```

### 5. Astro integration and middleware

Add the integration to your Astro config. Set `pattern` to match how your host routes admin URLs:

```ts
import { nobodyreadsAdmin } from "nobodyreads/astro";

export default defineConfig({
  integrations: [nobodyreadsAdmin({ pattern: "/[nickname]/admin" })],
});
```

The integration injects admin pages from the package into your Astro app. Those pages read `Astro.locals.nobodyreadsAdmin` — **the host's Astro middleware must populate this** before any admin page renders:

```ts
// astro/middleware.ts
import { defineMiddleware } from "astro:middleware";
import { ADMIN_CONTEXT_LOCALS_KEY, makeAdminContext } from "nobodyreads/astro/context";

export const onRequest = defineMiddleware(async (context, next) => {
  const match = context.url.pathname.match(/^\/([^/]+)\/admin(?:\/|$)/);
  if (!match) return next();

  const nickname = decodeURIComponent(match[1]);
  const tenant = await getTenantByNickname(db, nickname);
  if (!tenant) return next();

  const session = getSessionFromRequest(context.request);
  if (!session || session.id !== tenant.id) {
    return context.redirect("/login");
  }

  (context.locals as Record<string, unknown>)[ADMIN_CONTEXT_LOCALS_KEY] =
    makeAdminContext({
      tenantId: tenant.id,
      adminBase: `/${nickname}/admin`,
      siteBase: `/${nickname}`,
      loginHref: "/login",
    });

  return next();
});
```

Admin pages **must not** perform auth themselves — by convention they trust that middleware has already approved the request and set the context.

**Host pages inside the admin.** A host that serves its own owner pages (account, billing) can list them in the admin sidebar and render them with the same chrome:

```ts
makeAdminContext({
  // …as above
  hostNav: [
    { group: "settings", label: "Account", href: `/${nickname}/admin/account` },
  ],
});
```

```astro
---
// a host page, e.g. astro/pages/[nickname]/admin/account.astro
import AdminLayout from "nobodyreads/astro/AdminLayout";
import { requireAdminContext } from "nobodyreads/astro/context";
const ctx = requireAdminContext(Astro.locals);
---
<AdminLayout title="Account" adminBase={ctx.adminBase} siteBase={ctx.siteBase}>…</AdminLayout>
```

`hostNav` items join the named sidebar group (`audience` or `settings`) after the engine's own. The engine only links to them; the host's middleware authorizes those paths like any other admin path. See [ADR 0005](adr/0005-hosts-extend-the-admin-shell-through-context.md).

### 6. Dev mode (HMR proxy)

When proxying to the Astro dev server, also proxy WebSocket upgrade requests so Astro HMR works:

```ts
server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => socket.destroy());
  // forward the upgrade to the Astro dev server TCP port
});
```

See [`standalone.ts`](../src/standalone.ts) for the full reference implementation of the dev proxy and WebSocket forwarding. `nobodyreads.me/src/main.ts` is the canonical real-world example of the embedded pattern.

---

## Key design decisions

These are intentional constraints documented here so future changes stay aligned.

1. **Route factories, not singleton apps.** Every router is a function returning a configured Hono sub-app. Nothing binds tenant or URL prefix at import time. This is what makes multi-tenant embedding possible.

2. **Tenant-agnostic data layer.** All queries take an explicit `tenantId`. Single-tenant mode uses `_default` silently; platform mode uses per-user tenants.

3. **Admin UI injected, not file-routed.** Admin pages ship inside the npm package at `astro/_injected/admin/` and are exposed only through `injectRoute`. Hosts control the URL pattern without copying page files.

4. **Auth split: Hono for standalone, host middleware for embedded.** Standalone uses a simple `EDITOR_PASSWORD` session cookie. Embedded hosts own authentication entirely; admin Astro pages only read context locals.

5. **Content in SQLite, not the filesystem.** Markdown files in `content/` are examples and a CLI publish path; the runtime source of truth is the database. This enables the admin editor, wiki links resolved at render time, and atomic updates.

6. **Template as data.** Site appearance is a versioned JSON document with generated CSS/HTML, not a theme directory to fork. Revisions are append-only for undo/history in the layout editor.

7. **No client framework on the public site.** Astro SSR + generated CSS. Admin editors use small esbuild IIFE bundles with CodeMirror 6 — no React/Vue on either surface.

8. **Explicit published surface.** Only paths listed in `package.json` `exports` and `files` are part of the public API. Internal modules under `src/` are implementation details unless exported.

9. **Config files for credentials.** Storage and email credentials live in git-ignored JSON config files, not `.env`, so secrets are not conflated with generic environment setup.

10. **Markdown extensions as render-time transforms.** Wiki links and view embeds are resolved before Markdown parsing, keeping author syntax simple and ensuring links stay current when slugs change.

11. **Data portability is a first-class concern.** The planned export API (`GET /admin/export`) produces a portable archive — Markdown files, settings, subscribers, media — importable into any fresh instance. Plot owners must never be locked into a specific host. This is a core OSS package responsibility, not a platform add-on.

12. **Discovery catalog is opt-in.** The planned `/.well-known/nobodyreads/catalog` endpoint is disabled by default. Instances must explicitly opt in per the `discoverable` site setting. Individual posts respect their own `discoverable` frontmatter flag.

---

## Build and scripts

| Script | What it does |
|--------|--------------|
| `npm run dev` | Hono standalone with tsx watch |
| `npm run dev:astro` | Astro dev server (proxied in dev) |
| `npm run build` | `astro build` then `tsc` |
| `npm run site:bootstrap` | Seed default template + `latest-posts` view |
| `npm run post -- <file.md>` | Publish Markdown file to database |
| `npm test` | Vitest (see [test.md](./test.md)) |

The Docker image holds the whole repository with its build and dev dependencies, so that the scripts above run inside it. It starts `dist/standalone.js` on port 3000, with mounted volumes for `data/` (SQLite) and, while storage is local, `media/`. `.dockerignore` keeps the owner's database, uploads and credentials out of it.

---

## Related documents

- [README.md](../README.md) — installation, configuration, usage
- [AGENTS.md](../AGENTS.md) — contributor/agent conventions and invariants
- [test.md](./test.md) — test suite overview and how to run it
- [../nobodyreads.me/docs/foundation.md](../../nobodyreads.me/docs/foundation.md) — platform-level explanation of self-hosting modes, data portability, and the federation hub/client architecture (nobodyreads.me private repo)
