// The site API from its storage, the same for the Lambda behind CloudFront,
// the local proxy and the tests: forms' definitions from the sites bucket,
// responses from the site data table, and the edge's records and checks.
import { createHmac } from 'node:crypto';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { FORMS_FILE, type FormDefinition } from '@passa/render';
import type { Config, EdgeReader, SiteData } from '@passa/shared';
import { loadEdgeForApi } from '../load.ts';
import { answer, type ApiRequest, type ApiResponse } from './forms.ts';

// Where the API is served: the site domain, auth.'s origin, and the scheme.
export type ApiPlace = { sites: string; auth: string; scheme?: 'http' | 'https' };
export type SiteApi = (req: ApiRequest, place: ApiPlace) => Promise<ApiResponse>;

// A version's files never change, so its forms are read once; a few hundred
// versions' worth is kept.
const CACHED_VERSIONS = 500;

export function siteApi(input: { edge: EdgeReader; s3: S3Client; bucket: string; data: SiteData; config: Pick<Config, 'forms' | 'siteApi'>; now?: () => number }): SiteApi {
  const edge = loadEdgeForApi();
  const crypto = { createHmac: (algorithm: string, key: string) => createHmac(algorithm, key) };
  const cache = new Map<string, Promise<FormDefinition[]>>();
  const forms = (siteId: string, version: string) => {
    const key = `${siteId}/${version}`;
    let found = cache.get(key);
    if (!found) {
      found = input.s3.send(new GetObjectCommand({ Bucket: input.bucket, Key: `${key}/${FORMS_FILE}` }))
        .then(async ({ Body }) => (JSON.parse((await Body?.transformToString()) ?? '{}') as { forms?: FormDefinition[] }).forms ?? [])
        .catch((err: unknown) => {
          // Without ListBucket, S3 says AccessDenied for a missing file too.
          const name = (err as { name?: string }).name;
          if (name === 'NoSuchKey' || name === 'AccessDenied') return [];
          cache.delete(key); // a failed read isn't remembered
          throw err;
        });
      if (cache.size >= CACHED_VERSIONS) cache.delete(cache.keys().next().value ?? '');
      cache.set(key, found);
    }
    return found;
  };
  return (req, place) => answer(req, {
    enabled: input.config.siteApi.forms,
    edge,
    options: { kvs: input.edge, crypto, sites: place.sites, auth: place.auth, ...(place.scheme ? { scheme: place.scheme } : {}) },
    now: input.now ?? Date.now,
    forms,
    data: input.data,
    limits: input.config.forms,
  });
}
