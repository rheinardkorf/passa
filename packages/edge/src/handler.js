// The edge handler: runs as a CloudFront Function (JavaScript runtime 2.0) on
// every request to <site-id>.<site domain>, and unchanged in the local proxy and
// tests. It maps the host to a site, serves public paths as they are, checks
// the site cookie against the site's edge record for everything else, and
// rewrites the request to the current version's files.
//
// The runtime is ES5.1 plus a few later features: no destructuring, spread,
// optional chaining, classes, default parameters or async closures. Keep it
// that way; a test checks. build.ts adds the CloudFront wrapper.

const COOKIE = '__Host-passa';
// Site IDs (shared/ids.ts, SITE_ID_PATTERN): <adjective>-<noun>-<6 random>.
const SITE_ID = /^[a-z]{3,6}-[a-z]{3,6}-[b-df-hj-km-np-tv-z2-9]{6}$/;
// Site names (shared/names.ts, NAME_PATTERN). Checked after SITE_ID, so a
// label that is an ID is never looked up as a name.
const NAME = /^(?=[a-z0-9-]{2,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Custom domains (shared/domains.ts, checkDomain): lowercase hostnames.
const DOMAIN = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
// Same characters as publishable paths. Anything else (including %-escapes,
// "..", dotfiles and empty segments) can't match a published file. The one dot
// folder is the site's own /.well-known/ (RFC 8615), at the top.
const PATH = /^(\/\.well-known(?=\/|$))?(\/[A-Za-z0-9_~@+-][A-Za-z0-9._~@+-]*)*\/?$/;
const HANDOFF = '/_passa/session';
// Passa's copy of HTMX (M7 R173), the same file for every site whatever its
// rules, stored outside every site. render's HTMX names the same path, and
// infra uploads this version. Pages rendered before an upgrade name an older
// one, which deploys keep (prune: false), so any version's path is served.
const HTMX = '/_passa/htmx-4.0.1.min.js';
const HTMX_ANY = /^\/_passa\/htmx-\d+\.\d+\.\d+\.min\.js$/;
// Set on every request served from storage, as response.js reads it.
const TIER = 'x-passa-tier';
// The version served, which the viewer-response function shows on public
// responses, so passa sync can tell when a change has reached the edge.
const VERSION = 'x-passa-version';
// A page's social card (render's CARD_FILE): served from the site's cards,
// which live outside versions, under the page's own access rule.
const CARD = /\/_card-([0-9a-f]{20})\.png$/;

function respond(status, description, headers, extra) {
  const response = { statusCode: status, statusDescription: description, headers: {} };
  headers['cache-control'] = 'no-store';
  headers['referrer-policy'] = 'no-referrer';
  headers['x-content-type-options'] = 'nosniff';
  headers['x-robots-tag'] = 'noindex';
  Object.keys(headers).forEach((name) => { response.headers[name] = { value: headers[name] }; });
  if (extra && extra.cookies) response.cookies = extra.cookies;
  if (extra && extra.body) response.body = { encoding: 'text', data: extra.body };
  return response;
}

function notFound() {
  return respond(404, 'Not Found', { 'content-type': 'text/plain; charset=utf-8' }, { body: 'Not found' });
}

// A site's record reaches the edge a few seconds after it's published. A valid
// handoff proves auth. allowed the visit, so the page waits for the record
// rather than failing; the token stays valid for long enough.
function notReady() {
  return respond(503, 'Service Unavailable', { 'content-type': 'text/html; charset=utf-8', 'retry-after': '2' }, {
    body: '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta http-equiv="refresh" content="2">'
      + '<title>One moment</title><style>body{font:14px system-ui,sans-serif;opacity:.6;display:grid;place-items:center;height:90vh}</style>'
      + '<p>Opening the page…</p>',
  });
}

// Constant-time comparison of two hex strings.
function sameHex(a, b) {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function sign(crypto, key, purpose, fields) {
  return crypto.createHmac('sha256', key).update(purpose + '.' + fields.join('.')).digest('hex');
}

// Parses "<kid>.<site-id>.<access-version>.<expiry>.<tiers>.<email>.<signature>".
// tiers: o (the owner), or s-<id>-… (the shared rules a viewer may open);
// email: the viewer's, as hex of its UTF-8 (shared/site-tokens.ts, emailField).
function parseSigned(value) {
  const parts = typeof value === 'string' ? value.split('.') : [];
  if (parts.length !== 7 || !/^[A-Za-z0-9_-]{1,32}$/.test(parts[0]) || !/^\d{1,12}$/.test(parts[2]) || !/^\d{1,12}$/.test(parts[3]) || !/^(o|s(-[0-9a-f]{8}){1,20})$/.test(parts[4]) || !/^([0-9a-f]{2}){1,1016}$/.test(parts[5])) return null;
  return { kid: parts[0], site: parts[1], v: Number(parts[2]), exp: Number(parts[3]), tiers: parts[4], email: parts[5], sig: parts[6] };
}

function fieldsOf(t) {
  return [t.kid, t.site, t.v, t.exp, t.tiers, t.email];
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');

async function readJson(kvs, key) {
  try {
    const raw = await kvs.get(key); // CloudFront doesn't allow await in arguments
    return JSON.parse(raw);
  } catch (e) {
    return null; // missing (get throws) or unreadable: treated as absent
  }
}

async function readText(kvs, key) {
  try {
    return await kvs.get(key);
  } catch (e) {
    return null;
  }
}

function readKey(kvs, kid) {
  return readText(kvs, 'k:' + kid);
}

// Safe paths contain no "%", so decoding is the same whether or not the value
// arrived decoded. Malformed escapes give an invalid path.
function decodePath(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return '';
  }
}

function indexPath(path) {
  if (path.endsWith('/')) return path + 'index.html';
  const last = path.slice(path.lastIndexOf('/') + 1);
  return last.indexOf('.') === -1 ? path + '/index.html' : path;
}

// rules: the record's [prefix, tier, id] entries, longest first, so the first
// match decides; "p" is public, "s" shared (with its rule ID). Anything
// unmatched, or malformed, is private: [tier, id].
function ruleOf(rules, served) {
  if (!Array.isArray(rules)) return ['x', ''];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (Array.isArray(rule) && typeof rule[0] === 'string' && served.indexOf(rule[0]) === 0) {
      if (rule[1] === 's' && typeof rule[2] === 'string' && /^[0-9a-f]{8}$/.test(rule[2])) return ['s', rule[2]];
      return [rule[1] === 'p' ? 'p' : 'x', ''];
    }
  }
  return ['x', ''];
}

// Whether a cookie's tiers open a path: the owner opens everything, and a
// viewer the shared rules their cookie lists.
function opens(tiers, rule) {
  return tiers === 'o' || (rule[0] === 's' && (tiers + '-').indexOf('-' + rule[1] + '-') > 0);
}

// The tier header tells the viewer-response function (response.js) whether
// the file is public. It's always set here, so a viewer can't send their own.
function serve(request, siteId, version, served, open) {
  const card = CARD.exec(served);
  request.uri = card ? '/' + siteId + '/cards/' + card[1] + '.png' : '/' + siteId + '/' + version + served;
  request.querystring = {};
  request.cookies = {};
  request.headers[TIER] = { value: open ? 'public' : 'private' };
  request.headers[VERSION] = { value: version };
  return request;
}

// The host's label is a site ID or a name (M2 R44); a name is looked up. A
// host outside the site domain is a custom domain, looked up whole (M4 R122).
// Null for a host no site can have. The site API (api/) reads hosts this way too.
function hostOf(host, sites) {
  const suffix = '.' + sites;
  // Locally the site domain carries the proxy's port, which no domain has.
  const portMatch = /:\d+$/.exec(sites);
  const port = portMatch ? portMatch[0] : '';
  const label = host.endsWith(suffix) ? host.slice(0, -suffix.length) : '';
  const domain = label ? '' : host.slice(0, host.length - port.length);
  const custom = domain !== '' && host === domain + port && DOMAIN.test(domain);
  const byId = SITE_ID.test(label);
  if (!custom && !byId && !NAME.test(label)) return null;
  return { suffix: suffix, port: port, label: label, domain: domain, custom: custom, byId: byId };
}

function siteIdOf(at, kvs) {
  return at.custom ? readText(kvs, 'd:' + at.domain) : at.byId ? Promise.resolve(at.label) : readText(kvs, 'n:' + at.label);
}

// A site cookie: signed for this site (valid), and not out of date (current).
// The site API (api/) checks cookies this way too.
async function cookieOf(value, siteId, record, options) {
  const cookie = parseSigned(value);
  const key = cookie ? await readKey(options.kvs, cookie.kid) : null;
  const valid = !!(cookie && key && record && cookie.site === siteId && sameHex(cookie.sig, sign(options.crypto, key, 'cookie', fieldsOf(cookie))));
  return { cookie: cookie, valid: valid, current: valid && cookie.v === record.v && cookie.exp > Math.floor(options.now / 1000) };
}

// options: { kvs, crypto, now (ms), sites (the site domain), auth (auth. origin), scheme (https unless local) }
async function handle(event, options) {
  const request = event.request;
  const host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  const at = hostOf(host, options.sites);
  const path = request.uri;
  if (!at || !PATH.test(path)) return notFound();
  const suffix = at.suffix;
  const port = at.port;
  const label = at.label;
  const domain = at.domain;
  const custom = at.custom;

  const now = Math.floor(options.now / 1000);
  const siteId = await siteIdOf(at, options.kvs);
  // CloudFront only routes attached domains here, so an unknown one is a slip.
  if (custom && !siteId) return notFound();
  const record = siteId ? await readJson(options.kvs, 's:' + siteId) : null;

  // Sign-in hands the visitor back here with a short-lived token, since auth.
  // can't set a cookie for this host. The token becomes the site cookie.
  if (path === HANDOFF) {
    const q = request.querystring;
    const to = q.p ? decodePath(q.p.value) : '/';
    // The clear form (M7 R175): auth.'s refresh found no access, so the cookie
    // goes and the visitor returns to the page as a stranger.
    const clear = q.c ? /^([A-Za-z0-9_-]{1,32})\.(\d{1,12})\.([0-9a-f]{64})$/.exec(q.c.value) : null;
    if (clear) {
      const clearKey = await readKey(options.kvs, clear[1]);
      if (!clearKey || !siteId || Number(clear[2]) <= now || to.charAt(0) !== '/' || !PATH.test(to)
        || !sameHex(clear[3], sign(options.crypto, clearKey, 'clear', [clear[1], siteId, clear[2], to]))) return notFound();
      const gone = {};
      gone[COOKIE] = { value: '', attributes: 'Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' };
      return respond(302, 'Found', { location: to }, { cookies: gone });
    }
    const token = parseSigned(q.t ? q.t.value : null);
    // The cookie lifetime (seconds) is set by auth. and covered by the signature.
    const life = q.l && /^\d{1,5}$/.test(q.l.value) ? Number(q.l.value) : 0;
    const key = token ? await readKey(options.kvs, token.kid) : null;
    // A name that hasn't reached the edge yet has no site ID to compare with;
    // a signed token then waits for it, which grants nothing on its own.
    const signed = token && key && (siteId === null || token.site === siteId) && token.exp > now
      && life > 0 && life <= 86400 && to.charAt(0) === '/' && PATH.test(to)
      && sameHex(token.sig, sign(options.crypto, key, 'handoff', fieldsOf(token).concat([life, to])));
    if (!signed) return notFound();
    if (!siteId || !record || token.v > record.v) return notReady();
    if (token.v !== record.v) return notFound();
    const fields = [token.kid, siteId, record.v, now + life, token.tiers, token.email];
    const cookies = {};
    cookies[COOKIE] = {
      value: fields.join('.') + '.' + sign(options.crypto, key, 'cookie', fields),
      attributes: 'Path=/; Max-Age=' + life + '; Secure; HttpOnly; SameSite=Lax',
    };
    return respond(302, 'Found', { location: to }, { cookies: cookies });
  }

  if (path === HTMX || HTMX_ANY.test(path)) {
    request.uri = path;
    request.querystring = {};
    request.cookies = {};
    request.headers[TIER] = { value: 'public' };
    return request;
  }

  // The site cookie, checked once. Paths decide below whether it opens them.
  const checked = await cookieOf(request.cookies[COOKIE] ? request.cookies[COOKIE].value : null, siteId, record, options);
  const cookie = checked.cookie;
  const valid = checked.valid;
  const current = checked.current;
  // The address auth. signs in to: the custom domain, or the host's label.
  const asked = custom ? domain : label;

  // The login block asks who's signed in (M7 R178): nobody (204, so its
  // sign-in link stays), or the viewer, by name if the block says show_user.
  if (path === '/_passa/login') {
    if (!current) return respond(204, 'No Content', {});
    const who = request.querystring.show_user && request.querystring.show_user.value === 'true'
      ? 'Signed in as ' + escapeHtml(decodePath(cookie.email.replace(/../g, '%$&'))) : '';
    return respond(200, 'OK', { 'content-type': 'text/html; charset=utf-8' }, { body: '<span class="passa-login-who">' + who + '</span>' });
  }
  // The login block's link (M7 R177): render can't know auth.'s address, so
  // the edge sends it there, for this site and the page it's on.
  if (path === '/_passa/signin') {
    const back = request.querystring.path ? decodePath(request.querystring.path.value) : '/';
    return respond(302, 'Found', { location: options.auth + '/site/signin?site=' + asked + '&path=' + encodeURIComponent(back.charAt(0) === '/' && PATH.test(back) ? back : '/') });
  }

  // Reserved for Passa; never served from storage (R14).
  if (path === '/_passa' || path.indexOf('/_passa/') === 0) return notFound();

  // A site has one address: its primary domain (M4 R122), else its name (M2
  // R45), else its ID. Every other address redirects there, keeping the path.
  const canonical = record && record.d ? record.d + port : (record ? record.n || siteId : label || domain) + (record || label ? suffix : port);
  if (canonical !== host) {
    return respond(302, 'Found', { location: (options.scheme || 'https') + '://' + canonical + path });
  }

  // Public paths need no cookie (M2 R39). Rules match the path as served, so
  // /docs and /docs/ are both covered by /docs/.
  const served = indexPath(path);
  const rule = record ? ruleOf(record.r, served) : ['x', ''];
  if (rule[0] === 'p') return serve(request, siteId, record.cur, served, true);

  const allowed = current && opens(cookie.tiers, rule);

  // A missing site, or a name no site has, looks exactly like a private one, so
  // the redirect reveals nothing (R12). auth. resolves names itself.
  if (!allowed) {
    // HTMX asking for a fragment its viewer can't open gets nothing, never
    // sign-in, so the embed keeps its fallback (M7 R174). The header changes
    // only the form of a refusal: anyone can send it. Someone signed in whose
    // cookie is out of date goes through auth.'s refresh, back to the page
    // (R175); auth. gives them a cookie, or clears it, so it can't loop.
    if (request.headers['hx-request'] && request.headers['hx-request'].value === 'true') {
      if (!valid || current) return respond(204, 'No Content', {});
      const origin = (options.scheme || 'https') + '://' + host;
      const page = request.headers['hx-current-url'] ? request.headers['hx-current-url'].value : '';
      const from = page.indexOf(origin + '/') === 0 ? decodePath(page.slice(origin.length).split(/[?#]/)[0]) : '';
      return respond(204, 'No Content', { 'hx-redirect': options.auth + '/site/refresh?site=' + asked + '&path=' + encodeURIComponent(PATH.test(from) && from ? from : '/') });
    }
    const signin = options.auth + '/site/signin?site=' + asked + '&path=' + encodeURIComponent(path);
    return respond(302, 'Found', { location: signin });
  }

  return serve(request, siteId, record.cur, served, false);
}
