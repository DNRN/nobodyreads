# The first-run dashboard offers the format registry; hosts announce formats it lacks

Status: Accepted — 2026-12-15. Its rules that the dashboard and the create menu offer every registry format, and that a registry entry drops the host's upcoming one, superseded by [0008](0008-video-is-processed-by-a-host-supplied-pipeline.md) on 2026-12-23.

Until a site publishes its first post, the dashboard checklist's "Publish your
first post" step links only the text editor. An author who came to record never
sees "Audio episode" there, and a host has no way to say what is coming next:
nobodyreads.me promises video "soon", but the engine has no video format until
the video phase ships. Extending [ADR 0005](0005-hosts-extend-the-admin-shell-through-context.md),
the host speaks through the admin context.

We decided that **before the first published post, the dashboard renders one
start card per `POST_FORMATS` entry** in place of the checklist's "Publish your
first post" step. Each card's title is a new registry field, `startLabel`
("Write", "Record"). Its one line is the format's `createHint(siteNoun)`, and its
link is the same create path the "New post" menu uses. **A host may add
`upcomingFormats` (`{ id, label, hint }[]`) to `NobodyreadsAdminContext`.**
These render after the real cards as a "soon" note with no link or button, and
the engine drops any entry whose `id` is already a registry format. The engine
itself never announces a format it does not have.

## Considered Options

- **The engine hard-codes "Video · soon"**: every self-hosted install would
  promise a roadmap feature, and the copy would have to come out when video
  ships. Rejected.
- **A generic host `dashboardCards` list**: any label or link the host likes.
  Rejected: wider than the need, and it would let a host put a
  disabled-looking create entry on the dashboard, which the creator-dashboard
  work ruled out.
- **The host replaces the dashboard page**: forks an injected admin page.
  Rejected for the reason ADR 0005 extends the shell through context.

## Consequences

- When video joins `POST_FORMATS`, a real Video card appears, and a host's
  `upcomingFormats` entry with `id: "video"` disappears without anyone editing
  it.
- The cards and the create menu read one registry, so a format's hint and
  create path cannot disagree between them.
- The checklist has two steps until something is published and three after;
  the publish step then shows as done.
- `upcomingFormats` and `startLabel` are new published surface. Both are
  additive: `upcomingFormats` is optional, and `startLabel` is set on every
  built-in format.
