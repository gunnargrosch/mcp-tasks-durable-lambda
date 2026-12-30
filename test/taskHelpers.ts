import type { InputResponses } from '@modelcontextprotocol/server/ext/tasks';
import type { TaskExecutions } from '../src/tasks/types.js';

/** Records what the store asks of Lambda. Each behavior can be switched to fail, to test what the store does then. */
export class FakeExecutions implements TaskExecutions {
  started: string[] = [];
  answered: { callbackId: string; responses: InputResponses }[] = [];
  stopped: string[] = [];
  found: string[] = [];
  /** What `start` returns. `undefined` models an async Invoke that came back without the execution ARN. */
  arnOnStart: string | undefined = 'arn:aws:lambda:eu-west-1:111111111111:function:job:1/durable-execution/t/1';
  /** What `find` returns. */
  arnOnFind: string | undefined = 'arn:aws:lambda:eu-west-1:111111111111:function:job:1/durable-execution/found/1';
  failStart = false;
  /** What `status` returns, and how often it was asked. `undefined` models an execution Lambda can't see yet. */
  executionStatus: string | undefined = 'RUNNING';
  failStatus = false;
  statusChecks = 0;
  /** How many of the next `answer` calls throw. */
  failAnswers = 0;
  answerOutcome: 'delivered' | 'closed' = 'delivered';

  async start(taskId: string) {
    if (this.failStart) throw new Error('Rate exceeded');
    this.started.push(taskId);
    return this.arnOnStart ? { executionArn: this.arnOnStart } : {};
  }

  async answer(callbackId: string, responses: InputResponses) {
    if (this.failAnswers > 0) {
      this.failAnswers--;
      throw new Error('Service unavailable');
    }
    this.answered.push({ callbackId, responses });
    return this.answerOutcome;
  }

  async status(_executionArn: string) {
    this.statusChecks++;
    if (this.failStatus) throw new Error('Rate exceeded');
    return this.executionStatus;
  }

  async stop(executionArn: string) {
    this.stopped.push(executionArn);
  }

  async find(taskId: string) {
    this.found.push(taskId);
    return this.arnOnFind;
  }
}

/** The input request the sample job asks with, for tests that open a round by hand. */
export const approveRequest = {
  approve: {
    method: 'elicitation/create' as const,
    params: { mode: 'form' as const, message: 'Export 2 notes as Markdown?', requestedSchema: { type: 'object' as const, properties: {} } },
  },
};

/** What a client that can answer forms declares. */
export const formClient = { elicitation: { form: {} }, extensions: { 'io.modelcontextprotocol/tasks': {} } };
