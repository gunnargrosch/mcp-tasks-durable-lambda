import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { DynamoStore } from '../src/store/dynamo.js';
import type { RefreshTokenRecord } from '../src/store/types.js';

const base: RefreshTokenRecord = {
  tokenHash: 'old', grantId: 'g1', clientId: 'c1', userId: 'u1', scopes: ['notes:read'], resource: 'https://x/mcp', expiresAt: 2000,
};
const replacement: RefreshTokenRecord = { ...base, tokenHash: 'new' };
const canceled = (code = 'ConditionalCheckFailed') => new TransactionCanceledException({
  message: 'Transaction cancelled', $metadata: {}, CancellationReasons: [{ Code: code }],
});

function storeWith(send: (command: unknown) => Promise<unknown>) {
  const store = new DynamoStore('table', undefined, () => 1000);
  (store as unknown as { db: { send: typeof send } }).db = { send };
  return store;
}

describe('DynamoStore refresh token rotation', () => {
  it('should mark the old token and store its replacement in one transaction', async () => {
    const sent: unknown[] = [];
    const store = storeWith(async (command) => { sent.push(command); return {}; });
    expect(await store.rotateRefreshToken('old', replacement)).toEqual({ kind: 'used' });
    expect(sent[0]).toBeInstanceOf(TransactWriteCommand);
    const items = (sent[0] as TransactWriteCommand).input.TransactItems!;
    expect(items[0]!.Update).toMatchObject({
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#data.rotatedAt) AND expiresAt > :now',
      ExpressionAttributeValues: { ':now': 1000 },
    });
    expect(items[1]!.Put?.Item).toMatchObject({ pk: 'REFRESH#new', sk: '-', data: replacement, expiresAt: 2000, ttl: 2000 });
  });

  it('should report a spent token as reused when the transaction condition fails', async () => {
    const old = { ...base, rotatedAt: 1000 };
    const store = storeWith(async (command) => {
      if (command instanceof TransactWriteCommand) throw canceled();
      if (command instanceof GetCommand) return { Item: { data: old } };
      throw new Error('unexpected command');
    });
    const result = await store.rotateRefreshToken('old', replacement);
    expect(result).toMatchObject({ kind: 'reused', record: { rotatedAt: 1000 } });
  });

  it('should report an unknown token as unknown when the transaction condition fails', async () => {
    const store = storeWith(async (command) => {
      if (command instanceof TransactWriteCommand) throw canceled();
      if (command instanceof GetCommand) return {};
      throw new Error('unexpected command');
    });
    expect(await store.rotateRefreshToken('old', replacement)).toEqual({ kind: 'unknown' });
  });

  it('should retry the transaction when another refresh overlapped and caused a conflict', async () => {
    let writes = 0;
    const store = storeWith(async (command) => {
      if (command instanceof TransactWriteCommand) {
        writes++;
        if (writes === 1) throw canceled('TransactionConflict');
        return {};
      }
      if (command instanceof GetCommand) return { Item: { data: base } };
      throw new Error('unexpected command');
    });
    expect(await store.rotateRefreshToken('old', replacement)).toEqual({ kind: 'used' });
    expect(writes).toBe(2);
  });

  it('should report reused if an overlapping refresh committed before the conflict retry', async () => {
    const old = { ...base, rotatedAt: 1000 };
    const store = storeWith(async (command) => {
      if (command instanceof TransactWriteCommand) throw canceled('TransactionConflict');
      if (command instanceof GetCommand) return { Item: { data: old } };
      throw new Error('unexpected command');
    });
    expect(await store.rotateRefreshToken('old', replacement)).toMatchObject({ kind: 'reused', record: { rotatedAt: 1000 } });
  });
});
