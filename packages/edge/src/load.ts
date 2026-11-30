// Loads handler.js and response.js the way CloudFront runs them: as plain
// scripts in a fresh context with no Node globals (no require, process or
// Buffer), so tests and the local proxy exercise exactly the code that ships.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

export type Header = { value: string };
export type EdgeRequest = {
  method: string;
  uri: string;
  querystring: Record<string, Header>;
  headers: Record<string, Header>;
  cookies: Record<string, Header>;
};
export type EdgeResponse = {
  statusCode: number;
  statusDescription: string;
  headers: Record<string, Header>;
  cookies?: Record<string, { value: string; attributes: string }>;
  body?: { encoding: 'text'; data: string };
};
export type EdgeOptions = {
  kvs: { get(key: string): Promise<string> };
  crypto: { createHmac(algorithm: string, key: string): { update(data: string): { digest(encoding: 'hex'): string } } };
  now: number;
  sites: string; // the site domain: hosts are <site-id or name>.<sites>
  auth: string; // the auth. origin, e.g. https://auth.example.com
  scheme?: 'http' | 'https'; // for redirects between site hosts; https unless local
};
export type Handle = (event: { request: EdgeRequest }, options: EdgeOptions) => Promise<EdgeRequest | EdgeResponse>;

// The viewer-response event: the viewer's request and the response to it.
export type ResponseEvent = {
  request: { headers: Record<string, Header> };
  response: { statusCode: number; headers: Record<string, Header> };
};
export type ViewerResponse = (event: ResponseEvent, options: { sites: string }) => ResponseEvent['response'];

export const handlerSource = () => readFileSync(new URL('./handler.js', import.meta.url), 'utf8');
export const responseSource = () => readFileSync(new URL('./response.js', import.meta.url), 'utf8');

function load<T>(source: string, name: string, filename: string): T {
  const context = vm.createContext({});
  vm.runInContext(`${source}\n;globalThis.${name} = ${name};`, context, { filename });
  return context[name] as T;
}

export const loadHandler = (): Handle => load<Handle>(handlerSource(), 'handle', 'handler.js');
// The handler as the CloudFront build minifies it, for tests.
export const loadMinifiedHandler = async (): Promise<Handle> => {
  const { minify } = await import('./build.ts');
  return load<Handle>(minify(handlerSource(), 'handle'), 'handle', 'handler.min.js');
};
export const loadViewerResponse = (): ViewerResponse => load<ViewerResponse>(responseSource(), 'viewerResponse', 'response.js');

// The edge as the site API (api/) uses it: handle, to ask what the edge would
// do with a request, and the edge's own host and cookie checks, from one
// context, so the API and the edge can't disagree.
export type EdgeRecord = { cur: string; v: number };
export type SiteAt = { siteId: string; record: EdgeRecord; asked: string };
export type Viewer = { valid: boolean; current: boolean; email: string | null; owner: boolean };
export type EdgeForApi = {
  handle: Handle;
  // The site a host names, with its edge record and the address auth. signs in to.
  siteAt(host: string, options: Pick<EdgeOptions, 'kvs' | 'sites'>): Promise<SiteAt | null>;
  // The viewer a site cookie names, checked as the edge checks it.
  viewer(cookie: string | null, at: SiteAt, options: Pick<EdgeOptions, 'kvs' | 'crypto' | 'now'>): Promise<Viewer>;
};
const API_GLUE = `
async function siteAt(host, options) {
  const at = hostOf(host.toLowerCase(), options.sites);
  if (!at) return null;
  const siteId = await siteIdOf(at, options.kvs);
  const record = siteId ? await readJson(options.kvs, 's:' + siteId) : null;
  if (!record || typeof record.cur !== 'string' || typeof record.v !== 'number') return null;
  return { siteId: siteId, record: record, asked: at.custom ? at.domain : at.label };
}
async function viewer(value, at, options) {
  const checked = await cookieOf(value, at.siteId, at.record, options);
  const c = checked.cookie;
  return { valid: checked.valid, current: checked.current, email: checked.current ? decodePath(c.email.replace(/../g, '%$&')) : null, owner: checked.current && c.tiers === 'o' };
}
globalThis.api = { handle: handle, siteAt: siteAt, viewer: viewer };
`;
export const loadEdgeForApi = (): EdgeForApi => {
  const context = vm.createContext({});
  vm.runInContext(`${handlerSource()}\n${API_GLUE}`, context, { filename: 'handler.js' });
  return context.api as EdgeForApi;
};

export const isResponse = (result: EdgeRequest | EdgeResponse): result is EdgeResponse => 'statusCode' in result;
