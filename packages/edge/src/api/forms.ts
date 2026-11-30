// The site API's forms (M8 R184–R189): /_passa/api/forms/<id> on a site's own
// host. GET loads the form, POST answers it. Every request is checked as the
// edge checks the page holding the form, with the edge's own code, and needs
// a viewer signed in to the site: the email stored is the cookie's, never the
// request's. Anything refused gets the same quiet 204 (M7 R174), so the page's
// fallback stays, and probing can't tell an unknown form from a forbidden one.
import type { FormDefinition } from '@passa/render';
import type { FormLimits, SiteData } from '@passa/shared';
import { type EdgeForApi, type EdgeOptions, isResponse } from '../load.ts';
import { checkAnswers, parseSent, sentOf } from './answers.ts';
import { answeredHtml, formHtml, thanksHtml } from './markup.ts';

export const API_PREFIX = '/_passa/api/';
const FORM_PATH = /^\/_passa\/api\/forms\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)$/;
const COOKIE = '__Host-passa';

// A request as it reaches the API, whichever server it came through.
export type ApiRequest = {
  method: string;
  host: string;
  path: string;
  headers: Record<string, string | undefined>; // lowercase names
  cookies: Record<string, string>;
  body: string;
};
export type ApiResponse = { status: number; headers: Record<string, string>; body?: string };

export type ApiDeps = {
  // Whether this deployment takes forms (config siteApi.forms).
  enabled: boolean;
  edge: EdgeForApi;
  options: Omit<EdgeOptions, 'now'>;
  now: () => number;
  // The forms a version publishes (FORMS_FILE), or none.
  forms: (siteId: string, version: string) => Promise<FormDefinition[]>;
  data: Pick<SiteData, 'response' | 'submit'>;
  limits: FormLimits & { responseBytes: number };
};

const NO_STORE = { 'cache-control': 'no-store' };
const quiet = (extra: Record<string, string> = {}): ApiResponse => ({ status: 204, headers: { ...NO_STORE, ...extra } });
const html = (status: number, body: string): ApiResponse => ({ status, headers: { ...NO_STORE, 'content-type': 'text/html; charset=utf-8' }, body });

const LIMITS = {
  rate: 'You\'ve sent a lot of answers in the last minute. Wait a minute, then send this again.',
  forms: 'This site can\'t take answers to more forms. Let the site\'s owner know.',
  responses: 'This site can\'t take more answers. Let the site\'s owner know.',
  many: 'You\'ve sent as many answers to this form as it takes.',
  size: 'Your answers are too long to send. Shorten them, then send again.',
};

// The page a request came from, on this host, as the edge reads hx-current-url.
function pageOf(req: ApiRequest, origin: string): string {
  const page = req.headers['hx-current-url'] ?? '';
  const path = page.startsWith(`${origin}/`) ? page.slice(origin.length).split(/[?#]/)[0] ?? '/' : '/';
  return /^(\/[A-Za-z0-9_~@+-][A-Za-z0-9._~@+-]*)*\/?$/.test(path) && path ? path : '/';
}

export async function answer(req: ApiRequest, deps: ApiDeps): Promise<ApiResponse> {
  const id = FORM_PATH.exec(req.path)?.[1];
  if (!deps.enabled || !id || (req.method !== 'GET' && req.method !== 'POST')) return quiet();
  const host = req.host.toLowerCase();
  const origin = `${deps.options.scheme ?? 'https'}://${host}`;
  // R188: HTMX's header, which no other origin can send without a preflight
  // the API never allows, and the request from the site's own pages. Fetch
  // metadata says so where browsers send it; a sibling site's page is
  // same-site, never same-origin. A POST also needs the site's Origin, or,
  // with fetch metadata, none or null: the sites' no-referrer policy makes
  // Firefox send Origin: null on same-origin POSTs.
  if (req.headers['hx-request'] !== 'true') return quiet();
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') return quiet();
  const sentOrigin = req.headers.origin;
  const opaque = sentOrigin === undefined || sentOrigin === 'null';
  if (!opaque && sentOrigin !== origin) return quiet();
  if (req.method === 'POST' && opaque && fetchSite !== 'same-origin') return quiet();

  const at = await deps.edge.siteAt(host, deps.options);
  if (!at) return quiet();
  const now = deps.now();
  const cookie = req.cookies[COOKIE] ?? null;
  const viewer = await deps.edge.viewer(cookie, at, { ...deps.options, now });
  // A stale cookie goes through auth.'s refresh, back to the page (M7 R175),
  // before anything about the form is looked at.
  if (viewer.valid && !viewer.current) {
    return quiet({ 'hx-redirect': `${deps.options.auth}/site/refresh?site=${at.asked}&path=${encodeURIComponent(pageOf(req, origin))}` });
  }

  // R187: only forms in the live version.
  const form = (await deps.forms(at.siteId, at.record.cur)).find((f) => f.id === id);
  if (!form || !viewer.current || !viewer.email) return quiet();
  // The edge's own answer for the page holding the form, for this viewer.
  const decision = await deps.edge.handle({ request: {
    method: 'GET', uri: form.page, querystring: {},
    headers: { host: { value: host }, 'hx-request': { value: 'true' } },
    cookies: cookie ? { [COOKIE]: { value: cookie } } : {},
  } }, { ...deps.options, now });
  if (isResponse(decision)) return quiet();

  if (req.method === 'GET') {
    if (form.mode === 'many') return html(200, formHtml(form));
    const mine = await deps.data.response(at.siteId, form.id, viewer.email);
    if (mine && form.mode === 'once') return html(200, answeredHtml(form, mine.answers));
    return html(200, formHtml(form, mine ? sentOf(mine.answers) : undefined));
  }

  // POST: checked against the definition (R189), then stored (R186).
  const sent = parseSent(Buffer.byteLength(req.body) > deps.limits.responseBytes ? '' : req.body);
  if (Buffer.byteLength(req.body) > deps.limits.responseBytes) return html(422, formHtml(form, sent, new Map([['', LIMITS.size]])));
  const { answers, problems } = checkAnswers(form, sent);
  if (problems.size) return html(422, formHtml(form, sent, problems));
  if (Buffer.byteLength(JSON.stringify(answers)) > deps.limits.responseBytes) return html(422, formHtml(form, sent, new Map([['', LIMITS.size]])));
  const refused = await deps.data.submit({ site: at.siteId, form: form.id, mode: form.mode, email: viewer.email, answers, now, limits: deps.limits });
  if (refused === 'answered') {
    const mine = await deps.data.response(at.siteId, form.id, viewer.email);
    return html(200, answeredHtml(form, mine?.answers ?? {}));
  }
  if (refused) return html(422, formHtml(form, sent, new Map([['', LIMITS[refused]]])));
  return html(200, thanksHtml(form));
}
