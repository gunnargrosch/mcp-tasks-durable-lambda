import {
  CallbackTimeoutException, GetDurableExecutionCommand, InvokeCommand, LambdaClient, ListDurableExecutionsByFunctionCommand, ResourceNotFoundException,
  SendDurableExecutionCallbackSuccessCommand, StopDurableExecutionCommand,
} from '@aws-sdk/client-lambda';
import type { InputResponses } from '@modelcontextprotocol/server/ext/tasks';
import type { TaskExecutions } from './types.js';

/** What the durable function receives. Everything else it needs is in the task record. */
export interface TaskJobEvent {
  taskId: string;
}

/**
 * Durable executions of one function, one per task. `functionArn` must be qualified (a version, an alias or `$LATEST`): a durable
 * function can't be invoked without one, and an execution stays on the version it started on.
 */
export class LambdaTaskExecutions implements TaskExecutions {
  constructor(private readonly functionArn: string, private readonly lambda = new LambdaClient({})) {}

  async start(taskId: string) {
    const event: TaskJobEvent = { taskId };
    const response = await this.lambda.send(new InvokeCommand({
      FunctionName: this.functionArn,
      InvocationType: 'Event', // asynchronous: an execution may run up to a year this way, a synchronous one 30 minutes
      DurableExecutionName: taskId, // the same name and payload return the existing execution, so a retried start is harmless
      Payload: Buffer.from(JSON.stringify(event)),
    }));
    if (response.StatusCode !== 202) throw new Error(`Starting the task's execution returned status ${response.StatusCode}`);
    return response.DurableExecutionArn ? { executionArn: response.DurableExecutionArn } : {};
  }

  async answer(callbackId: string, responses: InputResponses) {
    try {
      await this.lambda.send(new SendDurableExecutionCallbackSuccessCommand({
        CallbackId: callbackId, Result: Buffer.from(JSON.stringify(responses)),
      }));
      return 'delivered' as const;
    } catch (error) {
      if (error instanceof CallbackTimeoutException || error instanceof ResourceNotFoundException) return 'closed' as const;
      throw error;
    }
  }

  async find(taskId: string) {
    // The list call refuses a name filter together with a qualifier ("Cannot filter by DurableExecutionName when both
    // FunctionName and Qualifier are provided", seen live 2026-12-29), so it gets the unqualified function. Execution names are
    // task UUIDs, so the name alone is unique.
    const unqualified = this.functionArn.split(':').slice(0, 7).join(':');
    const response = await this.lambda.send(new ListDurableExecutionsByFunctionCommand({
      FunctionName: unqualified, DurableExecutionName: taskId, MaxItems: 1,
    }));
    return response.DurableExecutions?.[0]?.DurableExecutionArn;
  }

  async status(executionArn: string) {
    try {
      return (await this.lambda.send(new GetDurableExecutionCommand({ DurableExecutionArn: executionArn }))).Status;
    } catch (error) {
      // A new execution can be unreadable for a moment (seen live: 1 poll in 20, 120 ms after the start).
      if (error instanceof ResourceNotFoundException) return undefined;
      throw error;
    }
  }

  async stop(executionArn: string) {
    await this.lambda.send(new StopDurableExecutionCommand({
      DurableExecutionArn: executionArn, Error: { ErrorType: 'TaskCancelled', ErrorMessage: 'Cancelled by the MCP client' },
    }));
  }
}
