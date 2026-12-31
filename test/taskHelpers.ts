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
  failFind = false;
  /** The HTTP status on the error `start` throws, as the AWS SDK sets it: 4xx means Lambda refused the request. */
  startErrorStatus: number | undefined = undefined;
  /** How many of the next `start` calls throw before anything starts. */
  startFailures = 0;
  /** How many of the next `start` calls start the execution and then throw, as when Lambda accepts the Invoke and the response is lost. */
  lostResponses = 0;
  startCalls = 0;
  /** What `status` returns, and how often it was asked. `undefined` models an execution Lambda can't see yet. */
  executionStatus: string | undefined = 'RUNNING';
  failStatus = false;
  statusChecks = 0;
  /** How many of the next `answer` calls throw. */
  failAnswers = 0;
  answerOutcome: 'delivered' | 'closed' = 'delivered';

  async start(taskId: string) {
    this.startCalls++;
    if (this.failStart) throw this.startError();
    if (this.startFailures > 0) {
      this.startFailures--;
      throw new Error('Service unavailable');
    }
    // The same name returns the existing execution, as Lambda does for an identical payload: one execution per task.
    if (!this.started.includes(taskId)) this.started.push(taskId);
    if (this.lostResponses > 0) {
      this.lostResponses--;
      throw new Error('socket hang up');
    }
    return this.arnOnStart ? { executionArn: this.arnOnStart } : {};
  }

  private startError() {
    const error = new Error(this.startErrorStatus === undefined ? 'Service unavailable' : 'Access denied');
    if (this.startErrorStatus !== undefined) Object.assign(error, { $metadata: { httpStatusCode: this.startErrorStatus } });
    return error;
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
    if (this.failFind) throw new Error('Rate exceeded');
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
