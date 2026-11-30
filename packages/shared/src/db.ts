// The one module that reads and writes the passa table. Every read is a get or
// a key-condition query; scans belong in standalone maintenance jobs only.
import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DeleteCommand,
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { Domain } from './domains.ts';
import { type LegacyRule, type Rule, toRule } from './rules.ts';

export type Role = 'admin' | 'publisher';

export type User = {
  id: string;
  email: string;
  roles: Role[];
  status: 'active' | 'disabled';
  createdAt: string;
};

export type Site = {
  id: string;
  ownerId: string;
  title: string;
  dataSource?: string;
  dataAsOf?: string;
  current: string;
  // Bumped whenever who may view the site changes, so older cookies stop working.
  accessVersion: number;
  // blocked: a file failed a malware scan, so the site isn't served.
  status: 'active' | 'deleting' | 'blocked';
  // Path rules (M2). None means the whole site is private.
  rules?: Rule[];
  // The rules come from the current version's files (M6 R150): its _site.yml
  // declares access, so set_access is refused and the files are changed instead.
  accessFromFiles?: boolean;
  // Its address when set (M2 R44, R45); otherwise the site ID is.
  name?: string;
  // Custom domains that serve it (M4), and the primary one, which is then its
  // address. Only domains already live are listed: attaching ones aren't yet.
  domains?: string[];
  domain?: string;
  purgeAt?: string;
  createdAt: string;
  updatedAt: string;
};

// The details update can change. Only these names reach setDetails' expression.
export type SiteDetails = { title?: string; dataSource?: string | null; dataAsOf?: string | null };

// Who a name belongs to. heldUntil is set once the site moves to another name
// or none: until then only the owner can claim it again (M2 R46).
export type SiteName = { name: string; siteId: string; ownerId: string; claimedAt: string; heldUntil?: string };

// A file in a version, at the path tools use. A source (Markdown, layouts,
// _site.yml) is stored under _passa/src/<path> and never served (M3 R86); a
// rendered file was made by Passa, from the source named in from if it has one.
// Plain files have no role.
export type FileEntry = { path: string; size: number; contentType: string; sha256: string; role?: 'source' | 'rendered'; from?: string };

// Where a version file is stored, under the version's prefix.
export const storedPath = (f: Pick<FileEntry, 'path' | 'role'>) => (f.role === 'source' ? `_passa/src/${f.path}` : f.path);

export type Version = {
  id: string;
  siteId: string;
  files: FileEntry[];
  size: number;
  createdAt: string;
  createdBy: string;
};

export type UploadFile = { path: string; size: number };

// A sync (begin_upload with a site): the site and the version the folder was
// compared with, and the paths in that version that aren't in the folder.
export type UploadSync = { siteId: string; baseVersion: string; remove: string[] };

export type Upload = {
  id: string;
  ownerId: string;
  // Only the files to upload: for a sync, the new and changed ones.
  files: UploadFile[];
  status: 'pending' | 'ready' | 'used';
  createdAt: string;
  expiresAt: string;
  sync?: UploadSync;
};

// A magic link, stored under the hash of its token (R16). siteId and path, or
// an OAuth interaction, say where to go after sign-in.
export type SignInToken = {
  userId: string;
  siteId?: string;
  path?: string;
  interaction?: string;
  createdAt: string;
  expiresAt: string;
};

// An auth. session, stored under the hash of its ID (R18).
export type Session = {
  userId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string; // the maximum lifetime; idle expiry is checked from lastSeenAt
};

// Thrown when a conditional write fails: the item is missing, belongs to
// someone else, or is in the wrong state. Callers report it as "not found".
export class NotFoundOrConflict extends Error {}

// The name is someone else's, or held for its owner (M2 R46).
export class NameTaken extends Error {}

// The domain is already attached to a site (M4 R114).
export class DomainTaken extends Error {}

// A site is shared with as many emails as it may be (M5 R134).
export class TooManyShares extends Error {}

// A paging cursor that this store didn't hand out.
export class BadCursor extends Error {}

// One path of a site shared with one email (M5, M6 R156): it opens the rule
// at that path, from startsAt (if set) until expiresAt. invitedAt: when the
// last invite went (R130); lastUsedAt: the last sign-in it opened something in
// (M6 R166). Shares made before M6 may have no end.
export type Grant = {
  siteId: string;
  email: string;
  path: string;
  tier: 'shared';
  source: 'share';
  createdAt: string;
  startsAt?: string;
  expiresAt?: string;
  invitedAt?: string;
  lastUsedAt?: string;
};

