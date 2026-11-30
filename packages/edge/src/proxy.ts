// The local edge: an HTTP server that runs the real edge handler on each
// request, then serves the rewritten path from the sites bucket with the same
// headers CloudFront adds. Sites are at http://<site-id>.localhost:<port>,
// sign-in at http://localhost:<port> and MCP at http://mcp.localhost:<port>.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { type EdgeReader, siteHeaders } from '@passa/shared';
import { htmxFile, htmxPath } from './build.ts';
import { API_PREFIX, type ApiRequest } from './api/forms.ts';
import type { SiteApi } from './api/site-api.ts';
import { type EdgeRequest, type Header, isResponse, loadHandler, loadViewerResponse } from './load.ts';

export type ProxyOptions = {
  edge: EdgeReader;
  s3: S3Client;
  bucket: string;
  cdnAllowlist: string[];
  auth?: RequestListener;
  mcp?: RequestListener;
  // The site API, at /_passa/api/ on every site host, as CloudFront routes it (M8).
  api?: SiteApi;
  now?: () => number;
};

// Bodies the site API reads are small; anything bigger is cut off here.
const MAX_API_BODY = 64 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_API_BODY) chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Query values are passed on undecoded, the stricter of the ways CloudFront may
// present them; the handler decodes what it needs.
function toEvent(req: IncomingMessage): { request: EdgeRequest } {
  const raw = req.url ?? '/';
  const q = raw.indexOf('?');
  const querystring: Record<string, Header> = {};
  for (const pair of (q === -1 ? '' : raw.slice(q + 1)).split('&').filter(Boolean)) {
    const eq = pair.indexOf('=');
    querystring[eq === -1 ? pair : pair.slice(0, eq)] = { value: eq === -1 ? '' : pair.slice(eq + 1) };
  }
  const headers: Record<string, Header> = {};
  for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[name] = { value };
  const cookies: Record<string, Header> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) cookies[part.slice(0, eq).trim()] = { value: part.slice(eq + 1).trim() };
  }
  return { request: { method: req.method ?? 'GET', uri: q === -1 ? raw : raw.slice(0, q), querystring, headers, cookies } };
}

export function startProxy(options: ProxyOptions, port: number): Promise<Server> {
  const handle = loadHandler();
  const viewerResponse = loadViewerResponse();
  const crypto = { createHmac: (algorithm: string, key: string) => createHmac(algorithm, key) };
  const headers = siteHeaders({ cdnAllowlist: options.cdnAllowlist });
  const htmx = htmxPath();

  async function serve(req: IncomingMessage, res: ServerResponse) {
    // Sign-in is on plain localhost, not auth.localhost: OAuth clients such as
    // Claude Code only allow plain HTTP for the exact name localhost.
    const address = server.address();
    const sites = `localhost:${typeof address === 'object' && address ? address.port : port}`;
    const host = req.headers.host?.toLowerCase();
    if (options.auth && host === sites) {
      options.auth(req, res);
      return;
    }
    if (options.mcp && host === `mcp.${sites}`) {
      options.mcp(req, res);
      return;
    }
    if (options.api && (req.url ?? '').startsWith(API_PREFIX)) {
      const event = toEvent(req).request;
      const apiRequest: ApiRequest = {
        method: req.method ?? 'GET',
        host: req.headers.host ?? '',
        path: event.uri,
        headers: Object.fromEntries(Object.entries(event.headers).map(([name, { value }]) => [name, value])),
        cookies: Object.fromEntries(Object.entries(event.cookies).map(([name, { value }]) => [name, value])),
        body: req.method === 'POST' ? await readBody(req) : '',
      };
      const reply = await options.api(apiRequest, { sites, auth: `http://${sites}`, scheme: 'http' });
      // As CloudFront's response headers policy adds them.
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      res.writeHead(reply.status, reply.headers).end(reply.body);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    const result = await handle(toEvent(req), { kvs: options.edge, crypto, now: (options.now ?? Date.now)(), sites, auth: `http://${sites}`, scheme: 'http' });
    if (isResponse(result)) {
      for (const [name, { value }] of Object.entries(result.headers)) res.setHeader(name, value);
      const cookies = Object.entries(result.cookies ?? {}).map(([name, c]) => `${name}=${c.value}; ${c.attributes}`);
      if (cookies.length) res.setHeader('set-cookie', cookies);
      res.writeHead(result.statusCode).end(req.method === 'HEAD' ? undefined : result.body?.data);
      return;
    }
    // Deployed, HTMX is in the sites bucket (infra uploads it); here, from its package.
    if (result.uri === htmx) {
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' }).end(req.method === 'HEAD' ? undefined : readFileSync(htmxFile()));
      return;
    }
    try {
      const object = await options.s3.send(new GetObjectCommand({ Bucket: options.bucket, Key: result.uri.slice(1) }));
      const etag = object.ETag ?? '';
      res.setHeader('content-type', object.ContentType ?? 'application/octet-stream');
      if (etag) res.setHeader('etag', etag);
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      // As the viewer-response function does on CloudFront.
      const host = req.headers.host ? { host: { value: req.headers.host.replace(/:\d+$/, '') } } : {};
      // S3 metadata reaches the function as x-amz-meta-* headers.
      const metadata = Object.fromEntries(Object.entries(object.Metadata ?? {}).map(([name, value]) => [`x-amz-meta-${name}`, { value }]));
      const extra = viewerResponse({ request: { headers: { ...result.headers, ...host } }, response: { statusCode: 200, headers: metadata } }, { sites: sites.replace(/:\d+$/, '') }).headers;
      for (const [name, { value }] of Object.entries(extra)) res.setHeader(name, value);
      if (etag && req.headers['if-none-match'] === etag) {
        res.writeHead(304).end();
        return;
      }
      const body = await object.Body?.transformToByteArray();
      res.writeHead(200, { 'content-length': String(body?.byteLength ?? 0) }).end(req.method === 'HEAD' ? undefined : body);
    } catch (err) {
      if ((err as { name?: string }).name !== 'NoSuchKey') throw err;
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('Not found');
    }
  }

  const server = createServer((req, res) => {
    serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502).end('Proxy error');
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
