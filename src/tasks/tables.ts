import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { TaskRecord, TaskTable } from './types.js';

/** When a record stops being readable, in ms since the epoch. `undefined` for a task kept without a limit. */
const expiresAtMs = (record: TaskRecord) => (record.ttlMs === null ? undefined : record.createdAt + record.ttlMs);

/**
 * Tasks in the template's table: `TASK#<id>`, sort key `-`. The record is the `data` attribute, as with every other item there;
 * `version` sits beside it for the conditional writes, and `ttl` (seconds) lets DynamoDB delete expired tasks. TTL deletion runs
 * in the background and can lag by days, so `get` checks the expiry itself.
 */
export class DynamoTaskTable implements TaskTable {
  private readonly db: DynamoDBDocumentClient;

  constructor(private readonly tableName: string, client = new DynamoDBClient({}), private readonly now: () => number = Date.now) {
    this.db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async get(taskId: string) {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tableName, Key: { pk: `TASK#${taskId}`, sk: '-' }, ConsistentRead: true }));
    const record = Item?.['data'] as TaskRecord | undefined;
    if (!record) return undefined;
    const expires = expiresAtMs(record);
    return expires !== undefined && expires <= this.now() ? undefined : record;
  }

  async create(record: TaskRecord) {
    await this.db.send(new PutCommand({
      TableName: this.tableName, Item: this.item(record), ConditionExpression: 'attribute_not_exists(pk)',
    }));
  }

  async replace(record: TaskRecord, expectedVersion: number) {
    try {
      await this.db.send(new PutCommand({
        TableName: this.tableName, Item: this.item(record),
        ConditionExpression: '#version = :expected', ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':expected': expectedVersion },
      }));
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  private item(record: TaskRecord) {
    const expires = expiresAtMs(record);
    return {
      pk: `TASK#${record.taskId}`, sk: '-', data: record, version: record.version,
      ...(expires !== undefined && { ttl: Math.ceil(expires / 1000) }),
    };
  }
}

/** For tests: the same contract in a Map. Records are copied in and out, as a real table would. */
export class MemoryTaskTable implements TaskTable {
  readonly records = new Map<string, TaskRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  async get(taskId: string) {
    const record = this.records.get(taskId);
    if (!record) return undefined;
    const expires = expiresAtMs(record);
    return expires !== undefined && expires <= this.now() ? undefined : structuredClone(record);
  }

  async create(record: TaskRecord) {
    if (this.records.has(record.taskId)) throw new Error(`Task "${record.taskId}" exists`);
    this.records.set(record.taskId, structuredClone(record));
  }

  async replace(record: TaskRecord, expectedVersion: number) {
    if (this.records.get(record.taskId)?.version !== expectedVersion) return false;
    this.records.set(record.taskId, structuredClone(record));
    return true;
  }
}
