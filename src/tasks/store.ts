import { randomUUID } from 'node:crypto';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type {
  CreateTaskParams, DetailedTask, InputRequest, InputResponses, Task, TaskAccess, TaskStore,
} from '@modelcontextprotocol/server/ext/tasks';
import { z } from 'zod';
import { isTerminal, mutate, type TaskExecutions, type TaskRecord, type TaskTable } from './types.js';

/**
 * A `TaskStore` for serverless hosts: the state is a DynamoDB item, the work is a Lambda durable execution named after the task.
 *
 *   tools/call    write the record (status working), then start the execution
 *   tasks/get     one strongly consistent read
 *   tasks/update  record the answers; the last one closes the round, then the callback the execution waits on is completed
 *   tasks/cancel  mark the record cancelled, then stop the execution (best effort; the work checks the record too)
 *
 * The record is written before the execution starts because the Tasks extension says a server "MUST NOT return CreateTaskResult
 * until the task is durably created, that is, until a tasks/get for the returned taskId would resolve". The execution's own status
 * can't say "waiting for input", and nothing documents how soon `GetDurableExecution` sees a new execution.
 */
export class DurableTaskStore implements TaskStore {
  constructor(
    private readonly table: TaskTable,
    private readonly executions: TaskExecutions,
    private readonly now: () => number = Date.now,
    private readonly log: (event: string, data?: Record<string, unknown>) => void = () => {},
  ) {}

