import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearUrl, type EdgeRecord, FRAGMENT_MARK, handoffUrl, MemoryEdgeStore, NAME_PATTERN, newSiteId, ruleId, SITE_ID_PATTERN, siteCookie, type SiteTiers, viewerTiers } from '@passa/shared';
import { HTMX } from '@passa/render';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { functionCode, MAX_FUNCTION_BYTES, responseFunctionCode } from './build.ts';
import { type EdgeRequest, type EdgeResponse, type Handle, isResponse, loadHandler, loadMinifiedHandler, loadViewerResponse } from './load.ts';

let handle: Handle;
const crypto = { createHmac: (a: string, k: string) => createHmac(a, k) };
const NOW = Date.parse('2026-10-29T00:00:00Z');
const now = NOW / 1000;
const SITE = 'brave-otter-k3x9qm';
const VERSION = '01JB0000000000000000000000';
const key = { kid: 'k1', secret: 'a'.repeat(64) };
let kvs: MemoryEdgeStore;

beforeEach(async () => {
  kvs = new MemoryEdgeStore();
  kvs.values.set('k:k1', key.secret);
  await kvs.put(SITE, { cur: VERSION, v: 1, r: [] });
});

function request(uri: string, extra: { host?: string; cookie?: string; query?: Record<string, string>; headers?: Record<string, string> } = {}): { request: EdgeRequest } {
  const querystring = Object.fromEntries(Object.entries(extra.query ?? {}).map(([k, value]) => [k, { value }]));
  return {
    request: {
      method: 'GET',
      uri,
      querystring,
      headers: { host: { value: extra.host ?? `${SITE}.example.com` }, ...Object.fromEntries(Object.entries(extra.headers ?? {}).map(([k, value]) => [k, { value }])) },
      cookies: extra.cookie ? { '__Host-passa': { value: extra.cookie } } : {},
    },
  };
}

const domains = { sites: 'example.com', auth: 'https://auth.example.com' };
const run = (event: { request: EdgeRequest }) => handle(event, { kvs, crypto, now: NOW, ...domains });
const cookie = (overrides: Partial<{ siteId: string; accessVersion: number; expires: number; key: typeof key; tiers: SiteTiers; email: string }> = {}) =>
  siteCookie({ key, tiers: 'o', siteId: SITE, accessVersion: 1, expires: now + 600, email: 'owner@example.com', ...overrides });

async function response(event: { request: EdgeRequest }): Promise<EdgeResponse> {
  const result = await run(event);
  if (!isResponse(result)) throw new Error(`expected a response, got a rewrite to ${result.uri}`);
  return result;
}

async function rewrite(event: { request: EdgeRequest }): Promise<string> {
  const result = await run(event);
  if (isResponse(result)) throw new Error(`expected a rewrite, got ${result.statusCode}`);
  return result.uri;
}

const signinFor = (path: string) => `https://auth.example.com/site/signin?site=${SITE}&path=${encodeURIComponent(path)}`;

