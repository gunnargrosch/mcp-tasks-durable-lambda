import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import type { ServerContext } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { taskPrincipal, undeclaredTaskListen } from '../src/mcp/route.js';
import { DurableTaskStore } from '../src/tasks/store.js';
import { MemoryTaskTable } from '../src/tasks/tables.js';
import { taskWriter } from '../src/tasks/writer.js';
import { approve, ISSUER, signedInClient, TestClientProvider, testApp, type TestApp } from './helpers.js';
import { approveRequest, FakeExecutions } from './taskHelpers.js';

/** The app with the Tasks extension on, over an in-memory table. The fake records what would go to Lambda. */
function tasksApp() {
  const table = new MemoryTaskTable();
  const executions = new FakeExecutions();
  const t = testApp({ tasks: new DurableTaskStore(table, executions) });
  return { ...t, table, executions };
}

/** Signs in through OAuth, as in flow.test.ts, then connects a client with the given options. */
async function signedIn(t: TestApp, options: ConstructorParameters<typeof Client>[1] = {}) {
  const provider = new TestClientProvider();
  const transport = () => new StreamableHTTPClientTransport(new URL(`${ISSUER}/mcp`), { authProvider: provider, fetch: t.fetch });
  const first = new Client({ name: 'tasks-test', version: '1.0.0' });
  await expect(first.connect(transport())).rejects.toThrow(UnauthorizedError);
  const { params } = await approve(t, provider.authorizationUrl!);
  await transport().finishAuth(params);
  // The client SDK's default is the 2025 handshake; Tasks are served on 2026-07-28 only.
  const client = new Client({ name: 'tasks-test', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } }, ...options });
  await client.connect(transport());
  return client;
}

/** A client that declares the Tasks extension and form elicitation, as Claude Code does on 2026-07-28. */
async function tasksClient(t: TestApp) {
  const tasks = new TasksClientExtension();
  await signedIn(t, { extensions: [tasks], capabilities: { elicitation: { form: {} } } });
  return tasks;
}

describe('export_notes over the Tasks extension', () => {
  it('should answer with a task, ask for approval, take the answer, and return the result', async () => {
    const t = tasksApp();
    const tasks = await tasksClient(t);

    const outcome = await tasks.callTool({ name: 'export_notes', arguments: {} });
    expect(outcome.kind).toBe('task');
    if (outcome.kind !== 'task') return;
    const { taskId } = outcome.task;
    expect(outcome.task).toMatchObject({ status: 'working', pollIntervalMs: 10_000 });
    expect(t.executions.started).toEqual([taskId]);
    expect(t.table.records.get(taskId)?.context).toEqual({ tool: 'export_notes', userId: 'ada', limit: 50 });

    // The durable function's side, by hand: ask for approval, as its waitForCallback submitter does.
    const writer = taskWriter(t.table, taskId);
    await writer.openInput(approveRequest, 'cb-1', 'Waiting for your approval');
    const waiting = await tasks.get(taskId);
    expect(waiting).toMatchObject({ status: 'input_required', statusMessage: 'Waiting for your approval' });
    expect(Object.keys((waiting as { inputRequests: object }).inputRequests)).toEqual(['approve']);

    await tasks.update(taskId, { approve: { action: 'accept' } });
    expect(t.executions.answered).toEqual([{ callbackId: 'cb-1', responses: { approve: { action: 'accept' } } }]);
    expect(await tasks.get(taskId)).toMatchObject({ status: 'working' });

    await writer.complete({ content: [{ type: 'text', text: '- 2027-01-15: Book the train to Lisbon' }] });
    const done = await tasks.waitFor(taskId, { pollIntervalMs: 1 });
    expect(done).toMatchObject({ status: 'completed', result: { content: [{ type: 'text', text: '- 2027-01-15: Book the train to Lisbon' }] } });
  });

  it('should cancel the task and stop its execution', async () => {
    const t = tasksApp();
    const tasks = await tasksClient(t);
    const outcome = await tasks.callTool({ name: 'export_notes', arguments: {} });
    if (outcome.kind !== 'task') throw new Error('expected a task');
    await tasks.cancel(outcome.task.taskId);
    expect(await tasks.get(outcome.task.taskId)).toMatchObject({ status: 'cancelled' });
    expect(t.executions.stopped).toHaveLength(1);
  });

  it("should not let another user read the task", async () => {
    const t = tasksApp();
    const ada = await tasksClient(t);
    const outcome = await ada.callTool({ name: 'export_notes', arguments: {} });
    if (outcome.kind !== 'task') throw new Error('expected a task');
    t.signInAs('bo');
    const bo = await tasksClient(t);
    await expect(bo.get(outcome.task.taskId)).rejects.toMatchObject({ code: -32602 });
  });

  it('should refuse a client that did not declare the extension with -32021, and start nothing', async () => {
    const t = tasksApp();
    const client = await signedIn(t);
    await expect(client.callTool({ name: 'export_notes', arguments: {} })).rejects.toMatchObject({ code: -32021 });
    expect(t.executions.started).toEqual([]);
  });

  it('should leave the template unchanged when tasks are off', async () => {
    const t = testApp();
    const client = await signedIn(t);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['add_note', 'list_notes']);
  });
});