  async create(params: CreateTaskParams): Promise<Task> {
    // An unbound task is reachable by anyone who has its id. The route always sets a principal; refuse if that ever breaks.
    if (params.principal === undefined) throw new Error('A task needs a principal: refusing to create an unbound task');
    if (params.ttlMs !== null && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs < 0)) {
      throw new RangeError(`ttlMs must be a non-negative integer or null, got ${params.ttlMs}`);
    }
    if (params.pollIntervalMs !== undefined && (!Number.isSafeInteger(params.pollIntervalMs) || params.pollIntervalMs < 0)) {
      throw new RangeError(`pollIntervalMs must be a non-negative integer, got ${params.pollIntervalMs}`);
    }
    const now = this.now();
    const record: TaskRecord = {
      taskId: randomUUID(), // 36 characters: inside the 64 an execution name allows
      principal: params.principal,
      status: 'working',
      createdAt: now,
      lastUpdatedAt: now,
      ttlMs: params.ttlMs,
      usedInputKeys: [],
      version: 1,
      ...(params.pollIntervalMs !== undefined && { pollIntervalMs: params.pollIntervalMs }),
      ...(params.context !== undefined && { context: params.context }),
      ...(params.clientCapabilities !== undefined && { clientCapabilities: params.clientCapabilities as Record<string, unknown> }),
    };
    await this.table.create(record);
    let executionArn: string | undefined;
    try {
      ({ executionArn } = await this.startExecution(record.taskId));
    } catch (error) {
      // The task exists, so it has to settle: a client polling it would otherwise wait for work that never started.
      const message = 'The task could not be started';
      this.log('task_start_failed', { taskId: record.taskId, error: errorText(error) });
      // `settled` is true only when this call wrote `failed`. A job that ran to the end while the start was retried has already
      // settled the task, and its execution is not a leftover to stop.
      let settled = false;
      const failed = await mutate(this.table, record.taskId, this.now, (r) => {
        settled = !isTerminal(r);
        return settled ? { ...r, status: 'failed', statusMessage: message, error: { code: -32603, message } } : undefined;
      });
      if (settled) await this.stopLeftover(record.taskId);
      return snapshot(failed ?? record);
    }
    if (!executionArn) return snapshot(record);
    try {
      const saved = await mutate(this.table, record.taskId, this.now, (r) => (r.executionArn ? undefined : { ...r, executionArn }));
      return snapshot(saved ?? record);
    } catch (error) {
      // The execution is running, so the task is not failed. Without the ARN, `cancel` finds the execution by name (its task id).
      this.log('task_arn_not_saved', { taskId: record.taskId, error: errorText(error) });
      return snapshot(record);
    }
  }

  /**
   * A failed start can be ambiguous: Lambda may have accepted the Invoke and the response got lost on the way back. The execution
   * name is the task ID, so starting again with the same payload returns that execution instead of making a second one. The
   * task is settled `failed` only when the second start fails too.
   *
   * A 4xx answer is different. Lambda refused the request (throttling, missing permission, bad parameters), so nothing started and
   * an immediate second call would get the same answer; the SDK has already retried throttling. Anything else is retried: a
   * timeout, a dropped connection, a 5xx, or a status other than 202.
   */
  private async startExecution(taskId: string) {
    try {
      return await this.executions.start(taskId);
    } catch (error) {
      if (refusedByLambda(error)) throw error;
      this.log('task_start_retry', { taskId, error: errorText(error) });
      return this.executions.start(taskId);
    }
  }

  /**
   * After a start fails twice, Lambda may still have accepted one of the Invokes. The task is settled `failed` by now, so a job
   * that begins later stops at its first check. Look the execution up by name and stop it, so a failed task has no work running.
   * Best effort: if Lambda can't be reached for this either, the task stays failed.
   */
  private async stopLeftover(taskId: string) {
    try {
      const arn = await this.executions.find(taskId);
      if (arn) await this.executions.stop(arn);
    } catch (error) {
      this.log('task_leftover_not_stopped', { taskId, error: errorText(error) });
    }
  }

  async get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
    const record = await this.lookup(taskId, access);
    if (!record) return undefined;
    if (record.delivery) await this.deliver(record);
    return detailed(await this.settleIfExecutionEnded(record));
  }

  async update(taskId: string, inputResponses: InputResponses, access?: TaskAccess): Promise<boolean> {
    const record = await this.lookup(taskId, access);
    if (!record) return false;
    if (record.delivery) await this.deliver(record);
    const pending = record.pending;
    if (!pending || isTerminal(record)) return true;
    // Check every answer before keeping any, as InMemoryTaskStore does: a bad update changes nothing.
    const accepted: InputResponses = {};
    for (const [key, response] of Object.entries(inputResponses)) {
      const request = pending.requests[key];
      if (!request || Object.hasOwn(pending.responses, key)) continue; // not outstanding: ignored, per the extension
      if (!fits(request, response)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `inputResponses["${key}"] is not a valid ${request.method} result`);
      }
      accepted[key] = response;
    }
    if (Object.keys(accepted).length === 0) return true;
    // One write records the answers and, when they complete the round, closes it and queues the delivery. So a poll sees either
    // `input_required` with the keys still open, or `working`, never `input_required` with nothing left to answer.
    const saved = await mutate(this.table, taskId, this.now, (r) => {
      if (!r.pending || r.pending.callbackId !== pending.callbackId || isTerminal(r)) return undefined;
      const responses = { ...accepted, ...r.pending.responses }; // an answer already recorded wins
      const complete = Object.keys(r.pending.requests).every((key) => Object.hasOwn(responses, key));
      if (!complete) return { ...r, pending: { ...r.pending, responses } };
      // The message the job set while waiting ("Waiting for your approval") no longer holds once the answer is in.
      return {
        ...r, status: 'working', statusMessage: 'Answer received', pending: undefined,
        delivery: { callbackId: r.pending.callbackId, responses },
      };
    });
    if (saved?.delivery?.callbackId === pending.callbackId) await this.deliver(saved);
    return true;
  }

  async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
    const record = await this.lookup(taskId, access);
    if (!record) return false;
    if (isTerminal(record)) return true;
    const saved = await mutate(this.table, taskId, this.now, (r) =>
      (isTerminal(r) ? undefined : { ...r, status: 'cancelled', statusMessage: 'Cancelled by the client', pending: undefined, delivery: undefined }));
    if (saved?.status !== 'cancelled') return true;
    try {
      // Starting an execution asynchronously may not return its ARN. Then look it up by name, which is the task id.
      const arn = saved.executionArn ?? await this.executions.find(taskId);
      if (arn) await this.executions.stop(arn);
      else this.log('task_stop_skipped', { taskId, reason: 'execution not found' });
    } catch (error) {
      this.log('task_stop_failed', { taskId, error: errorText(error) });
    }
    return true;
  }

  /**
   * Completes the callback the work waits on, then clears the delivery. A failure leaves the delivery in place for the next
   * `tasks/get` or `tasks/update` to retry. Completing a callback twice answers `closed`, which counts as delivered.
   */
  private async deliver(record: TaskRecord) {
    const delivery = record.delivery;
    if (!delivery) return;
    try {
      const outcome = await this.executions.answer(delivery.callbackId, delivery.responses);
      this.log('task_input_delivered', { taskId: record.taskId, keys: Object.keys(delivery.responses), outcome });
      await mutate(this.table, record.taskId, this.now, (r) =>
        (r.delivery?.callbackId === delivery.callbackId ? { ...r, delivery: undefined } : undefined));
    } catch (error) {
      this.log('task_input_delivery_failed', { taskId: record.taskId, error: errorText(error) });
    }
  }

  /**
   * The job settles its own task, but an error it doesn't catch (a step that keeps failing, a timeout, a stop from outside) ends the
   * execution and leaves the record `working` until its TTL, with the client polling all the while. So a poll of an unsettled task
   * asks Lambda how the execution is doing, and settles the task `failed` if it has ended. One extra call per poll; the first
   * seconds are skipped because a new execution may not be readable yet.
   */
  private async settleIfExecutionEnded(record: TaskRecord): Promise<TaskRecord> {
    if (isTerminal(record) || this.now() - record.createdAt < EXECUTION_CHECK_AFTER_MS) return record;
    // A failed check or write must not fail the poll: the next poll tries again.
    try {
      // A task whose ARN was never saved (the start returned none, or saving it failed) is found by name, as `cancel` does.
      const arn = record.executionArn ?? await this.executions.find(record.taskId);
      if (!arn) return record;
      const status = await this.executions.status(arn);
      if (!status || !ENDED_WITHOUT_SETTLING.has(status)) return record;
      const message = status === 'SUCCEEDED' ? 'The task ended without a result' : 'The task stopped before it finished';
      this.log('task_execution_ended', { taskId: record.taskId, executionStatus: status });
      const failed = await mutate(this.table, record.taskId, this.now, (r) =>
        (isTerminal(r) ? undefined : { ...r, status: 'failed', statusMessage: message, error: { code: -32603, message }, pending: undefined, delivery: undefined }));
      return failed ?? record;
    } catch (error) {
      this.log('task_execution_check_failed', { taskId: record.taskId, error: errorText(error) });
      return record;
    }
  }

  /** Unknown, expired and foreign tasks all read as missing, so a caller can't tell another user's task exists. */
  private async lookup(taskId: string, access?: TaskAccess) {
    const record = await this.table.get(taskId);
    if (!record) return undefined;
    if (record.principal !== undefined && record.principal !== access?.principal) return undefined;
    return record;
  }
}