// The handler's tests run on its source and on the code CloudFront gets,
// minified (M7), so a minifier slip can't ship unnoticed.
describe.each([['source', async () => loadHandler()], ['minified build', loadMinifiedHandler]] as const)('the handler (%s)', (_name, load) => {
  beforeAll(async () => {
    handle = await load();
  });

  describe('with a valid site cookie', () => {
    it('rewrites to the current version, with index.html for folders (R11, R13)', async () => {
      const c = cookie();
      expect(await rewrite(request('/', { cookie: c }))).toBe(`/${SITE}/${VERSION}/index.html`);
      expect(await rewrite(request('/docs/', { cookie: c }))).toBe(`/${SITE}/${VERSION}/docs/index.html`);
      expect(await rewrite(request('/docs', { cookie: c }))).toBe(`/${SITE}/${VERSION}/docs/index.html`);
      expect(await rewrite(request('/css/site.css', { cookie: c }))).toBe(`/${SITE}/${VERSION}/css/site.css`);
    });

    it('follows the edge record when the current version changes', async () => {
      await kvs.put(SITE, { cur: '01JB1111111111111111111111', v: 1, r: [] });
      expect(await rewrite(request('/', { cookie: cookie() }))).toBe(`/${SITE}/01JB1111111111111111111111/index.html`);
    });

    it('strips cookies and query strings before the origin', async () => {
      const result = (await run({ ...request('/', { cookie: cookie(), query: { a: '1' } }) })) as EdgeRequest;
      expect(result.cookies).toEqual({});
      expect(result.querystring).toEqual({});
    });
  });

  describe('without a valid cookie (R10, R12)', () => {
    it('redirects to sign in', async () => {
      const r = await response(request('/docs/a.html'));
      expect(r.statusCode).toBe(302);
      expect(r.headers.location?.value).toBe(signinFor('/docs/a.html'));
      expect(r.headers['cache-control']?.value).toBe('no-store');
    });

    it('refuses cookies that are expired, for another site, from an older access version, or forged', async () => {
      await kvs.put('quiet-river-m7wp2c', { cur: VERSION, v: 1, r: [] });
      const bad = [
        cookie({ expires: now - 1 }),
        cookie({ siteId: 'quiet-river-m7wp2c' }),
        cookie({ accessVersion: 0 }),
        cookie({ key: { kid: 'k1', secret: 'b'.repeat(64) } }),
        cookie({ key: { kid: 'k9', secret: key.secret } }),
        cookie().replace(/.$/, (c) => (c === '0' ? '1' : '0')),
        'garbage',
      ];
      for (const c of bad) expect((await response(request('/', { cookie: c }))).headers.location?.value, c).toBe(signinFor('/'));
    });

    it('treats a site with no edge record exactly like a private one', async () => {
      const missing = 'calm-heron-zzzzzz';
      const r = await response(request('/', { host: `${missing}.example.com` }));
      expect(r.headers.location?.value).toBe(`https://auth.example.com/site/signin?site=${missing}&path=%2F`);
      // Even with a cookie that would be valid if the site existed.
      const c = siteCookie({ key, tiers: 'o', siteId: missing, accessVersion: 1, expires: now + 600 });
      expect((await response(request('/', { host: `${missing}.example.com`, cookie: c }))).statusCode).toBe(302);
    });
  });

  describe('public paths (M2 R32, R33, R39)', () => {
    const rules = (r: unknown) => kvs.put(SITE, { cur: VERSION, v: 1, r } as never);

    it('serves a public site without a cookie, stripping cookies and query strings', async () => {
      await rules([['/', 'p']]);
      expect(await rewrite(request('/'))).toBe(`/${SITE}/${VERSION}/index.html`);
      expect(await rewrite(request('/css/site.css'))).toBe(`/${SITE}/${VERSION}/css/site.css`);
      const result = (await run(request('/', { cookie: 'anything', query: { a: '1' } }))) as EdgeRequest;
      expect([result.cookies, result.querystring]).toEqual([{}, {}]);
    });

    it('serves the site\'s own /.well-known/ folder, under the rules like any other (RFC 8615)', async () => {
      await rules([['/.well-known/', 'p']]);
      expect(await rewrite(request('/.well-known/security.txt'))).toBe(`/${SITE}/${VERSION}/.well-known/security.txt`);
      expect(await rewrite(request('/.well-known/'))).toBe(`/${SITE}/${VERSION}/.well-known/index.html`);
      // The rest of the site stays private.
      expect((await response(request('/'))).headers.location?.value).toBe(signinFor('/'));
      for (const uri of ['/.well-known/.env', '/docs/.well-known/security.txt', '/.well-knownx/a.txt', '/.Well-Known/security.txt']) {
        expect((await response(request(uri))).statusCode, uri).toBe(404);
      }
    });

    it('keeps a private folder inside a public site private, matching the path as served', async () => {
      await rules([['/notes/', 'x'], ['/', 'p']]);
      for (const uri of ['/notes/', '/notes', '/notes/a.html']) expect((await response(request(uri))).headers.location?.value, uri).toBe(signinFor(uri));
      for (const uri of ['/', '/notes.html', '/notesx/']) expect(await rewrite(request(uri)), uri).toContain(`/${SITE}/${VERSION}/`);
      // The owner still gets in with a cookie.
      expect(await rewrite(request('/notes/', { cookie: cookie() }))).toBe(`/${SITE}/${VERSION}/notes/index.html`);
    });

    it('marks each file served as public or private for the response function, whatever the viewer sent', async () => {
      await rules([['/notes/', 'x'], ['/', 'p']]);
      const tier = async (uri: string, c?: string) => {
        const event = request(uri, c ? { cookie: c } : {});
        event.request.headers['x-passa-tier'] = { value: 'public' };
        return ((await run(event)) as EdgeRequest).headers['x-passa-tier']?.value;
      };
      expect(await tier('/social.png')).toBe('public');
      expect(await tier('/notes/', cookie())).toBe('private');
    });

    it('serves a page\'s social card from the site\'s cards, under the page\'s own rule (M3 R95)', async () => {
      await rules([['/notes/', 'x'], ['/', 'p']]);
      const hash = '0123456789abcdef0123';
      expect(await rewrite(request(`/post/_card-${hash}.png`))).toBe(`/${SITE}/cards/${hash}.png`);
      expect(await rewrite(request(`/_card-${hash}.png`))).toBe(`/${SITE}/cards/${hash}.png`);
      expect((await response(request(`/notes/plan/_card-${hash}.png`))).statusCode).toBe(302);
      expect(await rewrite(request(`/notes/plan/_card-${hash}.png`, { cookie: cookie() }))).toBe(`/${SITE}/cards/${hash}.png`);
      // Anything else named like a card is an ordinary path in the version.
      expect(await rewrite(request('/post/_card-short.png'))).toBe(`/${SITE}/${VERSION}/post/_card-short.png`);
    });

    it('makes only a public folder public in a private site', async () => {
      await rules([['/docs/', 'p']]);
      expect(await rewrite(request('/docs'))).toBe(`/${SITE}/${VERSION}/docs/index.html`);
      expect(await rewrite(request('/docs/a.png'))).toBe(`/${SITE}/${VERSION}/docs/a.png`);
      for (const uri of ['/', '/docs.html', '/other/']) expect((await response(request(uri))).statusCode, uri).toBe(302);
    });

    it('still refuses reserved and impossible paths', async () => {
      await rules([['/', 'p']]);
      for (const uri of ['/_passa', '/_passa/x.html', '/_passa/access.yml', '/_passa/forms.json', '/../x', '/.env']) expect((await response(request(uri))).statusCode, uri).toBe(404);
    });

    it('treats malformed rules as private', async () => {
      for (const r of ['/', [['/', 'P']], [[1, 'p']], [['/']], [null], { '/': 'p' }]) {
        await rules(r);
        expect((await response(request('/'))).statusCode, JSON.stringify(r)).toBe(302);
      }
    });
  });

  describe('named sites (M2 R44, R45)', () => {
    const named = async (n?: string) => kvs.put(SITE, { cur: VERSION, v: 1, r: [], ...(n ? { n } : {}) });
    const at = (host: string, uri = '/', extra: { cookie?: string } = {}) => request(uri, { ...extra, host: `${host}.example.com` });

    beforeEach(async () => {
      await kvs.putName('cv', SITE);
      await named('cv');
    });

    it('serves a named site at its name, checking the same cookie', async () => {
      expect(await rewrite(at('cv', '/docs/', { cookie: cookie() }))).toBe(`/${SITE}/${VERSION}/docs/index.html`);
      expect((await response(at('cv', '/docs/'))).headers.location?.value).toBe(`https://auth.example.com/site/signin?site=cv&path=${encodeURIComponent('/docs/')}`);
    });

    it('redirects the ID address to the name, keeping the path', async () => {
      const r = await response(at(SITE, '/docs/a.html', { cookie: cookie() }));
      expect([r.statusCode, r.headers.location?.value, r.headers['cache-control']?.value]).toEqual([302, 'https://cv.example.com/docs/a.html', 'no-store']);
    });

    it('redirects a held name to the current one, or to the ID once the name is removed', async () => {
      await kvs.putName('resume', SITE);
      await named('resume');
      expect((await response(at('cv', '/x.html'))).headers.location?.value).toBe('https://resume.example.com/x.html');
      await named();
      expect((await response(at('cv', '/x.html'))).headers.location?.value).toBe(`https://${SITE}.example.com/x.html`);
      expect(await rewrite(at(SITE, '/', { cookie: cookie() }))).toBe(`/${SITE}/${VERSION}/index.html`);
    });

    it('makes an unknown name look exactly like a private site (R12)', async () => {
      const unknown = await response(at('nothing-here', '/'));
      const known = await response(at('cv', '/'));
      expect(unknown.statusCode).toBe(302);
      expect(unknown.headers.location?.value.replace('nothing-here', 'cv')).toBe(known.headers.location?.value);
      // A name whose site has no record (deleted, blocked) too.
      await kvs.remove(SITE);
      expect((await response(at('cv', '/'))).headers.location?.value).toBe(known.headers.location?.value);
    });

    it('refuses a cookie for another site when a name has moved', async () => {
      const other = 'quiet-river-m7wp2c';
      await kvs.put(other, { cur: VERSION, v: 1, r: [], n: 'cv' });
      await kvs.putName('cv', other);
      expect((await response(at('cv', '/', { cookie: cookie() }))).statusCode).toBe(302);
    });

    it('hands sign-in back on the name host, and waits for a new name to reach the edge', async () => {
      const event = (host: string) => {
        const url = new URL(handoffUrl({ key, email: 'owner@example.com', tiers: 'o', siteId: SITE, accessVersion: 1, origin: `https://${host}.example.com`, path: '/', cookieLifetime: 3600, now: NOW }));
        const query = Object.fromEntries(url.search.slice(1).split('&').map((p) => p.split('=') as [string, string]));
        return { request: { ...request(url.pathname, { query }).request, headers: { host: { value: `${host}.example.com` } } } };
      };
      expect((await response(event('cv'))).cookies?.['__Host-passa']?.value).toBe(cookie({ expires: now + 3600 }));
      expect((await response(event('fresh-name'))).statusCode).toBe(503);
    });

    it('serves public paths at the name without a cookie', async () => {
      await kvs.put(SITE, { cur: VERSION, v: 1, r: [['/', 'p']], n: 'cv' });
      expect(await rewrite(at('cv', '/'))).toBe(`/${SITE}/${VERSION}/index.html`);
      expect((await response(at(SITE, '/'))).headers.location?.value).toBe('https://cv.example.com/');
    });
  });

  describe('shared paths (M5 R136)', () => {
    const PLANS = ruleId('/plans/');
    const ACME = ruleId('/plans/acme/');
    const rules: EdgeRecord['r'] = [['/plans/acme/', 's', ACME], ['/plans/', 's', PLANS], ['/', 'x']];
    beforeEach(async () => {
      await kvs.put(SITE, { cur: VERSION, v: 1, r: rules });
    });

    it('opens the shared rules a viewer\'s cookie lists, and nothing else that isn\'t public', async () => {
      const acmeOnly = cookie({ tiers: viewerTiers([ACME]) });
      expect(await rewrite(request('/plans/acme/', { cookie: acmeOnly }))).toBe(`/${SITE}/${VERSION}/plans/acme/index.html`);
      expect((await response(request('/plans/', { cookie: acmeOnly }))).headers.location?.value).toBe(signinFor('/plans/'));
      expect((await response(request('/', { cookie: acmeOnly }))).headers.location?.value).toBe(signinFor('/'));
      const both = cookie({ tiers: viewerTiers([PLANS, ACME]) });
      expect(await rewrite(request('/plans/', { cookie: both }))).toBe(`/${SITE}/${VERSION}/plans/index.html`);
      expect(await rewrite(request('/plans/acme/', { cookie: both }))).toBe(`/${SITE}/${VERSION}/plans/acme/index.html`);
    });

    it('opens everything to the owner, and shared paths to no one without a cookie', async () => {
      expect(await rewrite(request('/', { cookie: cookie() }))).toBe(`/${SITE}/${VERSION}/index.html`);
      expect(await rewrite(request('/plans/', { cookie: cookie() }))).toBe(`/${SITE}/${VERSION}/plans/index.html`);
      expect((await response(request('/plans/'))).headers.location?.value).toBe(signinFor('/plans/'));
    });

    it('refuses a cookie whose rules were changed, since the signature covers them', async () => {
      const forged = cookie({ tiers: viewerTiers([ACME]) }).replace(`.s-${ACME}.`, `.s-${PLANS}.`);
      expect((await response(request('/plans/', { cookie: forged }))).statusCode).toBe(302);
      expect((await response(request('/', { cookie: cookie({ tiers: viewerTiers([ACME]) }).replace(`.s-${ACME}.`, '.o.') }))).statusCode).toBe(302);
    });

    it('treats a shared rule without an ID as private', async () => {
      await kvs.put(SITE, { cur: VERSION, v: 1, r: [['/plans/', 's'] as unknown as EdgeRecord['r'][number]] });
      expect((await response(request('/plans/', { cookie: cookie({ tiers: viewerTiers([PLANS]) }) }))).statusCode).toBe(302);
    });

    it('hands sign-in back with the viewer\'s rules, and an old access version stops working', async () => {
      const tiers = viewerTiers([ACME]);
      const url = new URL(handoffUrl({ key, email: 'owner@example.com', tiers, siteId: SITE, accessVersion: 1, origin: `https://${SITE}.example.com`, path: '/plans/acme/', cookieLifetime: 3600, now: NOW }));
      const query = Object.fromEntries(url.search.slice(1).split('&').map((p) => p.split('=') as [string, string]));
      const r = await response(request(url.pathname, { query }));
      expect(r.cookies?.['__Host-passa']?.value).toBe(cookie({ tiers, expires: now + 3600 }));
      // Unsharing bumps the access version (R131): the viewer's cookie stops opening anything.
      await kvs.put(SITE, { cur: VERSION, v: 2, r: rules });
      expect((await response(request('/plans/acme/', { cookie: cookie({ tiers }) }))).statusCode).toBe(302);
    });
  });

  describe('custom domains (M4 R122)', () => {
    const at = (host: string, uri = '/', extra: { cookie?: string } = {}) => request(uri, { ...extra, host });

    beforeEach(async () => {
      await kvs.putName('cv', SITE);
      await kvs.putDomain('docs.example.org', SITE);
      await kvs.putDomain('www.docs.example.org', SITE);
      await kvs.put(SITE, { cur: VERSION, v: 1, r: [], n: 'cv', d: 'docs.example.org' });
    });

    it('serves a site at its primary domain, checking the same cookie', async () => {
      expect(await rewrite(at('docs.example.org', '/guide/', { cookie: cookie() }))).toBe(`/${SITE}/${VERSION}/guide/index.html`);
      expect((await response(at('docs.example.org', '/guide/'))).headers.location?.value)
        .toBe(`https://auth.example.com/site/signin?site=docs.example.org&path=${encodeURIComponent('/guide/')}`);
    });

    it('redirects an alias, the name and the ID to the primary domain, keeping the path', async () => {
      for (const host of ['www.docs.example.org', 'cv.example.com', `${SITE}.example.com`]) {
        const r = await response(at(host, '/guide/a.html', { cookie: cookie() }));
        expect([host, r.statusCode, r.headers.location?.value]).toEqual([host, 302, 'https://docs.example.org/guide/a.html']);
      }
    });

    it('goes back to the name once the site has no domain, and a stale domain redirects there', async () => {
      await kvs.put(SITE, { cur: VERSION, v: 1, r: [['/', 'p']], n: 'cv' });
      expect(await rewrite(at('cv.example.com'))).toBe(`/${SITE}/${VERSION}/index.html`);
      expect((await response(at('docs.example.org', '/x/'))).headers.location?.value).toBe('https://cv.example.com/x/');
    });

    it('gives a domain no site has not-found, and refuses hosts that are not domains', async () => {
      for (const host of ['other.example.org', 'not_a_domain.org', '1.2.3.4']) expect((await response(at(host))).statusCode).toBe(404);
    });

    it('serves public paths at the domain without a cookie', async () => {
      await kvs.put(SITE, { cur: VERSION, v: 1, r: [['/', 'p']], n: 'cv', d: 'docs.example.org' });
      expect(await rewrite(at('docs.example.org', '/'))).toBe(`/${SITE}/${VERSION}/index.html`);
    });

    it('hands sign-in back on the domain', async () => {
      const url = new URL(handoffUrl({ key, email: 'owner@example.com', tiers: 'o', siteId: SITE, accessVersion: 1, origin: 'https://docs.example.org', path: '/guide/', cookieLifetime: 3600, now: NOW }));
      const query = Object.fromEntries(url.search.slice(1).split('&').map((p) => p.split('=') as [string, string]));
      const r = await response({ request: { ...request(url.pathname, { query }).request, headers: { host: { value: 'docs.example.org' } } } });
      expect([r.statusCode, r.headers.location?.value, r.cookies?.['__Host-passa']?.value]).toEqual([302, '/guide/', cookie({ expires: now + 3600 })]);
    });

    it('keeps the local proxy port on domain redirects', async () => {
      const local = (host: string) => handle(at(host, '/a/'), { kvs, crypto, now: NOW, sites: 'localhost:8080', auth: 'http://localhost:8080', scheme: 'http' });
      const r = await local('www.docs.example.org:8080');
      expect(isResponse(r) && r.headers.location?.value).toBe('http://docs.example.org:8080/a/');
      const served = await local('docs.example.org:8080');
      expect(isResponse(served) && served.headers.location?.value).toMatch(/^http:\/\/localhost:8080\/site\/signin\?site=docs\.example\.org&/);
    });
  });

  describe('paths', () => {
    it('returns 404 for paths that no published file can have', async () => {
      const c = cookie();
      for (const uri of ['/../x', '/a/../b', '/%2e%2e/x', '/.env', '/a//b', '/a b', '/ü.html']) {
        expect((await response(request(uri, { cookie: c }))).statusCode, uri).toBe(404);
      }
    });

    it('never serves /_passa/ from storage (R14)', async () => {
      for (const uri of ['/_passa', '/_passa/', '/_passa/x.html', '/_passa/forms.json']) expect((await response(request(uri, { cookie: cookie() }))).statusCode, uri).toBe(404);
    });

    it('uses the same site ID and name patterns as the publisher', () => {
      const source = readFileSync(new URL('./handler.js', import.meta.url), 'utf8');
      expect(/const SITE_ID = \/(.+)\/;/.exec(source)?.[1]).toBe(SITE_ID_PATTERN.source);
      expect(/const NAME = \/(.+)\/;/.exec(source)?.[1]).toBe(NAME_PATTERN.source);
    });

    it('accepts every site ID the publisher can generate', async () => {
      for (let i = 0; i < 2000; i++) {
        const id = newSiteId();
        const r = await response(request('/', { host: `${id}.example.com` }));
        expect(r.statusCode, id).toBe(302);
      }
    });

    it('returns 404 for hosts that are neither site IDs nor names on the site domain', async () => {
      const hosts = ['example.com', 'my--cv.example.com', '-cv.example.com', 'a.example.com', `${'a'.repeat(41)}.example.com`, `${SITE}.example.org`, `${SITE}.example.com.evil.org`, `x.${SITE}.example.com`, `${SITE}example.com`];
      for (const host of hosts) expect((await response(request('/', { host }))).statusCode, host).toBe(404);
    });
  });

  describe('with a separate site domain', () => {
    const separate = (event: { request: EdgeRequest }) => handle(event, { kvs, crypto, now: NOW, sites: 'example-sites.com', auth: 'https://auth.example.com' });

    it('serves sites from it and signs in on the main domain', async () => {
      const result = await separate(request('/', { host: `${SITE}.example-sites.com` }));
      expect(isResponse(result) && result.headers.location?.value).toBe(signinFor('/'));
      const served = await separate(request('/', { host: `${SITE}.example-sites.com`, cookie: cookie() }));
      expect(isResponse(served) ? served.statusCode : served.uri).toBe(`/${SITE}/${VERSION}/index.html`);
    });

    it('no longer answers on the main domain', async () => {
      const result = await separate(request('/', { cookie: cookie() }));
      expect(isResponse(result) && result.statusCode).toBe(404);
    });
  });

  describe('fragments and HTMX (M7)', () => {
    const FAMILY = ruleId('/family/');
    const hx = { 'hx-request': 'true' };
    beforeEach(async () => {
      await kvs.put(SITE, { cur: VERSION, v: 1, r: [['/family/', 's', FAMILY], ['/', 'p']] });
    });

    it('serves Passa\'s HTMX from outside every site, to anyone, at the path render names (R173)', async () => {
      expect(HTMX).toBe('/_passa/htmx-4.0.1.min.js');
      const result = await run(request(HTMX, { query: { v: '1' }, cookie: cookie() }));
      expect(result).toMatchObject({ uri: HTMX, querystring: {}, cookies: {}, headers: { 'x-passa-tier': { value: 'public' } } });
      expect(await rewrite(request(HTMX, { host: 'cv.example.com' }))).toBe(HTMX);
      // Nothing else under /_passa/ is served.
      for (const other of ['/_passa/htmx.js', '/_passa/htmx-4.0.min.js', '/_passa/htmx-4.0.1.js', '/_passa/htmx-../x.min.js', '/_passa/not-found.txt']) expect((await response(request(other))).statusCode).toBe(404);
    });

    it('still serves the HTMX older pages name, after an upgrade', async () => {
      // Pages rendered before an upgrade name the version they were rendered
      // with; deploys keep old copies, so the edge must keep serving them.
      const older = '/_passa/htmx-4.0.0.min.js';
      expect(await run(request(older, { cookie: cookie() }))).toMatchObject({ uri: older, querystring: {}, cookies: {}, headers: { 'x-passa-tier': { value: 'public' } } });
      expect(await rewrite(request(older, { host: 'cv.example.com' }))).toBe(older);
    });

    it('answers a refused HTMX request with an empty 204, never sign-in (R174)', async () => {
      const refused = [
        request('/family/cards/', { headers: hx }),
        request('/family/cards/', { headers: hx, cookie: cookie({ tiers: viewerTiers([ruleId('/other/')]) }) }),
        request('/family/cards/', { headers: hx, cookie: cookie({ expires: now - 1 }) }),
        request('/family/cards/', { headers: hx, host: 'gone-site-b2c3d4.example.com' }),
      ];
      for (const event of refused) {
        const r = await response(event);
        expect(r).toMatchObject({ statusCode: 204, headers: { 'cache-control': { value: 'no-store' } } });
        expect(r.headers.location).toBeUndefined();
        expect(r.body).toBeUndefined();
      }
    });

    it('changes only the form of a refusal: the header grants nothing, and allowed requests are served', async () => {
      expect((await response(request('/family/cards/', { headers: { 'hx-request': 'false' } }))).headers.location?.value).toBe(signinFor('/family/cards/'));
      const member = cookie({ tiers: viewerTiers([FAMILY]) });
      expect(await rewrite(request('/family/cards/', { headers: hx, cookie: member }))).toBe(`/${SITE}/${VERSION}/family/cards/index.html`);
      expect(await rewrite(request('/news/', { headers: hx }))).toBe(`/${SITE}/${VERSION}/news/index.html`);
    });
  });

  describe('refreshing and the login block (M7)', () => {
    const FAMILY = ruleId('/family/');
    const page = `https://${SITE}.example.com/family/?x=1#top`;
    const hx = (extra: Record<string, string> = {}) => ({ 'hx-request': 'true', 'hx-current-url': page, ...extra });
    const refresh = (path: string) => `https://auth.example.com/site/refresh?site=${SITE}&path=${encodeURIComponent(path)}`;
    beforeEach(async () => {
      await kvs.put(SITE, { cur: VERSION, v: 2, r: [['/family/', 's', FAMILY], ['/', 'p']] });
    });

    it('sends someone whose cookie is out of date through auth.\'s refresh, back to the page they\'re on (R175)', async () => {
      for (const c of [cookie({ accessVersion: 1, tiers: viewerTiers([FAMILY]) }), cookie({ accessVersion: 2, expires: now - 1 })]) {
        const r = await response(request('/family/cards/', { headers: hx(), cookie: c }));
        expect([r.statusCode, r.headers['hx-redirect']?.value, r.headers.location]).toEqual([204, refresh('/family/'), undefined]);
      }
      // A page on another origin, or none, returns to the home page.
      const stale = cookie({ accessVersion: 1 });
      expect((await response(request('/family/cards/', { headers: hx({ 'hx-current-url': 'https://evil.example/x' }), cookie: stale }))).headers['hx-redirect']?.value).toBe(refresh('/'));
      expect((await response(request('/family/cards/', { headers: { 'hx-request': 'true' }, cookie: stale }))).headers['hx-redirect']?.value).toBe(refresh('/'));
    });

    it('gives a current cookie without access, or a forged one, the plain 204: no refresh, so no loop', async () => {
      const cases = [
        cookie({ accessVersion: 2, tiers: viewerTiers([ruleId('/other/')]) }),
        cookie({ accessVersion: 1, key: { kid: 'k1', secret: 'b'.repeat(64) } }),
        cookie({ accessVersion: 1, siteId: 'quiet-river-m7wp2c' }),
      ];
      for (const c of cases) {
        const r = await response(request('/family/cards/', { headers: hx(), cookie: c }));
        expect([r.statusCode, r.headers['hx-redirect']]).toEqual([204, undefined]);
      }
    });

    it('clears the cookie through a signed handoff, and refuses one that isn\'t (R175)', async () => {
      const clear = (overrides: Partial<Parameters<typeof clearUrl>[0]> = {}) => {
        const url = new URL(clearUrl({ key, siteId: SITE, origin: `https://${SITE}.example.com`, path: '/family/', now: NOW, ...overrides }));
        return request(url.pathname, { query: Object.fromEntries(url.search.slice(1).split('&').map((p) => p.split('=') as [string, string])) });
      };
      const r = await response(clear());
      expect([r.statusCode, r.headers.location?.value, r.cookies?.['__Host-passa']]).toEqual([302, '/family/', { value: '', attributes: 'Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' }]);
      const elsewhere = clear();
      elsewhere.request.querystring.p = { value: '%2Fother%2F' };
      for (const bad of [clear({ now: NOW - 61_000 }), clear({ siteId: 'quiet-river-m7wp2c' }), clear({ key: { kid: 'k1', secret: 'b'.repeat(64) } }), elsewhere]) {
        expect((await response(bad)).statusCode).toBe(404);
      }
    });

    it('tells the login block who\'s signed in: nobody (204), or the viewer, by name if asked (R178)', async () => {
      const login = (c?: string, showUser = 'true') => response(request('/_passa/login', { query: { show_user: showUser }, ...(c ? { cookie: c } : {}) }));
      expect((await login()).statusCode).toBe(204);
      expect((await login(cookie({ accessVersion: 1 }))).statusCode).toBe(204);
      expect((await login(cookie({ accessVersion: 2, expires: now - 1 }))).statusCode).toBe(204);
      const anna = cookie({ accessVersion: 2, tiers: viewerTiers([FAMILY]), email: 'añna+<b>@example.com' });
      const shown = await login(anna);
      expect([shown.statusCode, shown.body?.data, shown.headers['cache-control']?.value]).toEqual([200, '<span class="passa-login-who">Signed in as añna+&#60;b&#62;@example.com</span>', 'no-store']);
      expect((await login(anna, 'false')).body?.data).toBe('<span class="passa-login-who"></span>');
    });

    it('sends the login block\'s link to auth.\'s sign-in for this site and page (R177)', async () => {
      const go = async (path: string) => (await response(request('/_passa/signin', { query: { path } }))).headers.location?.value;
      expect(await go('%2Ffamily%2Fnotes%2F')).toBe(`https://auth.example.com/site/signin?site=${SITE}&path=%2Ffamily%2Fnotes%2F`);
      expect(await go('%2F%2Fevil.example')).toBe(`https://auth.example.com/site/signin?site=${SITE}&path=%2F`);
    });
  });

  describe('sign-in handoff', () => {
    function handoff(overrides: Partial<Parameters<typeof handoffUrl>[0]> = {}) {
      const url = new URL(handoffUrl({ key, email: 'owner@example.com', tiers: 'o', siteId: SITE, accessVersion: 1, origin: `https://${SITE}.example.com`, path: '/docs/', cookieLifetime: 3600, now: NOW, ...overrides }));
      // As the proxy passes them: undecoded.
      const query = Object.fromEntries(url.search.slice(1).split('&').map((p) => p.split('=') as [string, string]));
      return request(url.pathname, { query });
    }

    it('sets a host-only site cookie and redirects to the page', async () => {
      const r = await response(handoff());
      expect(r.statusCode).toBe(302);
      expect(r.headers.location?.value).toBe('/docs/');
      const set = r.cookies?.['__Host-passa'];
      expect(set?.attributes).toBe('Path=/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax');
      // The cookie it sets is accepted.
      expect(await rewrite(request('/docs/', { cookie: set?.value ?? '' }))).toBe(`/${SITE}/${VERSION}/docs/index.html`);
      expect(set?.value).toBe(cookie({ expires: now + 3600 }));
    });

    it('refuses tokens that are expired, for another site or an older access version, or tampered with', async () => {
      const cases = [
        handoff({ now: NOW - 61_000 }),
        handoff({ siteId: 'quiet-river-m7wp2c' }),
        handoff({ accessVersion: 0 }),
        handoff({ key: { kid: 'k1', secret: 'b'.repeat(64) } }),
      ];
      const longer = handoff();
      longer.request.querystring.l = { value: '86400' };
      const elsewhere = handoff();
      elsewhere.request.querystring.p = { value: '%2Fother' };
      const offsite = handoff({ path: '//evil.example' });
      for (const event of [...cases, longer, elsewhere, offsite]) expect((await response(event)).statusCode).toBe(404);
    });

    it('waits, instead of failing, while a new site or access version reaches the edge', async () => {
      const fresh = 'amber-comet-q2r3s4';
      const forFresh = () => {
        const event = handoff({ siteId: fresh, origin: `https://${fresh}.example.com` });
        event.request.headers.host = { value: `${fresh}.example.com` };
        return event;
      };
      const waiting = await response(forFresh());
      expect([waiting.statusCode, waiting.headers['retry-after']?.value]).toEqual([503, '2']);
      expect(waiting.body?.data).toContain('http-equiv="refresh" content="2"');
      expect(waiting.body?.data).toContain('content="light dark"');
      expect((await response(handoff({ accessVersion: 2 }))).statusCode).toBe(503);
      // Once the record arrives, the same token works.
      await kvs.put(fresh, { cur: VERSION, v: 1, r: [] });
      expect((await response(forFresh())).statusCode).toBe(302);
      await kvs.remove(fresh);
    });

    it('does not accept a handoff token as a cookie, or a cookie as a handoff token', async () => {
      const token = handoff().request.querystring.t?.value ?? '';
      expect((await response(request('/', { cookie: token }))).statusCode).toBe(302);
      const asToken = request('/_passa/session', { query: { t: cookie(), l: '3600', p: '%2F' } });
      expect((await response(asToken)).statusCode).toBe(404);
    });
  });
});

