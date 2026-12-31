import { LocalDurableTestRunner } from '@aws/durable-execution-sdk-js-testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { starterJob } from '../src/tasks/starterJob.js';
import { DurableTaskStore } from '../src/tasks/store.js';
import { MemoryTaskTable } from '../src/tasks/tables.js';
import { FakeExecutions, formClient } from './taskHelpers.js';

const PRINCIPAL = JSON.stringify(['client', 'ada', true]);

async function runStarter(work: (input: string, status: (m: string) => Promise<boolean>, taskId: string) => Promise<string>, options: { cancelFirst?: boolean } = {}) {
  const table = new MemoryTaskTable();
  const store = new DurableTaskStore(table, new FakeExecutions());
  const task = await store.create({
    ttlMs: 3_600_000, principal: PRINCIPAL, clientCapabilities: formClient,
    context: { tool: 'my_tool', userId: 'ada', input: 'hello' },
  });
  if (options.cancelFirst) await store.cancel(task.taskId, { principal: PRINCIPAL });
  const runner = new LocalDurableTestRunner({ handlerFunction: starterJob({ table, work: (context, status, taskId) => work(context.input, status, taskId) }) });
  const result = (await runner.run({ payload: { taskId: task.taskId } })).getResult() as { outcome: string };
  return { result, task: await store.get(task.taskId, { principal: PRINCIPAL }) };
}

describe('starterJob', () => {
  beforeAll(async () => {
    await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
  });
  afterAll(async () => {
    await LocalDurableTestRunner.teardownTestEnvironment();
  });

  it('should settle the task with what the work returns', async () => {
    const { result, task } = await runStarter(async (input, status) => {
      await status('Working on it');
      return `done: ${input}`;
    });
    expect(result.outcome).toBe('done');
    expect(task).toMatchObject({ status: 'completed', result: { content: [{ type: 'text', text: 'done: hello' }] } });
  });

  it('should give the work the task ID, to use as an idempotency key', async () => {
    let seen = '';
    const { task } = await runStarter(async (_input, _status, taskId) => {
      seen = taskId;
      return 'ok';
    });
    expect(seen).toMatch(/^[0-9a-f-]{36}$/);
    expect(task?.taskId).toBe(seen);
  });

  it('should settle a tool error, not a failed task, when the work throws', async () => {
    const { result, task } = await runStarter(async () => {
      throw new Error('the service is down');
    });
    expect(result.outcome).toBe('error');
    expect(task).toMatchObject({ status: 'completed', result: { isError: true, content: [{ text: 'The work failed: the service is down' }] } });
  });

  it('should not run the work for a task that was cancelled before it started', async () => {
    let ran = false;
    const { result, task } = await runStarter(async () => {
      ran = true;
      return 'x';
    }, { cancelFirst: true });
    expect(result.outcome).toBe('skipped');
    expect(ran).toBe(false);
    expect(task).toMatchObject({ status: 'cancelled' });
  });

  /** Runs the starter job with a table that fails the first `failures` writes of a finished task. */
  async function runWithFailingSettle(failures: number) {
    const table = new MemoryTaskTable();
    const store = new DurableTaskStore(table, new FakeExecutions());
    const task = await store.create({ ttlMs: 3_600_000, principal: PRINCIPAL, clientCapabilities: formClient, context: { tool: 'my_tool', userId: 'ada', input: 'hello' } });
    let failed = 0;
    const replace = table.replace.bind(table);
    table.replace = async (record, expectedVersion) => {
      if (record.status === 'completed' && failed < failures) {
        failed++;
        throw new Error('DynamoDB unavailable');
      }
      return replace(record, expectedVersion);
    };
    const runner = new LocalDurableTestRunner({ handlerFunction: starterJob({ table, work: async () => 'all good' }) });
    const outcome = (await runner.run({ payload: { taskId: task.taskId } })).getStatus();
    return { outcome, attempts: failed, record: await store.get(task.taskId, { principal: PRINCIPAL }) as { status: string; result?: { isError?: boolean; content?: { text: string }[] } } | undefined };
  }

  it('should settle a good result as completed when the write fails a few times and then works', async () => {
    const { outcome, record } = await runWithFailingSettle(2);
    expect(outcome).toBe('SUCCEEDED');
    expect(record).toMatchObject({ status: 'completed', result: { content: [{ text: 'all good' }] } });
    expect(record?.result?.isError).toBeUndefined();
  });

  it('should leave the task unsettled, not record "The work failed", when the write keeps failing', async () => {
    // Settling is outside the try block. Inside it, six failed writes would send the job to the error path, and the next write would
    // record an error for work that succeeded. Now the job ends without a result and the store settles the task `failed` when a
    // poll finds the execution ended (src/tasks/store.ts, settleIfExecutionEnded).
    const { outcome, attempts, record } = await runWithFailingSettle(6);
    expect(attempts).toBe(6);
    expect(outcome).toBe('FAILED');
    expect(record?.status).toBe('working');
    expect(record?.result).toBeUndefined();
  });
});
