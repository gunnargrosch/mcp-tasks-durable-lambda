import type { InputRequests } from '@modelcontextprotocol/server/ext/tasks';
import { beforeEach, describe, expect, it } from 'vitest';
import { DurableTaskStore, detailed } from '../src/tasks/store.js';
import { MemoryTaskTable } from '../src/tasks/tables.js';
import { mutate } from '../src/tasks/types.js';
import { taskWriter } from '../src/tasks/writer.js';
import { approveRequest, FakeExecutions, formClient } from './taskHelpers.js';

const ADA = { principal: JSON.stringify(['client', 'ada', true]) };
const BO = { principal: JSON.stringify(['client', 'bo', true]) };

describe('DurableTaskStore', () => {
  let clock: { now: number };
  let table: MemoryTaskTable;
  let executions: FakeExecutions;
  let store: DurableTaskStore;
  const create = (overrides: Partial<Parameters<DurableTaskStore['create']>[0]> = {}) =>
    store.create({ ttlMs: 3_600_000, pollIntervalMs: 10_000, principal: ADA.principal, clientCapabilities: formClient, ...overrides });
  /** Creates a task and opens an input round on it, as the job's submitter would. */
  const waitingTask = async (requests: InputRequests = approveRequest, callbackId = 'cb-1') => {
    const task = await create();
    await taskWriter(table, task.taskId, () => clock.now).openInput(requests, callbackId, 'Waiting for your approval');
    return task.taskId;
  };

  beforeEach(() => {
    clock = { now: 1_800_000_000_000 };
    table = new MemoryTaskTable(() => clock.now);
    executions = new FakeExecutions();
    store = new DurableTaskStore(table, executions, () => clock.now);
  });

  describe('create', () => {
    it('should write the task before starting its execution, and record the execution ARN', async () => {
      const task = await create();
      expect(task).toMatchObject({ status: 'working', ttlMs: 3_600_000, pollIntervalMs: 10_000 });
      expect(task.taskId).toMatch(/^[0-9a-f-]{36}$/);
      expect(executions.started).toEqual([task.taskId]);
      expect(table.records.get(task.taskId)?.executionArn).toBe(executions.arnOnStart);
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'working' });
    });

    it('should settle the task failed when the execution cannot start, so a poller sees an end', async () => {
      executions.failStart = true;
      const task = await create();
      expect(task.status).toBe('failed');
      expect(executions.startCalls).toBe(2); // the start was tried again before the task was settled
      expect(executions.started).toEqual([]);
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'failed', error: { code: -32603 } });
    });

    it('should stop the execution when both starts lost their responses, so a failed task has no work running', async () => {
      // Lambda accepted the Invoke both times and neither 202 arrived: an execution exists, and the task is settled failed.
      executions.lostResponses = 2;
      const task = await create();
      expect(task.status).toBe('failed');
      expect(executions.started).toEqual([task.taskId]);
      expect(executions.found).toEqual([task.taskId]);
      expect(executions.stopped).toEqual([executions.arnOnFind]);
    });

    it('should not stop an execution whose task finished while the start was being retried', async () => {
      // The first Invoke was accepted and the job ran to the end before the second start failed: the task is completed, not failed.
      executions.lostResponses = 1;
      executions.failStart = false;
      const start = executions.start.bind(executions);
      executions.start = async (taskId: string) => {
        if (executions.startCalls === 1) {
          await mutate(table, taskId, () => clock.now, (r) => ({ ...r, status: 'completed', result: { content: [{ type: 'text', text: 'done' }] } }));
          executions.failStart = true;
        }
        return start(taskId);
      };
      const task = await create();
      expect(task.status).toBe('completed');
      expect(executions.found).toEqual([]);
      expect(executions.stopped).toEqual([]);
    });

    it('should not retry a start that Lambda refused with a client error', async () => {
      executions.failStart = true;
      executions.startErrorStatus = 403;
      const task = await create();
      expect(executions.startCalls).toBe(1);
      expect(task.status).toBe('failed');
    });

    it('should stop nothing when no execution exists for the failed start', async () => {
      executions.failStart = true;
      executions.arnOnFind = undefined;
      const task = await create();
      expect(task.status).toBe('failed');
      expect(executions.stopped).toEqual([]);
    });

    it('should still return the failed task when looking for the leftover execution fails', async () => {
      executions.failStart = true;
      executions.failFind = true;
      const task = await create();
      expect(task.status).toBe('failed');
      expect(executions.stopped).toEqual([]);
    });

    it('should start again with the same task ID when the first start fails, and keep the task working', async () => {
      executions.startFailures = 1;
      const task = await create();
      expect(task.status).toBe('working');
      expect(executions.startCalls).toBe(2);
      expect(executions.started).toEqual([task.taskId]);
      expect(table.records.get(task.taskId)).toMatchObject({ status: 'working', executionArn: executions.arnOnStart });
    });

    it('should keep one execution and a working task when Lambda accepted the start but the response was lost', async () => {
      // The Invoke went through and the 202 never arrived. Starting again with the same name finds that execution.
      executions.lostResponses = 1;
      const task = await create();
      expect(executions.startCalls).toBe(2);
      expect(executions.started).toEqual([task.taskId]);
      expect(task.status).toBe('working');
      expect(table.records.get(task.taskId)).toMatchObject({ status: 'working', executionArn: executions.arnOnStart });
    });

    it('should leave the task running when only saving the execution ARN fails', async () => {
      // The execution has started, so failing the task would leave its work running with nobody told. `cancel` finds it by name.
      const create$ = table.create.bind(table);
      table.create = async (record) => {
        await create$(record);
        table.replace = async () => { throw new Error('DynamoDB unavailable'); };
      };
      const task = await create();
      expect(task.status).toBe('working');
      expect(executions.started).toEqual([task.taskId]);
      expect(table.records.get(task.taskId)?.status).toBe('working');
    });

    it('should refuse to create a task without a principal', async () => {
      await expect(create({ principal: undefined })).rejects.toThrow(/principal/);
      expect(table.records.size).toBe(0);
    });

    it('should refuse a ttlMs or pollIntervalMs that is not a non-negative integer', async () => {
      await expect(create({ ttlMs: 1.5 })).rejects.toThrow(RangeError);
      await expect(create({ pollIntervalMs: -1 })).rejects.toThrow(RangeError);
    });
  });

  describe('a task whose execution ended without settling it', () => {
    it.each(['FAILED', 'TIMED_OUT', 'STOPPED', 'SUCCEEDED'])('should settle the task failed on the next poll when the execution is %s', async (status) => {
      const task = await create();
      clock.now += 20_000;
      executions.executionStatus = status;
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'failed', error: { code: -32603 } });
      expect(table.records.get(task.taskId)).toMatchObject({ status: 'failed', pending: undefined });
    });

    it('should leave the task alone while the execution is running or Lambda cannot see it yet', async () => {
      const task = await create();
      clock.now += 20_000;
      for (const status of ['RUNNING', undefined]) {
        executions.executionStatus = status;
        expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'working' });
      }
    });

    it('should find the execution by name when its ARN was never saved', async () => {
      executions.arnOnStart = undefined;
      const task = await create();
      expect(table.records.get(task.taskId)?.executionArn).toBeUndefined();
      clock.now += 20_000;
      executions.executionStatus = 'FAILED';
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'failed' });
      expect(executions.found).toEqual([task.taskId]);
    });

    it('should not fail the poll when settling the task keeps losing writes', async () => {
      const task = await create();
      clock.now += 20_000;
      executions.executionStatus = 'FAILED';
      table.replace = async () => false;
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'working' });
    });

    it('should not ask about the execution in the first seconds, when Lambda may not see it', async () => {
      const task = await create();
      executions.executionStatus = 'FAILED';
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'working' });
      expect(executions.statusChecks).toBe(0);
    });

    it('should not ask again once the task is settled', async () => {
      const task = await create();
      await taskWriter(table, task.taskId, () => clock.now).complete({ content: [{ type: 'text', text: 'done' }] });
      clock.now += 20_000;
      executions.executionStatus = 'FAILED';
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'completed' });
      expect(executions.statusChecks).toBe(0);
    });

    it('should not fail a poll because the status check failed', async () => {
      const task = await create();
      clock.now += 20_000;
      executions.failStatus = true;
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'working' });
    });
  });

  describe('get', () => {
    it("should not show one user's task to another, nor that it exists", async () => {
      const task = await create();
      expect(await store.get(task.taskId, BO)).toBeUndefined();
      expect(await store.get(task.taskId)).toBeUndefined();
      expect(await store.get('no-such-task', ADA)).toBeUndefined();
    });

    it('should read an expired task as missing, before DynamoDB deletes it', async () => {
      const task = await create({ ttlMs: 1000 });
      clock.now += 1001;
      expect(await store.get(task.taskId, ADA)).toBeUndefined();
    });

    it('should list only the input requests still unanswered', async () => {
      const taskId = await waitingTask({ ...approveRequest, also: { ...approveRequest.approve } });
      await store.update(taskId, { approve: { action: 'accept' } }, ADA);
      const task = await store.get(taskId, ADA);
      expect(task).toMatchObject({ status: 'input_required', statusMessage: 'Waiting for your approval' });
      expect(Object.keys((task as { inputRequests: object }).inputRequests)).toEqual(['also']);
    });
  });

  describe('update', () => {
    it('should close the round and deliver every answer to the waiting execution', async () => {
      const taskId = await waitingTask();
      expect(await store.get(taskId, ADA)).toMatchObject({ status: 'input_required' });
      expect(await store.update(taskId, { approve: { action: 'accept' } }, ADA)).toBe(true);
      expect(executions.answered).toEqual([{ callbackId: 'cb-1', responses: { approve: { action: 'accept' } } }]);
      expect(await store.get(taskId, ADA)).toMatchObject({ status: 'working', statusMessage: 'Answer received' });
      expect(table.records.get(taskId)?.delivery).toBeUndefined();
    });

    it('should not leave a waiting message on a finished task', async () => {
      const taskId = await waitingTask();
      await store.update(taskId, { approve: { action: 'accept' } }, ADA);
      await taskWriter(table, taskId, () => clock.now).complete({ content: [{ type: 'text', text: 'done' }] });
      const task = await store.get(taskId, ADA);
      expect(task?.status).toBe('completed');
      expect(task).not.toHaveProperty('statusMessage');
    });

    it('should keep the task waiting until every key is answered', async () => {
      const taskId = await waitingTask({ ...approveRequest, also: { ...approveRequest.approve } });
      await store.update(taskId, { approve: { action: 'accept' } }, ADA);
      expect(executions.answered).toEqual([]);
      await store.update(taskId, { also: { action: 'decline' } }, ADA);
      expect(executions.answered).toEqual([{ callbackId: 'cb-1', responses: { approve: { action: 'accept' }, also: { action: 'decline' } } }]);
    });

    it('should never show input_required with nothing left to answer, and retry a failed delivery on the next poll', async () => {
      const taskId = await waitingTask();
      executions.failAnswers = 1;
      await store.update(taskId, { approve: { action: 'accept' } }, ADA);
      // The answer is recorded and the round closed, though the callback call failed.
      expect(table.records.get(taskId)?.delivery).toMatchObject({ callbackId: 'cb-1' });
      expect(executions.answered).toEqual([]);
      // Claude Code answers each key once, so the retry comes from its next poll.
      expect(await store.get(taskId, ADA)).toMatchObject({ status: 'working' });
      expect(executions.answered).toEqual([{ callbackId: 'cb-1', responses: { approve: { action: 'accept' } } }]);
      expect(table.records.get(taskId)?.delivery).toBeUndefined();
    });

    it('should keep an answer that has not been delivered when the job writes a status meanwhile', async () => {
      // Parallel work in a job can write progress while the approval is open. That must not drop the queued answer.
      const taskId = await waitingTask();
      executions.failAnswers = 1;
      await store.update(taskId, { approve: { action: 'accept' } }, ADA);
      await taskWriter(table, taskId, () => clock.now).status('Still building');
      expect(table.records.get(taskId)?.delivery).toMatchObject({ callbackId: 'cb-1' });
      await store.get(taskId, ADA);
      expect(executions.answered).toEqual([{ callbackId: 'cb-1', responses: { approve: { action: 'accept' } } }]);
      expect(table.records.get(taskId)?.delivery).toBeUndefined();
    });

    it('should count a callback that was already closed as delivered', async () => {
      const taskId = await waitingTask();
      executions.answerOutcome = 'closed';
      await store.update(taskId, { approve: { action: 'accept' } }, ADA);
      expect(table.records.get(taskId)?.delivery).toBeUndefined();
    });

    it('should refuse an answer of the wrong shape with -32602 and keep nothing from that update', async () => {
      const taskId = await waitingTask({ ...approveRequest, also: { ...approveRequest.approve } });
      // A client sending an answer the schema doesn't allow, which the types would stop at compile time.
      await expect(store.update(taskId, { approve: { action: 'accept' }, also: { action: 'maybe' } as never }, ADA))
        .rejects.toMatchObject({ code: -32602 });
      expect(table.records.get(taskId)?.pending?.responses).toEqual({});
    });

    it('should ignore keys that are not outstanding and keep the first answer to a key', async () => {
      const taskId = await waitingTask({ ...approveRequest, also: { ...approveRequest.approve } });
      await store.update(taskId, { approve: { action: 'decline' }, unknown: { action: 'accept' } }, ADA);
      await store.update(taskId, { approve: { action: 'accept' }, also: { action: 'accept' } }, ADA);
      expect(executions.answered[0]?.responses).toEqual({ approve: { action: 'decline' }, also: { action: 'accept' } });
    });

    it("should not let another user answer the task", async () => {
      const taskId = await waitingTask();
      expect(await store.update(taskId, { approve: { action: 'accept' } }, BO)).toBe(false);
      expect(executions.answered).toEqual([]);
    });
  });

  describe('cancel', () => {
    it('should mark the task cancelled and stop its execution', async () => {
      const taskId = await waitingTask();
      expect(await store.cancel(taskId, ADA)).toBe(true);
      expect(await store.get(taskId, ADA)).toMatchObject({ status: 'cancelled' });
      expect(executions.stopped).toEqual([executions.arnOnStart]);
    });

    it('should look the execution up by name when starting it returned no ARN', async () => {
      executions.arnOnStart = undefined;
      const task = await create();
      await store.cancel(task.taskId, ADA);
      expect(executions.found).toEqual([task.taskId]);
      expect(executions.stopped).toEqual([executions.arnOnFind]);
    });

    it('should acknowledge a cancel of a finished task without changing it', async () => {
      const task = await create();
      await taskWriter(table, task.taskId, () => clock.now).complete({ content: [{ type: 'text', text: 'done' }] });
      expect(await store.cancel(task.taskId, ADA)).toBe(true);
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'completed' });
      expect(executions.stopped).toEqual([]);
    });

    it("should keep a cancelled task cancelled when the work finishes afterwards", async () => {
      const task = await create();
      await store.cancel(task.taskId, ADA);
      expect(await taskWriter(table, task.taskId, () => clock.now).complete({ content: [] })).toBe(false);
      expect(await store.get(task.taskId, ADA)).toMatchObject({ status: 'cancelled' });
    });
  });
});

