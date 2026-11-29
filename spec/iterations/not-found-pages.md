# Not-found pages

| | |
| --- | --- |
| **Status** | Draft, 2026-11-19: not approved. Requirement numbers R206–R219 follow the MFA draft's |
| **Owner** | Rheinard Korf (product and technical decisions) |
| **Spec depth** | Full: a new path for every request that misses, on both targets, and a page whose content reaches viewers at paths it doesn't live at |
| **Security-relevant** | Yes: one page answers misses anywhere on a site, so its content and its lists reach viewers of every path that can miss |

## Summary

Today every missing path on every site gets the same plain-text "Not found". A site should answer with its own page, in its own theme, with a way back: and pointing an old domain at a new site, as the owner did with an old blog's domain, sends a stream of old URLs at paths that no longer exist.

A site's `404.md` (or `404.html`) becomes its not-found page. Markdown sites without one get a page generated from their theme, as they get a generated home page. Misses are answered by **one function shared by every target**: given the site's version, the path and a way to read the version's files, it returns the response. On AWS it runs in a Lambda that CloudFront fails over to when S3 misses; on the self-hosted server (M9) the server's file handler calls it; `passa serve` calls it too, so a preview answers misses as Passa does. Redirects (see [Redirects](redirects.md)) are the same function's other answer.

## Terms

| Term | Meaning | Example |
| --- | --- | --- |
| **Miss** | A request the edge let through (access allowed) for a path the site's version has no file for | `/blog/2019/old-post/` |
| **Not-found page** | The page a site answers misses with, status 404 | `404.md`, rendered to `404.html` |
| **Miss handler** | The shared function that decides what a miss gets: a redirect, the site's not-found page, or Passa's own | `answerMiss({ version, path, read })` |

## Scenarios

| Who | Does | Gets |
| --- | --- | --- |
| A visitor | Follows an old link to a public site | The site's not-found page, styled like the site, status 404, with links home and to recent pages |
| A visitor | Opens a missing path under a private rule | The sign-in redirect, as now: the edge decides access before anything is looked up, so a miss and a hit look the same to someone who can't open the path |
| A signed-in member | Opens a missing lesson | The site's not-found page |
| The owner | Publishes a Markdown site with no `404.md` | A not-found page generated from the theme (layout `404`, else `default`) |
| The owner | Publishes an HTML site with no `404.html` | Passa's plain page, now HTML: "Not found" and a link to the site's home |
| The owner | Publishes a `404.md` marked `access: private` on a site with public paths | Refused: the page would be shown to everyone who misses a public path |
| An agent | Writes a theme | The theme guide's section on the `404` layout, and that its links must not be relative |
| A fragment's HTMX request | Asks for a fragment that no longer exists | `204`, as for a fragment it can't open (M7), so the fallback stays |
| Someone running `passa serve` | Opens a missing path | The same not-found page, status 404 |

## Demo

On dev: a public Markdown site with a `404.md` that lists recent posts. Open `/no-such-page/` in a private window: the page, in the site's theme, status 404, its links working from that depth. Delete `404.md` and sync: the generated page from the theme. Make `/notes/` private and open `/notes/missing/` signed out: the sign-in redirect, not the page. Run the same against `passa serve`, then against the self-hosted server when M9 exists.

## Scope

**In:**

- `404.md` and `404.html` as a site's not-found page, and a generated one for Markdown sites without either.
- The miss handler as a shared function, with three callers: an AWS Lambda behind CloudFront origin failover, the self-hosted server (M9), and `passa serve`.
- Access rules for the not-found page, and rendering it so it works at any path.

**Out:**

- Redirects: their own spec, [Redirects](redirects.md), on the same miss handler.
- A not-found page per folder (`/docs/404.md`). One page per site.
- Custom pages for other errors (403, 500). The edge's sign-in redirect and Passa's own refusal pages stay as they are.
- Suggesting a close match ("did you mean …?").

## Requirements

### The page

- **R206** A site's not-found page is its `404.html`, which a Markdown site writes as `404.md`. It answers every miss on the site with status 404. Without one, a Markdown site gets a page generated from its theme, and any other site gets Passa's plain HTML page: "Not found" and a link to `/`.
- **R207** `404.md` renders with the `404` layout, else `default`, and gets the values any page gets, including lists. It's left out of every list, tag page, backlink, previous and next, the feed, the sitemap and social cards; it's marked `noindex`. It can't be a fragment or the home page.
- **R208** The page is served at paths it doesn't live at, so render makes its relative links and asset paths root-relative (`../theme.css` from `/404/` becomes `/theme.css`), and `passa check` warns about any it can't (in raw HTML a site wrote by hand). `404.html` files a site supplies are served as written; the theme guide says to use root-relative links.
- **R209** `404.md` is served at `/404/` like any page, with status 200 there, so it can be previewed and linked. Misses get its content with status 404.

### Who sees it

- **R210** The edge decides access for the path asked for, before a miss is known, exactly as now. A viewer who can't open a path never learns whether it exists.
- **R211** The not-found page reaches everyone who can open any path that misses, so its own access must include every audience the site opens anything to. Publishing (and `passa check`) refuses a not-found page whose access is narrower: on a site with any public path, it must be public. Its lists are made for its own audience (M6 R161), so a public not-found page lists only public pages, whoever sees it.
- **R212** Misses under `/_passa/` get Passa's plain 404, never the site's page.
- **R213** An HTMX request that misses gets `204` with no body, as the edge answers a fragment its viewer can't open (M7 R174).