// One email in one tier of a site (M6 R153), from startsAt until expiresAt
// when they're set; without an end it lasts until removed.
export type Membership = {
  siteId: string;
  email: string;
  tier: string;
  createdAt: string;
  startsAt?: string;
  expiresAt?: string;
  invitedAt?: string;
  lastUsedAt?: string;
};

// Whether a grant opens anything now: after its start, before its end (M6 R158).
export const grantIsLive = (grant: { startsAt?: string; expiresAt?: string }, now: Date) => {
  const at = now.toISOString();
  return (!grant.startsAt || grant.startsAt <= at) && (!grant.expiresAt || grant.expiresAt > at);
};

// A page of results and where the next one starts, if there is one.
export type Page<T> = { items: T[]; cursor?: string };

const userKey = (id: string) => ({ pk: `USER#${id}`, sk: 'PROFILE' });
const siteKey = (id: string) => ({ pk: `SITE#${id}`, sk: 'META' });
const versionKey = (siteId: string, id: string) => ({ pk: `SITE#${siteId}`, sk: `VER#${id}` });
const uploadKey = (id: string) => ({ pk: `UPLOAD#${id}`, sk: 'META' });
const purgeKey = (siteId: string) => ({ pk: `PURGE#${siteId}`, sk: 'META' });
const nameKey = (name: string) => ({ pk: `NAME#${name}`, sk: 'META' });
// Every custom domain is also listed under one index key, for admins (M4 R116).
const domainKey = (domain: string) => ({ pk: `DOMAIN#${domain}`, sk: 'META' });
// A share sits with its site, so the site's shares are one query (M5 R132),
// and one email's are a prefix of it. Emails with # are refused, and paths
// start with /, so GRANT#<email>#/ never matches another email's shares.
const grantKey = (siteId: string, email: string, path: string) => ({ pk: `SITE#${siteId}`, sk: `GRANT#${email}#${path}` });
// Every share is also listed under its owner by end date, for the audit
// across sites (M6 R165); shares from before M6 without an end aren't.
const shareIndex = (ownerId: string, grant: Grant) => (grant.expiresAt
  ? { gsi1pk: `OWNER#${ownerId}`, gsi1sk: `SHARE#${grant.expiresAt}#${grant.siteId}#${grant.email}#${grant.path}` } : {});
// A membership sits with its site under the email, so one person's are a
// prefix query at sign-in (M6 R153); a tier's members are listed through
// gsi2, by email.
const memberKey = (siteId: string, email: string, tier: string) => ({ pk: `SITE#${siteId}`, sk: `MEMBER#${email}#${tier}` });
const tierIndex = (siteId: string, tier: string, email: string) => ({ gsi2pk: `TIER#${siteId}#${tier}`, gsi2sk: `EMAIL#${email}` });
// One per name a site has claimed, so a purge can find its current and held names.
const siteNameKey = (siteId: string, name: string) => ({ pk: `SITE#${siteId}`, sk: `NAME#${name}` });
const tokenKey = (hash: string) => ({ pk: `TOKEN#${hash}`, sk: 'META' });
const sessionKey = (hash: string) => ({ pk: `SESSION#${hash}`, sk: 'META' });
const rateKey = (name: string, windowStart: number) => ({ pk: `RATE#${name}`, sk: `W#${windowStart}` });

const epochSeconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// Paging cursors are the query's last key, opaque to callers.
export const toCursor = (key: Record<string, unknown> | undefined) => (key ? Buffer.from(JSON.stringify(key)).toString('base64url') : undefined);
export function fromCursor(cursor: string | undefined): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (key && typeof key === 'object' && Object.values(key).every((v) => typeof v === 'string')) return key as Record<string, unknown>;
  } catch { /* falls through */ }
  throw new BadCursor();
}

