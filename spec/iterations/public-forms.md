# Public forms

| | |
| --- | --- |
| **Status** | Draft, 2026-12-31: not approved. Builds on [M8: Forms](m8-forms.md). Requirement numbers R270–R297 |
| **Owner** | Rheinard Korf (product and technical decisions) |
| **Spec depth** | Full: the site API's first answers from people who aren't signed in, emails sent to addresses they type, and owners alerted |
| **Security-relevant** | Yes: accepts writes from anyone on the internet, sends mail to addresses given by strangers, and stores personal data of people with no Passa account |

## Summary

M8 forms only take answers from signed-in viewers. A landing page needs the opposite: a sign-up, waitlist or contact form that anyone can fill in. This iteration adds **public forms**: a form on a public page that takes answers without sign-in.

A public form comes in two kinds:

- **Open:** anyone can send it, as many times as they like. Nothing about the sender is known or checked. For feedback, contact and low-stakes waitlists.
- **Confirmed:** the form has an email field, and an answer only counts once the address's owner confirms it from an email Passa sends (double opt-in). One answer per address; sending again replaces it once confirmed. For sign-ups and mailing lists, where a list of real, consenting addresses is the point.

Owners can ask to be emailed when answers arrive (`notify`). Because anyone can send a public form, it comes with abuse limits that signed-in forms didn't need: per-IP and per-form rate limits, a honeypot field, a cap on unconfirmed answers, and limits on the confirmation emails Passa sends.

Public forms are a separate switch from forms (`siteApi.publicForms`), off by default, so a deployment can take signed-in forms without taking answers from strangers.

This builds on the forms roadmap notes of 2026-12-01: public forms live in Passa, not in an outside service, and the strict CSP stays. Webhooks, `respondent: hidden` and keyed-hash identities are later iterations.

## Terms

| Term | Meaning | Example |
| --- | --- | --- |
| **Public form** | A form with `access: public`: answered without sign-in, on a public page | a landing page's sign-up |
| **Open** | A public form without `confirm`: anyone, any number of times | a contact form |
| **Confirmed** | A public form with `confirm: <email field>`: an answer counts once its address is confirmed | a mailing-list sign-up |
| **Pending answer** | A confirmed form's answer waiting for its address to be confirmed | expires after 24 hours |
| **Confirmation email** | The email Passa sends a confirmed form's address, with a link to confirm | "Confirm your sign-up to Tiny Little Projects" |
| **Honeypot** | A field hidden from people that bots fill in; answers with it filled are dropped quietly | |

## Scenarios

The landing page of a site named `launch`, public, with:

````markdown
```form
id: waitlist
access: public
confirm: address
notify: true
submit: Join the waitlist
thanks: Check your inbox to confirm.
confirmed: You're on the list. We'll be in touch.
fields:
  - name: address
    label: Your email
    type: email
    required: true
  - name: name
    label: Your name
    type: text
```
````