### The miss handler

- **R214** One function decides what a miss gets, from the site's version, the path, the request's method and `HX-Request` header, and a way to read the version's files. It does no I/O of its own, and every target calls it: AWS, the self-hosted server and `passa serve`. Its tests are the behaviour of every target.
- **R215** On AWS, CloudFront fails over to a Lambda when the sites bucket answers 403 or 404. The Lambda reads the site and version from the path the edge rewrote (`/<site>/<version>/<path>`), so it needs no site records, and reads `404.html` from that version. It's reached only through CloudFront (origin access control), only for `GET` and `HEAD`.
- **R216** On the self-hosted server (M9), the site file handler calls the miss handler when the file isn't on disk.
- **R217** `passa serve` calls the miss handler for any path it has no page or file for, after its HTMX and `/_passa/` cases.

### Caching and limits

- **R218** Not-found responses carry the same headers as other site responses (CSP, `nosniff`, the viewer cache policy), and `Cache-Control` on the origin response lets CloudFront keep them briefly under the version path, which never changes.
- **R219** The Lambda is small and bounded: 128 MB, a 5-second timeout, reserved concurrency per stage, and `404.html` read through a per-version cache in memory.

## Security and quality requirements

- **Nothing about private paths leaks through misses** (R210): the edge answers before the miss handler is involved, and tests check that a signed-out request to a missing private path and to an existing one get identical responses.
- **The not-found page's content and lists are at least as open as the site** (R211), checked at publish and by `passa check`.
- **The Lambda can't be reached around CloudFront** (R215) and reads only from the versions bucket, by the path CloudFront sends.
- **Same output on every target:** the miss handler's tests run once; integration tests check each target calls it (AWS against Moto plus a dev check, the self-hosted server in M9's suite, `passa serve` in the CLI's).

## Design

### The miss handler

In `@passa/shared`, beside the cookie and record code the edge and the forms API already share:

```ts
answerMiss({ version, path, method, htmx, read }): Promise<Response>
// read(name) → bytes | undefined, from this version only
```

Order: `/_passa/` → plain 404; HTMX → 204; redirect (when [Redirects](redirects.md) lands) → 301/302; `404.html` in the version → 404 with it; else Passa's plain page.

### Targets

| Target | How a miss reaches the handler |
| --- | --- |
| AWS | The sites distribution's origin becomes an origin group: S3 first, the miss Lambda (function URL, origin access control) second, failing over on 403 and 404. The distribution's current custom error response (`_passa/not-found.txt`) stays only as a last resort if the Lambda fails |
| Self-hosted (M9) | The server's site file handler: file missing → `answerMiss` with `read` on the version's folder |
| `passa serve` | Its request handler: no page or file → `answerMiss` with `read` on the build |

M8's forms API is also a Lambda origin. They stay separate functions, so the miss path stays small and can't be slowed by API traffic, but share the origin access control setup.

### Render

`404.md` is a page with a fixed role: layout `404` → `default`, excluded from lists (as fragments are), `noindex`, links made root-relative. A Markdown site without one gets a generated page, as the generated home page is made: the layout with a short built-in body (title "Not found", a link home, `recent`).

## Decisions

1. **A Lambda on failover, not the edge function.** CloudFront Functions don't run on responses of 400 or more, can't read S3, and a site record (under 1 KB) can't hold a file list. Failover keeps hits exactly as fast and cheap as now; only misses pay for a Lambda.
2. **One function, three callers.** The behaviour is defined once and tested once, so AWS, self-hosted and `passa serve` can't drift. Each target only supplies `read`.
3. **One page per site.** Folder pages add rules about which applies and whose access counts, for little gain.
4. **The not-found page must be as open as the site** (R211) rather than filtered per viewer: it's one file, served wherever a miss happens.
5. **A generated page for Markdown sites.** Every Markdown site gets a styled not-found page with no work, as it gets a home page.

## Early checks

1. CloudFront origin failover from the S3 origin (with OAC, where a missing key is a 403) to a Lambda function URL with OAC: that it fails over on 403, passes the rewritten path, and that the custom error response doesn't take over first.
2. Failover with `HEAD`, and with the `HX-Request` header forwarded (an origin request policy).
3. Cold start and cost of the miss Lambda at 128 MB.

## Starting values

| Setting | Value |
| --- | --- |
| Miss Lambda | 128 MB, 5 s timeout, reserved concurrency 20 per stage |
| Origin cache for not-found responses | 60 seconds |
| `404.html` in-memory cache | per version, 5 minutes |

## Delivery

1. The early checks.
2. The miss handler in `@passa/shared`, with tests; `passa serve` uses it.
3. Render: `404.md`, the generated page, root-relative links, the R211 check, the theme guide.
4. AWS: the miss Lambda and the origin group; integration tests; dev.
5. Docs, then production. The self-hosted wiring goes with M9.

## Done when

- The demo works on dev and in production, and against `passa serve`.
- Tested: a miss on a public path, under a tier, and under a private rule signed out (sign-in redirect, same as a hit); a site with `404.md`, with `404.html`, Markdown with neither, HTML with neither; a not-found page with relative links, served three folders deep; a private `404.md` on a public site refused; HTMX misses; `/_passa/` misses; `HEAD`.
