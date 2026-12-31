import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { TaskJobEvent } from './executions.js';
import { TERMINAL, type TaskTable } from './types.js';
import { taskWriter } from './writer.js';

/**
 * A starting point for your own long-running tool. It does the minimum a job has to do and leaves the work to you:
 *
 *   1. Read the task and stop if it is already over (cancelled, or a replay after it finished).
 *   2. Do the work in a durable step, and report progress through `status`.
 *   3. Settle the task with a result. A failure in the work is a result with `isError: true`, not a failed task.
 *
 * Copy this file, rename it, and change `starterContext` and `deps.work`. To wire it in, see "Add your own long-running tool"
 * in the README. For what this leaves out, read `exportNotesJob.ts`:
 *
 *   - a long wait that costs no compute: `await context.wait('name', { minutes: 20 })`
 *   - asking the user a question in the middle: `context.waitForCallback` with `writer.openInput`
 *   - telling a cancelled task apart from a failure when the question can't be asked
 *
 * Rules for the code inside a step: it may run more than once (the SDK retries a step that throws), so make it safe to repeat.
 * Code outside a step runs again on every replay, so keep it free of side effects and of anything that changes between runs,
 * such as `Date.now()` or random numbers.
 */

/** What your tool puts in `context` when it calls `tasks.create`. Everything the job needs to start, and nothing secret. */
export const starterContext = z.object({
  tool: z.literal('my_tool'),
  userId: z.string().min(1),
  // Your tool's arguments go here.
  input: z.string().min(1),
});
export type StarterContext = z.infer<typeof starterContext>;

export interface StarterDeps {
  table: TaskTable;
  /**
   * Your work. It gets the context, a function that sets the progress message clients show, and the task ID, which is unique per
   * task and works as the idempotency key for anything with an external effect. Return the text to give the model.
   */
  work: (context: StarterContext, status: (message: string) => Promise<boolean>, taskId: string) => Promise<string>;
}

export function starterJob(deps: StarterDeps) {
  return withDurableExecution(async (event: TaskJobEvent, context) => {
    const writer = taskWriter(deps.table, event.taskId);

    const task = await context.step('load', async () => {
      const record = await writer.read();
      return record ? { status: record.status, context: record.context ?? {} } : null;
    });
    if (!task || TERMINAL.has(task.status)) return { outcome: 'skipped' };

    const args = starterContext.safeParse(task.context);
    if (!args.success) {
      await context.step('settle-invalid', () => writer.complete({ content: [{ type: 'text', text: 'The task has no work to run.' }], isError: true }));
      return { outcome: 'invalid' };
    }

    // Settle after the try block: if writing a good result fails, the retry is of that write, and the error path below is reserved
    // for the work itself failing.
    let result: CallToolResult;
    let outcome: string;
    try {
      const text = await context.step('work', () => deps.work(args.data, writer.status, event.taskId));
      result = { content: [{ type: 'text', text }] };
      outcome = 'done';
    } catch (error) {
      // The tool failed. The model should read why, so the task still settles `completed`; `failed` is for protocol errors.
      result = { content: [{ type: 'text', text: `The work failed: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      outcome = 'error';
    }
    await context.step('settle', () => writer.complete(result));
    return { outcome };
  });
}
