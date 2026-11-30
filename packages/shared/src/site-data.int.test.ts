// Site data against Moto (M8 R186, R192): the modes and every limit.
import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { beforeAll, describe, expect, it } from 'vitest';
import { SiteData } from './site-data.ts';
import { createTables } from './tables.ts';

const endpoint = process.env.PASSA_TEST_AWS_ENDPOINT ?? 'http://127.0.0.1:5005';
const client = new DynamoDBClient({ endpoint, region: 'ap-southeast-2', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
const db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
const table = `passa-test-site-data-${randomUUID().slice(0, 8)}`;
const data = new SiteData(db, table);
const limits = { formsPerSite: 2, responsesPerSite: 5, manyPerPerson: 2, perMinute: 3 };
const NOW = Date.UTC(2026, 11, 1, 9, 0);
// Each test its own site, and minutes apart so the rate limit stays out of the way.
let minutes = 0;
const fresh = () => ({ site: `site-${randomUUID().slice(0, 8)}`, now: NOW + (minutes += 2) * 60_000 });

beforeAll(async () => {
  await createTables(client, { main: `${table}-main`, events: `${table}-events`, siteData: table });
});

const count = async (site: string, sk: string) => (await db.send(new GetCommand({ TableName: table, Key: { pk: `SITE#${site}`, sk } }))).Item;
const responses = async (site: string, form: string) => (await db.send(new QueryCommand({
  TableName: table, KeyConditionExpression: 'pk = :pk AND begins_with(sk, :resp)', ExpressionAttributeValues: { ':pk': `SITE#${site}#FORM#${form}`, ':resp': 'RESP#' },
}))).Items ?? [];

describe('SiteData', () => {
  it('once: keeps the first response and refuses a second, also sent at the same time', async () => {
    const { site, now } = fresh();
    const send = (guests: number) => data.submit({ site, form: 'dog', mode: 'once', email: 'anna@example.com', answers: { guests }, now, limits: { ...limits, perMinute: 10 } });
    const results = await Promise.all([send(1), send(2), send(3)]);
    expect(results.filter((r) => r === undefined)).toHaveLength(1);
    expect(results.filter((r) => r === 'answered')).toHaveLength(2);
    expect(await responses(site, 'dog')).toHaveLength(1);
    expect(await count(site, 'FORM#dog')).toMatchObject({ n: 1 });
    expect(await count(site, 'COUNT')).toMatchObject({ n: 1, forms: 1 });
  });

  it('edit: replaces the person\'s response, counted once', async () => {
    const { site, now } = fresh();
    expect(await data.submit({ site, form: 'lunch', mode: 'edit', email: 'anna@example.com', answers: { attending: 'yes', guests: 2 }, now, limits })).toBeUndefined();
    expect(await data.submit({ site, form: 'lunch', mode: 'edit', email: 'anna@example.com', answers: { attending: 'yes', guests: 3 }, now: now + 1000, limits })).toBeUndefined();
    expect(await data.response(site, 'lunch', 'anna@example.com')).toEqual({ email: 'anna@example.com', at: new Date(now + 1000).toISOString(), answers: { attending: 'yes', guests: 3 } });
    expect(await data.response(site, 'lunch', 'ben@example.com')).toBeUndefined();
    expect(await count(site, 'FORM#lunch')).toMatchObject({ n: 1 });
  });

  it('many: keeps each response, up to the cap per person', async () => {
    const { site, now } = fresh();
    const sign = (email: string, i: number) => data.submit({ site, form: 'guestbook', mode: 'many', email, answers: { words: `hello ${i}` }, now: now + i, limits });
    expect(await sign('anna@example.com', 1)).toBeUndefined();
    expect(await sign('anna@example.com', 2)).toBeUndefined();
    expect(await sign('anna@example.com', 3)).toBe('many');
    expect(await sign('ben@example.com', 4)).toBeUndefined();
    expect((await responses(site, 'guestbook')).map((r) => r.answers)).toEqual(expect.arrayContaining([{ words: 'hello 1' }, { words: 'hello 2' }, { words: 'hello 4' }]));
    expect(await count(site, 'FORM#guestbook')).toMatchObject({ n: 3 });
  });

  it('limits the responses a person sends a site in a minute', async () => {
    const { site, now } = fresh();
    const send = (i: number, at = now) => data.submit({ site, form: 'guestbook', mode: 'many', email: 'anna@example.com', answers: { i }, now: at, limits: { ...limits, manyPerPerson: 10 } });
    expect(await send(1)).toBeUndefined();
    expect(await send(2)).toBeUndefined();
    expect(await send(3)).toBeUndefined();
    expect(await send(4)).toBe('rate');
    // Someone else isn't held up, and the next minute is a new one.
    expect(await data.submit({ site, form: 'guestbook', mode: 'many', email: 'ben@example.com', answers: {}, now, limits })).toBeUndefined();
    expect(await send(5, now + 60_000)).toBeUndefined();
  });

  it('limits the forms a site has responses for, and its responses', async () => {
    const { site, now } = fresh();
    const send = (form: string, email: string, at = now) => data.submit({ site, form, mode: 'once', email, answers: {}, now: at, limits: { ...limits, perMinute: 100 } });
    expect(await send('a', 'anna@example.com')).toBeUndefined();
    expect(await send('b', 'anna@example.com')).toBeUndefined();
    expect(await send('c', 'anna@example.com')).toBe('forms');
    // Forms already counted still take answers, up to the site's total.
    expect(await send('a', 'ben@example.com')).toBeUndefined();
    expect(await send('a', 'cleo@example.com')).toBeUndefined();
    expect(await send('b', 'ben@example.com')).toBeUndefined();
    expect(await send('b', 'cleo@example.com')).toBe('responses');
    expect(await count(site, 'COUNT')).toMatchObject({ n: 5, forms: 2 });
  });

  it('lists forms and pages through responses (R190)', async () => {
    const { site, now } = fresh();
    const big = { ...limits, perMinute: 100, responsesPerSite: 100 };
    for (const [i, email] of ['a@example.com', 'b@example.com', 'c@example.com'].entries()) {
      await data.submit({ site, form: 'lunch', mode: 'edit', email, answers: { guests: i }, now: now + i, limits: big });
    }
    await data.submit({ site, form: 'dog', mode: 'once', email: 'a@example.com', answers: { name: 'Rex' }, now, limits: big });
    expect((await data.forms(site)).map((f) => [f.form, f.responses]).sort()).toEqual([['dog', 1], ['lunch', 3]]);
    const first = await data.responses(site, 'lunch', { limit: 2 });
    expect(first.items.map((r) => r.email)).toEqual(['a@example.com', 'b@example.com']);
    const rest = await data.responses(site, 'lunch', { limit: 2, ...(first.cursor ? { cursor: first.cursor } : {}) });
    expect(rest.items).toEqual([{ email: 'c@example.com', at: new Date(now + 2).toISOString(), answers: { guests: 2 } }]);
  });

  it('deletes one person\'s responses, exactly theirs, and the counts with them (R190)', async () => {
    const { site, now } = fresh();
    const big = { ...limits, perMinute: 100, responsesPerSite: 100, manyPerPerson: 100 };
    for (const email of ['a@example.com', 'a@example.com', 'a@example.com.au']) {
      await data.submit({ site, form: 'book', mode: 'many', email, answers: {}, now, limits: big });
    }
    expect(await data.deleteResponses(site, 'book', 'a@example.com')).toBe(2);
    expect((await responses(site, 'book')).map((r) => r.email)).toEqual(['a@example.com.au']);
    expect(await count(site, 'FORM#book')).toMatchObject({ n: 1 });
    expect(await count(site, 'COUNT')).toMatchObject({ n: 1, forms: 1 });
    // Their many count went too: they can answer again.
    expect((await db.send(new GetCommand({ TableName: table, Key: { pk: `SITE#${site}#FORM#book`, sk: 'COUNT#a@example.com' } }))).Item).toBeUndefined();
    expect(await data.deleteResponses(site, 'book', 'nobody@example.com')).toBe(0);
  });

  it('deletes a whole form\'s responses, which frees its place among the site\'s forms (R190, R192)', async () => {
    const { site, now } = fresh();
    const send = (form: string) => data.submit({ site, form, mode: 'once', email: 'a@example.com', answers: {}, now, limits: { ...limits, perMinute: 100 } });
    await send('a');
    await send('b');
    expect(await send('c')).toBe('forms');
    expect(await data.deleteResponses(site, 'a')).toBe(1);
    expect(await count(site, 'COUNT')).toMatchObject({ n: 1, forms: 1 });
    expect(await data.forms(site)).toMatchObject([{ form: 'b' }]);
    expect(await send('c')).toBeUndefined();
  });

  it('deletes everything a site has (R191)', async () => {
    const { site, now } = fresh();
    await data.submit({ site, form: 'book', mode: 'many', email: 'a@example.com', answers: { w: 1 }, now, limits });
    await data.submit({ site, form: 'lunch', mode: 'edit', email: 'a@example.com', answers: {}, now, limits });
    const other = fresh().site;
    await data.submit({ site: other, form: 'book', mode: 'many', email: 'a@example.com', answers: {}, now, limits });
    await data.deleteSite(site);
    for (const pk of [`SITE#${site}`, `SITE#${site}#FORM#book`, `SITE#${site}#FORM#lunch`]) {
      expect((await db.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk } }))).Items, pk).toEqual([]);
    }
    expect(await data.forms(other)).toHaveLength(1);
  });
});