describe('indexing (response.js, M2 R42)', () => {
  const robots = loadViewerResponse();
  const tag = (host: string) => robots({ request: { headers: { host: { value: host } } }, response: { statusCode: 200, headers: {} } }, { sites: 'example.com' }).headers['x-robots-tag']?.value;

  it('lets search engines index pages on a name host or a custom domain only', () => {
    expect(tag('cv.example.com')).toBeUndefined();
    expect(tag('docs.example.org')).toBeUndefined(); // a custom domain (M4 R125)
    expect(tag(`${SITE}.example.com`)).toBe('noindex');
    expect(tag('example.com')).toBe('noindex');
    expect(tag('localhost')).toBe('noindex');
  });

  it('lets other sites embed public files only', () => {
    const corp = (tier?: string) => robots({
      request: { headers: { host: { value: 'cv.example.com' }, ...(tier ? { 'x-passa-tier': { value: tier } } : {}) } },
      response: { statusCode: 200, headers: {} },
    }, { sites: 'example.com' }).headers['cross-origin-resource-policy']?.value;
    expect(corp('public')).toBe('cross-origin');
    // The headers policy's same-origin stays.
    expect(corp('private')).toBeUndefined();
    expect(corp()).toBeUndefined();
  });

  it('shows the version served on public responses only, so passa sync can tell when a change is live', async () => {
    await kvs.put(SITE, { cur: VERSION, v: 1, r: [['/docs/', 'p']] });
    const served = async (uri: string, cookie?: string) => {
      const result = await run(request(uri, cookie ? { cookie } : {}));
      if (isResponse(result)) throw new Error('expected a rewrite');
      return robots({ request: { headers: { ...result.headers, host: { value: `${SITE}.example.com` } } }, response: { statusCode: 200, headers: {} } }, { sites: 'example.com' }).headers['x-passa-version']?.value;
    };
    expect(await served('/docs/')).toBe(VERSION);
    expect(await served('/', cookie())).toBeUndefined();
  });

  it('never lets a fragment be indexed, and hides the mark it\'s stored with (M7 R170)', () => {
    const served = robots({
      request: { headers: { host: { value: 'cv.example.com' } } },
      response: { statusCode: 200, headers: { [`x-amz-meta-${FRAGMENT_MARK}`]: { value: '1' } } },
    }, { sites: 'example.com' }).headers;
    expect(served['x-robots-tag']?.value).toBe('noindex');
    expect(served[`x-amz-meta-${FRAGMENT_MARK}`]).toBeUndefined();
  });

  it('uses the same site ID pattern as the publisher', () => {
    const source = readFileSync(new URL('./response.js', import.meta.url), 'utf8');
    expect(/const SITE_ID = \/(.+)\/;/.exec(source)?.[1]).toBe(SITE_ID_PATTERN.source);
  });

  it('marks every response the handler makes itself as noindex', async () => {
    const r = await response(request('/'));
    expect(r.headers['x-robots-tag']?.value).toBe('noindex');
  });
});

