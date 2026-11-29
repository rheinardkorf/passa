# Redirects

| | |
| --- | --- |
| **Status** | Draft, 2026-11-19: not approved. Depends on [Not-found pages](not-found-pages.md) (its miss handler). Requirement numbers R220–R231 follow it |
| **Owner** | Rheinard Korf (product and technical decisions) |
| **Spec depth** | Full: the publisher's own rules sending viewers between paths, on both targets |
| **Security-relevant** | Yes: redirects can name paths across access rules, and can send viewers off the site |

## Summary

When a site replaces an older one, as a site on Passa replaces a blog that lived at `old.example.com`, its old URLs keep arriving: from search results, bookmarks and other people's links. A site should be able to say where each one went.

A page lists its old paths in front matter (`redirect_from`); a site lists whole patterns in `_site.yml` (`redirects`, such as `/blog/*` → `/notes/:splat`). Render collects them into the version, checks them, and the miss handler from [Not-found pages](not-found-pages.md) answers with a redirect before it falls back to the not-found page. Redirects apply **only to misses**: a file the site has is always served, so a redirect can never hide a published page. Being part of the version, they roll back with it, and they work the same on AWS, the self-hosted server (M9) and `passa serve`.

## Terms

| Term | Meaning | Example |
| --- | --- | --- |
| **Redirect** | A source path, a target and a status | `/blog/hello/` → `/notes/hello/`, 301 |
| **Pattern** | A source ending in `*`, matching any path under it; the target can use what matched as `:splat` | `/blog/*` → `/notes/:splat` |
| **Redirect table** | Every redirect of a version, checked and flattened at render, stored with the version | `_passa/redirects.json` |

## Scenarios

| Who | Does | Gets |
| --- | --- | --- |
| The owner | Adds `redirect_from: [/blog/2019/05/hello/]` to `notes/hello.md` | The old path answers 301 to `/notes/hello/` |
| The owner | Adds `redirects: { /blog/*: /notes/:splat }` to `_site.yml` | `/blog/anything/` answers 301 to `/notes/anything/` if no file is at the old path |
| A visitor | Follows an old `old.example.com/blog/hello/` link | The old domain's own redirect to `site.example.com/blog/hello/`, then Passa's to `/notes/hello/`: the page |
| A visitor | Follows an old link nobody redirected | The site's not-found page |
| The owner | Points a redirect at a path that is also a redirect | The chain flattened at render: one hop |
| The owner | Makes two redirects send each other around | Publishing refused, naming the loop |
| The owner | Redirects a public path to a page under a tier | A warning: viewers of the old path learn the new path's name, never its content, and are asked to sign in there |
| The owner | Adds a redirect for a path the site has a file at | A warning: it would never fire, since files win |
| The owner | Rolls back | The redirects of that version |
| Someone running `passa serve` or `passa check` | Previews, or checks | The same redirects; the same problems |

## Demo

On dev: a public Markdown site with `notes/hello.md` carrying `redirect_from: /blog/2019/05/hello/`, and `_site.yml` with `/blog/*: /notes/:splat`. Open `/blog/2019/05/hello/` and `/blog/other/`: both land on notes. Open `/blog/gone/`: the not-found page at `/notes/gone/`. Add a loop and sync: refused. Roll back: the redirects follow. The same against `passa serve`.

## Scope

**In:**

- `redirect_from` in front matter, and `redirects` in `_site.yml` with exact paths and trailing `*` patterns.
- Status 301 by default, 302 by choice; targets on the site, or `https://` URLs elsewhere.
- Checks at render: loops, chains, shadowed sources, access, limits.
- The redirect table in the version, answered by the miss handler on every target.

**Out:**

- Redirects that override existing files ("forced" redirects), and rewrites that serve another path's content at the old one.
- Matching on anything but the path (query strings, headers, countries, languages).
- A redirect from a custom domain to the site's name, rather than to the domain: a gap found attaching an old domain to a named site (M4 makes a site's first domain its address). Later, in the custom domains work.

## Requirements

### Declaring redirects

- **R220** A Markdown page's front matter may list `redirect_from`: one path or a list. Each redirects to the page with 301.
- **R221** `_site.yml` may declare `redirects`, a map from source to target, where the target is a path, an `https://` URL, or an object `{ to, status }` with `status` 301 or 302. A source ending in `*` is a pattern; its target may use `:splat` for what the `*` matched.
- **R222** Sources and targets are paths as the site serves them (`/notes/hello/`), with or without a trailing slash: `/a` and `/a/` are the same source. A site with no Markdown can declare redirects in `_site.yml` too.

