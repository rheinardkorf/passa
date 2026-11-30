// Forms in render (M8 R180–R183), on the spec's family site.
import { describe, expect, it } from 'vitest';
import { FORM_LIMITS, FORMS_FILE, formsFile, HTMX, parseForm, REFUSING, render, ruleId, type Source } from './index.ts';

const site = { path: '_site.yml', content: 'title: Family\ntiers: [family]\naccess:\n  /: [public]\n  /family/: [family]\n' };
const RSVP = `id: lunch
mode: edit
submit: Send
thanks: Thanks, **see you** there.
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
    max: 500`;
const page = (path: string, block: string, before = '# Lunch\n\n') => ({ path, content: `${before}\`\`\`form\n${block}\n\`\`\`\n` });

const build = (sources: Source[]) => {
  const result = render({ sources, siteUrl: 'https://family.example/' });
  return { ...result, html: (path: string) => result.pages.find((p) => p.path === path)?.html ?? '', kinds: result.problems.map((p) => p.kind) };
};
const problemOf = (block: string) => {
  const parsed = parseForm(block);
  return 'problem' in parsed ? parsed.problem : undefined;
};

describe('the form block (M8 R180, R183)', () => {
  it('writes a placeholder the API fills, with the page\'s rule, and publishes the definition', () => {
    const r = build([site, { path: 'index.md', content: '# Home' }, page('family/lunch.md', RSVP)]);
    expect(r.problems).toEqual([]);
    const html = r.html('family/lunch/index.html');
    expect(html).toContain(`<div class="w-form" hx-get="/_passa/api/forms/lunch" hx-trigger="load" hx-swap="innerHTML" data-passa-rule="${ruleId('/family/')}"><a class="passa-login-link" href="/_passa/signin?path=%2Ffamily%2Flunch%2F">Sign in to answer</a></div>`);
    // The page loads HTMX; the definition isn't in it.
    expect(html).toContain(`src="${HTMX}"`);
    expect(html).not.toContain('How many with you');
    expect(r.forms).toEqual([{
      id: 'lunch', mode: 'edit', page: '/family/lunch/', source: 'family/lunch.md', submit: 'Send',
      thanks: '<p>Thanks, <strong>see you</strong> there.</p>\n',
      fields: [
        { name: 'attending', type: 'choice', label: 'Coming?', required: true, options: ['yes', 'no', 'maybe'] },
        { name: 'guests', type: 'number', label: 'How many with you?', required: false, min: 0, max: 6, step: 1 },
        { name: 'note', type: 'textarea', label: 'Anything we should know?', required: false, max: 500 },
      ],
    }]);
    expect(FORMS_FILE).toBe('_passa/forms.json');
    expect(JSON.parse(formsFile(r.forms ?? []))).toEqual({ forms: r.forms });
  });

  it('takes defaults: once, Send, labels from names, the types\' own limits, no thanks', () => {
    const r = build([site, page('index.md', 'id: hello\nfields:\n  - { name: words, type: text }\n  - { name: essay, type: textarea }')]);
    expect(r.problems).toEqual([]);
    expect(r.forms).toEqual([{ id: 'hello', mode: 'once', page: '/', source: 'index.md', submit: 'Send', thanks: null, fields: [
      { name: 'words', type: 'text', label: 'words', required: false, max: FORM_LIMITS.text.default },
      { name: 'essay', type: 'textarea', label: 'essay', required: false, max: FORM_LIMITS.textarea.default },
    ] }]);
    // A public page's form carries no rule mark.
    expect(r.html('index.html')).toContain('<div class="w-form" hx-get="/_passa/api/forms/hello" hx-trigger="load" hx-swap="innerHTML"><a');
  });

  it('shows the block\'s own fallback, as Markdown, instead of the sign-in link', () => {
    const r = build([site, page('index.md', `${RSVP}\nfallback: Family, [[about|sign in]] to RSVP.`), { path: 'about.md', content: '# About' }]);
    expect(r.html('index.html')).toContain('><p>Family, <a href="/about/" class="wikilink">sign in</a> to RSVP.</p>\n</div>');
  });

  it('keeps every field type and its limits', () => {
    const parsed = parseForm(`id: all
fields:
  - { name: a, type: text, max: 1000, required: true }
  - { name: b, type: number, min: -2.5, max: 10, step: 0.5 }
  - { name: c, type: choices, options: [1, true, red], max: 2 }
  - { name: d, type: checkbox, required: true }
  - { name: e, type: date, min: 2026-12-01, max: "2026-12-31" }`);
    expect(parsed).toMatchObject({ form: { fields: [
      { name: 'a', type: 'text', max: 1000, required: true },
      { name: 'b', type: 'number', min: -2.5, max: 10, step: 0.5 },
      { name: 'c', type: 'choices', options: ['1', 'true', 'red'], max: 2 },
      { name: 'd', type: 'checkbox', required: true },
      { name: 'e', type: 'date', min: '2026-12-01', max: '2026-12-31' },
    ] } });
  });

  it('follows the form\'s own page: a form in a fragment is answered under the fragment\'s path', () => {
    const r = build([site, { path: 'index.md', content: '# Home\n\n```fragment\nsrc: [[family/rsvp]]\n```\n' },
      page('family/rsvp.md', RSVP, '---\nfragment: true\n---\n')]);
    expect(r.problems).toEqual([]);
    expect(r.forms?.[0]?.page).toBe('/family/rsvp/');
  });

  it('publishes no forms file for a site without forms', () => {
    expect(build([site, { path: 'index.md', content: '# Home' }]).forms).toBeUndefined();
  });
});

