# Hosts choose admin vocabulary through context

Status: Accepted — 2026-12-14. Amended after acceptance on 2026-12-15 by #64 (`9e148a6`), which added the `membersLabel`/`supportersLabel` sentence to the decision and the last two consequences; the text as accepted is in `806785a`.

Embedding hosts need their own creator-facing noun for the thing the engine calls a site. Extending [ADR 0005](0005-hosts-extend-the-admin-shell-through-context.md), hosts supply an optional `vocabulary.siteNoun` on `NobodyreadsAdminContext`; the admin shell, dashboard, content editor, Design, and Settings use it in their localized copy, and newly seeded starter content can use the same noun, with `"site"` as the standalone default. Optional `membersLabel` and `supportersLabel` localize the free and paid access-tier labels without changing their `members` and `paid` data values. The alternative — hard-coding a host's brand vocabulary or forking admin pages — would break the engine's host-neutral boundary.

## Consequences

- Code, schema and route identifiers remain `site*`; vocabulary changes only user-facing copy.
- Starter content is baked when a tenant is created, so hosts must pass the same noun to `defaultHomePage`; existing pages are not rewritten.
- Post-format `createHint` is a function of the site noun, keeping create-menu, editor and publish-dialog destination copy in one registry.
- Hosts may also supply `siteUrl` for the branded admin header and `dashboardIntro` for the first-publish dashboard definition; standalone keeps the engine wordmark and no host-specific introduction.
- Public community labels and owner actions live on `SiteContext`, separately from admin vocabulary. `resolvePageView` emits owner links only when the host-authenticated viewer owns the site and is not previewing as a member or anonymous reader (`previewAs`), and renders them with `target="_top"` so the Design editor's preview iframe never nests the admin.