describe('the CloudFront build', () => {
  it('fits the size limit and defines the runtime entry point', () => {
    const code = functionCode('a1b2c3d4-0000-4000-8000-000000000000', { domain: 'example.com', siteDomain: 'example-sites.com' });
    expect(Buffer.byteLength(code)).toBeLessThan(MAX_FUNCTION_BYTES);
    expect(code).toMatch(/^import \w+ from"cloudfront";/);
    expect(code).toMatch(/function handler\(a,b\)\{return \w+\(a,b\)\}\n$/);
    expect(code).toContain('sites:"example-sites.com",auth:"https://auth.example.com"');
    expect(functionCode('a1b2c3d4-0000-4000-8000-000000000000', { domain: 'example.com' })).toContain('sites:"example.com",auth:"https://auth.example.com"');
    // Parses as a module, the way CloudFront loads it.
    const file = join(mkdtempSync(join(tmpdir(), 'passa-edge-')), 'function.mjs');
    writeFileSync(file, code);
    expect(() => execFileSync(process.execPath, ['--check', file])).not.toThrow();
  });

  it('builds the response function with the site domain', () => {
    const code = responseFunctionCode({ domain: 'example.com', siteDomain: 'example-sites.com' });
    expect(Buffer.byteLength(code)).toBeLessThan(MAX_FUNCTION_BYTES);
    expect(code).toMatch(/function handler\(a,b\)\{return \w+\(a,b\)\}\n$/);
    expect(code).toContain('sites:"example-sites.com"');
    const file = join(mkdtempSync(join(tmpdir(), 'passa-edge-')), 'response.mjs');
    writeFileSync(file, code);
    expect(() => execFileSync(process.execPath, ['--check', file])).not.toThrow();
  });
});
