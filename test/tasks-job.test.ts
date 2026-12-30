import { LocalDurableTestRunner, WaitingOperationStatus } from '@aws/durable-execution-sdk-js-testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Note } from '../src/store/types.js';
import { exportNotesJob } from '../src/tasks/exportNotesJob.js';
import { DurableTaskStore } from '../src/tasks/store.js';
import { MemoryTaskTable } from '../src/tasks/tables.js';
import type { TaskRecord } from '../src/tasks/types.js';
import { FakeExecutions, formClient } from './taskHelpers.js';

const PRINCIPAL = JSON.stringify(['client', 'ada', true]);
const NOTES: Note[] = [
  { id: 'n2', text: 'Book the train to Lisbon', createdAt: 1_800_000_100 },
  { id: 'n1', text: 'Renew the passport', createdAt: 1_800_000_000 },
];

/** A table that can cancel the task at the moment the job tries to ask for approval, to test that race. */
class RacingTable extends MemoryTaskTable {
  cancelWhenInputOpens = false;
  override async replace(record: TaskRecord, expectedVersion: number) {
    if (this.cancelWhenInputOpens && record.status === 'input_required') {
      this.cancelWhenInputOpens = false;
      const current = this.records.get(record.taskId)!;
      this.records.set(record.taskId, { ...current, status: 'cancelled', version: current.version + 1 });
      return false;
    }
    return super.replace(record, expectedVersion);
  }
}

/** A table that fails the first writes of a finished task, to test what the job does when its result can't be written. */
class FailingSettleTable extends MemoryTaskTable {
  failures = 0;
  override async replace(record: TaskRecord, expectedVersion: number) {
    if (record.status === 'completed' && this.failures > 0) {
      this.failures--;
      throw new Error('DynamoDB unavailable');
    }
    return super.replace(record, expectedVersion);
  }
}

/**
 * Runs the job for one task. `answer` is what the user does when the approval opens: an ElicitResult, or nothing. Answers go
 * through `DurableTaskStore.update`, and the store's delivery completes the test runner's callback, where Lambda would be called.
 */
async function runJob(options: {
  answer?: { action: 'accept' | 'decline' | 'cancel' };
  clientCapabilities?: Record<string, unknown>;
  table?: MemoryTaskTable;
  approvalTimeout?: { seconds: number };
}) {
  const table = options.table ?? new MemoryTaskTable();
  const executions = new FakeExecutions();
  const store = new DurableTaskStore(table, executions);
  const task = await store.create({
    ttlMs: 3_600_000, principal: PRINCIPAL, clientCapabilities: options.clientCapabilities ?? formClient,
    context: { tool: 'export_notes', userId: 'ada', limit: 50 },
  });
  const handler = exportNotesJob({
    table, listNotes: async () => NOTES, workSeconds: 5, ...(options.approvalTimeout && { approvalTimeout: options.approvalTimeout }),
  });
  const runner = new LocalDurableTestRunner({ handlerFunction: handler });
  const execution = runner.run({ payload: { taskId: task.taskId } });
  if (options.answer) {
    const approve = await runner.getOperation('approve').waitForData(WaitingOperationStatus.SUBMITTED);
    executions.answer = async (_callbackId, responses) => {
      await approve.sendCallbackSuccess(JSON.stringify(responses));
      return 'delivered';
    };
    expect(await store.get(task.taskId, { principal: PRINCIPAL })).toMatchObject({ status: 'input_required' });
    await store.update(task.taskId, { approve: options.answer }, { principal: PRINCIPAL });
  }
  const result = await execution;
  const status = result.getStatus();
  return {
    result: (status === 'SUCCEEDED' ? result.getResult() : { outcome: 'failed' }) as { outcome: string }, status,
    task: await store.get(task.taskId, { principal: PRINCIPAL }), table,
  };
}

const text = (task: unknown) => ((task as { result: { content: { text: string }[] } }).result.content[0]!.text);

describe('exportNotesJob', () => {
  beforeAll(async () => {
    await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
  });
  afterAll(async () => {
    await LocalDurableTestRunner.teardownTestEnvironment();
  });

  it('should ask for approval and, once approved, complete the task with the export', async () => {
    const { result, task } = await runJob({ answer: { action: 'accept' } });
    expect(result.outcome).toBe('exported');
    expect(task).toMatchObject({ status: 'completed' });
    expect(text(task)).toBe('- 2027-01-15: Book the train to Lisbon\n- 2027-01-15: Renew the passport');
  });

  it('should complete the task without exporting when the user declines', async () => {
    const { result, task } = await runJob({ answer: { action: 'decline' } });
    expect(result.outcome).toBe('declined');
    expect(text(task)).toMatch(/not approved/);
  });

  it('should stop without retrying when the task is cancelled as it asks for approval', async () => {
    const table = new RacingTable();
    table.cancelWhenInputOpens = true;
    const { result, task } = await runJob({ table });
    expect(result.outcome).toBe('cancelled');
    expect(task).toMatchObject({ status: 'cancelled' });
  });

  it('should settle a tool error, not retry, when the client cannot answer a form', async () => {
    const { result, task } = await runJob({ clientCapabilities: { elicitation: { url: {} } } });
    expect(result.outcome).toBe('error');
    expect(task).toMatchObject({ status: 'completed', result: { isError: true } });
    expect(text(task)).toMatch(/form mode elicitation/);
  });

  it('should settle the export as completed when the result write fails a few times and then works', async () => {
    const table = new FailingSettleTable();
    table.failures = 2;
    const { result, status, task } = await runJob({ answer: { action: 'accept' }, table });
    expect(status).toBe('SUCCEEDED');
    expect(result.outcome).toBe('exported');
    expect(task).toMatchObject({ status: 'completed' });
    expect((task as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    expect(text(task)).toBe('- 2027-01-15: Book the train to Lisbon\n- 2027-01-15: Renew the passport');
  });

  it('should leave the task unsettled, not record "The export failed", when the result write keeps failing', async () => {
    // Settling is outside the try block. Inside it, six failed writes would send the job to the error path, and the next write would
    // record an error for an export that worked. Now the execution fails, and the store settles the task when a poll finds it ended.
    const table = new FailingSettleTable();
    table.failures = 6;
    const { status, task } = await runJob({ answer: { action: 'accept' }, table });
    expect(status).toBe('FAILED');
    expect(task).toMatchObject({ status: 'working' });
    expect((task as { result?: unknown }).result).toBeUndefined();
  });

  it('should settle a tool error when nobody approves in time', async () => {
    const { result, task } = await runJob({ approvalTimeout: { seconds: 2 } });
    expect(result.outcome).toBe('timed-out');
    expect(task).toMatchObject({ status: 'completed', result: { isError: true } });
    expect(text(task)).toMatch(/in time/);
  });
});
