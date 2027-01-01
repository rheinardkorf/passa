# Site domains

| | |
| --- | --- |
| **Status** | Draft, 2026-12-12: not approved. Requirement numbers R240–R266 |
| **Owner** | Rheinard Korf (product and technical decisions) |
| **Spec depth** | Full: the site domain becomes a list, publishers are granted domains, and names, moves and retiring follow |
| **Security-relevant** | Yes: decides which hostnames serve which sites, who may publish where, and who may manage a domain's publishers |

## Summary

Today a deployment has one site domain: every site is `<id>.example-sites.com` or `<name>.example-sites.com`. This iteration lets a deployment have several, such as `example-sites.com` and `club.example.org`. Each one gets everything `example-sites.com` gets today: a hosted zone, a place on the sites certificate, a wildcard address on the sites distribution, names, and the same edge.

A publisher is granted domains, each with a role, and has a default domain: new sites go there unless they choose another domain they may publish on. A site can move between domains. A domain can be retired, which stops serving it but keeps everything needed to bring it back, and only a deliberate cleanup removes what's left.

Adding and removing a domain are deploys, on purpose: a domain is a responsibility, and the config change is the record of who added or retired it and when. Granting domains to people is an admin command, like adding users.

## Terms

| Term | Meaning | Example |
| --- | --- | --- |
| **Site domain** | A domain whose subdomains are sites, listed in config | `example-sites.com`, `club.example.org` |
| **Default site domain** | The first active site domain in config: where sites go for publishers with no default of their own | `example-sites.com` |
| **State** | A site domain's state in config: `active` (served) or `retired` (not served, kept) | `state: retired` |
| **Grant** | A user's role on a site domain | `sam@example.com`: `publisher` on `club.example.org` |
| **Domain admin** | A user with the `admin` role on a site domain. Not a deployment admin | manages `club.example.org`'s publishers |
| **Deployment admin** | An admin as today (config `admins`, or `--admin`): every domain, and the `passa admin` commands | |
| **Custom domain** | A whole hostname for one site, as in M4. Unchanged by this iteration | `docs.example.com` |

## Scenarios

1. **A second domain.** The deployment admin adds `club.example.org` to `siteDomains` in config and deploys. The deploy prints the new hosted zone's name servers; they're set at the registrar, and the deploy's certificate validates. `https://<any-id>.club.example.org/` now reaches Passa, and nothing is on it yet.
2. **A publisher on it.** `passa admin users add alex@example.com --domain club.example.org` adds Alex as a publisher whose default domain is `club.example.org`. Alex's first `passa publish` makes `<id>.club.example.org`, and naming it `blog` gives `blog.club.example.org`, even though `blog.example-sites.com` belongs to someone else.
3. **A domain admin.** `passa admin grants add alex@example.com club.example.org --role admin` makes Alex a domain admin. Alex, with no AWS access, runs `passa domain publishers add sam@example.com club.example.org`, and Sam can publish there. Alex sees every site on `club.example.org`, and none on `example-sites.com`.
4. **Moving a site.** Pat, a publisher on both domains, runs `passa move quiet-otter-ab12cd --domain club.example.org`. The site's files don't move; it's rendered again with its new address, and `quiet-otter-ab12cd.example-sites.com/...` redirects to `quiet-otter-ab12cd.club.example.org/...`. Moving `blog` (on `example-sites.com`) to `club.example.org`, where `blog` is taken, is refused unless a new name is given with `--name`.
5. **Retiring and recovering.** The admin sets `club.example.org` to `state: retired` and deploys. Its addresses stop reaching Passa; its hosted zone, records, sites, names, files and grants stay. Setting it back to `active` and deploying brings everything back as it was, with the same name servers.
6. **Cleaning up.** `passa admin site-domain cleanup club.example.org` lists the domain's sites, names and grants, moves each site to another domain or deletes it (asking which), releases the names and removes the grants. Only then will a deploy accept `club.example.org` leaving the config. The hosted zone is kept by the stack and deleted by hand.

## Demo

