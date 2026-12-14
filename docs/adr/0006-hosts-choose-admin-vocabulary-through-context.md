# Hosts choose admin vocabulary through context

Status: Accepted — 2026-12-14

Embedding hosts need their own creator-facing noun for the thing the engine calls a site. Extending [ADR 0005](0005-hosts-extend-the-admin-shell-through-context.md), hosts supply an optional `vocabulary.siteNoun` on `NobodyreadsAdminContext`; the admin shell, dashboard, content editor, Design, and Settings use it in their localized copy, and newly seeded starter content can use the same noun, with `"site"` as the standalone default. The alternative — hard-coding a host's brand vocabulary or forking admin pages — would break the engine's host-neutral boundary.

## Consequences

- Code, schema and route identifiers remain `site*`; vocabulary changes only user-facing copy.
- Starter content is baked when a tenant is created, so hosts must pass the same noun to `defaultHomePage`; existing pages are not rewritten.
- Post-format `createHint` is a function of the site noun, keeping create-menu, editor and publish-dialog destination copy in one registry.