describe('refused forms (M8 R182)', () => {
  it('is a refusing problem, and the block leaves nothing on the page', () => {
    const r = build([site, page('index.md', 'mode: edit\nfields: [{ name: a, type: text }]')]);
    expect(r.problems).toEqual([{ kind: 'form', source: 'index.md', message: 'a form block needs an id, such as id: lunch' }]);
    expect(REFUSING.has('form')).toBe(true);
    expect(r.html('index.html')).not.toContain('w-form');
    expect(r.forms).toBeUndefined();
  });

  it('refuses one id twice in the site, on one page or two', () => {
    const block = 'id: lunch\nfields: [{ name: a, type: text }]';
    expect(build([site, page('a.md', block), page('b.md', block)]).problems.map((p) => p.message))
      .toEqual(['form lunch is on a.md and b.md: a form\'s id is unique in the site']);
    expect(build([site, { path: 'a.md', content: `\`\`\`form\n${block}\n\`\`\`\n\n\`\`\`form\n${block}\n\`\`\`\n` }]).problems.map((p) => p.message))
      .toEqual(['form lunch is on a.md twice: a form\'s id is unique in the site']);
  });

  it.each([
    ['- a list', 'a form block holds id, mode and fields, as YAML'],
    ['id: [', 'a form block isn\'t valid YAML'],
    ['id: Lunch\nfields: [{ name: a, type: text }]', 'form Lunch: an id is lowercase letters, digits and -'],
    [`id: ${'a'.repeat(65)}\nfields: [{ name: a, type: text }]`, 'at most 64 characters'],
    ['id: x\nmode: twice\nfields: [{ name: a, type: text }]', 'form x: its mode is once, edit, many, not twice'],
    ['id: x\nfeilds: []', 'form x: feilds isn\'t a setting a form has'],
    ['id: x', 'form x: it needs fields, a list of at least one'],
    ['id: x\nfields: []', 'it needs fields'],
    [`id: x\nfields:\n${Array.from({ length: 31 }, (_, i) => `  - { name: f${i}, type: text }`).join('\n')}`, 'it has 31 fields; a form has at most 30'],
    ['id: x\nsubmit: ""\nfields: [{ name: a, type: text }]', 'its submit text is 1 to 60 characters'],
    ['id: x\nthanks: [a]\nfields: [{ name: a, type: text }]', 'its thanks is Markdown text'],
    ['id: x\nfields: [hello]', 'form x: field 1 isn\'t a map'],
    ['id: x\nfields: [{ type: text }]', 'form x: field 1: a name starts with a lowercase letter'],
    ['id: x\nfields: [{ name: Name, type: text }]', 'field Name: a name starts with a lowercase letter'],
    [`id: x\nfields: [{ name: a${'b'.repeat(40)}, type: text }]`, 'at most 40 characters'],
    ['id: x\nfields: [{ name: email, type: text }]', 'field email: email, at, id are kept for Passa'],
    ['id: x\nfields: [{ name: a, type: text }, { name: a, type: text }]', 'two fields are named a'],
    ['id: x\nfields: [{ name: a, type: color }]', 'field a: its type is text, textarea, number, choice, choices, checkbox, date, not color'],
    ['id: x\nfields: [{ name: a }]', 'not missing'],
    ['id: x\nfields: [{ name: a, type: text, options: [b] }]', 'field a: a text field doesn\'t take options (it takes name, type, label, required, max)'],
    ['id: x\nfields: [{ name: a, type: text, requried: true }]', 'doesn\'t take requried'],
    ['id: x\nfields: [{ name: a, type: text, label: "" }]', 'its label is 1 to 200 characters'],
    ['id: x\nfields: [{ name: a, type: text, required: yes }]', 'required is true or false'],
    ['id: x\nfields: [{ name: a, type: text, max: 1001 }]', 'max is a whole number of characters, 1 to 1000'],
    ['id: x\nfields: [{ name: a, type: textarea, max: 8001 }]', '1 to 8000'],
    ['id: x\nfields: [{ name: a, type: text, max: 0 }]', 'max is a whole number'],
    ['id: x\nfields: [{ name: a, type: number, min: lots }]', 'field a: min is a number'],
    ['id: x\nfields: [{ name: a, type: number, max: 1e16 }]', 'max is a number'],
    ['id: x\nfields: [{ name: a, type: number, min: 5, max: 1 }]', 'min is more than max'],
    ['id: x\nfields: [{ name: a, type: number, step: 0 }]', 'step is a number above 0'],
    ['id: x\nfields: [{ name: a, type: choice }]', 'field a: a choice field needs options, a list'],
    ['id: x\nfields: [{ name: a, type: choice, options: [] }]', 'needs options'],
    [`id: x\nfields: [{ name: a, type: choice, options: [${Array.from({ length: 51 }, (_, i) => `o${i}`).join(', ')}] }]`, 'at most 50 options'],
    ['id: x\nfields: [{ name: a, type: choice, options: [b, b] }]', 'options are listed twice'],
    ['id: x\nfields: [{ name: a, type: choice, options: [b, { c: d }] }]', 'each option is text'],
    ['id: x\nfields: [{ name: a, type: choices, options: [b, c], max: 3 }]', 'max is how many options may be picked, 1 to 2'],
    ['id: x\nfields: [{ name: a, type: date, min: tomorrow }]', 'field a: min is a date, such as 2026-12-24'],
    ['id: x\nfields: [{ name: a, type: date, max: "2026-02-30" }]', 'max is a date'],
    ['id: x\nfields: [{ name: a, type: date, min: 2026-12-02, max: 2026-12-01 }]', 'min is after max'],
  ])('refuses %j', (block, message) => {
    expect(problemOf(block)).toContain(message);
  });
});
