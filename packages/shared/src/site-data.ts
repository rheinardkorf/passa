// Site data (M8): what viewers send to a site's forms, in a table of its own,
// apart from Passa's records, so it can be backed up, sized and deleted apart.
//
//   SITE#<site>                / COUNT                 forms with responses, responses
//   SITE#<site>                / FORM#<id>             a form's response count
//   SITE#<site>                / RATE#<email>#<minute> answers sent that minute (expires)
//   SITE#<site>#FORM#<id>      / RESP#<email>          a once or edit response
//   SITE#<site>#FORM#<id>      / RESP#<email>#<ulid>   a many response
//   SITE#<site>#FORM#<id>      / COUNT#<email>         a person's many responses
//
// Every limit is a conditional write, so it holds under concurrent requests.
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, type DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { fromCursor, type Page, toCursor } from './db.ts';
import { newVersionId } from './ids.ts';

export type FormLimits = { formsPerSite: number; responsesPerSite: number; manyPerPerson: number; perMinute: number };
export type Answers = Record<string, string | number | boolean | string[]>;
export type StoredResponse = { email: string; at: string; answers: Answers };
// A form with responses (R190): its count, and when its first response came.
export type FormCount = { form: string; responses: number; since: string };
// Why a response wasn't stored: one limit each (R192), or a once form answered (R186).
export type Refusal = 'answered' | 'rate' | 'forms' | 'responses' | 'many';

const sitePk = (site: string) => `SITE#${site}`;
const formPk = (site: string, form: string) => `SITE#${site}#FORM#${form}`;

// Which items of a transaction failed their conditions.
function failedAt(err: unknown): number[] | undefined {
  if (!(err instanceof TransactionCanceledException)) return undefined;
  return (err.CancellationReasons ?? []).flatMap((r, i) => (r.Code === 'ConditionalCheckFailed' ? [i] : []));
}

export class SiteData {
  readonly #db: DynamoDBDocumentClient;
  readonly #table: string;

  constructor(db: DynamoDBDocumentClient, table: string) {
    this.#db = db;
    this.#table = table;
  }

