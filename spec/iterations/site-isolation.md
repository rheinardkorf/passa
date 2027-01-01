# Site isolation and limits

| | |
| --- | --- |
| **Status** | Draft, 2027-01-01: not approved. Requirement numbers R300–R319 |
| **Owner** | Rheinard Korf (product and technical decisions) |
| **Spec depth** | Principle and audit in full; requirements for the first slice (mail, site API, spend). Later capabilities follow the principle in their own specs |
| **Security-relevant** | Yes: one site, by popularity or attack, must not take down other sites or Passa itself, or run up unbounded cost |

## Summary

Every site on a Passa deployment shares its AWS account: one site API function, one site data table, one SES account, one bill. Pages are static files behind CloudFront and scale without affecting each other, but every backend capability (forms now, comments and more later) draws on shared pools. Today one busy site can use a whole pool: every site's forms stop, or email stops for everyone, sign-in links included, and nothing caps what it costs.

This spec sets the rule every shared pool follows, audits the pools Passa has today, and fixes the ones that matter now. A popular site should be able to grow, deliberately; it should never be able to take the others down with it.

## Terms

| Term | Meaning | Example |
| --- | --- | --- |
| **Pool** | A limited resource that sites share | The site API's reserved concurrency; the SES daily quota |
| **Site share** | The most of a pool one site may use, set per site, with a default | A site sends at most 1,000 emails a day |
| **Deployment cap** | The most of a pool all sites together may use, below the pool's real limit | Site mail stops at 5,000 a day, under an SES quota of 50,000 |
| **Control plane** | Passa's own services: sign-in, the MCP server, publishing, the admin tools | `auth.`, `mcp.` |
| **Site plane** | What sites' visitors use: pages, and the site API | `<site>.korf.au`, `/_passa/api/*` |
| **Cell** | A full copy of the site plane, serving some of a deployment's sites | A busy site in its own AWS account |

## The rule

Every pool the site plane draws on has:

1. **A site share**, so no site can use it all. It has a default, and an admin can raise it for one site in the config, so a popular site grows by decision, not by taking more.
2. **A deployment cap**, below the pool's real limit, so the pool is never emptied and the control plane always has room.
3. **Per-site counts**, so an admin can see who uses it, and Passa can stop one site's use of it automatically when it misbehaves.

The control plane never shares a pool with the site plane. A spec for a new backend capability says which pools it uses and how it meets this rule; a capability that adds a pool without all three isn't done.

## Audit, 2027-01-01

| Pool | Shared by | Site share | Deployment cap | Per-site counts | Risk |
| --- | --- | --- | --- | --- | --- |
| CloudFront and S3 (pages) | All sites | None needed: scales far past any site | None | CloudFront logs, per distribution (not per site) | Cost only: bandwidth |
| Site API concurrency (10 reserved in prod) | All sites | **None** | Yes: the reservation, which keeps the control plane safe | **No** | **One site's traffic throttles every site's forms** |
| Site data table (DynamoDB, on demand) | All sites | Partly: items are keyed by site, so hot partitions are per site; per-site caps on forms and responses (M8) | The table's on-demand limits | No | Cost; the table's throughput limit, far off |
| Site mail (confirmations, notify) | All sites | Yes: pending answers, notify, per address (public forms) | **None** | **No** | **Uses the SES quota or Gmail's daily limit; bounces and complaints put the whole account at risk** |
| Control-plane mail (sign-in, invites) | Control plane, and the same mail account as site mail | — | — | — | **Stops when site mail uses the quota or the account is paused** |
| Lambda account concurrency (1,000) | Everything | The site API's reservation caps it | Yes | — | Covered since #104 |
| Auth and MCP | Control plane | — | API Gateway throttling on MCP; WAF on auth is optional and off in prod | — | Not site-facing |
| Spend | Everything | **None** | **None** | Partly, from the counts above | **Unbounded: a popular or attacked site raises the bill with no ceiling** |

## Requirements

### Mail