On dev: add `dev.club.example.org` (or another spare domain), give a second test publisher a default there and publish a named site on it with a name that's also used on `dev.example-sites.com`; sign in to a private page on it; move a site across; retire the domain, check its addresses stop, recover it and check everything is back; clean it up and remove it from config.

## Scope

### In

- A list of site domains in config, each `active` or `retired`, per stage.
- For each active domain: a hosted zone, a name on the sites certificate, a wildcard alias on the sites distribution and on the site API's route.
- Grants (a user, a site domain, a role) and a default domain per user; `publisher` and `admin` roles.
- Names unique within their site domain, not the whole deployment.
- Moving a site between site domains, keeping its old address as a redirect.
- Retiring, recovering and cleaning up a site domain.
- Domain admins managing their domain's publishers through tools and the CLI, without AWS access.

### Not in this iteration

- Adding domains without a deploy, or self-service domains for publishers.
- Roles beyond `publisher` and `admin` (such as an owner, or read-only access to a domain's sites).
- Per-domain settings: themes, limits, site features, email senders. Site features (on the roadmap) may later be set per domain.
- Moving custom domains (M4) between deployments, or onto site domains.
- Domain admins changing other people's sites' content or access.

## Requirements

### Config and infrastructure

- **R240** Config takes `siteDomains`, a list of `{ domain, state }` (`state` defaults to `active`), at the top level and per stage. `siteDomain: <domain>` keeps working, as a list of one. The first active domain is the default site domain. Config is refused when a domain is listed twice, when one site domain is under another, when one is Passa's own `domain` or under it (as `siteDomain` is warned about today), or when no domain is active.
- **R241** Each site domain, active or retired, has a hosted zone in the foundation stack, with its name servers as an output, as `siteDomain` has today. A site domain under Passa's own domain uses that zone, as today.
- **R242** The sites certificate lists `*.<domain>` for every active site domain, each validated in its own zone. Adding or retiring a domain issues a new certificate, which CloudFront swaps in without interrupting the other domains.
- **R243** The sites distribution has `*.<domain>` as an alias for every active site domain, and each zone a wildcard record pointing at it. A retired domain's alias is removed; its zone and records stay.
- **R244** A deploy that drops a domain from `siteDomains` is refused unless that domain was `retired` in the deployment's current config and its cleanup has finished (R263). The check reads the deployment's data before deploying, so a slip in config can't remove a domain that still has sites.

### Grants and defaults

- **R245** A grant is a user, an active or retired site domain, and a role: `publisher` or `admin`. A domain admin may also publish on the domain. A user has at most one grant per domain.
- **R246** A user has a default domain, which must be one they hold a grant on. Without one, they publish on the default site domain, if they have a grant there.
- **R247** On the first deploy of this iteration, every existing publisher gets a `publisher` grant on the default site domain, and every site's domain is set to it, so nothing changes for anyone.
- **R248** `passa admin users add <email> [--domain <domain>]` grants `publisher` on the domain (the default site domain if not given) and makes it the user's default. `passa admin grants list | add <email> <domain> [--role publisher|admin] | remove <email> <domain>` and `passa admin users default <email> <domain>` manage grants for deployment admins. Each change is an event, as admin changes are today.
- **R249** Removing a user's grant on a domain doesn't touch their sites there: they keep them, but can't publish new sites on that domain or move sites onto it. Removing the grant their default is on clears the default.
- **R250** Deployment admins can do anything on every domain, as today.

### Sites and names

- **R251** A site records its site domain. Publishing a new site (`passa publish` and the `publish` tool) takes an optional `domain`: one the publisher has a grant on. Without it, the site goes on their default domain. Publishing a new site on a retired domain is refused.
- **R252** Names are unique within a site domain. `blog.example-sites.com` and `blog.club.example.org` can belong to different sites and owners. Holding a released name (R46) works per domain.
- **R253** Everything that uses a site's address uses its site domain: rendering (links, feed, cards), tool results (`find_sites`, `get_site`, `public_urls`), the sign-in handoff, and redirects from its ID to its name.
- **R254** A custom domain (M4) is refused when it's under any site domain, active or retired.

### Moving sites

- **R255** `passa move <site> --domain <domain> [--name <name>]`, and a `move` tool, move a site to another active site domain. The caller must own the site and have a grant on the target domain, or be a domain admin of both domains, or a deployment admin.
- **R256** A move keeps the site's ID, files, versions, access, shares, members and form responses. The site is rendered again for its new address. Its name moves with it if it's free on the target domain; if not, the move is refused unless `--name` gives a free one, or `--no-name` drops the name.
- **R257** After a move, the old addresses redirect to the new ones, keeping the path: the ID at the old domain for as long as the site exists, and the old name like a released name (R46), held for `nameHoldDays` for the site's owner and then free. Site cookies are bound to the site ID, so viewers stay signed in after their next visit to `auth.`.
- **R258** A site with a custom domain can move; its custom domain stays its address, and only its fallback addresses change.

### Retiring, recovering and cleaning up

- **R259** A retired domain isn't served: CloudFront has no alias for it, and the edge treats its hosts as unknown. Its sites keep their records, files, names and edge records, and stay listed for their owners, marked as on a retired domain. Publishing to them, renaming them and sharing them are refused; moving them off the domain and deleting them are allowed.
- **R260** A site on a retired site domain that has a custom domain keeps serving at its custom domain, since that's its address. The custom domain is listed in the retire deploy's output.
- **R261** Recovering (setting the domain back to `active` and deploying) serves the domain's sites at the same addresses, with the same names, unchanged.
- **R262** `passa admin site-domain list | status <domain>` shows each site domain, its state, and how many sites, names and grants it has.
- **R263** `passa admin site-domain cleanup <domain>` works only on a retired domain. It lists everything affected, then, after confirmation, moves each site to a domain the admin names (`--move-to`) or deletes it (`--delete-sites`), releases the domain's names without holds, removes its grants and clears it as anyone's default, then records the domain as cleaned up. It can be resumed if it stops part-way. It never deletes the hosted zone.
- **R264** A domain removed from config after cleanup leaves its hosted zone in the account (the stack retains it); the docs say how to delete it.

### Domain admins

- **R265** Domain admins act through tools and the CLI, with their Passa sign-in, not through `passa admin`, which needs AWS access: `passa domain publishers list | add <email> <domain> | remove <email> <domain>` and `passa domain sites <domain>`, with matching tools. They can add publishers to their domain (creating the user if needed), remove them, list the domain's sites with their owners, and move sites between domains they're admins of (R255). They can't grant `admin`, change other domains, or change sites' content, access or shares.

### Documentation

- **R266** The docs get a site domains page: adding a domain (config, deploy, name servers), granting publishers and domain admins, moving sites, retiring, recovering and cleaning up, and what's kept at each step. `docs/deploying.md` covers the certificate's name quota (R242).

## Security and quality requirements

- **Each site domain is its own site, in the browser's sense.** Sites on `example-sites.com` and `club.example.org` are cross-site to each other. Within one domain, sites are same-site as today (see SECURITY.md); nothing changes there.
- **The edge serves only active site domains,** from the list it's deployed with, and a site only at its own domain: an ID or name host under another site domain gets not-found, or the redirect after a move (R257).
- **Grants are checked on the server** for every new site, move and domain-admin action. The CLI's choices are only conveniences.
- **No domain is removed by accident:** removing from config needs retiring and cleanup first (R244), cleanup needs confirmation and lists everything first, and the hosted zone is never deleted by Passa.
- **Every grant, default, move, retire and cleanup is an event,** with who did it and from where.
- **Tests** for each requirement, including: the same name on two domains; a host under a retired domain; an ID under the wrong domain; a move with a name conflict; recovery leaving every record as it was; a deploy dropping an un-cleaned domain (refused).

## Design

```
config.yml siteDomains ─► deploy
   foundation: a hosted zone per domain (active or retired)
   global:     one sites certificate, *.<domain> per active domain
   sites:      the distribution's aliases, wildcard records, and the edge's domain list

browser ─► blog.club.example.org ─► sites distribution ─► viewer-request:
   hostOf: label "blog", site domain "club.example.org" (from the deployed list)
   n:club.example.org/blog ─► site ─► same checks, same bucket
```

- **Edge:** `hostOf` (shared by the edge and the site API) matches a host against the deployed list of active site domains instead of one suffix, and returns the site domain with the label. Names are looked up as `n:<domain>/<name>`. An ID host reads `s:<id>` and checks the record's site domain (`sd`): another domain redirects there (after a move) or gets not-found.
- **Data:** the site item gains `siteDomain`; name items become `NAME#<domain>/<name>`; a grant is an item under the user (`USER#<id>`, `GRANT#<domain>`) with a GSI by domain for domain admins' lists; the user item gains `defaultDomain`; each site domain gets a `SITEDOMAIN#<domain>` item recording its cleanup state, which R244's check reads.
- **Migration (R247):** one resumable admin job writes the new name items and `n:<domain>/<name>` keys beside the old ones, sets every site's domain and grants, then a deploy switches the edge to the new keys, then the old ones are removed. The edge reads both forms in between.
- **Auth:** the sign-in handoff already builds a site's origin from the site (custom domains, M4); it uses the site's domain instead of the one `siteDomain`.
- **R244's check** runs as a CDK pre-deploy step (the app reads the deployment's site domain items through the admin function with the deployer's credentials), so `cdk deploy` itself refuses.
- **Packages:** `shared` (config, records, grants), `infra` (zones, certificate, aliases, the pre-deploy check), `edge` (`hostOf`, name keys), `mcp` (new sites on a domain, move, domain admin tools, grants checks), `admin` (grants, site-domain commands, cleanup, migration), `auth` (handoff origin), `cli` (`move`, `domain`, `admin grants`, `admin site-domain`).

## Decisions

1. **Domains are added and retired by deploy,** not at runtime. A domain is a responsibility, and the config change is the audit trail. This also keeps every site domain on the existing sites distribution and wildcard certificate, with no CloudFront SaaS Manager tenants and no question of whether they take wildcards.
2. **Retire, then clean up,** rather than removing in one step. Retiring is reversible and keeps the hosted zone, so recovering needs no change at the registrar.
3. **Grants are data, set by admin commands,** not config: people change more often than domains, and admin commands already manage people and record each change.
4. **Two roles to start.** `publisher` is what everyone has on `example-sites.com` today; `admin` lets someone run their own domain's publishers without AWS access. More roles when a real case needs them.
5. **Names per domain.** Otherwise a second domain would inherit every name taken on the first, and `blog.club.example.org` couldn't exist while `blog.example-sites.com` does.
6. **One table, one bucket.** Sites stay keyed by ID across domains, so a move changes a record and an address, never files.

## Open questions

- Should a deployment admin be able to see a domain admin's view without being granted, or should deployment admins hold explicit grants too?
- Does a move need a confirmation when the site is public, since its public address changes (search engines follow the redirect)?
- Should retiring a domain also pause custom-domain sites on it (R260), for a domain taken down for abuse?
- ACM allows 10 names per certificate by default (up to 100 on request), which caps active site domains at 10 without a quota increase. Enough to start?

## Delivery

1. Config (`siteDomains`, states, checks), the zones, certificate and aliases; deployed to dev with `dev.example-sites.com` alone, unchanged in behaviour.
2. Data: site domains on sites, names per domain, grants and defaults, the migration; the edge's `hostOf` and name keys; tested locally and in the integration tests; dev migrated.
3. New sites on a domain, move, the grants and admin commands, the domain admin tools and CLI.
4. Retire, recover, cleanup and R244's check; the docs page; the demo on dev with a second domain.
5. Production: the migration, then a second domain when one is wanted.

## Done when

- The demo works on dev, and production runs the migration with every site and name unchanged.
- Tested: the requirements above, and those in "Security and quality requirements".
