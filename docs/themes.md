---
title: Themes
description: A theme is a few files in the site — Mustache layouts and CSS — so you write it like any other content.
access: public
---

# Themes

Passa renders Markdown sites with a plain default theme. A theme of your own is just files in the site:

```
_layouts/default.html     the layout for every page
_layouts/home.html        optional: the home page
_layouts/deck.html        optional: slides
_layouts/card.html        optional: the social card
_layouts/partials/*.html  pieces shared between layouts
_layouts/widgets/*.html   optional: how widgets render
theme.css                 CSS, fonts and images, at any path
```

A theme with only `default.html` is complete. Other layouts are chosen by a page's `layout:` front matter, its kind (`note` or `essay`, by length), or the generated pages they're for (the home page, tag pages).

## Layouts

Layouts are [Mustache](https://mustache.github.io/mustache.5.html) templates: plain HTML with values, sections and partials, and no code.

```html
<!doctype html>
<html lang="{{lang}}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{title}} · {{site.title}}</title>
  <link rel="stylesheet" href="/theme.css">
</head>
<body>
  <nav>{{#nav}}<a href="{{url}}"{{#current}} aria-current="page"{{/current}}>{{title}}</a>{{/nav}}</nav>
  <main>
    {{#showTitle}}<h1>{{title}}</h1>{{/showTitle}}
    {{{content}}}
  </main>
</body>
</html>
```

Every layout gets the page (`title`, `content`, `date`, `tags`, `toc`, …), lists of pages (`pages`, `recent`, `related`, `prev` and `next`, `backlinks`), and the site's settings (`site.title`, `nav`, …). Lists only ever include pages the visitor is allowed to see.

## Fragments, sign-in, forms and links readers can't follow

A layout of your own has to load HTMX for [[Fragments and sign-in]] and [[Forms]] to work. Layouts get `htmx`, the address of Passa's copy, only on pages that embed a fragment or have a login block or a form. Put this once, near the end of `<body>`, and never load HTMX any other way:

```html
{{#htmx}}<script src="{{htmx}}"></script>{{/htmx}}
```

The blocks use these classes, plus any `class` the page gives them:

| Class | What it is |
| --- | --- |
| `.passa-embed` | A fragment's place on the page, holding its fallback until it loads |
| `.passa-fragment` | The fragment, once loaded, inside its `.passa-embed` |
| `.passa-login` | A login block, holding `a.passa-login-link`, or once signed in `span.passa-login-who` |
| `.w-form` | A form's place on the page, holding its fallback until the form loads |
| `.w-form-form` | The form: a `.w-form-field` for each field (plus `.w-form-text`, `.w-form-number` and so on, by type), a `label`, or a `fieldset` and `legend` for choices, and `button.w-form-submit` |
| `.w-form-problem` | Why an answer was refused, beside its field (the field gets `aria-invalid`), or above the form for the whole form |
| `.w-form-thanks` | Shown after sending: the form's `thanks` |
| `.w-form-answered` | A `once` form already answered: "You've answered this", and a `dl.w-form-answers` |

Forms' markup is Passa's own, the same on every site: style it by these classes. Style a fragment from the embedding page's CSS, by the class the page gives its block (`.family-cards .passa-fragment ul`), so it fits wherever it lands. Fragments never use a layout.

Links to pages that aren't public carry a `data-passa-rule` attribute, so a theme can style or hide links some readers can't follow. Hiding them doesn't protect anything: the pages themselves are checked on every request.

## Rules

- Pages are served with a strict Content Security Policy: scripts, styles and fonts come from the site or a few public CDNs, images from the site itself, and pages can make requests only to their own site (as fragments and forms do).
- Every layout is a complete HTML document, and works at phone width.
- Support light and dark colour schemes.

## The theme guide

The full contract — every value a layout gets, the HTML of each widget, the rules, and the social card format — is the theme guide. It's written so agents can build themes from it:

- An agent connected to Passa reads it with the `theme_guide` tool.
- In a terminal, `passa theme guide` prints it.

Ask an agent for a theme in a few words ("a dark, editorial theme with a serif headline font") and it can build one from the guide, then preview it with `passa serve`.