describe('taskWriter.openInput', () => {
  const setup = async (clientCapabilities: Record<string, unknown> = formClient) => {
    const table = new MemoryTaskTable();
    const store = new DurableTaskStore(table, new FakeExecutions());
    const task = await store.create({ ttlMs: 60_000, principal: ADA.principal, clientCapabilities });
    return { table, writer: taskWriter(table, task.taskId) };
  };

  it('should refuse an empty round', async () => {
    const { writer } = await setup();
    await expect(writer.openInput({}, 'cb')).rejects.toMatchObject({ name: 'InputRefused' });
  });

  it('should refuse a key the task used before', async () => {
    const { writer, table } = await setup();
    await writer.openInput(approveRequest, 'cb-1');
    const record = [...table.records.values()][0]!;
    table.records.set(record.taskId, { ...record, status: 'working', pending: undefined });
    await expect(writer.openInput(approveRequest, 'cb-2')).rejects.toMatchObject({ name: 'InputRefused' });
  });

  it('should accept the same round again for the same callback, as a retried submitter would send it', async () => {
    const { writer } = await setup();
    expect(await writer.openInput(approveRequest, 'cb-1')).toBe(true);
    expect(await writer.openInput(approveRequest, 'cb-1')).toBe(true);
  });

  it('should not send a form to a client that declared only URL mode, or to one that declared no elicitation', async () => {
    for (const capabilities of [{ elicitation: { url: {} } }, {}]) {
      const { writer } = await setup(capabilities);
      await expect(writer.openInput(approveRequest, 'cb')).rejects.toMatchObject({ name: 'InputRefused' });
    }
  });

  it('should treat an empty elicitation capability as form mode', async () => {
    const { writer } = await setup({ elicitation: {} });
    expect(await writer.openInput(approveRequest, 'cb')).toBe(true);
  });
});

describe('detailed', () => {
  it('should report working for an input round with nothing left to answer', () => {
    const now = Date.now();
    const view = detailed({
      taskId: 't', status: 'input_required', createdAt: now, lastUpdatedAt: now, ttlMs: null, usedInputKeys: ['approve'], version: 1,
      pending: { requests: approveRequest, responses: { approve: { action: 'accept' } }, callbackId: 'cb' },
    });
    expect(view.status).toBe('working');
  });
});
