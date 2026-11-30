// The site API's forms (M8 R184–R189), against the edge's own checks, on the
// spec's family site: a public home page, and /family/ for the family tier.
import { createHmac } from 'node:crypto';
import { type FormDefinition, ruleId } from '@passa/render';
import { type Answers, MemoryEdgeStore, siteCookie, type SiteTiers, viewerTiers } from '@passa/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadEdgeForApi } from '../load.ts';
import { answer, type ApiDeps, type ApiRequest } from './forms.ts';

const NOW = Date.parse('2026-12-01T09:00:00Z');
const SITE = 'brave-otter-k3x9qm';
const VERSION = '01JB0000000000000000000000';
const HOST = `${SITE}.example.com`;
const ORIGIN = `https://${HOST}`;
const key = { kid: 'k1', secret: 'a'.repeat(64) };
const FAMILY = ruleId('/family/');

const field = (f: Partial<FormDefinition['fields'][number]> & Pick<FormDefinition['fields'][number], 'name' | 'type'>) => ({ label: f.name, required: false, ...f });
const lunch: FormDefinition = {
  id: 'lunch', mode: 'edit', page: '/family/lunch/', source: 'family/lunch.md', submit: 'Send', thanks: '<p>See you there.</p>\n',
  fields: [
    field({ name: 'attending', type: 'choice', label: 'Coming?', required: true, options: ['yes', 'no', 'maybe'] }),
    field({ name: 'guests', type: 'number', min: 0, max: 6, step: 1 }),
    field({ name: 'note', type: 'textarea', max: 20 }),
  ],
};
const dog: FormDefinition = { id: 'dog', mode: 'once', page: '/family/dog/', source: 'family/dog.md', submit: 'Name it', thanks: null, fields: [field({ name: 'name', type: 'text', max: 40, required: true })] };
const book: FormDefinition = { id: 'book', mode: 'many', page: '/', source: 'index.md', submit: 'Sign', thanks: null, fields: [field({ name: 'words', type: 'text', max: 200 })] };

let kvs: MemoryEdgeStore;
let stored: Map<string, { email: string; at: string; answers: Answers }[]>;
let refusal: Awaited<ReturnType<ApiDeps['data']['submit']>>;
let deps: ApiDeps;
const edge = loadEdgeForApi();

beforeEach(async () => {
  kvs = new MemoryEdgeStore();
  kvs.values.set('k:k1', key.secret);
  await kvs.put(SITE, { cur: VERSION, v: 1, r: [['/family/', 's', FAMILY], ['/', 'p']] } as never);
  stored = new Map();
  refusal = undefined;
  deps = {
    enabled: true,
    edge,
    options: { kvs, crypto: { createHmac: (a: string, k: string) => createHmac(a, k) }, sites: 'example.com', auth: 'https://auth.example.com' },
    now: () => NOW,
    forms: async (site, version) => (site === SITE && version === VERSION ? [lunch, dog, book] : []),
    data: {
      response: async (site, form, email) => stored.get(`${site}/${form}`)?.find((r) => r.email === email),
      submit: async ({ site, form, mode, email, answers, now }) => {
        if (refusal) return refusal;
        const list = stored.get(`${site}/${form}`) ?? [];
        const mine = list.findIndex((r) => r.email === email);
        if (mode === 'once' && mine >= 0) return 'answered';
        const response = { email, at: new Date(now).toISOString(), answers };
        if (mode === 'edit' && mine >= 0) list[mine] = response;
        else list.push(response);
        stored.set(`${site}/${form}`, list);
        return undefined;
      },
    },
    limits: { responseBytes: 16_384, formsPerSite: 50, responsesPerSite: 20_000, manyPerPerson: 100, perMinute: 10 },
  };
});

const member = (overrides: Partial<{ tiers: SiteTiers; accessVersion: number; expires: number; email: string; siteId: string }> = {}) =>
  siteCookie({ key, siteId: SITE, accessVersion: 1, expires: NOW / 1000 + 600, tiers: viewerTiers([FAMILY]), email: 'anna@example.com', ...overrides });