- **R300** Passa counts site mail (every email the site API sends) per site per day, and all of it per deployment per day, in the site data table, with `ttl`.
- **R301** A deployment cap, `mail.sitePerDay` in the config (default 5,000), stops all site mail for the rest of the UTC day once reached. Forms answer as they do past the other email limits (public forms R285): the same page, no email, answers kept pending. Control-plane mail isn't counted against it and never stops for it.
- **R302** A site share, `mail.perSiteDay` (default 1,000), does the same for one site. An admin raises it for one site in the config (`mail.sites.<site id>.perDay`).
- **R303** When a cap or share is reached, the deployment's admins get one email that day, naming the site (or, for the deployment cap, the five sites that sent most).
- **R304** Site mail is tagged with its site (an SES configuration set and message tag), so SES reports sends, bounces and complaints per site. Over a day's window, a site whose bounce rate passes 5% or complaint rate passes 0.1%, over at least 50 emails, has its mail stopped until an admin turns it back on, and the admins are emailed. The thresholds are below the account-level ones AWS acts on.
- **R305** `passa admin mail` lists each site's mail today and this month, its share, and whether it's stopped; `passa admin mail resume <site>` turns a stopped site's mail back on.

### The site API

- **R306** The site API counts requests per site per minute, before it reads anything else, and answers past the site's share as it answers any refusal (a quiet 204). The default share is a third of the reserved concurrency's worth of requests (see design), so three sites at their shares can't fill it; an admin raises it for one site in the config.
- **R307** Requests refused for a site's share are counted per site in metrics, and the admins are emailed once a day per site while it lasts.

### Spend

- **R308** The deployment can set `budget.monthly` (in USD) in the config. The infra creates an AWS Budget for the stage's account with alerts at 50%, 80% and 100% of it, and at a forecast of 100%, emailed to the admins.
- **R309** Budgets alert; they never stop anything by themselves. Stopping a site is an admin's decision, with the counts of R300 and R306 to make it.

## Design

- **Counting:** one item per site per window (`COUNT#<site>#mail#<day>`, `COUNT#<site>#api#<minute>`) and one per deployment, updated with `ADD` in the same write as the work where possible, as the public forms limits already are. The API's per-minute count is one write per request; at the reserved concurrency it stays far below the table's limits.
- **The API's share:** Lambda can't reserve concurrency per site, and per-site reservations wouldn't scale to many sites within the account's 1,000. A per-minute request count is the cheap proxy: with the function's typical duration, requests per minute times duration approximates the concurrency a site uses. The default is worked out from measured durations during the build.
- **Mail tags:** the mail function takes a site ID with each site email and sets the configuration set and tag; SES events (bounce, complaint) go through SNS to a small function that updates the site's counts and stops its mail when R304's thresholds are passed. Gmail SMTP (dev) has no events; there, R304 doesn't apply.
- **Sending domains:** per-site senders (public forms) isolate domain reputation at mailbox providers. They don't isolate the SES account: that's what R301–R304 are for.

## Future work

- **Cells.** A busy site, or a group of sites, served by its own copy of the site plane, possibly in its own AWS account, with its own SES account, quotas and bill. The full answer to noisy neighbours; not needed at today's scale.
- **Control-plane mail apart from site mail.** SES reputation and quotas are per account per region: site mail sent through another region, or another account, can't pause sign-in mail.
- **Per-publisher quotas and billing**, if Passa hosts sites for people other than its admins: shares set per publisher, with usage reports from the counts above.
- **WAF on the sites' distributions**, with rate rules keyed on the host, for floods that should never reach the site API. A fixed monthly cost per stage.
- **Comments and later capabilities** each state their pools under the rule when they're specced.

## Decisions

1. **Shares and caps by count, not by money.** Counts are what Passa can see at the moment of the work; cost is known only later. Budgets (R308) watch the money.
2. **Stop a site's use of a pool, not the site.** Pages keep serving; only the backend capability that misbehaves stops, and forms say the same as they do past their other limits.
3. **Admins raise shares in the config.** Like site domains, giving one site more of a shared pool is a deliberate, reviewed change with a deploy, not a self-serve setting.
