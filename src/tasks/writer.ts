import type { CallToolResult } from '@modelcontextprotocol/server';
import type { InputRequests } from '@modelcontextprotocol/server/ext/tasks';
import { isTerminal, mutate, type TaskRecord, type TaskTable } from './types.js';

/** The task can't take this input, and asking again won't change that. The job doesn't retry it. */
export class InputRefused extends Error {
  override name = 'InputRefused';
}

/**
 * The work's side of a task: what the durable function writes while it runs. The same shape as the SDK's `TaskHandle`, except
 * that asking for input is split in two, because the durable function suspends between asking and getting the answer:
 * `openInput` runs in the `waitForCallback` submitter with the callback ID, and the answer arrives as the callback's result.
 *
 * Every write is skipped once the task is terminal, so a cancelled task stays cancelled even if the work finishes afterwards.
 * Each method resolves `false` when it was skipped, which tells the work to stop.
 */
export function taskWriter(table: TaskTable, taskId: string, now: () => number = Date.now) {
  const write = async (change: (record: TaskRecord) => TaskRecord) => {
    let applied = false;
    await mutate(table, taskId, now, (record) => {
      // Set on every attempt: a write that lost a race and is retried against a now-terminal record must report "skipped".
      applied = false;
      if (isTerminal(record)) return undefined;
      applied = true;
      // `delivery` stays: answers queued for the work may not have reached it yet, and a write from parallel work (a status update
      // while the approval is still open) says nothing about that. The store clears it after delivering; a repeated delivery of an
      // answer the work already has comes back `closed` and is dropped.
      return change(record);
    });
    return applied;
  };
  return {
    async read() {
      return table.get(taskId);
    },
    status(message: string) {
      return write((record) => ({ ...record, statusMessage: message }));
    },
    /** Moves the task to `input_required`. Throws for a reused key or input the client said it can't give. */
    openInput(requests: InputRequests, callbackId: string, message?: string) {
      // An empty round would park the task in input_required with nothing to answer.
      if (Object.keys(requests).length === 0) return Promise.reject(new InputRefused(`Task "${taskId}" asked for no input`));
      return write((record) => {
        // A retried submitter whose first write landed: the round is already open for this callback.
        if (record.pending?.callbackId === callbackId) return record;
        if (record.pending) throw new InputRefused(`Task "${taskId}" is already waiting for input`);
        const reused = Object.keys(requests).find((key) => record.usedInputKeys.includes(key));
        if (reused) throw new InputRefused(`Task "${taskId}" already used the input request key "${reused}"; keys are unique per task`);
        for (const [key, request] of Object.entries(requests)) {
          const missing = missingCapability(request, record.clientCapabilities);
          if (missing) throw new InputRefused(`Task "${taskId}" cannot request input "${key}": the client did not declare ${missing}`);
        }
        return {
          ...record,
          status: 'input_required',
          ...(message !== undefined && { statusMessage: message }),
          pending: { requests, responses: {}, callbackId },
          usedInputKeys: [...record.usedInputKeys, ...Object.keys(requests)],
        };
      });
    },
    /** Settles the task `completed`. A tool-level failure is a result with `isError: true`, not `fail`. */
    complete(result: CallToolResult) {
      // Clear the progress message: a finished task still showing "Waiting for your approval" was seen live (2026-12-29).
      return write((record) => ({ ...record, status: 'completed', result, pending: undefined, delivery: undefined, statusMessage: undefined }));
    },
    /** Settles the task `failed`, for a JSON-RPC error only. */
    fail(error: { code: number; message: string; data?: unknown }) {
      return write((record) => ({ ...record, status: 'failed', error, statusMessage: error.message, pending: undefined, delivery: undefined }));
    },
  };
}

export type TaskWriter = ReturnType<typeof taskWriter>;

/**
 * Which client capability an input request needs, if the creating request didn't declare it. Covers elicitation, the only input the
 * sample asks for. The core spec: "an empty capabilities object is equivalent to declaring support for form mode only", and
 * servers "MUST NOT send elicitation requests with modes that are not supported by the client". So `{ url: {} }` alone means no form.
 */
export function missingCapability(request: InputRequests[string], capabilities: Record<string, unknown> | undefined): string | undefined {
  if (request.method !== 'elicitation/create') return undefined;
  const elicitation = capabilities?.['elicitation'] as Record<string, unknown> | undefined;
  if (!elicitation) return 'the elicitation capability';
  const mode = (request.params as { mode?: string } | undefined)?.mode ?? 'form';
  const declared = Object.keys(elicitation);
  if (mode === 'form' && declared.length > 0 && !declared.includes('form')) return 'form mode elicitation';
  if (mode === 'url' && !declared.includes('url')) return 'URL mode elicitation';
  return undefined;
}
