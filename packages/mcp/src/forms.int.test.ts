// Forms' responses for owners (M8 R190, R191) through the MCP tools.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { createServer } from './server.ts';
import { addUser, type TestEnv, testEnv } from './testing/moto.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await testEnv();
  await addUser(env, { id: 'alice' });
  await addUser(env, { id: 'bob' });
});

type Result = { isError?: boolean; text: string; json: () => Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

async function as(userId: string) {
  const server = createServer(env, { userId }, () => undefined);
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return async (name: string, args: Record<string, unknown>): Promise<Result> => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]?.text ?? '';
    return { isError: result.isError === true, text, json: () => JSON.parse(text) };
  };
}

const limits = { formsPerSite: 50, responsesPerSite: 20_000, manyPerPerson: 100, perMinute: 100 };
const lunch = '```form\nid: lunch\nmode: edit\nfields:\n  - { name: attending, type: choice, options: [yes, no], label: Coming? }\n  - { name: guests, type: number }\n```\n';
const book = '```form\nid: book\nmode: many\nfields: [{ name: words, type: text }]\n```\n';

async function familySite(call: Awaited<ReturnType<typeof as>>) {
  const site = (await call('publish', { title: 'Family', files: [{ path: 'index.md', content: `# Home\n\n${lunch}` }, { path: 'book.md', content: `# Book\n\n${book}` }] })).json();
  const send = (form: string, mode: 'edit' | 'many', email: string, answers: Record<string, string | number>, at = Date.now()) =>
    env.siteData.submit({ site: site.site_id, form, mode, email, answers, now: at, limits });
  return { site, send };
}

describe('forms and responses for owners (R190)', () => {
  it('lists the site\'s forms, live and with responses', async () => {
    const call = await as('alice');
    const { site, send } = await familySite(call);
    await send('lunch', 'edit', 'anna@example.com', { attending: 'yes', guests: 2 });
    await send('lunch', 'edit', 'ben@example.com', { attending: 'no' });
    const listed = (await call('list_forms', { site_id: site.site_id })).json();
    expect(listed.forms).toEqual([
      { id: 'book', live: true, responses: 0, mode: 'many', page: '/book/', url: expect.stringMatching(/\/book\/$/), fields: [{ name: 'words', type: 'text', label: 'words' }] },
      { id: 'lunch', live: true, responses: 2, first_response_at: expect.any(String), mode: 'edit', page: '/', url: expect.stringMatching(/\/$/), fields: [{ name: 'attending', type: 'choice', label: 'Coming?' }, { name: 'guests', type: 'number', label: 'guests' }] },
    ]);

    // A form taken off the site keeps its responses, shown as no longer live.
    await call('update', { site_id: site.site_id, files: [{ path: 'index.md', content: '# Home' }] });
    expect((await call('list_forms', { site_id: site.site_id })).json().forms).toEqual([
      expect.objectContaining({ id: 'book', live: true }),
      { id: 'lunch', live: false, responses: 2, first_response_at: expect.any(String) },
    ]);
  });

  it('lists a form\'s responses a page at a time, with its fields in order', async () => {
    const call = await as('alice');
    const { site, send } = await familySite(call);
    for (const [i, email] of ['a@example.com', 'b@example.com', 'c@example.com'].entries()) await send('book', 'many', email, { words: `hi ${i}` });
    await send('lunch', 'edit', 'a@example.com', { guests: 1, attending: 'yes' });
    const first = (await call('list_responses', { site_id: site.site_id, form: 'book', limit: 2 })).json();
    expect(first).toMatchObject({ form: 'book', fields: ['words'], responses: [{ email: 'a@example.com', answers: { words: 'hi 0' } }, { email: 'b@example.com' }] });
    const rest = (await call('list_responses', { site_id: site.site_id, form: 'book', cursor: first.next_cursor })).json();
    expect(rest.responses.map((r: { email: string }) => r.email)).toEqual(['c@example.com']);
    expect(rest.next_cursor).toBeUndefined();
    expect((await call('list_responses', { site_id: site.site_id, form: 'lunch' })).json().fields).toEqual(['attending', 'guests']);
    expect((await call('list_responses', { site_id: site.site_id, form: 'book', cursor: 'nonsense' })).text).toContain('That cursor isn\'t one Passa returned.');
  });

  it('deletes one person\'s responses, or the whole form\'s', async () => {
    const call = await as('alice');
    const { site, send } = await familySite(call);
    await send('book', 'many', 'anna@example.com', { words: 'one' });
    await send('book', 'many', 'anna@example.com', { words: 'two' });
    await send('book', 'many', 'ben@example.com', { words: 'three' });
    expect((await call('delete_responses', { site_id: site.site_id, form: 'book', email: 'Anna@Example.com' })).json()).toEqual({ site_id: site.site_id, form: 'book', email: 'anna@example.com', removed: 2 });
    expect((await call('list_responses', { site_id: site.site_id, form: 'book' })).json().responses.map((r: { email: string }) => r.email)).toEqual(['ben@example.com']);
    expect((await call('delete_responses', { site_id: site.site_id, form: 'book' })).json().removed).toBe(1);
    expect((await call('list_forms', { site_id: site.site_id })).json().forms.find((f: { id: string }) => f.id === 'book').responses).toBe(0);
  });

  it('shows responses to no one but the site\'s owner', async () => {
    const alice = await as('alice');
    const bob = await as('bob');
    const { site, send } = await familySite(alice);
    await send('lunch', 'edit', 'anna@example.com', { guests: 1 });
    for (const [tool, args] of [['list_forms', {}], ['list_responses', { form: 'lunch' }], ['delete_responses', { form: 'lunch' }]] as const) {
      const r = await bob(tool, { site_id: site.site_id, ...args });
      expect(r.isError, tool).toBe(true);
    }
    expect((await alice('list_responses', { site_id: site.site_id, form: 'lunch' })).json().responses).toHaveLength(1);
  });
});

describe('a deployment without forms', () => {
  it('refuses to publish a form, and says how to turn forms on', async () => {
    const server = createServer({ ...env, config: { ...env.config, siteApi: { ...env.config.siteApi, forms: false } } }, { userId: 'alice' }, () => undefined);
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const result = await client.callTool({ name: 'publish', arguments: { title: 'No forms', files: [{ path: 'index.md', content: `# Home\n\n${lunch}\n${book}` }] } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]?.text).toContain('index.md has a form, but forms aren\'t turned on for this Passa.');
  });
});

describe('site deletion (R191)', () => {
  it('deletes a site\'s responses with it', async () => {
    const call = await as('alice');
    const { site, send } = await familySite(call);
    await send('lunch', 'edit', 'anna@example.com', { guests: 1 });
    const deleted = await call('delete', { site_id: site.site_id, now: true });
    expect(deleted.isError, deleted.text).toBe(false);
    expect(deleted.json()).toMatchObject({ deleted: true });
    expect(await env.siteData.forms(site.site_id)).toEqual([]);
    expect(await env.siteData.response(site.site_id, 'lunch', 'anna@example.com')).toBeUndefined();
  });
});
