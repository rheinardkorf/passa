// Custom resource: on deploy, completes the auth keys in Parameter Store (a
// SecureString, generated the first time; later versions may add fields),
// keeping every valid key, then writes the origin secret to its own String
// parameter for CloudFront, and copies the site keys to KeyValueStore, where
// the edge reads them. Returns nothing, so no secret reaches CloudFormation.
//
// Moving from Secrets Manager: while there's no parameter yet, the keys are
// read from the old secret (LEGACY_SECRET_ID), so nobody is signed out.
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, ParameterNotFound, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { completeAuthSecrets } from '@passa/auth/secrets';
import { signingKeyKey } from '@passa/shared';
import { KvsEdgeStore } from '@passa/shared/kvs';
import type { CloudFormationCustomResourceEvent } from 'aws-lambda';

const ssm = new SSMClient({});
const edge = new KvsEdgeStore(new CloudFrontKeyValueStoreClient({}), process.env.KVS_ARN ?? '');
const authName = process.env.AUTH_PARAMETER ?? '';
const originName = process.env.ORIGIN_PARAMETER ?? '';
const legacySecret = process.env.LEGACY_SECRET_ID;

function parseJson(value: string | undefined): unknown {
  try {
    return JSON.parse(value ?? '');
  } catch {
    return undefined;
  }
}

// A parameter's value, or undefined when there's none. Any other failure throws,
// so keys are only ever generated after a read that found nothing.
async function read(name: string, decrypt: boolean): Promise<string | undefined> {
  try {
    return (await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: decrypt }))).Parameter?.Value;
  } catch (err) {
    if (err instanceof ParameterNotFound) return undefined;
    throw err;
  }
}

async function readLegacy(): Promise<string | undefined> {
  if (!legacySecret) return undefined;
  try {
    return (await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: legacySecret }))).SecretString;
  } catch (err) {
    if ((err as { name?: string }).name === 'ResourceNotFoundException') return undefined;
    throw err;
  }
}

export async function handler(event: CloudFormationCustomResourceEvent) {
  const result = { PhysicalResourceId: 'passa-keys' };
  if (event.RequestType === 'Delete') return result;
  const stored = await read(authName, true);
  const current = completeAuthSecrets(parseJson(stored ?? (await readLegacy())), `k${Date.now().toString(36)}`);
  const updated = JSON.stringify(current);
  if (updated !== stored) await ssm.send(new PutParameterCommand({ Name: authName, Value: updated, Type: 'SecureString', Overwrite: true, Description: 'Passa auth keys' }));
  if ((await read(originName, false)) !== current.originVerify) {
    await ssm.send(new PutParameterCommand({ Name: originName, Value: current.originVerify, Type: 'String', Overwrite: true, Description: 'The header CloudFront sends Passa\'s function URLs' }));
  }
  for (const { kid, secret } of current.siteKeys) await edge.set(signingKeyKey(kid), secret);
  return result;
}
