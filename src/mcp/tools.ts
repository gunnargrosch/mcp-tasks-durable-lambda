import { McpServer, requireScopes } from '@modelcontextprotocol/server';
import type { TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import { POLL_INTERVAL_MS, TASK_TTL_MS } from '../tasks/limits.js';
import { z } from 'zod';
import type { Store } from '../store/types.js';
import type { McpUser } from './verifier.js';

/** The scope `export_notes` needs. The task principal includes it too (src/mcp/route.ts), so `tasks/*` checks it as well. */
export const TASK_SCOPE = 'notes:read';

/**
 * The sample tools: a small notes store per user. Swap them for your own. Each tool names the scope it needs; a token without it
 * gets a 403 `insufficient_scope` challenge from the SDK, and the client can ask the user for more (step-up authorization).
 */
export function buildMcpServer(store: Store, user: McpUser, tasks?: TasksExtension): McpServer {
  const server = new McpServer({ name: 'mcp-tasks-durable-lambda', version: '1.0.0' }, tasks ? { extensions: [tasks] } : {});

  server.registerTool('list_notes', {
    title: 'List notes',
    description: 'Lists your most recent notes, newest first.',
    inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(10).describe('How many notes to return') }),
    annotations: { readOnlyHint: true },
    scopeChallenge: requireScopes('notes:read'),
  }, async ({ limit }) => {
    const notes = await store.listNotes(user.userId, limit);
    const text = notes.length
      ? notes.map((n) => `- ${new Date(n.createdAt * 1000).toISOString().slice(0, 16).replace('T', ' ')}: ${n.text}`).join('\n')
      : 'No notes yet.';
    return { content: [{ type: 'text', text }] };
  });

  server.registerTool('add_note', {
    title: 'Add a note',
    description: 'Saves a short note for you.',
    inputSchema: z.object({ text: z.string().min(1).max(2000).describe('The note') }),
    scopeChallenge: requireScopes('notes:write'),
  }, async ({ text }) => {
    const note = await store.addNote(user.userId, text);
    return { content: [{ type: 'text', text: `Saved note ${note.id}.` }] };
  });

  if (tasks) {
    // A tool that takes longer than API Gateway waits (30 seconds) answers with a task handle. The work runs in a durable function
    // (src/tasks/exportNotesJob.ts); the client polls tasks/get, answers the approval with tasks/update, and can tasks/cancel.
    server.registerTool('export_notes', {
      title: 'Export notes',
      description: 'Exports your most recent notes as Markdown. Runs as a task and asks you to approve before it finishes.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(50).describe('How many notes to export') }),
      annotations: { readOnlyHint: true },
      scopeChallenge: requireScopes(TASK_SCOPE),
    }, async ({ limit }, ctx) =>
      // No synchronous fallback: the export can't finish inside API Gateway's 30 seconds. For a client that didn't declare the
      // extension, `tasks.create` throws -32021 (Missing Required Client Capability), which the extension spec requires of a server
      // that can only serve the call as a task. On Streamable HTTP it arrives as HTTP 400.
      tasks.create(ctx, { ttlMs: TASK_TTL_MS, pollIntervalMs: POLL_INTERVAL_MS, context: { tool: 'export_notes', userId: user.userId, limit } }));
  }
  return server;
}
