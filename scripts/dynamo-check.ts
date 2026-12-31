import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoStore } from '../src/store/dynamo.js';
import type { RefreshTokenRecord } from '../src/store/types.js';

/**
 * Runs DynamoStore against DynamoDB Local in Docker, to check the real transaction and condition behavior that the unit tests
 * mock. Needs Docker; pulls amazon/dynamodb-local on first run.
 *
 *   npm run test:dynamo
 */
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as { port: number }).port;
    server.close(() => resolve(port));
  });
});
const waitForPort = async (port: number) => {
  for (let i = 0; i < 60; i++) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (open) {
      await sleep(1500); // the port opens just before DynamoDB Local starts answering
      return;
    }
    await sleep(500);
  }
  throw new Error(`DynamoDB Local did not open port ${port}`);
};

const port = await freePort();
const container = `mcp-dynamo-check-${process.pid}`;
const docker = spawnSync('docker', [
  'run', '-d', '--rm', '--name', container, '-p', `127.0.0.1:${port}:8000`, 'amazon/dynamodb-local:latest',
], { encoding: 'utf8' });
if (docker.status !== 0) {
  console.error(`Could not start DynamoDB Local with Docker: ${(docker.stderr || docker.stdout).trim()}`);
  process.exit(1);
}
const client = new DynamoDBClient({
  endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});
let failed = false;
try {
  await waitForPort(port);
  await client.send(new CreateTableCommand({
    TableName: 'dynamo-check', BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
  }));
  let now = 1_800_000_000;
  const store = new DynamoStore('dynamo-check', client, () => now);
  const base: RefreshTokenRecord = {
    tokenHash: 'h1', grantId: 'g1', clientId: 'c1', userId: 'u1', scopes: ['notes:read'], resource: 'https://x/mcp', expiresAt: now + 600,
  };
  await store.putRefreshToken(base);
  assert.deepEqual(await store.rotateRefreshToken('h1', { ...base, tokenHash: 'h2' }), { kind: 'used' });
  assert.equal((await store.getRefreshToken('h1'))?.rotatedAt, now);
  assert.ok(await store.getRefreshToken('h2'));
  assert.equal((await store.rotateRefreshToken('h1', { ...base, tokenHash: 'h3' })).kind, 'reused');
  assert.equal(await store.getRefreshToken('h3'), null);
  assert.deepEqual(await store.rotateRefreshToken('missing', { ...base, tokenHash: 'h4' }), { kind: 'unknown' });
  assert.equal(await store.getRefreshToken('h4'), null);
  await store.putRefreshToken({ ...base, tokenHash: 'expired', expiresAt: now - 1 });
  assert.deepEqual(await store.rotateRefreshToken('expired', { ...base, tokenHash: 'h5' }), { kind: 'unknown' });
  assert.equal(await store.getRefreshToken('h5'), null);
  console.log('DynamoDB Local checks passed.');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  client.destroy();
  spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
}
process.exit(failed ? 1 : 0);
