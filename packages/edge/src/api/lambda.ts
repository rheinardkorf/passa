// The site API on AWS (M8): a function URL behind CloudFront at /_passa/api/*
// on both site distributions. The URL takes no IAM auth, since origin access
// control can't sign browsers' POST bodies, so CloudFront sends a secret
// header and anything without it is refused before it's read. CloudFront also
// sends the site's host, which the URL itself replaces with its own.
import { timingSafeEqual } from 'node:crypto';
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ENV, readConfig, SiteData, siteDomain } from '@passa/shared';
import { KvsEdgeStore } from '@passa/shared/kvs';
import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from 'aws-lambda';
import { HOST_HEADER, SECRET_HEADER } from './headers.ts';
import { type ApiPlace, type SiteApi, siteApi } from './site-api.ts';

const log = (message: string, data?: Record<string, unknown>) => console.log(JSON.stringify({ message, ...data })); // eslint-disable-line no-console

function get(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function setup(): Promise<{ api: SiteApi; secret: Buffer; place: ApiPlace }> {
  const config = readConfig(get(ENV.config));
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const { SecretString } = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: get(ENV.originSecret) }));
  if (!SecretString) throw new Error('the origin secret is empty');
  return {
    api: siteApi({
      edge: new KvsEdgeStore(new CloudFrontKeyValueStoreClient({}), get(ENV.edgeStore)),
      s3: new S3Client({}),
      bucket: get(ENV.sitesBucket),
      data: new SiteData(db, get(ENV.siteDataTable)),
      config,
    }),
    secret: Buffer.from(SecretString),
    place: { sites: siteDomain(config), auth: `https://auth.${config.domain}`, scheme: 'https' },
  };
}

let ready: ReturnType<typeof setup> | undefined;

const fromCloudFront = (sent: string | undefined, secret: Buffer) => {
  const given = Buffer.from(sent ?? '');
  return given.length === secret.length && timingSafeEqual(given, secret);
};

export async function handler(event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> {
  ready ??= setup().catch((err: unknown) => {
    ready = undefined;
    throw err;
  });
  const { api, secret, place } = await ready;
  const headers = event.headers ?? {};
  if (!fromCloudFront(headers[SECRET_HEADER], secret)) return { statusCode: 403, body: '' };
  const cookies: Record<string, string> = {};
  for (const pair of event.cookies ?? []) {
    const eq = pair.indexOf('=');
    if (eq > 0) cookies[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  try {
    const reply = await api({
      method: event.requestContext.http.method,
      host: headers[HOST_HEADER] ?? '',
      path: event.rawPath,
      headers,
      cookies,
      body: event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '',
    }, place);
    return { statusCode: reply.status, headers: reply.headers, body: reply.body ?? '' };
  } catch (err) {
    // Never the request's content: answers are personal data.
    log('site api failed', { path: event.rawPath, error: err instanceof Error ? err.name : 'unknown' });
    return { statusCode: 500, headers: { 'cache-control': 'no-store' }, body: '' };
  }
}