function req(form: string, extra: { method?: string; cookie?: string | null; body?: Record<string, string | string[]> | string; headers?: Record<string, string | undefined>; host?: string } = {}): ApiRequest {
  const method = extra.method ?? (extra.body === undefined ? 'GET' : 'POST');
  const params = new URLSearchParams();
  if (extra.body && typeof extra.body === 'object') for (const [k, v] of Object.entries(extra.body)) for (const one of [v].flat()) params.append(k, one);
  const cookie = extra.cookie === undefined ? member() : extra.cookie;
  return {
    method,
    host: extra.host ?? HOST,
    path: `/_passa/api/forms/${form}`,
    headers: { 'hx-request': 'true', 'sec-fetch-site': 'same-origin', 'hx-current-url': `${ORIGIN}/family/lunch/`, ...(method === 'POST' ? { origin: ORIGIN } : {}), ...extra.headers },
    cookies: cookie ? { '__Host-passa': cookie } : {},
    body: typeof extra.body === 'string' ? extra.body : params.toString(),
  };
}
const send = (r: ApiRequest) => answer(r, deps);

describe('a deployment without forms', () => {
  it('answers nothing, as for an unknown form', async () => {
    deps.enabled = false;
    expect(await send(req('lunch'))).toEqual({ status: 204, headers: { 'cache-control': 'no-store' } });
    expect(await send(req('lunch', { body: { attending: 'yes' } }))).toEqual({ status: 204, headers: { 'cache-control': 'no-store' } });
    expect(stored.size).toBe(0);
  });
});