describe('subscriptions/listen for task notifications', () => {
  const listen = (t: TestApp, token: string, capabilities: Record<string, unknown>) => t.fetch(`${ISSUER}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'subscriptions/listen',
      params: {
        notifications: { taskIds: ['some-task'] },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': capabilities },
      },
    }),
  });

  it('should refuse a client that did not declare the extension with -32021, as the spec requires and the SDK does not yet', async () => {
    const t = tasksApp();
    const { tokens } = await signedInClient(t);
    const res = await listen(t, tokens.access_token, {});
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0', id: 7,
      error: expect.objectContaining({ code: -32021, data: { requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } } } }),
    });
  });

  it('should leave the request to the SDK when the client declared the extension', async () => {
    const res = await undeclaredTaskListen(new Request(`${ISSUER}/mcp`, {
      method: 'POST', headers: { 'mcp-method': 'subscriptions/listen' },
      body: JSON.stringify({ id: 1, params: { notifications: { taskIds: ['x'] }, _meta: { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } } } }),
    }));
    expect(res).toBeUndefined();
  });
});

describe('subscriptions/listen on Lambda', () => {
  // Claude Code and MCP Inspector open a listen stream after connecting. Lambda behind API Gateway can't hold one: the handler waits
  // for the whole response body, so an open stream ends the invocation with Runtime.NodeJsExit and the client gets a 500
  // (seen live, three crashes per connect). The server refuses it in-band instead, and the client polls.
  it('should answer a listen from a client that declared the extension at once, with an error, not an open stream', async () => {
    const t = tasksApp();
    const { tokens } = await signedInClient(t);
    const res = await t.fetch(`${ISSUER}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 9, method: 'subscriptions/listen',
        params: {
          notifications: { taskIds: ['some-task'], toolsListChanged: true },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } },
        },
      }),
      signal: AbortSignal.timeout(3000),
    });
    const body = await res.text();
    expect(body).toContain('-32603');
    expect(body).not.toContain('acknowledged');
  });
});

describe('taskPrincipal', () => {
  const ctx = (scopes: string[], userId = 'ada') =>
    ({ http: { authInfo: { token: 't', clientId: 'https://claude.ai/oauth/claude-code-client-metadata', scopes, extra: { user: { userId, grantId: 'g' } } } } }) as unknown as ServerContext;

  it('should tell apart two users of the same client', () => {
    expect(taskPrincipal(ctx(['notes:read'], 'ada'))).not.toBe(taskPrincipal(ctx(['notes:read'], 'bo')));
  });

  it('should tell apart a token of the same user without the task scope, since tasks/* skips the scope challenge', () => {
    expect(taskPrincipal(ctx(['notes:read', 'notes:write']))).not.toBe(taskPrincipal(ctx(['notes:write'])));
    expect(taskPrincipal(ctx(['notes:read', 'notes:write']))).toBe(taskPrincipal(ctx(['notes:read'])));
  });

  it('should give no principal without a verified user', () => {
    expect(taskPrincipal({ http: {} } as unknown as ServerContext)).toBeUndefined();
  });
});
