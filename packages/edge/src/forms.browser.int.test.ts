// Forms in real browsers (M8 early checks): HTMX loads and posts the form
// under the sites' CSP (form-action 'none', connect-src 'self'), with the
// Origin and fetch metadata each engine really sends (Firefox sends Origin:
// null under the sites' no-referrer policy), and swaps the API's 422 answers
// in. In Chrome, and in Playwright's Firefox when it's installed (npx
// playwright install firefox). Not WebKit: it keeps no Secure cookies on
// http://localhost, so it can't sign in to the local stack; it's checked on
// dev, over HTTPS.
import { addUser } from '@passa/mcp/testing';
import { type Browser, type BrowserType, chromium, firefox } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Stack, startStack } from './testing.ts';

let stack: Stack;
let siteUrl = '';

const ENGINES: [string, BrowserType, Parameters<BrowserType['launch']>[0]][] = [
  ['chrome', chromium, process.env.PASSA_TEST_CHROME ? { executablePath: process.env.PASSA_TEST_CHROME } : { channel: 'chrome' }],
  ['firefox', firefox, {}],
];

beforeAll(async () => {
  stack = await startStack();
  await addUser(stack.env, { id: 'alice' });
  const text = (path: string, body: string) => ({ path, content: new TextEncoder().encode(body) });
  const site = await stack.publisher.publish({ userId: 'alice' }, {
    title: 'Lunch',
    content: { files: [
      text('_site.yml', 'title: Lunch\naccess:\n  /: [public]\n'),
      text('index.md', '# Lunch\n\n```login\nshow_user: true\n```\n\n```form\nid: lunch\nmode: edit\nthanks: See you there.\nfields:\n  - { name: attending, label: Coming?, type: choice, options: [yes, no], required: true }\n  - { name: guests, label: Guests, type: number, min: 0, max: 6 }\n```\n'),
    ] },
    confirmPublic: true,
  });
  siteUrl = site.url;
});

afterAll(() => stack?.close());

const linkFor = (email: string) => /(http:\/\/localhost:\d+\/signin\/continue#t=[A-Za-z0-9_-]+)/.exec(stack.sent.filter((e) => e.to === email).at(-1)?.text ?? '')?.[1] ?? '';

describe.each(ENGINES)('a form in %s', (name, type, options) => {
  let browser: Browser | undefined;

  beforeAll(async () => {
    browser = await type.launch(options).catch(() => undefined);
  });

  afterAll(() => browser?.close());

  it('loads, refuses with problems beside the fields, takes an answer, and comes back filled', { timeout: 60_000 }, async (ctx) => {
    if (!browser) return ctx.skip();
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const violations: string[] = [];
    page.on('console', (m) => {
      if (/Content[- ]Security[- ]Policy|CSP/i.test(m.text())) violations.push(m.text());
    });

    // A stranger: the sign-in link, no form.
    await page.goto(siteUrl);
    await page.waitForSelector('.w-form a.passa-login-link');
    expect(await page.locator('.w-form form').count()).toBe(0);

    // Signed in from the page, the form loads in its place.
    await page.click('.w-form a.passa-login-link');
    await page.fill('#email', 'alice@example.com');
    await page.click('button:has-text("Email me a link")');
    await page.waitForSelector('text=Check your email');
    await page.goto(linkFor('alice@example.com'));
    await page.click('button:has-text("Continue")');
    await page.waitForURL(siteUrl);
    await page.waitForSelector('.w-form form.w-form-form');

    // The server's own checks: the browser's are taken away to reach them.
    await page.check('input[name="attending"][value="yes"]');
    await page.evaluate("document.querySelector('input[name=guests]').removeAttribute('max')");
    await page.fill('input[name="guests"]', '9');
    await page.click('button.w-form-submit');
    await page.waitForSelector('.w-form .w-form-problem');
    expect(await page.textContent('.w-form .w-form-problem')).toBe('Enter 6 or less.');
    expect(await page.inputValue('input[name="guests"]')).toBe('9');

    await page.fill('input[name="guests"]', '2');
    await page.click('button.w-form-submit');
    await page.waitForSelector('.w-form .w-form-thanks');
    expect((await page.textContent('.w-form-thanks'))?.trim()).toBe('See you there.');
    expect(await stack.env.siteData.response(siteUrl.match(/\/\/([^.]+)\./)?.[1] ?? '', 'lunch', 'alice@example.com')).toMatchObject({ answers: { attending: 'yes', guests: 2 } });

    // edit: the next visit shows the answer.
    await page.reload();
    await page.waitForSelector('.w-form form.w-form-form');
    expect(await page.inputValue('input[name="guests"]')).toBe('2');
    expect(await page.isChecked('input[name="attending"][value="yes"]')).toBe(true);
    expect(violations, `${name}: ${violations.join('\n')}`).toEqual([]);
    await context.close();
  });
});
