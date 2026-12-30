import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { withSignedInUser } from './signedIn.js';

/**
 * Runs MCPJam's Tasks conformance checks (`mcpjam tasks conformance`, https://docs.mcpjam.com/cli/tasks-conformance) against the
 * deployed stack, with a token from a real browser sign-in. Needs `npx playwright install chromium` once. Takes about four
 * minutes, because the sample job spends 60 seconds on its slow step.
 *
 *   npm run test:conformance
 *
 * Writes `.live-test/conformance.json` (MCPJam's summary) and `.live-test/conformance.txt`, with the token removed. The script exits
 * 0 when no check failed and 1 otherwise.
 *
 * On the sample, 14 of 20 checks apply. 13 pass, none fail, and one can't run:
 *
 *   - `tasks-listen-no-progress-or-log` needs a `subscriptions/listen` stream, and this server refuses every listen in-band
 *     (`maxSubscriptions: 0` in `src/mcp/route.ts`), because an open stream can't run behind a Lambda handler. MCPJam calls the
 *     run "incomplete" (its exit code 3) for that reason. Before the refusal was added the check was skipped instead.
 *   - Six checks are skipped: the update acknowledgement and five that need the task to ask for input. MCPJam 7.9.2's `tools/call`
 *     doesn't carry the elicitation capability, whatever `--client-capabilities` says, so the job refuses to ask. The input round
 *     is covered by `npm run test:live:tasks`.
 */
const exitCode = await withSignedInUser(async ({ mcpUrl, provider }) => {
  const token = provider.saved!.access_token;
  const run = spawnSync('npx', [
    '-y', '@mcpjam/cli@7.9.2', 'tasks', 'conformance',
    '--url', mcpUrl.href, '--access-token', token,
    // The extension wire has no `execution.taskSupport`, so MCPJam can't find the task tool unless it is named.
    '--tool-name', 'export_notes', '--tool-args', '{"limit":2}',
    '--protocol-version', '2026-07-28',
    '--client-capabilities', '{"elicitation":{}}',
    '--input-responses', '{"approve":{"action":"accept"}}',
    '--poll-timeout', '150000',
    '--reporter', 'json-summary',
  ], { encoding: 'utf8', timeout: 30 * 60 * 1000 });
  const output = `${run.stdout}${run.stderr ? `\n--- stderr\n${run.stderr}` : ''}`.split(token).join('<access token>');
  mkdirSync('.live-test', { recursive: true });
  writeFileSync('.live-test/conformance.txt', output);
  const json = run.stdout.slice(run.stdout.indexOf('{'), run.stdout.lastIndexOf('}') + 1).split(token).join('<access token>');
  writeFileSync('.live-test/conformance.json', json);
  try {
    const summary = JSON.parse(json) as { score?: { score: number; applicable: number; passed: number; failed: number; notApplicable: number } };
    console.log(summary.score ? `Score ${summary.score.score}: ${summary.score.passed} of ${summary.score.applicable} applicable checks passed, ${summary.score.failed} failed, ${summary.score.notApplicable} not applicable.` : output);
  } catch {
    console.log(output);
  }
  // 3 is MCPJam's "incomplete": nothing failed, but a check could not run (see above).
  const failed = (() => { try { return (JSON.parse(json) as { score?: { failed: number } }).score?.failed ?? 1; } catch { return 1; } })();
  return failed === 0 && (run.status === 0 || run.status === 3) ? 0 : 1;
});
process.exit(exitCode);
