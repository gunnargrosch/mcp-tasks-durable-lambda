import { createMcpHandler, originValidationResponse, requireBearerAuth, type ServerContext } from '@modelcontextprotocol/server';
import { TasksExtension, type TaskStore } from '@modelcontextprotocol/server/ext/tasks';
import { SCOPES, type Config } from '../config.js';
import type { Signer } from '../signer/types.js';
import type { Store } from '../store/types.js';
import { buildMcpServer, TASK_SCOPE } from './tools.js';
import { tokenVerifier, type McpUser } from './verifier.js';

/**
 * Who a task belongs to, checked on every `tasks/*` request. Two things the SDK's default misses here:
 *
 * - The default is the client id plus `authInfo.extra.sub`, and this verifier puts the user at `extra.user`. Without the user, every
 *   user of one client would share a principal, and a client ID metadata document URL is shared by everyone using that app.
 * - A tool's `scopeChallenge` runs on `tools/call` only, not on `tasks/*`, while the Tasks spec requires "authentication and
 *   authorization checks on each task-related request". So the principal says whether the token has the task tool's scope: a token
 *   of the same user without it is a different principal and gets "Task not found".
 */
export function taskPrincipal(ctx: ServerContext): string | undefined {
  const auth = ctx.http?.authInfo;
  const user = (auth?.extra as { user?: McpUser } | undefined)?.user;
  if (!auth || !user) return undefined;
  return JSON.stringify([auth.clientId, user.userId, auth.scopes.includes(TASK_SCOPE)]);
}

const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

/**
 * The Tasks spec: a server "MUST return" -32021 to "non-declaring clients requesting task notifications on subscriptions/listen".
 * SDK 2.6.0 acknowledges such a request without the task ids instead (a documented gap, tracked under typescript-sdk#2189), and
 * MCPJam's tasks conformance check fails it. So this answers it first, as the SDK answers the other undeclared tasks requests: HTTP
 * 400 with the JSON-RPC error. Remove it once the SDK refuses these itself.
 */
export async function undeclaredTaskListen(request: Request): Promise<Response | undefined> {
  if (request.method !== 'POST' || request.headers.get('mcp-method') !== 'subscriptions/listen') return undefined;
  let message: { id?: unknown; params?: { notifications?: { taskIds?: unknown }; _meta?: Record<string, unknown> } };
  try {
    message = await request.clone().json();
  } catch {
    return undefined; // not JSON: the SDK answers it
  }
  const taskIds = message.params?.notifications?.taskIds;
  if (!Array.isArray(taskIds) || taskIds.length === 0) return undefined;
  const capabilities = message.params?._meta?.['io.modelcontextprotocol/clientCapabilities'] as { extensions?: Record<string, unknown> } | undefined;
  if (capabilities?.extensions && Object.hasOwn(capabilities.extensions, TASKS_EXTENSION)) return undefined;
  return Response.json({
    jsonrpc: '2.0', id: message.id ?? null,
    error: {
      code: -32021,
      message: `subscriptions/listen for task notifications requires the request to declare the "${TASKS_EXTENSION}" extension capability`,
      data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
    },
  }, { status: 400 });
}

/** RFC 9728, path-aware: the MCP endpoint `/mcp` has its metadata at `/.well-known/oauth-protected-resource/mcp`. */
export const protectedResourceMetadataUrl = (config: Config) => `${config.issuer}/.well-known/oauth-protected-resource/mcp`;

/**
 * The MCP endpoint. API Gateway's JWT authorizer can't sit in front of it: a refused request has to come back with the
 * `WWW-Authenticate` challenge that tells the client where to sign in, and the authorizer answers a bare 401. So the token is
 * checked here, with the SDK's `requireBearerAuth`, which writes those challenges.
 */
export function mcpRoute(config: Config, signer: Signer, store: Store, now: () => number, taskStore?: TaskStore) {
  // Built once, outside the per-request factory: a task outlives the server instance that created it.
  const tasks = taskStore && new TasksExtension(taskStore, { principal: taskPrincipal });
  const handler = createMcpHandler((ctx) => {
    const user = (ctx.authInfo?.extra as { user?: McpUser } | undefined)?.user;
    if (!user) throw new Error('MCP request without a verified user');
    return buildMcpServer(store, user, tasks);
  }, {
    // A `subscriptions/listen` stream never ends, and the Lambda handler waits for the whole response body, so an open one ends
    // the invocation with Runtime.NodeJsExit and the client gets a 500 (seen with Claude Code and MCP Inspector, three crashes per
    // connect). With no room for a subscription the SDK refuses a listen in-band with -32603 before the stream opens, and clients
    // fall back to polling `tasks/get`, which is what a task needs here anyway.
    maxSubscriptions: 0,
  });

  const gate = requireBearerAuth({
    verifier: tokenVerifier(config, signer, store, now),
    resourceMetadataUrl: protectedResourceMetadataUrl(config),
    expectedResource: new URL(config.resource),
  });

  // Tells clients which authorization server to use and which scopes to ask for.
  const metadata = {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: Object.keys(SCOPES),
    bearer_methods_supported: ['header'],
    resource_name: 'mcp-tasks-durable-lambda',
  };

  return {
    metadata: () => Response.json(metadata, { headers: { 'cache-control': 'max-age=300' } }),

    async handle(request: Request): Promise<Response> {
      // Desktop and CLI clients send no Origin header; browsers always do. With no origins allowed, every browser request is
      // refused, which also stops DNS rebinding attacks from a web page. Browser clients aren't supported: they'd need CORS too.
      const rejected = originValidationResponse(request, []);
      if (rejected) return rejected;
      const auth = await gate(request);
      if (auth instanceof Response) return auth;
      if (tasks) {
        const refused = await undeclaredTaskListen(request);
        if (refused) return refused;
      }
      return handler.fetch(request, { authInfo: auth });
    },
  };
}