### What happens

- **R223** Redirects apply only to misses: a path the version has a file for is served, whatever any redirect says. The miss handler tries exact sources first, then patterns, longest first, then the not-found page.
- **R224** A redirect keeps the request's query string, adding it to the target's. It answers `GET` and `HEAD`; other methods get the not-found response.
- **R225** The edge decides access for the source path first, as for any request, and again for the target when the viewer follows it. A redirect never lets anyone past a rule.
- **R226** An HTMX request that misses gets `204`, never a redirect (as the not-found page's R213).

### Checks at render

- **R227** Render builds one table from front matter and `_site.yml` and flattens chains to their final target. A loop, two different targets for one source, or a source under `/_passa/` refuses the publish, naming the redirects.
- **R228** Render warns, without refusing, about a source the version has a file at (it would never fire), a target on the site that doesn't exist, and a redirect from a path more open than its target (viewers learn the target's path, never its content). `passa check` reports the same.
- **R229** The table is stored in the version as `_passa/redirects.json`, which the edge never serves (R14), and rolls back with the version. `get_site` lists a site's redirects, and `passa site` shows the count.

### Limits

- **R230** A site has at most 1,000 redirects after flattening, and 50 patterns; a source or target is at most 1,024 characters.
- **R231** The miss handler loads a version's table once and caches it in memory per version, so a redirect costs one file read per version, not per request.

## Security and quality requirements

- **Never past a rule** (R225): the edge checks both ends, and tests check a public source redirecting to a private target sends signed-out viewers to sign in at the target.
- **No hidden pages** (R223): a redirect can't stand in front of a published file, so publishing a page always makes it visible at its path.
- **Off-site targets are the publisher's own choice**, written in the site's files, as any link is. Passa never builds a redirect target from the request (no open redirect): only `:splat`, from the path, is substituted, and the result must still be a path on the site when the target is one.
- **Same behaviour on every target:** the redirect logic is part of the miss handler, tested once.

## Design

- **Render** collects `redirect_from` and `redirects`, normalises paths, flattens, checks (R227, R228), and writes `_passa/redirects.json`: `{ "exact": { "/blog/hello/": ["/notes/hello/", 301] }, "patterns": [["/blog/", "/notes/:splat", 301]] }`, patterns sorted longest first.
- **The miss handler** (Not-found pages R214) reads the table through `read`, and answers a match before the not-found page. Its tests cover every rule here.
- **Targets:** nothing new on AWS or self-hosted beyond the miss handler, since redirects only happen on misses; `passa serve` gets them through the same call.
- **Docs:** a section in Markdown sites, and in Custom domains a note on moving an old site: point the old domain at the new site, then add redirects for its old paths.

## Decisions

1. **Misses only.** Forced redirects would need the edge to look up every request in a table too big for a site record, and could hide pages. Misses already go to the miss handler, so redirects cost nothing on hits.
2. **In the version, from the site's files.** Redirects roll back with the content they're about, and agents and people change them the way they change pages. No tool or setting of their own.
3. **Patterns, but only a trailing `*`.** It covers moving a whole folder, the common case for a replaced site, without a matching language to learn or check.
4. **Flatten chains at render.** Viewers take one hop, and loops are found before anything is published.
5. **Warn about access, don't refuse.** A redirect names a path, as a link does (M6 warns about links readers can't follow); the edge still guards the content.

## Starting values

| Setting | Value |
| --- | --- |
| Redirects per site | 1,000 |
| Patterns per site | 50 |
| Source or target length | 1,024 characters |
| Default status | 301 |

## Delivery

After [Not-found pages](not-found-pages.md) steps 1–2 (the miss handler).

1. Render: collecting, flattening, checks, `_passa/redirects.json`; `passa check`.
2. The miss handler answers redirects; `passa serve` shows them.
3. `get_site` and `passa site`; docs.
4. Dev, then production, with the not-found pages' AWS step or after it.

## Done when

- The demo works on dev and in production, and against `passa serve`.
- Tested: exact and pattern redirects; `:splat`; a file winning over a redirect; a query string kept; a chain flattened; a loop and a conflict refused; each warning; a public source to a private target, signed out; an off-site target; HTMX and `HEAD`; rollback.
