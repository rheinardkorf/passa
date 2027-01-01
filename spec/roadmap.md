# Roadmap

Each milestone has a spec in [`iterations/`](iterations/), written and approved before it's built. Items under "Later" have no spec yet. The order of "Next" and "Later" can change.

## Done

| Milestone | What it added |
| --- | --- |
| [M1: Private sites](iterations/m1-private-sites.md) | Publishing over MCP with OAuth, sign-in by email link, access checked at the edge, versions, malware scanning |
| [M2: Public sites](iterations/m2-public-sites.md) | Path rules, named sites, search indexing |
| [M3: Markdown](iterations/m3-markdown.md) | The renderer, themes, widgets, decks, social cards, local `passa render`, `serve` and `check` |
| [The CLI](iterations/cli.md) | `@passajs/cli`: sign in and publish from a terminal |
| [M4: Custom domains](iterations/m4-custom-domains.md) | A site at its own domain, attached by an admin |
| [M5: Sharing](iterations/m5-sharing.md) | Sharing a path with a person by email, mail providers, admin users |
| [M6: Membership](iterations/m6-membership.md) | Tiers of members, access in a site's files, start and end dates |
| [M7: Fragments and sign-in](iterations/m7-fragments.md) | Parts of a page loaded only for those allowed to see them, and a login block. Demo passed on dev and production 2026-11-30 |
| [M8: Forms](iterations/m8-forms.md) | Forms on Markdown pages for signed-in viewers, answered once, editable or many times, read by owners through tools and the CLI: the first site API. Demo passed on dev 2026-11-30 and production 2026-12-31, with 10 concurrent runs reserved for the API (`siteApi.reservedConcurrency`) |

## In progress

Nothing at the moment.

## Next

| Milestone | State |
| --- | --- |
| [Public forms](iterations/public-forms.md) | Draft, next: forms anyone can answer without sign-in, for landing pages. Open (anyone, any number of times) or confirmed (double opt-in by email, one answer per address), with an `email` field type, `notify` emails for owners, and abuse limits (per IP, honeypot, pending cap, confirmation email limits). Its own switch, `siteApi.publicForms`. Webhooks follow |
| Site features | Spec to write, before a second publisher or comments: admins choose which sites have which site API features (forms now, comments later), with a default for new sites in the config. Enforced at publishing and, through the site's edge record, by the API, so turning a feature off stops it at once and keeps what was sent. Sites with forms published keep them |
| [Site isolation and limits](iterations/site-isolation.md) | Draft: one site can't take down the others or run up the bill. Every shared pool gets a per-site share, a deployment cap and per-site counts; first for site mail, the site API's concurrency and spend. Before public forms go to production |
| [Site domains](iterations/site-domains.md) | Draft: several site domains (`example-sites.com`, `club.example.org`), each with what `example-sites.com` has today. Publishers are granted domains as `publisher` or `admin`, with a default; names are per domain; sites can move between domains. Domains are added and retired by deploy, and a retired domain is kept until a cleanup command removes it |
| [M9: Self-hosted](iterations/m9-self-hosted.md) | Draft from an earlier roadmap, to be revised for M3–M8 before work starts |
| MFA: two-step sign-in | Draft, parked, not yet in the repo: a second factor for publishers and admins |
| [Not-found pages](iterations/not-found-pages.md) | Draft: a site's own 404 page, through one miss handler that AWS, self-hosted and `passa serve` all call |
| [Redirects](iterations/redirects.md) | Draft, after not-found pages: old paths to new ones, from front matter and `_site.yml`, on misses only |

## Fixes to make

Bugs found in use, small enough to need no spec.

### Custom domains: an apex pointer counts as set while it points elsewhere

Found 2026-11-19, moving an old domain from Netlify to a Passa site. `pending()` (`packages/admin/src/dns.ts`) checks a CNAME's target, but takes an apex's A/ALIAS pointer as set if the name resolves to any address at all. A domain still pointing at its old host therefore:

- never shows its pointer in `passa admin domain add`, which lists only missing records for DNS outside Route 53;
- gets a ✓ for it in `passa admin domain status`;
- reports Live while it still serves the old site.

The fix:

1. An A/ALIAS pointer counts only if its addresses overlap the CloudFront endpoint's, or reverse-resolve to `*.cloudfront.net`. Otherwise it's reported with what it resolves to now and what to change.
2. For DNS outside Route 53, `domain add` prints every record once, marking those already right, not only the missing ones.
3. Tests: an apex resolving elsewhere, resolving correctly, and a CloudFront address found by reverse lookup.

### Sites keep an older Passa's render until their content changes

Found 2026-12-02, after the social card entity fix (#88). A site renders again when its files, access rules, name or domain change, never when Passa's renderer, default theme or card format do. `beginUpload` (`packages/mcp/src/publisher.ts`) answers `up_to_date` when the folder's files match the current version, and a version doesn't record what rendered it, so a sync of an unchanged folder keeps the old pages and cards. The fixed card only appeared after syncing with a CLI whose cards had new names; editing any file also works.

The fix:

1. A version records its renderer: a stamp that changes with anything that changes rendered output, including `CARD_FORMAT`.
2. A sync whose folder matches the current version, but whose version has an older stamp (or none), publishes it again instead of answering `up_to_date`, and says it was rendered again with a newer Passa.
3. Tests: an unchanged folder with the current stamp is up to date; with an older or missing stamp, it's rendered again, once.

## Later

### Comments

A second site API interaction after forms, reusing its checks, storage and owner tools: a thread per page (or per blog post, from the layout or front matter), replies, and moderation. Open questions for its spec:

1. **Showing people to each other.** Forms only show people their own answers; comments are read by others. Passa knows people by email, which is never shown, so commenters need a display name: a per-site profile.
2. **A gate for writing as well as reading.** "Public to read, members to write" needs a second gate. Site cookies carry the IDs of the rules a viewer opens, not tier names, so a write gate is "can open rule X" (such as `/family/`), or the cookie changes.
3. **Load.** Comments on a public page are fetched on every view, by everyone: they need caching at CloudFront, invalidated when someone posts.
4. **Threads.** A parent ID, a depth limit, order and paging.
5. **Moderation and content.** Owners hide or delete comments, perhaps hold them for approval; comments as a safe subset of Markdown.

### Lean dependencies

Fewer third-party packages, especially in production code, where they make up most of the supply-chain risk. Not zero: a dependency stays when it's small and would be costly or risky to replace.

As of 2026-11-17, the lockfile has 391 packages, 226 of them reachable from production code. 9 of the 11 Dependabot alerts fixed in #70 came in through the MCP SDK and express, of which Passa uses very little. Likely steps, most valuable first:

1. **Drop express, serverless-express and file-type:** plain Lambda handlers (about 18 routes in `auth.`, 4 in `mcp.`) and a small table of file signatures.
2. **Replace the MCP SDK** with Passa's own stateless handler for the methods it serves (`initialize`, `tools/list`, `tools/call`, `ping`), keeping the SDK's client as a dev dependency to test against real clients. With step 1: about 226 → 151 production packages.
3. **Tests on `node:test`** instead of vitest (204 → 147 development packages), and possibly `tsc` strict plus a few checks of Passa's own instead of ESLint (→ 53).
4. **A budget, enforced in CI:** a new dependency needs a reason in its PR, and the production count may not grow without one.

Kept: `jose`, `zod`, `yaml`, `nodemailer`, `mustache`, `markdown-it`, `highlight.js`, satori and resvg, HTMX, TypeScript, esbuild, the AWS SDK and CDK. Replacing `oidc-provider` (34 packages) with an OAuth server of Passa's own is a separate decision, and probably not worth the risk. This also makes M9 easier: a plain HTTP layer runs the same on AWS and on a self-hosted server.