describe('loading a form (R184)', () => {
  it('gives a member the empty form, from the definition, never cached', async () => {
    const r = await send(req('lunch'));
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject({ 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8' });
    expect(r.body).toContain('<form class="w-form-form" hx-post="/_passa/api/forms/lunch" hx-target="closest .w-form" hx-swap="innerHTML">');
    expect(r.body).toContain('<legend>Coming?</legend>');
    expect(r.body).toContain('<input type="radio" id="w-form-lunch-attending-0" name="attending" value="yes" required> yes');
    expect(r.body).toContain('<input type="number" id="w-form-lunch-guests" name="guests" min="0" max="6" step="1">');
    expect(r.body).toContain('<textarea id="w-form-lunch-note" name="note" rows="4" maxlength="20"></textarea>');
    expect(r.body).toContain('<button type="submit" class="w-form-submit">Send</button>');
  });

  it('fills an edit form with the viewer\'s answer, escaped, and shows a once form answered', async () => {
    stored.set(`${SITE}/lunch`, [{ email: 'anna@example.com', at: '', answers: { attending: 'maybe', guests: 2, note: '<b>"hi"</b>' } }]);
    const edit = (await send(req('lunch'))).body ?? '';
    expect(edit).toContain('value="maybe" checked');
    expect(edit).toContain('name="guests" min="0" max="6" step="1" value="2"');
    expect(edit).toContain('>&#60;b&#62;&#34;hi&#34;&#60;/b&#62;</textarea>');
    // Someone else's answer isn't theirs.
    expect((await send(req('lunch', { cookie: member({ email: 'ben@example.com' }) }))).body).not.toContain('checked');

    stored.set(`${SITE}/dog`, [{ email: 'anna@example.com', at: '', answers: { name: 'Rex <3' } }]);
    expect((await send(req('dog'))).body).toBe('<div class="w-form-answered"><p>You\'ve answered this.</p><dl class="w-form-answers"><dt>name</dt><dd>Rex &#60;3</dd></dl></div>');
  });

  it('gives a many form empty every time', async () => {
    stored.set(`${SITE}/book`, [{ email: 'anna@example.com', at: '', answers: { words: 'hello' } }]);
    expect((await send(req('book'))).body).not.toContain('hello');
  });
});

describe('who may answer (R188)', () => {
  const QUIET = { status: 204, headers: { 'cache-control': 'no-store' } };

  it('answers an unknown form, a forbidden one and a refused request identically', async () => {
    const answers = await Promise.all([
      send(req('nope')),
      send(req('lunch', { cookie: null })), // a stranger
      send(req('lunch', { cookie: member({ tiers: viewerTiers([ruleId('/other/')]) }) })), // no access to the page
      send(req('lunch', { cookie: member({ siteId: 'other-site-b2c3d4' }) })), // another site's cookie
      send(req('lunch', { headers: { 'hx-request': undefined } })),
      send(req('lunch', { headers: { 'sec-fetch-site': 'same-site' } })), // a sibling site
      send(req('lunch', { body: { attending: 'yes' }, headers: { origin: 'https://evil.example.com' } })),
      send(req('lunch', { body: { attending: 'yes' }, headers: { origin: undefined, 'sec-fetch-site': undefined } })),
      send(req('lunch', { body: { attending: 'yes' }, headers: { origin: 'null', 'sec-fetch-site': undefined } })),
      send(req('lunch', { body: { attending: 'yes' }, headers: { origin: 'null', 'sec-fetch-site': 'cross-site' } })),
      send(req('lunch', { method: 'PUT' })),
      send(req('lunch', { host: 'unknown-site-b2c3d4.example.com' })),
      send({ ...req('lunch'), path: '/_passa/api/forms/../lunch' }),
    ]);
    for (const a of answers) expect(a).toEqual(QUIET);
    expect(stored.size).toBe(0);
  });

  it('takes answers on a public page only from someone signed in to the site', async () => {
    expect(await send(req('book', { cookie: null }))).toEqual(QUIET);
    expect((await send(req('book', { body: { words: 'hi' }, cookie: null }))).status).toBe(204);
    // The owner opens everything.
    expect((await send(req('lunch', { cookie: member({ tiers: 'o', email: 'owner@example.com' }) }))).status).toBe(200);
  });

  it('stops a form that left the live version (R187)', async () => {
    await kvs.put(SITE, { cur: '01JB0000000000000000000001', v: 1, r: [['/family/', 's', FAMILY], ['/', 'p']] } as never);
    expect(await send(req('lunch'))).toEqual(QUIET);
  });

  it('sends a stale cookie through auth.\'s refresh, back to the page, whatever the form (M7 R175)', async () => {
    const stale = member({ expires: NOW / 1000 - 1 });
    const refresh = { status: 204, headers: { 'cache-control': 'no-store', 'hx-redirect': `https://auth.example.com/site/refresh?site=${SITE}&path=%2Ffamily%2Flunch%2F` } };
    expect(await send(req('lunch', { cookie: stale }))).toEqual(refresh);
    expect(await send(req('nope', { cookie: stale }))).toEqual(refresh);
    expect(await send(req('lunch', { cookie: member({ accessVersion: 0 }) }))).toEqual(refresh);
  });
});

describe('answering (R185, R186, R189)', () => {
  it('takes a POST from the site\'s own page whatever Origin the browser sends with it', async () => {
    // Chrome: the site's origin. Firefox, under the sites' no-referrer policy: null.
    // Browsers without fetch metadata: the origin, and no Sec-Fetch-Site.
    for (const headers of [{ origin: ORIGIN }, { origin: 'null' }, { origin: undefined }, { origin: ORIGIN, 'sec-fetch-site': undefined }]) {
      expect((await send(req('book', { body: { words: 'hi' }, headers }))).status, JSON.stringify(headers)).toBe(200);
    }
  });

  it('stores the answers with the cookie\'s email, never the request\'s, and thanks', async () => {
    const r = await send(req('lunch', { body: { attending: 'yes', guests: '2', note: ' Vegetarian ' } }));
    expect(r).toEqual({ status: 200, headers: { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8' }, body: '<div class="w-form-thanks"><p>See you there.</p>\n</div>' });
    expect(stored.get(`${SITE}/lunch`)).toEqual([{ email: 'anna@example.com', at: new Date(NOW).toISOString(), answers: { attending: 'yes', guests: 2, note: 'Vegetarian' } }]);
    // edit: the next answer replaces it.
    await send(req('lunch', { body: { attending: 'no' } }));
    expect(stored.get(`${SITE}/lunch`)?.map((s) => s.answers)).toEqual([{ attending: 'no' }]);
  });

  it('refuses what the definition doesn\'t allow with 422 and the form again, its problems beside their fields', async () => {
    const r = await send(req('lunch', { body: { attending: 'perhaps', guests: '7', note: 'x'.repeat(21) } }));
    expect(r.status).toBe(422);
    expect(r.body).toContain('<p class="w-form-problem" id="w-form-lunch-attending-problem">Choose one of the answers.</p>');
    expect(r.body).toContain('value="7" aria-invalid="true" aria-describedby="w-form-lunch-guests-problem">');
    expect(r.body).toContain('Enter 6 or less.');
    expect(r.body).toContain('Keep this to 20 characters.');
    // What was sent stays in the form, escaped.
    expect(r.body).toContain('value="7"');
    expect(stored.size).toBe(0);
  });

  it.each([
    [{ guests: '2' }, 'attending', 'Choose an answer.'],
    [{ attending: ['yes', 'no'] }, 'attending', 'Send one answer here.'],
    [{ attending: 'yes', guests: '1.5' }, 'guests', 'Enter a whole number.'],
    [{ attending: 'yes', guests: 'two' }, 'guests', 'Enter a number.'],
    [{ attending: 'yes', guests: '-1' }, 'guests', 'Enter 0 or more.'],
    [{ attending: 'yes', admin: 'true' }, '', 'This form changed since the page loaded.'],
    [{ attending: 'yes', email: 'ben@example.com' }, '', 'This form changed since the page loaded.'],
  ])('refuses %j', async (body, name, problem) => {
    const r = await send(req('lunch', { body }));
    expect(r.status).toBe(422);
    expect(r.body).toContain(name ? `id="w-form-lunch-${name}-problem">${problem}` : `<p class="w-form-problem" role="alert">${problem}`);
    expect(stored.size).toBe(0);
  });

  it('checks every field type', async () => {
    const all: FormDefinition = { ...book, id: 'all', mode: 'many', fields: [
      field({ name: 'one', type: 'text', max: 5, required: true }),
      field({ name: 'pick', type: 'choices', options: ['a', 'b', 'c'], max: 2 }),
      field({ name: 'ok', type: 'checkbox', required: true }),
      field({ name: 'maybe', type: 'checkbox' }),
      field({ name: 'day', type: 'date', min: '2026-12-01', max: '2026-12-31' }),
    ] };
    deps.forms = async () => [all];
    const sent = (body: Record<string, string | string[]>) => send(req('all', { body }));
    expect((await sent({ one: 'hi', pick: ['c', 'a'], ok: 'true', day: '2026-12-24' })).status).toBe(200);
    expect(stored.get(`${SITE}/all`)?.[0]?.answers).toEqual({ one: 'hi', pick: ['a', 'c'], ok: true, maybe: false, day: '2026-12-24' });
    const problems = (await sent({ one: 'a\nb', pick: ['a', 'b', 'c'], day: '2026-11-30' })).body ?? '';
    expect(problems).toContain('Keep this to one line.');
    expect(problems).toContain('Choose at most 2.');
    expect(problems).toContain('Tick this to send the form.');
    expect(problems).toContain('Enter 2026-12-01 or later.');
    expect((await sent({ one: 'toolong', ok: 'true', pick: 'd', day: '2026-02-30' })).body).toMatch(/Keep this to 5 characters[\s\S]*Choose from the answers given[\s\S]*Enter a date/);
  });

  it('shows a once form answered when it was answered first elsewhere', async () => {
    stored.set(`${SITE}/dog`, [{ email: 'anna@example.com', at: '', answers: { name: 'Rex' } }]);
    const r = await send(req('dog', { body: { name: 'Fido' } }));
    expect(r.status).toBe(200);
    expect(r.body).toContain('You\'ve answered this.');
    expect(r.body).toContain('<dd>Rex</dd>');
  });

  it('says which limit refused an answer (R192)', async () => {
    refusal = 'rate';
    const r = await send(req('book', { body: { words: 'hi' } }));
    expect(r.status).toBe(422);
    expect(r.body).toContain('You&#39;ve sent a lot of answers in the last minute.');
    refusal = undefined;
    const big = await send(req('book', { body: { words: 'x'.repeat(20_000) } }));
    expect(big.status).toBe(422);
    expect(big.body).toContain('Your answers are too long to send.');
  });
});
