---
title: Forms
description: "Ask the people a site is for to answer something: RSVPs, suggestions, a guestbook. Read the answers from the CLI or an agent."
access: public
---

# Forms

A form block puts a form on a Markdown page. People signed in to the site who can open the page answer it; their answers are stored for the site, and you read them with `passa responses`, as a spreadsheet, or through an agent. A form can take one answer per person, let people see and change their answer, or take as many as they like.

Forms are for the people a site already knows: members, people it's shared with, and you. Someone who isn't signed in sees a sign-in link where the form would be. There are no anonymous forms yet.

## An example

A family site, with an RSVP on a page only the `family` tier opens. `family/lunch.md`:

````markdown
# Lunch

```form
id: lunch
mode: edit
thanks: Thanks, see you there.
fields:
  - name: attending
    label: Coming?
    type: choice
    options: [yes, no, maybe]
    required: true
  - name: guests
    label: How many with you?
    type: number
    min: 0
    max: 6
  - name: note
    label: Anything we should know?
    type: textarea
    max: 500
```
````

A family member opens the page, answers, and sees "Thanks, see you there." Coming back later, they see the form filled with their answer, and can change it. You read the answers:

```sh
passa responses family lunch
passa responses family lunch --csv > lunch.csv
```

## The form block

| Setting | What it does |
| --- | --- |
| `id` | The form's name: lowercase letters, digits and `-`, unique in the site. Required. Answers are stored under it, so a form can move to another page and keep them |
| `mode` | `once` (the default): one answer each, shown back as "You've answered this". `edit`: one answer each, shown again in the form, and changeable. `many`: as many answers as people like, an empty form each time |
| `fields` | The questions, a list of up to 30. Required |
| `submit` | The button's text. "Send" by default |
| `thanks` | Markdown shown after someone sends their answer |
| `fallback` | Markdown shown in the form's place to people who can't answer it. A "Sign in to answer" link by default |

The `id` is in the page's source, so anyone who can open the page can see it, though not the answers. Don't put anything private in it.

## Fields

Every field has a `name`, the key its answer is stored under: a lowercase letter, then letters, digits and `_`, up to 40 characters, and not `email`, `at` or `id`. Each also takes a `label` (the question as people read it; the name by default) and `required` (`true` or `false`, the default).

| Type | What people give | Limits |
| --- | --- | --- |
| `text` | One line | `max` characters: 200 by default, up to 1,000 |
| `textarea` | Several lines | `max` characters: 2,000 by default, up to 8,000 |
| `number` | A number | `min`, `max`, and `step` (1 by default, so whole numbers) |
| `choice` | One of `options` | `options`, a list of up to 50. Required |
| `choices` | Some of `options` | `options`, and `max` picks |
| `checkbox` | Ticked or not | With `required: true`, it must be ticked |
| `date` | A date | `min` and `max`, such as `2026-12-24` |

Publishing refuses a form it can't use, and says why: a missing or repeated `id`, an unknown type, a setting a field doesn't take (a misspelt `requried`, say), options listed twice. `passa check --include-private` reports the same.

## Who can answer

Someone can answer a form when they're signed in to the site and can open the page it's on, the same rules as for the page itself (see [[Access]]). A form on a public page can be read by anyone, but only answered by people signed in: members, people it's shared with, and you. Taking a form's page away from someone, by removing them from a tier or unsharing, stops them answering from their next request; what they sent before stays until you delete it.

The answers are checked by Passa against the form as you published it, never against the page in someone's browser: a changed page can't add a field, raise a limit or answer as someone else. The email stored with an answer is the one they signed in with.

## Reading and deleting answers

| Command | What it does |
| --- | --- |
| `passa forms <site>` | The site's forms: each one's mode, page and number of responses, and any taken off the site that still have responses |
| `passa responses <site> <form>` | Every response: who sent it, when, and their answers |
| `passa responses <site> <form> --csv` | The same as CSV, one row per response and a column per field, for a spreadsheet |
| `passa responses delete <site> <form> --email <email>` | Deletes one person's responses, for instance when they ask you to |
| `passa responses delete <site> <form>` | Deletes every response to the form |

Agents do the same with `list_forms`, `list_responses` and `delete_responses` (see [[Agents and MCP]]). Only the site's owner can read or delete its responses.

Answers are kept until you delete them, or delete the site, which deletes them with it. Changing a form doesn't change answers already sent: they keep the fields they were sent with, and `passa responses` shows those too. A form taken off the site stops taking answers, and keeps the ones it has.

In the CSV, text a spreadsheet would treat as a formula (anything starting with `=`, `+`, `-` or `@`) starts with a `'`, so opening the file never runs anything someone typed.

## Limits

| Limit | Value |
| --- | --- |
| One response | 16 KB |
| Forms with responses, per site | 50 |
| Responses, per site | 20,000 |
| A person's responses to one `many` form | 100 |
| Responses one person sends a site | 10 a minute |

When a limit is reached, the form says which. Deleting responses frees room. A deployment's admins can change these in its config (`forms`).

## Turning forms on

Forms are off unless a deployment's admins turn them on, in `config.yml`:

```yaml
siteApi:
  forms: true
```

or for one stage, such as `stages.dev.siteApi.forms: true`, then deploy. While forms are off, Passa doesn't deploy what answers them, and refuses to publish a page with a form block, saying why. Turning them off again keeps the answers already sent, which owners can still read and delete. The limits above are `forms` in the same file.

The function that answers forms has 10 concurrent runs reserved (`siteApi.reservedConcurrency`), which is also the most it can run at once. That keeps calls made straight to its address, which it refuses but still runs, from using the account's whole Lambda concurrency. AWS keeps 100 of an account's concurrency unreserved, so new accounts, which start at 10, need their "Concurrent executions" quota raised in Service Quotas first; the deploy fails until then.

## How it works

The page holds only the form's place and its fallback. Once the page loads, it asks Passa for the form, which Passa builds from the form as published: empty, or filled with the person's answer. Sending it goes to Passa the same way, at the site's own address, `/_passa/api/forms/<id>`. People who can't answer get nothing back, so the fallback stays; Passa answers the same whether the form doesn't exist or they can't answer it, so nobody can find out which forms a site has.

Pages with a form load HTMX, as pages with fragments do (see [[Fragments and sign-in]]), and forms need scripts to work. For their classes, see [[Themes]].

`passa serve` shows a form's fallback, as a stranger would see it: previews have no sign-in, and nowhere to send answers to.