  // The one response a once or edit form keeps for a person.
  async response(site: string, form: string, email: string): Promise<StoredResponse | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: { pk: formPk(site, form), sk: `RESP#${email}` } }));
    return Item ? { email: String(Item.email), at: String(Item.at), answers: Item.answers as Answers } : undefined;
  }

  // Stores a response (R186, R192). once: refused if the person has one;
  // edit: replaces theirs; many: adds one. Returns why not, or undefined.
  async submit(input: { site: string; form: string; mode: 'once' | 'edit' | 'many'; email: string; answers: Answers; now: number; limits: FormLimits }): Promise<Refusal | undefined> {
    const { site, form, mode, email, answers, now, limits } = input;
    const at = new Date(now).toISOString();

    // R192: answers sent by one person to one site in a minute, kept for two.
    const minute = Math.floor(now / 60_000);
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table,
        Key: { pk: sitePk(site), sk: `RATE#${email}#${minute}` },
        UpdateExpression: 'ADD n :one SET #ttl = :ttl',
        ConditionExpression: 'attribute_not_exists(n) OR n < :max',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':max': limits.perMinute, ':ttl': (minute + 2) * 60 },
      }));
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return 'rate';
      throw err;
    }

    // A form's first response counts it against the site's forms.
    const formKey = { pk: sitePk(site), sk: `FORM#${form}` };
    const { Item: counted } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: formKey }));
    if (!counted) {
      try {
        await this.#db.send(new TransactWriteCommand({ TransactItems: [
          { Put: { TableName: this.#table, Item: { ...formKey, form, n: 0, since: at }, ConditionExpression: 'attribute_not_exists(pk)' } },
          { Update: {
            TableName: this.#table, Key: { pk: sitePk(site), sk: 'COUNT' },
            UpdateExpression: 'ADD forms :one', ConditionExpression: 'attribute_not_exists(forms) OR forms < :max',
            ExpressionAttributeValues: { ':one': 1, ':max': limits.formsPerSite },
          } },
        ] }));
      } catch (err) {
        const failed = failedAt(err);
        if (!failed) throw err;
        // Another request counted it first: fine. Otherwise the site is full.
        if (!failed.includes(0)) return 'forms';
      }
    }

    const counts = [
      { Update: { TableName: this.#table, Key: formKey, UpdateExpression: 'ADD n :one', ExpressionAttributeValues: { ':one': 1 } } },
      { Update: {
        TableName: this.#table, Key: { pk: sitePk(site), sk: 'COUNT' },
        UpdateExpression: 'ADD n :one', ConditionExpression: 'attribute_not_exists(n) OR n < :max',
        ExpressionAttributeValues: { ':one': 1, ':max': limits.responsesPerSite },
      } },
    ];
    const item = (sk: string) => ({ pk: formPk(site, form), sk, email, at, answers });

    if (mode === 'many') {
      try {
        await this.#db.send(new TransactWriteCommand({ TransactItems: [
          { Put: { TableName: this.#table, Item: item(`RESP#${email}#${newVersionId(now)}`) } },
          { Update: {
            TableName: this.#table, Key: { pk: formPk(site, form), sk: `COUNT#${email}` },
            UpdateExpression: 'ADD n :one', ConditionExpression: 'attribute_not_exists(n) OR n < :max',
            ExpressionAttributeValues: { ':one': 1, ':max': limits.manyPerPerson },
          } },
          ...counts,
        ] }));
        return undefined;
      } catch (err) {
        const failed = failedAt(err);
        if (!failed) throw err;
        return failed.includes(1) ? 'many' : 'responses';
      }
    }

    // once and edit: a new response is counted; edit's later ones replace it.
    try {
      await this.#db.send(new TransactWriteCommand({ TransactItems: [
        { Put: { TableName: this.#table, Item: item(`RESP#${email}`), ConditionExpression: 'attribute_not_exists(pk)' } },
        ...counts,
      ] }));
      return undefined;
    } catch (err) {
      const failed = failedAt(err);
      if (!failed) throw err;
      if (!failed.includes(0)) return 'responses';
      if (mode === 'once') return 'answered';
    }
    await this.#db.send(new PutCommand({ TableName: this.#table, Item: item(`RESP#${email}`) }));
    return undefined;
  }

  // R190: the site's forms with responses, and how many each has.
  async forms(site: string): Promise<FormCount[]> {
    const items = await this.#all(sitePk(site), 'FORM#');
    return items.map((i) => ({ form: String(i.form), responses: Number(i.n ?? 0), since: String(i.since) }));
  }

  // R190: a form's responses, a page at a time, oldest person first.
  async responses(site: string, form: string, options: { limit: number; cursor?: string }): Promise<Page<StoredResponse>> {
    const ExclusiveStartKey = fromCursor(options.cursor);
    const { Items, LastEvaluatedKey } = await this.#db.send(new QueryCommand({
      TableName: this.#table,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :resp)',
      ExpressionAttributeValues: { ':pk': formPk(site, form), ':resp': 'RESP#' },
      Limit: options.limit,
      ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
    }));
    const cursor = toCursor(LastEvaluatedKey);
    return { items: (Items ?? []).map((i) => ({ email: String(i.email), at: String(i.at), answers: i.answers as Answers })), ...(cursor ? { cursor } : {}) };
  }

  // R190: one person's responses to a form, or all of them, and the counts
  // with them, so the limits free up. Returns how many responses went.
  async deleteResponses(site: string, form: string, email?: string): Promise<number> {
    const mine = (sk: string) => email === undefined || sk === `RESP#${email}` || sk.startsWith(`RESP#${email}#`) || sk === `COUNT#${email}`;
    const items = (await this.#all(formPk(site, form))).filter((i) => mine(String(i.sk)));
    const removed = items.filter((i) => String(i.sk).startsWith('RESP#')).length;
    await this.#deleteAll(items.map((i) => ({ pk: String(i.pk), sk: String(i.sk) })));
    const formKey = { pk: sitePk(site), sk: `FORM#${form}` };
    if (email === undefined) {
      // The whole form: it no longer counts against the site's forms.
      const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: formKey }));
      if (Item) {
        await this.#db.send(new TransactWriteCommand({ TransactItems: [
          { Delete: { TableName: this.#table, Key: formKey } },
          { Update: { TableName: this.#table, Key: { pk: sitePk(site), sk: 'COUNT' }, UpdateExpression: 'ADD forms :less, n :fewer', ExpressionAttributeValues: { ':less': -1, ':fewer': -removed } } },
        ] }));
      }
    } else if (removed) {
      await this.#db.send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: this.#table, Key: formKey, UpdateExpression: 'ADD n :fewer', ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeValues: { ':fewer': -removed } } },
        { Update: { TableName: this.#table, Key: { pk: sitePk(site), sk: 'COUNT' }, UpdateExpression: 'ADD n :fewer', ExpressionAttributeValues: { ':fewer': -removed } } },
      ] }));
    }
    return removed;
  }

  // R191: everything a site has, when the site is deleted.
  async deleteSite(site: string): Promise<void> {
    for (const { form } of await this.forms(site)) await this.#deleteAll((await this.#all(formPk(site, form))).map((i) => ({ pk: String(i.pk), sk: String(i.sk) })));
    await this.#deleteAll((await this.#all(sitePk(site))).map((i) => ({ pk: String(i.pk), sk: String(i.sk) })));
  }

  async #all(pk: string, prefix?: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new QueryCommand({
        TableName: this.#table,
        KeyConditionExpression: prefix ? 'pk = :pk AND begins_with(sk, :prefix)' : 'pk = :pk',
        ExpressionAttributeValues: { ':pk': pk, ...(prefix ? { ':prefix': prefix } : {}) },
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }));
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }

  async #deleteAll(keys: { pk: string; sk: string }[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 25) {
      let requests = keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
      for (let attempt = 0; requests.length; attempt++) {
        if (attempt > 8) throw new Error('site data: deletes kept coming back unprocessed');
        if (attempt) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
        const { UnprocessedItems } = await this.#db.send(new BatchWriteCommand({ RequestItems: { [this.#table]: requests } }));
        requests = (UnprocessedItems?.[this.#table] ?? []) as typeof requests;
      }
    }
  }
}