1. **Signing up.** A visitor who isn't signed in sees the form, fills in `sam@example.com` and their name, and gets "Check your inbox to confirm." Passa emails `sam@example.com`: "Confirm your sign-up to Launch (launch.example-sites.com)", with a confirm link and a line saying they can ignore the email if they didn't ask for it. Nothing is in the owner's responses yet.
2. **Confirming.** Sam opens the link. The page asks them to confirm with a button (so link scanners in mail systems can't confirm for them), Sam presses it, and sees "You're on the list. We'll be in touch." The answer is now a response, with `email: sam@example.com`. The owner gets an email: "New response to waitlist on Launch", with the answers.
3. **Signing up again.** Sam fills in the form again with another name. After confirming, the response is replaced: still one per address.
4. **Never confirming.** Someone types `alex@example.com`, who never asked. Alex gets one email and ignores it; the pending answer expires after 24 hours and was never visible to the owner. A second attempt for the same address within the hour is accepted on the page but sends no email (R285).
5. **Being removed.** The confirmation email and the confirmed page both have a link to remove the address. Using it deletes Sam's response, and the owner sees it gone.
6. **An open form.** A `contact` form with `access: public` and no `confirm` takes a message and an optional email. Each send is a response straight away, with no email to the sender; `notify` tells the owner.
7. **A bot.** A script posts the form without the page's `Origin` or `HX-Request`: refused quietly. A bot that loads the page and fills every field fills the honeypot: answered "thanks", stored nothing. A script sending 100 a minute from one address hits the per-IP limit after 5.
8. **The owner reads.** `passa responses launch waitlist --csv` lists the confirmed sign-ups, with `email`, `at` and each field. Pending answers aren't listed; `passa forms launch` shows how many are pending.

## Demo

On dev: the waitlist above on a public page. Sign up from a private browser window without being signed in, confirm from the email, sign up again and see the response replaced, remove the address from the link, and see the owner's notify emails. A contact form takes an open answer. Forged requests (wrong `Origin`, no `HX-Request`, the honeypot filled, more than the per-IP limit) are refused. `confirm` on a page that isn't public is refused at publishing.

## Scope

### In

- `access: public` forms on public pages, open or confirmed.
- An `email` field type, for any form.
- Confirmation emails with a confirm page and a remove link; pending answers that expire.
- `notify`: owner alerts by email.
- Abuse limits: per-IP and per-form rate limits, a honeypot, a cap on pending answers, limits on confirmation emails, and the existing size and count caps.
- `siteApi.publicForms`, off by default.

### Not in this iteration

- Webhooks (signed, queued deliveries to outside services). Next, as their own iteration.
- `respondent: hidden` and keyed-hash identities (from the roadmap notes).
- A CAPTCHA (Turnstile or similar): it needs a third-party script and a CSP change for every site that uses it. Revisit if the limits here aren't enough.
- Joining a membership tier by signing up (`join: <tier>`), which would make a confirmed sign-up a site member (M6). A likely follow-up.
- A retention period for responses (`keep: 365d`). Responses are kept until the owner deletes them, as in M8.
- `once`, `edit` and `many` on public forms: a public form is open or confirmed.

## Requirements

### The form block

- **R270** A form block takes `access: public` (the default is `signed-in`, as in M8). A public form takes `confirm` (the name of one of its `email` fields), `notify` (`true` or `false`) and `confirmed` (Markdown shown after confirming), and no `mode`. Render refuses `mode` on a public form, `confirm` naming a field that isn't a required `email` field, and `confirmed` without `confirm`.
- **R271** A public form must be on a page whose rule is `public`. Render refuses one on any other page, including a fragment shown only to members, naming the page and its rule.
- **R272** A new field type, `email`: one address, at most 254 characters, checked for a single `@` with a dotted domain after it, and stored trimmed with its domain lowercased. Any form can have one. Its HTML input is `type="email"` with `autocomplete="email"`.
- **R273** `notify: true` works on signed-in forms too.
- **R274** With `siteApi.publicForms` off, publishing refuses a page with a public form, saying why, as forms are refused when `siteApi.forms` is off (M8).

### Answering

- **R275** A public form loads for anyone who can open its page, without a cookie: the placeholder carries no sign-in fallback, and the API renders the form for every viewer.
- **R276** The API accepts a public form's answers only with the site's own `Origin` (or none, with `Sec-Fetch-Site: same-origin`), and the `HX-Request` header, as for signed-in forms. A cookie isn't needed and, if sent, isn't used: a public form's answers never carry the viewer's identity.
- **R277** Answers are checked against the definition as in M8 (R189). The rendered form has one extra field, the honeypot: an input hidden from people and from screen readers, with autocomplete off and out of the tab order. An answer with it filled gets the form's normal `thanks` and is stored nowhere and counted nowhere except the per-IP limit.
- **R278** An open form's answer is stored straight away as a response, without `email` unless the form has an email field the person filled in (stored as that field, not as the respondent).

### Confirming

- **R279** A confirmed form's answer is stored as a pending answer, expiring after 24 hours, and the API answers with the form's `thanks` whether or not an email is then sent (R285), so the page never shows whether an address is known.
- **R280** Passa sends the confirmation email through the deployment's mail provider (M5), from its sender, naming the site's title and address and the form's submit text, with the confirm link, a remove link, and a line that the email can be ignored if the recipient didn't ask for it. It never includes the other answers.
- **R281** The confirm link opens a page on the site's own address (`/_passa/api/forms/<id>/confirm?t=<token>`) asking the person to confirm with a button, which posts the token. Opening the link alone confirms nothing.
- **R282** Confirming turns the pending answer into the form's response for that address (`email` set to it), replacing an earlier one for the same address, and shows the form's `confirmed` text (or "Thanks, that's confirmed."). A used, expired or unknown token shows one message: "This link has expired or was already used. Send the form again to get a new one."
- **R283** The remove link, and a remove button on the confirmed page, open a page whose button deletes the address's response to that form and any pending answer, and says so. The remove link carries its own token, kept (as its hash) with the pending answer and then the response, so it keeps working after confirming, until the address has nothing left on the form.
- **R284** Tokens are 128 random bits, sent only in the email, stored only as their SHA-256, and tied to one form and one address. A confirm token is used at most once; a remove token works until it has removed something.

### Limits

- **R285** Confirmation emails: at most 1 an hour and 3 a day to one address for one site, and at most 20 an hour per source IP across the deployment. Past a limit, the pending answer is still stored, replacing an earlier pending one for the address, and no email is sent.
- **R286** Each source IP may send at most 5 answers a minute and 30 an hour to one site's public forms. Past it, the API answers as for any refusal (R276), and the refusal is counted in metrics.
- **R287** A site holds at most 1,000 pending answers at once. Past it, new answers to its confirmed forms are refused with "This form isn't taking answers right now. Try again later.", and the owner is emailed once a day while it lasts if any form has `notify`.
- **R288** Responses to public forms count toward the site's M8 caps (R192). An open form takes at most 2,000 responses an hour per site.
- **R289** The source IP is taken from CloudFront's `CloudFront-Viewer-Address`, never from headers the viewer sends. It's used only for these limits: stored as a keyed hash in counters that expire within a day, never with a response, and never logged.
- **R290** All limits here are config (`forms.public`), with these values as defaults.

### Owners

- **R291** `list_forms` and `passa forms` show each form's access (`signed-in` or `public`), whether it confirms, and for confirmed forms the number of pending answers. `list_responses`, `passa responses` and their CSV show confirmed and open responses only, never pending answers.
- **R292** `notify` emails the site's owner about new responses: one email per response, at most 10 an hour per site, then one summary each hour with the count and a reminder of `passa responses`. Each email names the site, the form and the response's answers, escaped as plain text. Deleted responses and pending answers aren't notified.
- **R293** `delete_responses` with `--email` also deletes the address's pending answers. Deleting a site deletes its pending answers and limits' counters.

### Infrastructure

- **R294** `siteApi.publicForms` (default `false`, per stage too) turns public forms on. It needs `siteApi.forms`. On, the site API's function may invoke the mail function, and the site API's origin request policy forwards `CloudFront-Viewer-Address`.
- **R295** Pending answers, tokens and limit counters live in the site data table, with DynamoDB TTL removing expired ones. Expiry is also checked on read, since TTL deletion can lag.

### Documentation

- **R296** The forms docs get a public forms section: open and confirmed, the scenario's waitlist, what the confirmation email says, the limits, `notify`, and what the owner sees.
- **R297** The docs say plainly that a public form collects personal data from people without a Passa account: the owner is responsible for saying on the page what the data is for, Passa keeps it until the owner deletes it, and the remove link lets people take themselves off.

## Security and quality requirements

- **Strangers can't make Passa a spam cannon.** Confirmation emails are limited per address and per IP (R285), say who asked and that the email can be ignored, and contain nothing a sender typed except the address itself. The form's own text in them is the submit label, which the owner wrote.
- **Nothing reveals whether an address is known.** The page answers the same for a new address, a known one, one over its email limit and a honeypot hit.
- **Link scanners can't confirm or remove.** Both need a POST from the page; the link only opens it.
- **The same origin checks as signed-in forms,** so other sites on the site domain can't post to a site's public form from a visitor's browser.
- **No identity crosses over.** A public form never reads or stores the viewer's site cookie, so a signed-in member's identity can't leak into a public form's responses.
- **Personal data of non-users** is kept only as responses the owner can read and delete, with a remove link for the person. Source IPs are never stored with responses.
- **Bounded:** every write is under a per-IP, per-site or per-form cap, and the site API's reserved concurrency caps what a flood can run.
- **Tests** for each requirement, including: a public form on a members-only page (refused at render); a cookie sent to a public form (ignored); a confirm link fetched by a scanner (nothing confirmed); a token used twice; an expired token; the email limits; the honeypot; the per-IP limit; the pending cap; `notify` past 10 an hour; remove after confirming.

## Design

```
landing page ─► GET  /_passa/api/forms/waitlist ─► the form (no cookie needed)
             ─► POST /_passa/api/forms/waitlist ─► checks (Origin, HX-Request, honeypot, IP limit, definition)
                   open:      RESP#open#<ulid> ─► notify
                   confirmed: PEND#<token hash> (TTL 24h) ─► mail function (if under the email limits)

email ─► GET  /_passa/api/forms/waitlist/confirm?t=… ─► a page with a button
      ─► POST /_passa/api/forms/waitlist/confirm     ─► RESP#<address> (replacing), PEND deleted ─► notify
      ─► POST /_passa/api/forms/waitlist/remove      ─► RESP#<address> and its PEND deleted
```

- **Render:** `access`, `confirm`, `notify` and `confirmed` in the form block, the `email` type, and the page-rule check (R271), using the rule render already has for each page.
- **The API:** the request path gains `/confirm` and `/remove`. Public forms skip the cookie step and run the IP limit first. The confirm and remove pages are small HTML pages the API renders with the site's CSP and no site layout, since the API can't render a site's theme.
- **Storage:** in the site data table, beside M8's items: `PEND#<sha256(token)>` (address, answers, expiry, `ttl`) and an `ADDR#<address>` index item pointing at the address's pending token, so a new answer replaces the old pending one and remove finds it; `RATE#ip#<hmac(ip)>#<window>` and `MAIL#<address>#<window>` counters with `ttl`. The HMAC key for IPs is a new field in the auth keys parameter, which the Keys custom resource fills (as `completeAuthSecrets` adds fields), read by the site API.
- **Mail:** the site API invokes the mail function asynchronously (`LambdaMailer`, as auth does), with a new message kind for confirmation and notify emails. The mail function's templates gain both.
- **Self-hosted (M9):** the same routes in the self-hosted server; the IP from the server's own connection or its trusted proxy header.

## Decisions

1. **Two kinds, not three modes.** `once`, `edit` and `many` describe what a known person may do. A public form either knows nobody (open) or knows a confirmed address (confirmed), so it gets its own small set of choices.
2. **Double opt-in through Passa's own mail,** not a code typed back into the page. A link works on any device, and the confirm page's button stops link scanners.
3. **Pending answers are invisible to owners.** An unconfirmed address is just something a stranger typed; showing it would let anyone put addresses in front of the owner.
4. **No CAPTCHA yet.** Rate limits, the honeypot, origin checks and the pending cap come first. A CAPTCHA means a third-party script on every page with a public form.
5. **A separate switch from forms,** because taking answers and sending mail for strangers is a bigger step than forms for people the site already trusts.
6. **Notify before webhooks.** An owner with a landing page needs to know someone signed up; a webhook is for passing it on, which comes next.

## Future work

Decided for this iteration, and left to grow later:

- **Joining a tier by signing up** (`join: <tier>`): a confirmed sign-up becomes a site member (M6), making a waitlist the way into a members-only site.
- **Tuning the limits:** pending answers expire after 24 hours, and confirmation emails are limited to 1 an hour and 3 a day per address. These are config (R290), to be adjusted from use.
- **The confirmation email's wording:** always Passa's, naming the site and form. Owners may later write its subject and opening line, within limits.
- **Who `notify` tells:** the site's owner only. A list of addresses, or co-owners once sites have them, later.

## Starting values

| Setting | Value |
| --- | --- |
| Pending answers expire | 24 hours |
| Confirmation emails per address and site | 1 an hour, 3 a day |
| Confirmation emails per IP | 20 an hour, across the deployment |
| Answers per IP and site | 5 a minute, 30 an hour |
| Pending answers per site | 1,000 |
| Open answers per site | 2,000 an hour |
| `notify` emails per site | 10 an hour, then an hourly summary |

## Delivery

1. Render: `access`, `confirm`, `notify`, `confirmed`, the `email` type and the page-rule check; `siteApi.publicForms` and its publishing refusal.
2. The API: public loading and answering, the honeypot and IP limits, open responses; the `CloudFront-Viewer-Address` forwarding; tested locally and in the integration tests.
3. Confirming: pending answers, tokens, the confirm and remove pages, the confirmation email and its limits, through the mail function.
4. `notify`, the owners' tools and CLI changes, the docs; deployed to dev and the demo.
5. Production: turn on `siteApi.publicForms`, and a real waitlist on a landing page.

## Done when

- The demo works on dev, and a real landing page in production takes confirmed sign-ups.
- Tested: every requirement above, and those in "Security and quality requirements".