/** A task younger than this is not checked against its execution. */
const EXECUTION_CHECK_AFTER_MS = 15_000;
/**
 * Execution statuses that mean no more work will happen. `SUCCEEDED` counts too: the job settles the task before it returns, so a
 * task still unsettled after a successful return was never settled. `mutate` rereads the record, so a task the job settled a
 * moment ago is left alone.
 */
const ENDED_WITHOUT_SETTLING: ReadonlySet<string> = new Set(['SUCCEEDED', 'FAILED', 'TIMED_OUT', 'STOPPED']);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** True when Lambda answered the request with a 4xx status, so it did not accept it. The AWS SDK puts the status on `$metadata`. */
const refusedByLambda = (error: unknown) => {
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
  return status !== undefined && status >= 400 && status < 500;
};

/** The `Task` fields every status shares. */
export function snapshot(record: TaskRecord): Task {
  return {
    taskId: record.taskId,
    status: record.status,
    ...(record.statusMessage !== undefined && { statusMessage: record.statusMessage }),
    createdAt: new Date(record.createdAt).toISOString(),
    lastUpdatedAt: new Date(record.lastUpdatedAt).toISOString(),
    ttlMs: record.ttlMs,
    ...(record.pollIntervalMs !== undefined && { pollIntervalMs: record.pollIntervalMs }),
  };
}

/** The `tasks/get` view: the result, the error, or the input requests still unanswered, by status. */
export function detailed(record: TaskRecord): DetailedTask {
  const base = snapshot(record);
  switch (record.status) {
    case 'working':
      return { ...base, status: 'working' };
    case 'input_required': {
      const pending = record.pending;
      const open = Object.entries(pending?.requests ?? {}).filter(([key]) => !Object.hasOwn(pending?.responses ?? {}, key));
      // The spec says inputRequests "MUST contain all outstanding requests". With none outstanding the task is working, whatever
      // the record says. `update` closes rounds in one write, so this only guards against a record written some other way.
      if (open.length === 0) return { ...base, status: 'working' };
      return { ...base, status: 'input_required', inputRequests: Object.fromEntries(open) };
    }
    case 'completed':
      return { ...base, status: 'completed', result: record.result ?? { content: [] } };
    case 'failed':
      return { ...base, status: 'failed', error: record.error ?? { code: -32603, message: 'Task failed' } };
    case 'cancelled':
      return { ...base, status: 'cancelled' };
  }
}

/**
 * An elicitation answer is an `ElicitResult`. The SDK's own check isn't exported, so this covers the one input method the sample
 * asks for. A server that asks for other kinds of input checks them here too.
 */
const ElicitResult = z.object({
  action: z.enum(['accept', 'decline', 'cancel']),
  content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
});

function fits(request: InputRequest, response: unknown): boolean {
  if (request.method === 'elicitation/create') return ElicitResult.safeParse(response).success;
  return typeof response === 'object' && response !== null;
}
