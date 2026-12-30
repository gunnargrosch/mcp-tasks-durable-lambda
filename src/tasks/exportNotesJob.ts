import {
  CallbackSubmitterError, CallbackTimeoutError, defaultSerdes, retryPresets, withDurableExecution, type DurableContext, type Duration,
} from '@aws/durable-execution-sdk-js';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { InputResponses } from '@modelcontextprotocol/server/ext/tasks';
import { z } from 'zod';
import type { Note } from '../store/types.js';
import type { TaskJobEvent } from './executions.js';
import { APPROVAL_TIMEOUT_HOURS } from './limits.js';
import { TERMINAL, type TaskTable } from './types.js';
import { taskWriter } from './writer.js';

export interface ExportNotesDeps {
  table: TaskTable;
  listNotes: (userId: string, limit: number) => Promise<Note[]>;
  now?: () => number;
  /** How long the slow part takes. It's a durable wait, so it bills nothing while it runs. */
  workSeconds?: number;
  /** How long to wait for the approval. Default `APPROVAL_TIMEOUT_HOURS`; tests shorten it. */
  approvalTimeout?: Duration;
}

/** What the `export_notes` tool records in the task's context. */
export const exportContext = z.object({ tool: z.literal('export_notes'), userId: z.string().min(1), limit: z.number().int().min(1).max(50) });

class TaskNotRunning extends Error {
  override name = 'TaskNotRunning';
}

/**
 * Errors that a retry can't fix: the task was cancelled, or the writer refused the input round (src/tasks/writer.ts). Anything else
 * from the submitter, such as a DynamoDB throttle, gets the SDK's default retries. Checked by name, because a retry decision for
 * an error read back from a checkpoint sees a rebuilt error, not the original class.
 */
const NOT_RETRYABLE = new Set(['TaskNotRunning', 'InputRefused']);
const submitterRetry = (error: Error, attempts: number) =>
  (NOT_RETRYABLE.has(error.name) ? { shouldRetry: false } : retryPresets.default(error, attempts));

/**
 * The work behind `export_notes`, as a Lambda durable function. It collects the user's notes, spends `workSeconds` on the slow
 * part (a durable wait standing in for a real export), asks the user to approve over MCP elicitation, and settles the task.
 *
 * Every task write is inside a step, so a replay doesn't write again. The approval is a `waitForCallback`: the submitter puts the
 * elicitation and the callback ID on the task record, `tasks/update` completes the callback with the answers, and nothing runs
 * or bills for compute while the user thinks about it.
 */
export function exportNotesJob(deps: ExportNotesDeps) {
  const now = deps.now ?? Date.now;
  const workSeconds = deps.workSeconds ?? 60;
  const approvalTimeout = deps.approvalTimeout ?? { hours: APPROVAL_TIMEOUT_HOURS };
  return withDurableExecution(async (event: TaskJobEvent, context: DurableContext) => {
    const writer = taskWriter(deps.table, event.taskId, now);
    const task = await context.step('load', async () => {
      const record = await writer.read();
      return record ? { status: record.status, context: record.context ?? {} } : null;
    });
    if (!task || TERMINAL.has(task.status)) return { outcome: 'skipped' };
    const args = exportContext.safeParse(task.context);
    if (!args.success) {
      await context.step('settle-invalid', () => writer.complete({ content: [{ type: 'text', text: 'The task has no export to run.' }], isError: true }));
      return { outcome: 'invalid' };
    }
    const { userId, limit } = args.data;
    // What to settle the task with. Settling happens in one `settle` step after the try block, so a failed write of a good result is
    // retried as itself and never turns into an error result by way of the catch below.
    let settlement: { result: CallToolResult; outcome: 'declined' | 'exported' | 'timed-out' | 'error'; notes?: number };
    try {
      const notes = await context.step('collect', async () => {
        await writer.status('Collecting your notes');
        return deps.listNotes(userId, limit);
      });
      const building = await context.step('status-building', () => writer.status(`Building the export of ${notes.length} notes`));
      if (!building) return { outcome: 'cancelled' };
      await context.wait('build', { seconds: workSeconds });

      const answers = await context.waitForCallback<InputResponses>('approve', async (callbackId) => {
        const opened = await writer.openInput({
          approve: {
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message: `Export ${notes.length} notes as Markdown?`,
              requestedSchema: { type: 'object', properties: {} },
            },
          },
        }, callbackId, 'Waiting for your approval');
        if (!opened) throw new TaskNotRunning('The task was cancelled before it asked for approval');
      }, { timeout: approvalTimeout, serdes: defaultSerdes, retryStrategy: submitterRetry });

      const approve = answers['approve'] as { action?: string } | undefined;
      if (approve?.action !== 'accept') {
        settlement = { result: { content: [{ type: 'text', text: 'Export not approved. Nothing was exported.' }] }, outcome: 'declined' };
      } else {
        const markdown = notes.map((n) => `- ${new Date(n.createdAt * 1000).toISOString().slice(0, 10)}: ${n.text}`).join('\n');
        settlement = { result: { content: [{ type: 'text', text: markdown || 'No notes to export.' }] }, outcome: 'exported', notes: notes.length };
      }
    } catch (error) {
      // A submitter failure arrives as CallbackSubmitterError, whatever it threw. If the task was cancelled meanwhile, that's the
      // reason, and the record already says so.
      if (error instanceof CallbackSubmitterError || error instanceof TaskNotRunning) {
        const stillRunning = await context.step('recheck-after-submitter', async () => {
          const record = await writer.read();
          return record !== undefined && !TERMINAL.has(record.status);
        });
        if (!stillRunning) return { outcome: 'cancelled' };
      }
      const message = error instanceof CallbackTimeoutError
        ? 'Nobody approved the export in time. Nothing was exported.'
        : `The export failed: ${error instanceof Error ? error.message : String(error)}`;
      // A failure in the work is a tool error the model can read, not a protocol failure, so the task settles `completed`.
      settlement = { result: { content: [{ type: 'text', text: message }], isError: true }, outcome: error instanceof CallbackTimeoutError ? 'timed-out' : 'error' };
    }
    await context.step('settle', () => writer.complete(settlement.result));
    return { outcome: settlement.outcome, ...(settlement.notes !== undefined && { notes: settlement.notes }) };
  });
}