const KEY_ATTRIBUTES = new Set(['pk', 'sk', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk', 'ttl']);

// Strips the key attributes so callers only see the entity.
function strip<T>(item: Record<string, unknown>): T {
  return Object.fromEntries(Object.entries(item).filter(([name]) => !KEY_ATTRIBUTES.has(name))) as T;
}

// A site as stored, with rules from before M6 read in the new form (R162);
// they're written in the new form the next time they change.
function siteOf(item: Record<string, unknown>): Site {
  const site = strip<Site & { rules?: (Rule | LegacyRule)[] }>(item);
  return site.rules ? { ...site, rules: site.rules.map(toRule) } : site;
}

function entity<T>(item: Record<string, unknown> | undefined): T | undefined {
  return item ? strip<T>(item) : undefined;
}

function isConditionFailure(err: unknown) {
  return err instanceof ConditionalCheckFailedException || err instanceof TransactionCanceledException;
}

export class Store {
  readonly #db: DynamoDBDocumentClient;
  readonly #table: string;

  constructor(db: DynamoDBDocumentClient, table: string) {
    this.#db = db;
    this.#table = table;
  }

  async getUser(id: string): Promise<User | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: userKey(id), ConsistentRead: true }));
    return entity<User>(Item);
  }

  async findUserByEmail(email: string): Promise<User | undefined> {
    const { Items } = await this.#db.send(new QueryCommand({
      TableName: this.#table,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk = :sk',
      ExpressionAttributeValues: { ':pk': `EMAIL#${email.toLowerCase()}`, ':sk': 'USER' },
      Limit: 1,
    }));
    return entity<User>(Items?.[0]);
  }

  async putUser(user: User): Promise<void> {
    await this.#db.send(new PutCommand({
      TableName: this.#table,
      // gsi1 finds a user by email; gsi2 lists them all (USERS, by email).
      Item: { ...userKey(user.id), gsi1pk: `EMAIL#${user.email.toLowerCase()}`, gsi1sk: 'USER', gsi2pk: 'USERS', gsi2sk: `EMAIL#${user.email.toLowerCase()}`, ...user },
    }));
  }

  // Every user, by email, for passa admin users list (M5 R143).
  async listUsers(): Promise<User[]> {
    const users: User[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new QueryCommand({
        TableName: this.#table,
        IndexName: 'gsi2',
        KeyConditionExpression: 'gsi2pk = :pk AND begins_with(gsi2sk, :sk)',
        ExpressionAttributeValues: { ':pk': 'USERS', ':sk': 'EMAIL#' },
        ExclusiveStartKey,
      }));
      for (const item of page.Items ?? []) users.push(strip<User>(item));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return users;
  }

  async getSite(id: string): Promise<Site | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: siteKey(id), ConsistentRead: true }));
    return Item ? siteOf(Item) : undefined;
  }

  async listSitesByOwner(ownerId: string): Promise<Site[]> {
    const sites: Site[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new QueryCommand({
        TableName: this.#table,
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
        ExpressionAttributeValues: { ':pk': `OWNER#${ownerId}`, ':sk': 'SITE#' },
        ScanIndexForward: false,
        ExclusiveStartKey,
      }));
      for (const item of page.Items ?? []) sites.push(siteOf(item));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return sites;
  }

  // Writes a new site and its first version together.
  async createSite(site: Site, version: Version): Promise<void> {
    await this.#db.send(new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: this.#table,
            Item: { ...siteKey(site.id), gsi1pk: `OWNER#${site.ownerId}`, gsi1sk: `SITE#${site.createdAt}`, ...site },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
        {
          Put: {
            TableName: this.#table,
            Item: { ...versionKey(site.id, version.id), ...version },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
      ],
    }));
  }

  // Adds a version and makes it current, if the site is the owner's, active,
  // and still on the version this one was built from. Rules, when given, are
  // replaced in the same write, if the site is unchanged since it was read
  // (seen: its updatedAt then), since they were checked against what was read.
  // With rules, the site's rules (and whether they come from its files) change
  // in the same write, refused if the site changed since it was read (seen).
  async addVersion(ownerId: string, version: Version, baseVersionId: string, rules?: { rules: Rule[]; seen: string; fromFiles?: boolean }): Promise<void> {
    try {
      await this.#db.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.#table,
              Item: { ...versionKey(version.siteId, version.id), ...version },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          {
            Update: {
              TableName: this.#table,
              Key: siteKey(version.siteId),
              UpdateExpression: `SET #current = :v, updatedAt = :now${rules ? ', #rules = :rules, accessFromFiles = :files' : ''}`,
              ConditionExpression: `ownerId = :owner AND #status = :active AND #current = :base${rules ? ' AND updatedAt = :seen' : ''}`,
              ExpressionAttributeNames: { '#current': 'current', '#status': 'status', ...(rules ? { '#rules': 'rules' } : {}) },
              ExpressionAttributeValues: {
                ':v': version.id,
                ':now': version.createdAt,
                ':owner': ownerId,
                ':active': 'active',
                ':base': baseVersionId,
                ...(rules ? { ':rules': rules.rules, ':seen': rules.seen, ':files': rules.fromFiles === true } : {}),
              },
            },
          },
        ],
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  async getVersion(siteId: string, id: string): Promise<Version | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: versionKey(siteId, id), ConsistentRead: true }));
    return entity<Version>(Item);
  }

  async listVersions(siteId: string): Promise<Version[]> {
    const versions: Version[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new QueryCommand({
        TableName: this.#table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
        ExpressionAttributeValues: { ':pk': `SITE#${siteId}`, ':sk': 'VER#' },
        ScanIndexForward: false,
        ExclusiveStartKey,
      }));
      for (const item of page.Items ?? []) versions.push(strip<Version>(item));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return versions;
  }

  // One page of versions, newest first, starting after the version given. next
  // is the last version returned, and only set when more follow.
  async listVersionsPage(siteId: string, page: { limit: number; after?: string }): Promise<{ versions: Version[]; next?: string }> {
    const versions: Version[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined = page.after ? versionKey(siteId, page.after) : undefined;
    // Reads one more than asked for, to know whether another page follows.
    do {
      const result = await this.#db.send(new QueryCommand({
        TableName: this.#table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
        ExpressionAttributeValues: { ':pk': `SITE#${siteId}`, ':sk': 'VER#' },
        ScanIndexForward: false,
        Limit: page.limit + 1 - versions.length,
        ExclusiveStartKey,
      }));
      for (const item of result.Items ?? []) versions.push(strip<Version>(item));
      ExclusiveStartKey = result.LastEvaluatedKey;
    } while (ExclusiveStartKey && versions.length <= page.limit);
    const shown = versions.slice(0, page.limit);
    const last = shown.at(-1);
    return last && versions.length > page.limit ? { versions: shown, next: last.id } : { versions: shown };
  }

  // Changes a site's title or data details, if the site is the owner's and
  // active. null removes a data detail.
  async setDetails(ownerId: string, siteId: string, details: SiteDetails, now: string): Promise<void> {
    const set = ['updatedAt = :now'];
    const remove: string[] = [];
    const values: Record<string, unknown> = { ':now': now, ':owner': ownerId, ':active': 'active' };
    for (const [name, value] of Object.entries(details)) {
      if (value === undefined) continue;
      if (value === null) remove.push(name);
      else {
        set.push(`${name} = :${name}`);
        values[`:${name}`] = value;
      }
    }
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: siteKey(siteId),
        UpdateExpression: `SET ${set.join(', ')}${remove.length ? ` REMOVE ${remove.join(', ')}` : ''}`,
        ConditionExpression: 'ownerId = :owner AND #status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: values,
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  async getName(name: string): Promise<SiteName | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: nameKey(name), ConsistentRead: true }));
    return entity<SiteName>(Item);
  }

  // Moves a site from one name (or none) to another (or none), in one
  // transaction: the site must be the owner's, active and still on `from`; the
  // new name must be free, held for this owner, or held past its time; the old
  // one is held until `holdUntil`, and removed by TTL after that.
  async setName(input: { ownerId: string; siteId: string; from?: string; to?: string; now: string; holdUntil: string }): Promise<void> {
    const { ownerId, siteId, from, to, now, holdUntil } = input;
    const items: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']> = [{
      Update: {
        TableName: this.#table,
        Key: siteKey(siteId),
        UpdateExpression: to ? 'SET #name = :to, updatedAt = :now' : 'SET updatedAt = :now REMOVE #name',
        ConditionExpression: `ownerId = :owner AND #status = :active AND ${from ? '#name = :from' : 'attribute_not_exists(#name)'}`,
        ExpressionAttributeNames: { '#name': 'name', '#status': 'status' },
        ExpressionAttributeValues: { ':now': now, ':owner': ownerId, ':active': 'active', ...(to ? { ':to': to } : {}), ...(from ? { ':from': from } : {}) },
      },
    }];
    if (to) {
      items.push({
        Put: {
          TableName: this.#table,
          Item: { ...nameKey(to), name: to, siteId, ownerId, claimedAt: now } satisfies Record<string, unknown> & SiteName,
          ConditionExpression: 'attribute_not_exists(pk) OR (ownerId = :owner AND attribute_exists(heldUntil)) OR heldUntil < :now',
          ExpressionAttributeValues: { ':owner': ownerId, ':now': now },
        },
      }, { Put: { TableName: this.#table, Item: siteNameKey(siteId, to) } });
    }
    if (from) {
      items.push({
        Update: {
          TableName: this.#table,
          Key: nameKey(from),
          UpdateExpression: 'SET heldUntil = :hold, #ttl = :ttl',
          ConditionExpression: 'siteId = :site',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':hold': holdUntil, ':ttl': epochSeconds(holdUntil), ':site': siteId },
        },
      });
    }
    try {
      await this.#db.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (err) {
      // The new name's condition is the second item.
      const reasons = err instanceof TransactionCanceledException ? err.CancellationReasons ?? [] : [];
      if (to && reasons[1]?.Code === 'ConditionalCheckFailed' && reasons[0]?.Code !== 'ConditionalCheckFailed') throw new NameTaken();
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  // Every name a site has claimed that still points at it, current or held.
  async namesOf(siteId: string): Promise<SiteName[]> {
    const { Items } = await this.#db.send(new QueryCommand({
      TableName: this.#table,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
      ExpressionAttributeValues: { ':pk': `SITE#${siteId}`, ':sk': 'NAME#' },
    }));
    const names = await Promise.all((Items ?? []).map((item) => this.getName(String(item.sk).slice('NAME#'.length))));
    return names.filter((n): n is SiteName => n?.siteId === siteId);
  }

  // Replaces a site's path rules, if the site is the owner's, active, and
  // unchanged since it was read (seen: its updatedAt then).
  async setRules(ownerId: string, siteId: string, rules: Rule[], now: string, seen: string): Promise<void> {
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: siteKey(siteId),
        UpdateExpression: 'SET #rules = :rules, updatedAt = :now',
        ConditionExpression: 'ownerId = :owner AND #status = :active AND updatedAt = :seen',
        ExpressionAttributeNames: { '#rules': 'rules', '#status': 'status' },
        ExpressionAttributeValues: { ':rules': rules, ':now': now, ':owner': ownerId, ':active': 'active', ':seen': seen },
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  // Makes an existing version current again (rollback).
  async setCurrentVersion(ownerId: string, siteId: string, versionId: string, now: string): Promise<void> {
    try {
      await this.#db.send(new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.#table,
              Key: versionKey(siteId, versionId),
              ConditionExpression: 'attribute_exists(pk)',
            },
          },
          {
            Update: {
              TableName: this.#table,
              Key: siteKey(siteId),
              UpdateExpression: 'SET #current = :v, updatedAt = :now',
              ConditionExpression: 'ownerId = :owner AND #status = :active',
              ExpressionAttributeNames: { '#current': 'current', '#status': 'status' },
              ExpressionAttributeValues: { ':v': versionId, ':now': now, ':owner': ownerId, ':active': 'active' },
            },
          },
        ],
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  // Removes an old version's record (retention). Refused while it's the site's
  // current version, so a rollback to it can't race the removal: whichever
  // lands second fails.
  async deleteVersion(siteId: string, versionId: string): Promise<void> {
    try {
      await this.#db.send(new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.#table,
              Key: siteKey(siteId),
              ConditionExpression: 'attribute_exists(pk) AND #current <> :v',
              ExpressionAttributeNames: { '#current': 'current' },
              ExpressionAttributeValues: { ':v': versionId },
            },
          },
          { Delete: { TableName: this.#table, Key: versionKey(siteId, versionId) } },
        ],
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  // Stops an active site being served after a malware finding. Returns false
  // if the site doesn't exist or isn't active (already blocked or deleting).
  async blockSite(siteId: string, now: string): Promise<boolean> {
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: siteKey(siteId),
        UpdateExpression: 'SET #status = :blocked, updatedAt = :now',
        ConditionExpression: '#status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':blocked': 'blocked', ':active': 'active', ':now': now },
      }));
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  // Starts the grace period. The PURGE item's TTL fires the hard delete.
  // Blocked sites can be deleted too.
  // Claims a domain for a site; it can only belong to one (M4 R114).
  async claimDomain(domain: Domain): Promise<void> {
    try {
      await this.#db.send(new PutCommand({
        TableName: this.#table,
        Item: { ...domainKey(domain.domain), gsi1pk: 'DOMAINS', gsi1sk: domain.domain, ...domain },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new DomainTaken(domain.domain, { cause: err });
      throw err;
    }
  }

  async getDomain(domain: string): Promise<Domain | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: domainKey(domain), ConsistentRead: true }));
    return entity<Domain>(Item);
  }

  // Saves a domain's progress; only while it still belongs to the same site.
  async saveDomain(domain: Domain): Promise<void> {
    try {
      await this.#db.send(new PutCommand({
        TableName: this.#table,
        Item: { ...domainKey(domain.domain), gsi1pk: 'DOMAINS', gsi1sk: domain.domain, ...domain },
        ConditionExpression: 'siteId = :site',
        ExpressionAttributeValues: { ':site': domain.siteId },
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict(domain.domain, { cause: err });
      throw err;
    }
  }

  async deleteDomain(domain: string, siteId: string): Promise<void> {
    try {
      await this.#db.send(new DeleteCommand({
        TableName: this.#table, Key: domainKey(domain), ConditionExpression: 'siteId = :site', ExpressionAttributeValues: { ':site': siteId },
      }));
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  async listDomains(): Promise<Domain[]> {
    const out: Domain[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new QueryCommand({
        TableName: this.#table, IndexName: 'gsi1', KeyConditionExpression: 'gsi1pk = :pk', ExpressionAttributeValues: { ':pk': 'DOMAINS' },
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }));
      out.push(...(page.Items ?? []).map((item) => strip<Domain>(item)));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }

  // Sets which live domains serve a site, and its primary (M4 R114, R117).
  async setSiteDomains(siteId: string, domains: string[], primary: string | undefined, now: string): Promise<void> {
    const set = ['updatedAt = :now', ...(domains.length ? ['domains = :domains'] : []), ...(primary ? ['#domain = :primary'] : [])];
    const remove = [...(domains.length ? [] : ['domains']), ...(primary ? [] : ['#domain'])];
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: siteKey(siteId),
        UpdateExpression: `SET ${set.join(', ')}${remove.length ? ` REMOVE ${remove.join(', ')}` : ''}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#domain': 'domain' },
        ExpressionAttributeValues: { ':now': now, ...(domains.length ? { ':domains': domains } : {}), ...(primary ? { ':primary': primary } : {}) },
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict(siteId, { cause: err });
      throw err;
    }
  }

  // Shares a site with an email, or updates the share (M5 R128, R133). Refused
  // when the site already has max shares and this email isn't one of them.
  async putGrant(grant: Grant, ownerId: string, max: number): Promise<void> {
    if (grant.email.includes('#')) throw new Error('emails with # can\'t be shared with');
    if (!(await this.getGrant(grant.siteId, grant.email, grant.path)) && (await this.listGrants(grant.siteId)).length >= max) throw new TooManyShares(grant.siteId);
    await this.#db.send(new PutCommand({
      TableName: this.#table,
      Item: { ...grantKey(grant.siteId, grant.email, grant.path), ...shareIndex(ownerId, grant), ...grant, ...(grant.expiresAt ? { ttl: epochSeconds(grant.expiresAt) } : {}) },
    }));
  }

  async getGrant(siteId: string, email: string, path: string): Promise<Grant | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: grantKey(siteId, email, path), ConsistentRead: true }));
    return entity<Grant>(Item);
  }

  async #queryGrants(siteId: string, prefix: string): Promise<Grant[]> {
    const { Items } = await this.#db.send(new QueryCommand({
      TableName: this.#table,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
      ExpressionAttributeValues: { ':pk': `SITE#${siteId}`, ':sk': prefix },
      ConsistentRead: true,
    }));
    // Shares from before shares had paths (dev only) open nothing, and are left out.
    return (Items ?? []).filter((item) => typeof item.path === 'string').map((item) => strip<Grant>(item));
  }

  // Every share of a site; at most limits.sharesPerSite, so one page.
  listGrants(siteId: string): Promise<Grant[]> {
    return this.#queryGrants(siteId, 'GRANT#');
  }

  // The paths of a site shared with one email.
  grantsFor(siteId: string, email: string): Promise<Grant[]> {
    return email.includes('#') ? Promise.resolve([]) : this.#queryGrants(siteId, `GRANT#${email}#/`);
  }

  // Removes one shared path, or with no path every path shared with the
  // email; how many were removed (M5 R131).
  async deleteGrants(siteId: string, email: string, path?: string): Promise<number> {
    const paths = path ? [path] : (await this.grantsFor(siteId, email)).map((g) => g.path);
    let removed = 0;
    for (const p of paths) {
      const { Attributes } = await this.#db.send(new DeleteCommand({ TableName: this.#table, Key: grantKey(siteId, email, p), ReturnValues: 'ALL_OLD' }));
      if (Attributes) removed++;
    }
    return removed;
  }

  // Every share across an owner's sites, soonest end first, ending before
  // `before` if given (M6 R165). Eventually consistent, as indexes are.
  async listOwnerShares(ownerId: string, options: { before?: string; siteId?: string; limit: number; cursor?: string }): Promise<Page<Grant>> {
    const ExclusiveStartKey = fromCursor(options.cursor);
    const { Items, LastEvaluatedKey } = await this.#db.send(new QueryCommand({
      TableName: this.#table,
      IndexName: 'gsi1',
      KeyConditionExpression: options.before ? 'gsi1pk = :pk AND gsi1sk BETWEEN :from AND :to' : 'gsi1pk = :pk AND begins_with(gsi1sk, :from)',
      ...(options.siteId ? { FilterExpression: 'siteId = :site' } : {}),
      ExpressionAttributeValues: {
        ':pk': `OWNER#${ownerId}`, ':from': 'SHARE#',
        ...(options.before ? { ':to': `SHARE#${options.before}` } : {}),
        ...(options.siteId ? { ':site': options.siteId } : {}),
      },
      Limit: options.limit,
      ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
    }));
    const cursor = toCursor(LastEvaluatedKey);
    return { items: (Items ?? []).map((item) => strip<Grant>(item)), ...(cursor ? { cursor } : {}) };
  }

  // Adds an email to a tier, or replaces its dates (M6 R153).
  async putMembership(m: Membership): Promise<void> {
    if (m.email.includes('#')) throw new Error('emails with # can\'t be members');
    await this.#db.send(new PutCommand({
      TableName: this.#table,
      Item: { ...memberKey(m.siteId, m.email, m.tier), ...tierIndex(m.siteId, m.tier, m.email), ...m, ...(m.expiresAt ? { ttl: epochSeconds(m.expiresAt) } : {}) },
    }));
  }

  async getMembership(siteId: string, email: string, tier: string): Promise<Membership | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: memberKey(siteId, email, tier), ConsistentRead: true }));
    return entity<Membership>(Item);
  }

  // One email's memberships of a site, for sign-in (M6 R153).
  async membershipsFor(siteId: string, email: string): Promise<Membership[]> {
    if (email.includes('#')) return [];
    const { Items } = await this.#db.send(new QueryCommand({
      TableName: this.#table,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
      ExpressionAttributeValues: { ':pk': `SITE#${siteId}`, ':sk': `MEMBER#${email}#` },
      ConsistentRead: true,
    }));
    return (Items ?? []).map((item) => strip<Membership>(item));
  }

  // A site's memberships a page at a time, by email; one tier's through gsi2
  // (M6 R155). There's no member limit, so this is always paged.
  async listMemberships(siteId: string, options: { tier?: string; limit: number; cursor?: string }): Promise<Page<Membership>> {
    const ExclusiveStartKey = fromCursor(options.cursor);
    const { Items, LastEvaluatedKey } = await this.#db.send(new QueryCommand({
      TableName: this.#table,
      ...(options.tier
        ? { IndexName: 'gsi2', KeyConditionExpression: 'gsi2pk = :pk', ExpressionAttributeValues: { ':pk': `TIER#${siteId}#${options.tier}` } }
        : { KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)', ExpressionAttributeValues: { ':pk': `SITE#${siteId}`, ':sk': 'MEMBER#' }, ConsistentRead: true }),
      Limit: options.limit,
      ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
    }));
    const cursor = toCursor(LastEvaluatedKey);
    return { items: (Items ?? []).map((item) => strip<Membership>(item)), ...(cursor ? { cursor } : {}) };
  }

  // Removes one membership, or with no tier every membership of the email;
  // how many were removed (M6 R154).
  async deleteMemberships(siteId: string, email: string, tier?: string): Promise<number> {
    const tiers = tier ? [tier] : (await this.membershipsFor(siteId, email)).map((m) => m.tier);
    let removed = 0;
    for (const t of tiers) {
      const { Attributes } = await this.#db.send(new DeleteCommand({ TableName: this.#table, Key: memberKey(siteId, email, t), ReturnValues: 'ALL_OLD' }));
      if (Attributes) removed++;
    }
    return removed;
  }

  // Records the day a grant last opened something (M6 R166). Only if it still
  // exists: one removed meanwhile isn't written back.
  async markUsed(grant: { kind: 'share'; siteId: string; email: string; path: string } | { kind: 'member'; siteId: string; email: string; tier: string }, at: string): Promise<void> {
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: grant.kind === 'share' ? grantKey(grant.siteId, grant.email, grant.path) : memberKey(grant.siteId, grant.email, grant.tier),
        UpdateExpression: 'SET lastUsedAt = :at',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':at': at },
      }));
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  // Who may view the site has changed (an unshare, an expiry): every cookie
  // for it then re-checks through auth. (M5 R131).
  async bumpAccessVersion(siteId: string, now: string): Promise<void> {
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: siteKey(siteId),
        UpdateExpression: 'ADD accessVersion :one SET updatedAt = :now',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':one': 1, ':now': now },
      }));
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  async markDeleting(ownerId: string, siteId: string, purgeAt: string, now: string): Promise<void> {
    try {
      await this.#db.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.#table,
              Key: siteKey(siteId),
              UpdateExpression: 'SET #status = :deleting, purgeAt = :purgeAt, updatedAt = :now',
              ConditionExpression: 'ownerId = :owner AND #status IN (:active, :blocked)',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':deleting': 'deleting', ':purgeAt': purgeAt, ':now': now, ':owner': ownerId, ':active': 'active', ':blocked': 'blocked' },
            },
          },
          {
            Put: {
              TableName: this.#table,
              Item: { ...purgeKey(siteId), siteId, ttl: epochSeconds(purgeAt) },
            },
          },
        ],
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  // Removes every record of a site: META, all versions and any PURGE marker.
  async deleteSiteRecords(siteId: string): Promise<void> {
    // Names first, and only those still pointing at this site: a held name may
    // have been claimed for another site since.
    for (const { name } of await this.namesOf(siteId)) {
      await this.#db.send(new DeleteCommand({ TableName: this.#table, Key: nameKey(name), ConditionExpression: 'siteId = :site', ExpressionAttributeValues: { ':site': siteId } }))
        .catch((err: unknown) => {
          if (!isConditionFailure(err)) throw err;
        });
    }
    const keys: Record<string, string>[] = [purgeKey(siteId)];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new QueryCommand({
        TableName: this.#table,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': `SITE#${siteId}` },
        ProjectionExpression: 'pk, sk',
        ExclusiveStartKey,
      }));
      for (const item of page.Items ?? []) keys.push({ pk: String(item.pk), sk: String(item.sk) });
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);

    for (let i = 0; i < keys.length; i += 25) {
      let requests = keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
      while (requests.length) {
        const { UnprocessedItems } = await this.#db.send(new BatchWriteCommand({ RequestItems: { [this.#table]: requests } }));
        requests = (UnprocessedItems?.[this.#table] ?? []) as typeof requests;
      }
    }
  }

  async putUpload(upload: Upload): Promise<void> {
    await this.#db.send(new PutCommand({
      TableName: this.#table,
      Item: { ...uploadKey(upload.id), ...upload, ttl: epochSeconds(upload.expiresAt) },
      ConditionExpression: 'attribute_not_exists(pk)',
    }));
  }

  // DynamoDB deletes expired items lazily, so expiry is checked here too.
  async getUpload(id: string, now: string): Promise<Upload | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: uploadKey(id), ConsistentRead: true }));
    const upload = entity<Upload>(Item);
    return upload && upload.expiresAt > now ? upload : undefined;
  }

  async markUploadReady(ownerId: string, id: string): Promise<void> {
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: uploadKey(id),
        UpdateExpression: 'SET #status = :ready',
        ConditionExpression: 'ownerId = :owner AND #status = :pending',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':ready': 'ready', ':pending': 'pending', ':owner': ownerId },
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  // Claims a ready upload for one publish or update, so it can't be used twice.
  async markUploadUsed(ownerId: string, id: string): Promise<void> {
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: uploadKey(id),
        UpdateExpression: 'REMOVE files SET #status = :used',
        ConditionExpression: 'ownerId = :owner AND #status = :ready',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':used': 'used', ':ready': 'ready', ':owner': ownerId },
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  async putSignInToken(hash: string, token: SignInToken): Promise<void> {
    await this.#db.send(new PutCommand({
      TableName: this.#table,
      Item: { ...tokenKey(hash), ...token, ttl: epochSeconds(token.expiresAt) },
      ConditionExpression: 'attribute_not_exists(pk)',
    }));
  }

  // Deletes the token and returns it if it was still valid, so each link
  // works at most once even when two requests race.
  async takeSignInToken(hash: string, now: string): Promise<SignInToken | undefined> {
    const { Attributes } = await this.#db.send(new DeleteCommand({ TableName: this.#table, Key: tokenKey(hash), ReturnValues: 'ALL_OLD' }));
    const token = entity<SignInToken>(Attributes);
    return token && token.expiresAt > now ? token : undefined;
  }

  // ttl is when DynamoDB may remove it: the earlier of idle and maximum expiry.
  async putSession(hash: string, session: Session, ttl: number): Promise<void> {
    await this.#db.send(new PutCommand({
      TableName: this.#table,
      Item: { ...sessionKey(hash), ...session, ttl },
      ConditionExpression: 'attribute_not_exists(pk)',
    }));
  }

  async getSession(hash: string): Promise<Session | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: sessionKey(hash), ConsistentRead: true }));
    return entity<Session>(Item);
  }

  async touchSession(hash: string, lastSeenAt: string, ttl: number): Promise<void> {
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: sessionKey(hash),
        UpdateExpression: 'SET lastSeenAt = :now, #ttl = :ttl',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':now': lastSeenAt, ':ttl': ttl },
      }));
    } catch (err) {
      if (isConditionFailure(err)) throw new NotFoundOrConflict();
      throw err;
    }
  }

  async deleteSession(hash: string): Promise<void> {
    await this.#db.send(new DeleteCommand({ TableName: this.#table, Key: sessionKey(hash) }));
  }

  // Counts one request against a fixed window and returns the count so far.
  async countRequest(name: string, windowStart: number, windowSeconds: number): Promise<number> {
    const { Attributes } = await this.#db.send(new UpdateCommand({
      TableName: this.#table,
      Key: rateKey(name, windowStart),
      UpdateExpression: 'ADD #count :one SET #ttl = :ttl',
      ExpressionAttributeNames: { '#count': 'count', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':one': 1, ':ttl': windowStart + windowSeconds },
      ReturnValues: 'UPDATED_NEW',
    }));
    return Number(Attributes?.count ?? 0);
  }
}
