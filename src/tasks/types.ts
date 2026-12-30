import type { CallToolResult } from '@modelcontextprotocol/server';
import type { InputRequests, InputResponses, TaskStatus } from '@modelcontextprotocol/server/ext/tasks';

/**
 * One task as the table keeps it. The MCP Lambda function and the durable function that does the work both read and write it, so
 * every write is conditional on `version` and a lost race is retried from a fresh read (see `mutate`).
 */
export interface TaskRecord {
  taskId: string;
  /** Who may reach the task over `tasks/*`. Set from the creating request; a request from anyone else gets "Task not found". */
  principal?: string;
  status: TaskStatus;
  statusMessage?: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
  lastUpdatedAt: number;
  /** Retention from creation, ms; `null` keeps the task until it is deleted by hand. */
  ttlMs: number | null;
  pollIntervalMs?: number;
  /** What the durable function needs to do the work: the tool, its arguments, the user. */
  context?: Record<string, unknown>;
  /** What the creating request declared. The task may only ask for input these cover. */
  clientCapabilities?: Record<string, unknown>;
  /** The open input round: what the task asked for, what has been answered so far, and the callback that resumes the work. */
  pending?: { requests: InputRequests; responses: InputResponses; callbackId: string };
  /**
   * Answers to a closed input round that the work hasn't received yet. The round closes (status back to `working`) in the same
   * write that records the last answer, so a poll never sees `input_required` with nothing left to answer. Delivery happens after
   * that write, and if it fails, the next `tasks/get` or `tasks/update` tries again. Cleared once delivered.
   */
  delivery?: { callbackId: string; responses: InputResponses };
  /** Input request keys are unique for the life of a task, so used keys are kept after their round closes. */
  usedInputKeys: string[];
  result?: CallToolResult;
  error?: { code: number; message: string; data?: unknown };
  executionArn?: string;
  version: number;
}

export const TERMINAL: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);

export const isTerminal = (record: TaskRecord) => TERMINAL.has(record.status);

/** Where task records live. `DynamoTaskTable` in Lambda, `MemoryTaskTable` in tests. */
export interface TaskTable {
  /** A strongly consistent read. Expired records read as missing, whether or not DynamoDB has deleted them yet. */
  get(taskId: string): Promise<TaskRecord | undefined>;
  /** Writes a new record; throws if the id is taken. */
  create(record: TaskRecord): Promise<void>;
  /** Replaces the record if it is still at `expectedVersion`. Resolves `false` when another writer got there first. */
  replace(record: TaskRecord, expectedVersion: number): Promise<boolean>;
}

/** The durable execution behind each task. `LambdaTaskExecutions` in Lambda, a fake in tests. */
export interface TaskExecutions {
  /** Starts the work for a task. The task id is the execution name, so starting the same task twice starts it once. */
  start(taskId: string): Promise<{ executionArn?: string }>;
  /** Completes the callback the work is suspended on. `closed` when it already completed or timed out. */
  answer(callbackId: string, responses: InputResponses): Promise<'delivered' | 'closed'>;
  /** Stops the execution. Best effort: cancellation is cooperative, and the work also checks the record. */
  stop(executionArn: string): Promise<void>;
  /** Looks up the execution for a task, for when starting it didn't return the ARN. */
  find(taskId: string): Promise<string | undefined>;
  /** The execution's own status (`RUNNING`, `FAILED`, ...), or `undefined` when Lambda doesn't know the execution (yet). */
  status(executionArn: string): Promise<string | undefined>;
}

const MAX_ATTEMPTS = 5;

/**
 * Read, change, write back if nobody else wrote in between. `change` returns the new record, or `undefined` to leave it as it is.
 * Resolves the record as it was finally written (or left), or `undefined` if there is no such task.
 */
export async function mutate(
  table: TaskTable, taskId: string, now: () => number, change: (record: TaskRecord) => TaskRecord | undefined,
): Promise<TaskRecord | undefined> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const current = await table.get(taskId);
    if (!current) return undefined;
    const next = change(structuredClone(current));
    if (!next) return current;
    const written = { ...next, lastUpdatedAt: now(), version: current.version + 1 };
    if (await table.replace(written, current.version)) return written;
  }
  throw new Error(`Task "${taskId}" kept changing under ${MAX_ATTEMPTS} attempts to update it`);
}
