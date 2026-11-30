// Hard deletes at the end of the grace period. Deleting a site writes a PURGE
// item whose TTL is the purge time; when DynamoDB expires it, the table stream
// delivers the removed item here (filtered to TTL removals of PURGE, NAME,
// GRANT and MEMBER items). A site that's no longer being deleted is left alone. An expired
// held name (M2 R46) has its edge record removed, unless it's been claimed again.
// An expired share (M5 R133) or membership (M6 R158) takes access away as
// removing it does.
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Events, runtimeEnv, SiteData, SiteFiles, Store } from '@passa/shared';
import { KvsEdgeStore } from '@passa/shared/kvs';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { type Deps, Publisher } from './publisher.ts';

export async function purgeExpired(deps: Deps, siteIds: string[]): Promise<void> {
  const publisher = new Publisher(deps);
  for (const siteId of siteIds) {
    const site = await deps.store.getSite(siteId);
    if (site && site.status !== 'deleting') continue;
    await publisher.purge(siteId);
    await deps.events.record({ action: 'site.purge', result: 'ok', siteId, ...(site ? { userId: site.ownerId } : {}) });
  }
}

// The items of one kind in a batch of stream records: only TTL removals.
function expired(event: DynamoDBStreamEvent, prefix: string, field: string, sk = ''): string[] {
  return event.Records.flatMap((record) => {
    const image = record.dynamodb?.OldImage;
    const ttlRemoval = record.eventName === 'REMOVE' && record.userIdentity?.principalId === 'dynamodb.amazonaws.com';
    const value = image?.[field]?.S;
    return ttlRemoval && image?.pk?.S?.startsWith(prefix) && image.sk?.S?.startsWith(sk) && value ? [value] : [];
  });
}

export const expiredPurges = (event: DynamoDBStreamEvent): string[] => expired(event, 'PURGE#', 'siteId');
export const expiredNames = (event: DynamoDBStreamEvent): string[] => expired(event, 'NAME#', 'name');
// The sites whose shares or memberships expired, once each.
export const expiredGrants = (event: DynamoDBStreamEvent): string[] => [...new Set([...expired(event, 'SITE#', 'siteId', 'GRANT#'), ...expired(event, 'SITE#', 'siteId', 'MEMBER#')])];

let deps: Deps | undefined;

export async function handler(event: DynamoDBStreamEvent): Promise<void> {
  if (!deps) {
    const env = runtimeEnv();
    const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
    deps = {
      store: new Store(db, env.tables.main),
      events: new Events(db, env.tables.events, env.config.retention.eventYears),
      files: new SiteFiles(new S3Client({}), env.buckets),
      edge: new KvsEdgeStore(new CloudFrontKeyValueStoreClient({}), env.edgeStore),
      config: env.config,
      ...(env.siteDataTable ? { siteData: new SiteData(db, env.siteDataTable) } : {}),
    };
  }
  await purgeExpired(deps, expiredPurges(event));
  const publisher = new Publisher(deps);
  for (const name of expiredNames(event)) await publisher.expireName(name);
  for (const siteId of expiredGrants(event)) {
    await publisher.expireGrant(siteId);
    await deps.events.record({ action: 'site.grant.expire', result: 'ok', siteId });
  }
}
