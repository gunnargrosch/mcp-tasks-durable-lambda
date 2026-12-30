import { writeFileSync, mkdirSync } from 'node:fs';
import { GetDurableExecutionCommand, LambdaClient, ListDurableExecutionsByFunctionCommand, StopDurableExecutionCommand } from '@aws-sdk/client-lambda';
import { Client } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { withSignedInUser } from './signedIn.js';

/**
 * Checks the Tasks flow on the deployed stack with the MCP client SDK pinned to 2026-07-28 and a real browser sign-in:
 *
 *   - `export_notes` answers with a task at once, then the task goes working, input_required and completed once you answer
 *   - the `Mcp-Name` header is checked against the task id
 *   - `tasks/cancel` marks the task cancelled and stops the durable execution
 *   - a task whose execution is stopped from outside, as an uncaught error would end it, settles `failed` on the next poll
 *   - a client that doesn't declare the extension is refused with -32021
 *   - a `subscriptions/listen` is refused in-band within seconds instead of holding the request open
 *
 *   npm run test:live:tasks
 *
 * Takes about three minutes, because the sample job spends 60 seconds on its slow step. Writes `.live-test/tasks.txt`, exits 1 if a
 * check failed, and deletes the Cognito user it creates.
 */
const lines: string[] = [];
let failures = 0;
const say = (line: string) => { console.log(line); lines.push(line); };
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  say(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seconds = (since: number) => ((Date.now() - since) / 1000).toFixed(1);

const jobFunction = 'McpTasksDurable-task-job';
const lambda = new LambdaClient({});
const modern = { versionNegotiation: { mode: { pin: '2026-07-28' as const } } };

try {
  await withSignedInUser(async ({ mcpUrl, provider, transport }) => {
    /** Set to change the Mcp-Name header on the next `tasks/get`. */
    let tamperMcpName: string | undefined;
    const fetchWithTamper: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : '';
      if (tamperMcpName && body.includes('"tasks/get"')) { headers.set('mcp-name', tamperMcpName); tamperMcpName = undefined; }
      return fetch(url, { ...init, headers });
    };

    const tasks = new TasksClientExtension();
    const client = new Client({ name: 'live-tasks', version: '1.0.0' }, { ...modern, extensions: [tasks], capabilities: { elicitation: { form: {} } } });
    await client.connect(transport(fetchWithTamper));
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    check('export_notes is listed on 2026-07-28', tools.includes('export_notes'), tools.join(', '));
    await client.callTool({ name: 'add_note', arguments: { text: 'Book the train to Lisbon' } });
    await client.callTool({ name: 'add_note', arguments: { text: 'Renew the passport' } });

    // The main flow.
    const started = Date.now();
    const created = await tasks.callTool({ name: 'export_notes', arguments: {} });
    check('tools/call answers with a task, not a result', created.kind === 'task');
    if (created.kind !== 'task') throw new Error('no task to follow');
    const taskId = created.task.taskId;
    check('the task is answered inside API Gateway\'s 30 seconds', Date.now() - started < 10_000, `${seconds(started)} s`);
    let seenInput = false;
    let tamperRefused = false;
    const done = await tasks.waitFor(taskId, {
      pollIntervalMs: 2000,
      onUpdate: async (task) => {
        if (task.status === 'input_required' && !seenInput) {
          seenInput = true;
          check('input_required carries the approval request', Boolean(task.inputRequests && 'approve' in task.inputRequests));
          tamperMcpName = 'not-the-task-id';
          await tasks.get(taskId).catch((error) => { tamperRefused = (error as { code?: number }).code === -32020; });
          check('a wrong Mcp-Name is refused with -32020', tamperRefused);
          await tasks.update(taskId, { approve: { action: 'accept' } });
        }
      },
    });
    const text = JSON.stringify('result' in done ? done.result : done);
    check('the task completes once approved', done.status === 'completed' && text.includes('Renew the passport') && text.includes('Lisbon'), `${done.status} after ${seconds(started)} s`);

    // Cancel while working.
    const second = await tasks.callTool({ name: 'export_notes', arguments: { limit: 1 } });
    if (second.kind !== 'task') throw new Error('expected a task');
    await sleep(3000);
    await tasks.cancel(second.task.taskId);
    await sleep(4000);
    const cancelled = await tasks.get(second.task.taskId);
    const [found] = (await lambda.send(new ListDurableExecutionsByFunctionCommand({ FunctionName: jobFunction, DurableExecutionName: second.task.taskId }))).DurableExecutions ?? [];
    const executionStatus = found ? (await lambda.send(new GetDurableExecutionCommand({ DurableExecutionArn: found.DurableExecutionArn }))).Status : 'not found';
    check('tasks/cancel marks the task cancelled', cancelled.status === 'cancelled', cancelled.status);
    check('and stops the durable execution', executionStatus === 'STOPPED', String(executionStatus));

    // An execution that ends without settling its task. Stopping it from outside ends it the way an uncaught error would.
    const third = await tasks.callTool({ name: 'export_notes', arguments: { limit: 1 } });
    if (third.kind !== 'task') throw new Error('expected a task');
    await sleep(17_000); // the store doesn't ask about a task younger than 15 seconds
    const [running] = (await lambda.send(new ListDurableExecutionsByFunctionCommand({ FunctionName: jobFunction, DurableExecutionName: third.task.taskId }))).DurableExecutions ?? [];
    if (running) await lambda.send(new StopDurableExecutionCommand({ DurableExecutionArn: running.DurableExecutionArn }));
    let ended = await tasks.get(third.task.taskId);
    for (let i = 0; i < 8 && ended.status === 'working'; i++) { await sleep(2000); ended = await tasks.get(third.task.taskId); }
    check('a task whose execution ended without settling it becomes failed', Boolean(running) && ended.status === 'failed', ended.status);

    // A client on 2026-07-28 that doesn't declare the extension.
    const plain = new Client({ name: 'live-tasks-plain', version: '1.0.0' }, modern);
    await plain.connect(transport());
    const refusal = await plain.callTool({ name: 'export_notes', arguments: {} }).then(() => undefined, (error) => error as { code?: number });
    check('a client without the extension is refused with -32021', refusal?.code === -32021, String(refusal?.code));

    // subscriptions/listen: clients open one after connecting, and an open stream can't run behind this Lambda handler.
    const listenStarted = Date.now();
    const listen = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${provider.saved!.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'subscriptions/listen',
        params: { notifications: { toolsListChanged: true }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
      }),
      signal: AbortSignal.timeout(15_000),
    }).then((res) => res.text(), (error: Error) => `no answer: ${error.message}`);
    check('subscriptions/listen is refused in-band, not held open', listen.includes('-32603') && Date.now() - listenStarted < 10_000, listen.slice(0, 120));
  });
} catch (error) {
  failures++;
  say(`FAIL  ${error instanceof Error ? error.stack : String(error)}`);
}
mkdirSync('.live-test', { recursive: true });
writeFileSync('.live-test/tasks.txt', lines.join('\n'));
say(failures ? `${failures} check(s) failed` : 'All checks passed');
process.exit(failures ? 1 : 0);
