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
import { type DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { newVersionId } from './ids.ts';

export type FormLimits = { formsPerSite: number; responsesPerSite: number; manyPerPerson: number; perMinute: number };
export type Answers = Record<string, string | number | boolean | string[]>;
export type StoredResponse = { email: string; at: string; answers: Answers };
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
}
