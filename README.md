# mcp-tasks-durable-lambda

Long-running MCP tools on AWS Lambda: the [MCP Tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview) (`io.modelcontextprotocol/tasks`) backed by Lambda durable functions. A tool answers with a task handle at once, a durable execution does the work, and the client polls `tasks/get`, answers questions with `tasks/update`, and can `tasks/cancel`. The wait for a person's answer costs no compute.

It's built on [remote-mcp-oauth-aws](https://github.com/gunnargrosch/remote-mcp-oauth-aws), so agents sign in through the browser with OAuth 2.1. The sections from "Architecture" to "Costs" come from that template, updated for this repo's stack and file names. "Add your own long-running tool" is the part to read if you want to run your own work.

> **Status:** a sample for a blog post, deployed and tested live on 2026-12-29 with the MCP client SDK, MCP Inspector, Claude Code, Kiro CLI and the Kiro IDE (versions under "What the clients I tried do with a task"). MCPJam's Tasks conformance check finds no failures (details under Test). The Tasks API in the MCP TypeScript SDK is experimental and may change in a minor release.

## Quick start

You need an AWS account in a [Region that supports Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html), the [CDK bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) there, and Node.js 22. The deploy uses the Region of your AWS CLI profile. If that default Region doesn't support durable functions, set `AWS_REGION` for the commands below, for example `AWS_REGION=eu-west-1 npm run deploy`.

```bash
git clone https://github.com/gunnargrosch/mcp-tasks-durable-lambda.git
cd mcp-tasks-durable-lambda
npm ci
npm run deploy
npm run add-user -- you@example.com
```

Add the `McpUrl` the deploy prints to your agent ([Connect an agent](#connect-an-agent)), sign in, and follow [Try it](#try-it). To run your own work instead of the sample, go to [Add your own long-running tool](#add-your-own-long-running-tool).

## Long-running tools with MCP Tasks

API Gateway's HTTP API gives up on a request after 30 seconds, and that can't be raised. A tool that takes longer, or that waits for a person, has to answer before then and finish later. The Tasks extension defines how; the SDK leaves the store and the execution to the server ("on serverless hosts, bring your own store and execution"). This repo provides both:

| Piece | File | What it does |
|---|---|---|
| `DurableTaskStore` | `src/tasks/store.ts` | The SDK's `TaskStore` over DynamoDB, starting one durable execution per task |
| Task tables | `src/tasks/tables.ts` | DynamoDB (strongly consistent reads, versioned conditional writes) and in-memory for tests |
| Executions | `src/tasks/executions.ts` | Starts, answers, finds, stops and reads the status of durable executions |
| Writer | `src/tasks/writer.ts` | What the durable function writes: status, input rounds, the result |
| Starter job | `src/tasks/starterJob.ts` | A minimal job to copy for your own tool: load, work, settle |
| Sample job | `src/tasks/exportNotesJob.ts` | `export_notes`: collect notes, a durable wait for the slow part, an approval over MCP elicitation, then the result |
| Limits | `src/tasks/limits.ts` | Approval wait (24 h) < execution timeout (25 h) < task TTL (26 h) |

How the task lifecycle maps onto a durable execution:

| MCP Tasks | Here |
|---|---|
| `tools/call` returns a task | Write the task to DynamoDB, then start the durable execution with the task ID as its name. The write comes first because the spec says a task must be readable before its handle is returned |
| `working` with `statusMessage` | The job writes progress in a step. Every `tasks/get` echoes it, because Claude Code clears the message when a response omits it |
| `input_required` | The job's `waitForCallback` submitter writes the elicitation and the callback ID to the task |
| `tasks/update` | The answers are recorded; the last one closes the round and completes the callback. If that call fails, the next `tasks/get` or `tasks/update` delivers again |
| `completed` | The job writes the tool result. A failure in the work is `completed` with `isError: true`; `failed` is only for protocol errors |
| `tasks/cancel` | The task is marked `cancelled`, then the execution is stopped. The job also checks the task before each write |

The sample job's workflow, drawn from `src/tasks/exportNotesJob.ts` with [durable-viz](https://github.com/gunnargrosch/durable-viz). The "on error" branch is the `catch`: a timeout, a refused question or any other failure is recorded as an `isError` result by the same `settle` step as the normal outcomes. Click the image for full size.

<a href="docs/workflow-sample.png"><img src="docs/workflow-sample.png" alt="Workflow of the sample job: load, a check whether the task is already over, a check of the stored context, collect, status-building, a cancel check, the build wait, the approve callback, and a single settle step. An error branch, with a recheck after a failed question, also ends in settle." width="560"></a>

Design decisions:

- The SDK binds a task to the OAuth client ID plus `authInfo.extra.sub`. This template's token check puts the user at `extra.user`, so the default would bind tasks to the client only, and a client ID metadata document URL is shared by everyone using that app. `src/mcp/route.ts` binds tasks to client, user and whether the token has the task tool's scope, because `tasks/*` requests skip the tool's scope challenge. The consequence: a token without that scope sees no tasks at all, its own included, so a client that refreshes asking for fewer scopes gets "Task not found" until it asks for the scope again.
- A tool that can only run as a task has no synchronous fallback. A client that doesn't declare the extension gets `-32021` (Missing Required Client Capability), as the spec requires, and no client falls back on its own.
- The server invokes a published version of the job, and old versions are kept, so a deploy doesn't change the code under a task that's waiting for approval.
- The job settles its own task, but an error it doesn't catch (a step that keeps failing, a timeout, an execution stopped from outside) ends the execution and would leave the task `working` until its TTL. So `tasks/get` of an unsettled task, older than 15 seconds, asks Lambda for the execution's status and settles the task `failed` if it ended (`FAILED`, `TIMED_OUT` or `STOPPED`, or `SUCCEEDED` when a job returned without settling the task). A task whose execution ARN was never saved is looked up by name first. That is one `GetDurableExecution` call per poll, and the server's role has `lambda:GetDurableExecution` for it.
- The result is stored in the task item, so it must fit DynamoDB's 400 KB item limit together with the rest of the task. Store larger results elsewhere and return a pointer.

What the clients I tried do with a task:

| Client | What happens |
|---|---|
| Claude Code 2.1.358 (interactive) | Returns at once and backgrounds the task (`1 MCP task` in the footer). `/tasks` shows the status message and checks every 10 seconds. The approval opens a dialog, `x` cancels, and the `completed` result arrives as a notification. A task survives quitting and `claude --resume`, and a redeploy of the server. A finished task leaves `/tasks` once the model has read its result |
| Claude Code with `MCP_SDK_GENERATION=v1` | No extension, so the call is refused with `-32021` and the model reads the reason |
| Kiro CLI 3.14.0, Kiro IDE | Declare the extension. They keep the tool call open until the task finishes and show their own approval prompt, so the chat waits meanwhile |
| MCP Inspector 2.21.0 | A Tasks panel with live status, an approval dialog and Cancel Task |

goose, Codex CLI, Gemini CLI and OpenCode didn't support Tasks when I checked.

Known gaps and workarounds:

- `notifications/tasks` (push instead of polling) isn't implemented in the SDK ([typescript-sdk#2189](https://github.com/modelcontextprotocol/typescript-sdk/issues/2189)), so clients poll.
- The SDK acknowledges a `subscriptions/listen` that names task IDs from a client without the extension, where the spec requires `-32021`. `src/mcp/route.ts` refuses it first. Remove that once the SDK does it.
- Claude Code and MCP Inspector open a `subscriptions/listen` stream after they connect. A stream that never ends can't run behind this Lambda handler, which waits for the whole response body: the invocation ended with `Runtime.NodeJsExit` and the client got a 500. `maxSubscriptions: 0` in `src/mcp/route.ts` makes the SDK refuse it in-band (`-32603`, "Subscription limit reached", HTTP 200). Clients log three failed attempts per connect, then poll `tasks/get`.
- `/mcp` rejects any request that sends an `Origin` header and doesn't implement CORS (`originValidationResponse(request, [])` in `src/mcp/route.ts`), so browser-based MCP clients don't work. Desktop and CLI agents send no `Origin` and are fine; a web client needs CORS and an allowed-origins list added there.
- `cdk destroy` waits up to an hour for running durable executions. Cancel waiting tasks first, or stop each execution with `aws lambda stop-durable-execution --durable-execution-arn ARN` (`aws lambda list-durable-executions-by-function --function-name YOUR_STACK-task-job --statuses RUNNING` lists them).
- A task can be `failed` while its execution runs, if Lambda accepted the `Invoke`, both start attempts lost their responses and Lambda was unreachable for the lookup that stops the execution. The job's first check usually ends it, but a job that has already started carries on, and its writes are refused. Jobs with external effects should be safe to repeat (see "What to keep when you edit the job").
- A Client ID Metadata Document served on a non-default port (for example `https://app.example.com:8443/metadata.json`) is refused: the server only fetches metadata documents on the default HTTPS port, so `/authorize` can't be used to probe other public ports. Clients that register with Dynamic Client Registration or host their metadata document on port 443 work as before.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.png">
  <img alt="Architecture: the MCP client calls Amazon CloudFront, which forwards to an API Gateway HTTP API and one Lambda function that uses DynamoDB and AWS KMS. That function starts a Lambda durable function for each task, and the durable function writes the task status and result to DynamoDB. The browser goes through CloudFront for /authorize, /callback and /consent and signs in at Amazon Cognito's managed login, and the code goes back to the client on localhost. AWS WAF is optional, in front of CloudFront." src="docs/architecture-light.png">
</picture>

```
 MCP client (Kiro, Claude Code, ...)
   │  POST /mcp ──────────────► 401 + WWW-Authenticate: resource_metadata=...
   │  GET /.well-known/oauth-protected-resource/mcp
   │  GET /.well-known/oauth-authorization-server
   │  POST /register  (or a Client ID Metadata Document URL as client_id)
   │  browser: GET /authorize ─► Cognito managed login ─► GET /callback ─► consent page ─► POST /consent
   │  ◄── redirect with code, state and iss
   │  POST /token  (code + PKCE verifier + resource)
   │  POST /mcp with Authorization: Bearer <access token>
```

- **Amazon CloudFront** in front, so the server has one address whether AWS WAF is on or off. A CloudFront Function passes the caller's address on, and CloudFront adds a secret header that the Lambda function checks, so the API Gateway URL can't be called directly.
- **API Gateway HTTP API** in front of **one Lambda function** (Node.js 22, arm64) that serves both the MCP endpoint and the OAuth endpoints. Sign-in routes have their own throttles. (A REST API won't do here: it renames the Lambda function's `WWW-Authenticate` header to `X-Amzn-Remapped-WWW-Authenticate`, and MCP clients need that header to find the sign-in.)
- **DynamoDB**, one table, for clients, authorization requests, codes, grants, refresh tokens, rate-limit counters and the sample notes. DynamoDB TTL removes expired items.
- **AWS KMS** asymmetric key (RSA 2048) signs the access tokens. The private key never leaves KMS. The public key is served at `/jwks.json`.
- **Amazon Cognito** user pool with managed login for signing users in. Cognito is only the sign-in step: the template stays the MCP authorization server, because Cognito has no Client ID Metadata Documents, Dynamic Client Registration or resource indicators.

The OAuth side:

- Authorization code flow with PKCE (`S256` only), public clients, `iss` in the authorization response (RFC 9207).
- Client ID Metadata Documents (the preferred way in MCP 2026-07-28), fetched through an SSRF guard, and Dynamic Client Registration (deprecated in 2026-07-28 but used by most clients), rate limited per address and in total.
- Access tokens bound to the MCP server (RFC 8707 `resource` and `aud`), 15 minutes, RS256 JWTs.
- Refresh tokens stored hashed, rotated on every use, with reuse detection: a spent refresh token presented again after 10 seconds ends the whole grant. A retry within those 10 seconds gets a fresh token pair and doesn't end the grant; in that window anyone holding a copied token can get a fresh pair too, and each replay starts another chain, but the window is short and the grant still ends at its fixed lifetime. An authorization code redeemed twice ends its grant too.
- A sign-in lasts 90 days at most, however often the client refreshes. Each refresh also checks that the user is still enabled in Cognito, so disabling or deleting a user ends their access within 15 minutes.
- Scopes per tool, with a `403 insufficient_scope` challenge naming the missing scope (step-up authorization).
- A consent page that names the app, shows where the sign-in goes, and warns when that's only `localhost`.

The resource-server half uses the MCP TypeScript SDK 2.6: `requireBearerAuth` for the bearer check and its 401 and 403 challenges, `requireScopes` for each tool's scope, and `createMcpHandler` for the protocol.

## Deploy

The commands are in [Quick start](#quick-start). `npm run deploy` deploys to the account and Region of your AWS CLI profile. Run `npm test` first if you changed anything.

The deploy prints the MCP URL (the stack's `McpUrl` output):

```
Outputs:
McpTasksDurable.McpUrl = https://d1234abcdef8.cloudfront.net/mcp
```

Self sign-up is off, so `npm run add-user` adds you as a user. It prints a temporary password, and the sign-in page asks you to choose your own the first time:

```bash
npm run add-user -- you@example.com
```

## Connect an agent

Give the agent the MCP URL from the stack outputs, exactly as printed: the server matches paths exactly, so a trailing slash (`/mcp/`) gets a 404. Nothing else goes in its config: no client ID, secret or token. Any client that implements [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) works, which means it:

- Finds the sign-in from the `401` challenge (or the `/.well-known/oauth-protected-resource/mcp` metadata),
- Identifies itself with a Client ID Metadata Document, or registers with Dynamic Client Registration,
- Signs in with PKCE and sends `resource`,
- Gets the code back on a loopback port or an `https` redirect.

| Client | Add the server | Sign in | Identifies itself with |
|---|---|---|---|
| Kiro CLI | `url` in `.kiro/settings/mcp.json` (below) | `Ctrl+Y` when it says `notes requires OAuth` | Metadata document `https://kiro.dev/oauth/client-metadata.json` |
| Claude Code | `claude mcp add --transport http notes YOUR_MCP_URL` | `/mcp`, then choose the server | Metadata document `https://claude.ai/oauth/claude-code-client-metadata` |
| OpenCode | `opencode mcp add notes --url YOUR_MCP_URL` | `/mcps`, or `opencode mcp auth notes` | Metadata document `https://opencode.ai/oauth/opencode/client.json`, else registration |
| Codex | `codex mcp add notes --url YOUR_MCP_URL` | `codex mcp login notes` (`add` also starts it) | Metadata document `https://chatgpt.com/oauth/codex/client.json` |
| Gemini CLI | `gemini mcp add --transport http notes YOUR_MCP_URL` | `/mcp auth notes` | Dynamic Client Registration |
| Antigravity | Add a custom server, or `serverUrl` in `~/.gemini/config/mcp_config.json` (below) | Authenticate in the app, or `/mcp` in the CLI, then paste the code | Metadata document or registration |

`YOUR_MCP_URL` is the `McpUrl` output, such as `https://d1234abcdef8.cloudfront.net/mcp`.

**Kiro.** In `.kiro/settings/mcp.json` (workspace) or `~/.kiro/settings/mcp.json` (all workspaces):

```json
{
  "mcpServers": {
    "notes": {
      "url": "https://d1234abcdef8.cloudfront.net/mcp"
    }
  }
}
```

A workspace config loads after you choose to trust the workspace. When Kiro CLI says `notes requires OAuth`, press `Ctrl+Y`, open the URL it prints (it's also on your clipboard), and sign in. The consent page says "Identified by kiro.dev".

**Antigravity.** In `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "notes": {
      "serverUrl": "https://d1234abcdef8.cloudfront.net/mcp"
    }
  }
}
```

Antigravity sends the sign-in back to a page on `antigravity.google` instead of a port on your computer, and you paste the code it shows into the app or CLI.

A client that isn't listed here and follows the spec should work the same way. If you test one, a pull request with its row is welcome.

## Try it

The sample has three tools: `add_note`, `list_notes` and `export_notes`. Only `export_notes` is a task. With the agent connected:

1. Ask it to save two or three notes ("add a note: renew the passport").
2. Ask it to export your notes.
3. The task starts at once. For the first 60 seconds it works (a durable wait stands in for a slow export), and the status message says so.
4. The agent then asks you to approve the export. Approve it and the notes come back as Markdown. Decline, or cancel the task, and nothing is exported.

What you see depends on the client: Claude Code backgrounds the task and shows it in `/tasks`, Kiro keeps the tool call open, and MCP Inspector has a Tasks panel (see the client table above). To shorten the wait while you try things, deploy with `-c taskWorkSeconds=10`.

To see what runs behind the scenes, `aws lambda list-durable-executions-by-function --function-name McpTasksDurable-task-job` lists one execution per task, named after the task ID, and the Lambda console shows each execution's steps. The task record is the `TASK#<id>` item in the DynamoDB table (`TableName` in the stack outputs).

## Add your own long-running tool

`export_notes` is the sample. To run your own work as a task, you add a durable job and a tool that starts it.

The starter job is this workflow, drawn with [durable-viz](https://github.com/gunnargrosch/durable-viz). To see the diagram of your own job, run `npx durable-viz@latest src/tasks/yourJob.ts --open`, or use the durable-viz extension in VS Code.

<a href="docs/workflow-starter.png"><img src="docs/workflow-starter.png" alt="Workflow of the starter job: load, a check whether the task is already over, a check of the stored context, then either settle-invalid, or work followed by settle." width="420"></a>


1. **Write the job.** Copy `src/tasks/starterJob.ts` and `test/tasks-starter.test.ts`. In the copy, change `starterContext` to the arguments your tool passes, and write `work`. It receives that context, a function that sets the progress message clients show and the task ID, and returns the text for the model. The file lists what it leaves out (long waits, asking the user a question) and where to find each in `exportNotesJob.ts`.
2. **Point the job function at it.** `src/tasks/jobLambda.ts` is the entry point of the durable function. Replace `exportNotesJob(...)` with your job and the dependencies it needs.
3. **Register the tool.** In `src/mcp/tools.ts`, next to `export_notes`:

   ```ts
   server.registerTool('my_tool', {
     title: 'My tool',
     description: 'What it does, and that it runs as a task.',
     inputSchema: z.object({ input: z.string().min(1) }),
     scopeChallenge: requireScopes(TASK_SCOPE),
   }, async ({ input }, ctx) =>
     tasks.create(ctx, { ttlMs: TASK_TTL_MS, pollIntervalMs: POLL_INTERVAL_MS, context: { tool: 'my_tool', userId: user.userId, input } }));
   ```

   The `context` is what the job reads back, so it must match your `starterContext`. Don't put secrets in it: it is stored in the task's DynamoDB item.
4. **Check the scope.** The task principal includes whether the token has `TASK_SCOPE` (`src/mcp/tools.ts`), because `tasks/*` requests skip the tool's own scope challenge. Tools that run as tasks should use the same scope, or you change `taskPrincipal` in `src/mcp/route.ts`.
5. **Give the job function what the work needs.** In `infra/stack.ts`, `taskJob` can already read and write the `TASK#` and `USER#` items of the table, and nothing else in it (the `dynamodb:LeadingKeys` condition). Widen that if your work needs other items. Add the IAM permissions your work needs (another table, a bucket, an API), and its environment variables. Memory and timeout are per invocation, and the timeout is one minute. Waits and approvals suspend the execution, so they don't count against it, but one `context.step` must finish inside it. If a single piece of work takes longer, raise `timeout` on `taskJob` (Lambda allows up to 30 minutes) or split the work into several steps with waits between them.
6. **Set the time limits.** `src/tasks/limits.ts` keeps three in order: the approval wait is shorter than the execution timeout, which is shorter than the task TTL. If your job never asks a question, the approval wait doesn't apply, but the execution timeout must still be shorter than the TTL, or a client can lose a result it hasn't read yet. A short job can use much smaller values.
7. **Test it.** `npm test` runs the job with the local durable test runner. After `npm run deploy`, `npm run test:live:tasks` runs the whole flow against your stack with a real browser sign-in. It tests `export_notes`; copy it for your tool.
8. **Remove what you don't need.** `export_notes`, `exportNotesJob.ts` and the notes store are the sample. Delete them, and the `WORK_SECONDS` setting, when your own tool works.

How a failure behaves: a step that throws is retried by the SDK's default policy, six attempts in all, with delays that grow from 5 seconds up to 60 and add up to less than 150 seconds, before the job settles the task with `isError: true`. The work in a step can therefore run six times, so make it safe to repeat (an email sent in a step goes out up to six times). To change that, pass `retryStrategy` to `context.step`.

Limits:

- One durable function serves all task tools, so a second tool means branching on `context.tool` in your job.
- The result of a task is stored in its DynamoDB item, next to the rest of the task, so it must fit in 400 KB. Store a larger result elsewhere and return a pointer.
- A task asks for input only if the client declared the `elicitation` capability. A job checks that when it asks, not when the tool is called, so a client without it finds out after the work before the question has run.

If `context` doesn't match the job's schema, the job doesn't throw: it settles the task as `completed` with `isError: true` and a short message ("The task has no work to run." in the starter, "The task has no export to run." in the sample). That shows up in the agent's result, not as a failed execution, so check the tool's `context` against the job's schema first when a task finishes immediately with that message.

### Change guide

| Goal | Files | Check |
|---|---|---|
| Run your own work as a task | `src/tasks/starterJob.ts` (copy it), `src/tasks/jobLambda.ts` | `npm test -- test/tasks-starter.test.ts` |
| Start that work from a tool | `src/mcp/tools.ts` | `npm test` (add a tool test next to `test/tasks-flow.test.ts`) |
| Ask the user a question mid-task | Copy the `waitForCallback` + `writer.openInput` block from `src/tasks/exportNotesJob.ts` | `npm test -- test/tasks-job.test.ts` |
| Wait for something slow without compute | `context.wait` in your job; see `exportNotesJob.ts` | `npm test` |
| Change scopes or tools | `src/config.ts` (`SCOPES`), `src/mcp/tools.ts` | `npm test` |
| Change who can sign in | `src/signin/types.ts` and `src/lambda.ts`; implement `start`, `finish`, optional `isActive` | `npm test` |
| Change storage | `src/store/types.ts`; `DynamoStore` and `MemoryStore` are the two implementations | `npm test` |
| Change time limits | `src/tasks/limits.ts`; keep approval wait < execution timeout < task TTL, and match `durableConfig` in `infra/stack.ts` | `npm test -- test/stack.test.ts test/tasks-job.test.ts` |
| Give the job another AWS resource | `infra/stack.ts` (`taskJob` role policy and environment) | `npm test -- test/stack.test.ts` |
| Set your own domain | `infra/stack.ts` (`Distribution`, `issuer`), then deploy | `npm run test:live` |
| Remove the notes sample | Delete `export_notes`, `exportNotesJob.ts`, the notes methods in `src/store/` and `WORK_SECONDS`, and remove `USER#*` from the `dynamodb:LeadingKeys` condition in `infra/stack.ts` | `npm test` |

What to keep when you edit the job:

- A step may run more than once, so anything with an external effect (an email, a payment, a write to another system) belongs in a step that is safe to repeat, or uses an idempotency key. The task ID works well as that key, because it is unique per task, and `starterJob.ts` passes it to your work as the third argument. A start can be ambiguous too: Lambda may accept the `Invoke` and lose the response. The store then starts again with the same execution name, which returns the same execution (a 4xx answer from Lambda isn't retried, because it didn't accept the request). If that fails as well, it settles the task `failed` and stops the execution if it can find one. Code outside a step runs on every replay, so don't put `Date.now()` or randomness there.
- Clients show the message from `writer.status(...)` while they poll. A status write resolves `false` when the task has already ended (it was cancelled), so check the value before long work and again right before an external effect. `starterJob.ts` passes `status` to your work but doesn't act on that value.
- Settle the task with `writer.complete(...)`. A failure the model should read is `completed` with `isError: true`; `writer.fail(...)` is only for protocol errors.
- Write each `context.step` with its literal name. A helper that takes the step name as a parameter runs fine, but durable-viz reads the code without running it and can't draw such a step. The starter and the sample job spell every step out for that reason.
- Do every write to the task inside `context.step`. The SDK replays the job from the start after each wait, and a step that already ran is not run again. A write outside a step would be repeated on every replay.
- Keep the creating tool and the job in step. The job only receives the task ID plus the `context` stored in the task record. If you add a field to the tool's `context`, add it to the job's schema and test it.

## Make it yours

- **Tools:** `src/mcp/tools.ts` (for a tool that runs as a task, see [Add your own long-running tool](#add-your-own-long-running-tool)). Each tool names the scope it needs with `scopeChallenge: requireScopes('...')`. Add the scope and its description to `SCOPES` in `src/config.ts`; it then appears in the metadata and on the consent page.
- **Users:** `src/signin/types.ts` is the interface: `start` sends the browser to sign in, `finish` returns the user's id. `src/signin/cognito.ts` is the default and `src/signin/fake.ts` the smallest one. Replace the `signIn` line in `src/lambda.ts` to use an existing session, another identity provider, or something else. Nothing else changes.
- **Storage:** `src/store/types.ts`. `DynamoStore` and the in-memory `MemoryStore` (tests) implement it.
- **Options at deploy time:** `-c grantDays=30` changes how long a sign-in lasts (default 90). `-c mfa=true` requires an authenticator app (TOTP) at sign-in. `-c reservedConcurrency=20` reserves Lambda concurrency for the server, so a flood can't use the whole account's; Lambda needs at least 10 left unreserved in the account. `-c waf=true` adds AWS WAF (below). `-c taskWorkSeconds=10` sets how long the sample `export_notes` spends on its slow step (default 60). `-c domainPrefix=my-name` sets the Cognito login domain prefix (default `mcp-tasks-<account id>`). Pass the same options on every deploy, for example `npm run deploy -- -c mfa=true`.
- **Users without Cognito:** a replacement sign-in file can implement the optional `isActive(userId)` to keep the check on refresh. Without it, a removed user keeps access until their sign-in runs out or you revoke their grants.
- **Domain:** to use your own domain, add it to the CloudFront distribution (with an ACM certificate in us-east-1) and build `issuer` in `infra/stack.ts` from it. The Cognito callback URL and the function's `ISSUER` both come from `issuer`. Use the `TLSv1.2_2021` security policy: with the default `*.cloudfront.net` certificate, CloudFront also accepts TLS 1.0.

## Test

```bash
npm test                   # 150 tests: the MCP client SDK against the app in memory, the task store, the jobs (local durable test runner), the synthesized stack
npm run test:dynamo        # DynamoStore against DynamoDB Local in Docker (needs Docker)
npm run build              # TypeScript check, no emit
npm run test:live          # the deployed stack with a real browser through Cognito and the consent page
npm run test:live:tasks    # the Tasks flow on the deployed stack: task, approval, cancel, ended execution, -32021, the listen refusal (about 3 minutes)
npm run test:conformance   # MCPJam's Tasks conformance checks against the deployed stack (about 4 minutes)
```

`npm run test:live`, `npm run test:live:tasks` and `npm run test:conformance` don't handle MFA: run them against a deployment without `-c mfa=true`. They create a throwaway Cognito user, sign in with Playwright (run `npx playwright install chromium` once), and delete the user at the end. `npm run test:live` checks Claude Code's real Client ID Metadata Document as client ID, Dynamic Client Registration, both tools, refresh token rotation and reuse, the `insufficient_scope` step-up, and that a disabled user's refresh is refused; it writes every exchange to `.live-test/` with tokens shortened. `npm run test:live:tasks` and `npm run test:conformance` sign in the same way and write their results to `.live-test/` too.

On the sample, MCPJam 7.9.2 applies 14 of its 20 checks. 13 pass, none fail, and one can't run: `tasks-listen-no-progress-or-log` needs a `subscriptions/listen` stream, and this server refuses every listen (see "Known gaps"). Six more are skipped, five that need the task to ask for input and the update acknowledgement, because MCPJam's `tools/call` doesn't carry the elicitation capability, so the job refuses to ask. `npm run test:live:tasks` covers the input round.

## AWS WAF (optional)

WAF is off by default, because a web ACL costs money every month whether anyone uses the server or not. Turn it on to block addresses that hit the sign-in endpoints (`/register`, `/authorize`, `/callback`, `/consent`, `/token`) more than 100 times in five minutes:

```bash
# once: a CloudFront web ACL lives in us-east-1
npx cdk bootstrap aws://$(aws sts get-caller-identity --query Account --output text)/us-east-1
npm run deploy -- -c waf=true                        # add -c wafLimit=50 to change the limit
```

This adds a second stack, `McpTasksDurableWaf`, in us-east-1. The MCP URL stays the same. To turn WAF off again, deploy without the flag, which takes the web ACL off CloudFront, then delete the WAF stack, which stops its monthly charge:

```bash
npm run deploy
npx cdk destroy McpTasksDurableWaf -c waf=true --exclusively
```

Keep `--exclusively`. With `-c waf=true` the main stack depends on the WAF stack, and without the flag `cdk destroy` deletes the main stack too.

WAF counts requests in the background, so a burst gets through before the block starts: With `-c wafLimit=10` and one request a second, the 23rd request, at 35 seconds, was the first one blocked.

Without WAF, the server still limits registrations per address and in total, and API Gateway throttles the sign-in routes for all callers together.

## Costs

At the time of writing (December 2026), an idle stack costs about $1 a month: the KMS key. Everything else is charged by use. CloudFront, API Gateway, Lambda and on-demand DynamoDB cost cents at a few thousand requests, and Cognito Essentials is free for the first 10,000 monthly active users.

The task side adds a durable function and a few DynamoDB writes. Durable functions bill per durable operation (steps, waits and callbacks), for data written, and for data kept, on top of the usual compute and request charges. In eu-west-1 in December 2026 that is $8.60 per million operations, $0.26 per GB written and $0.16 per GB-month kept. The sample job uses nine metered operations per task (the execution start counts as one), about $0.00008, so a task costs a fraction of a cent. The durable execution costs no compute while it waits for an approval, but the client polls while it waits: Claude Code checks every 10 seconds, and each check is a request through CloudFront, API Gateway and Lambda, plus a DynamoDB read.

With WAF on, add $5 a month for the web ACL and $1 for its rule, plus $0.60 per million requests. From February 1, 2027, AWS charges $0.01 an hour per protected resource instead (about $7.30 a month), plus the same request fee. Run `npm run destroy` to remove the stack (add `-c waf=true` if the WAF stack is deployed); KMS deletes the key after a seven-day waiting period.

`npm run destroy` can leave a few empty log groups behind. The Lambda functions behind CDK's custom resources write a last log line after CloudFormation has deleted their log group, and Lambda creates the group again, without an expiry. They hold nothing you need and cost close to nothing, but they stay. Once the stack is gone, delete them in the Region you deployed to, and in us-east-1 if you used WAF:

```bash
for region in YOUR_REGION us-east-1; do
  aws logs describe-log-groups --region "$region" --query "logGroups[?contains(logGroupName, 'McpTasksDurable')].logGroupName" --output text | tr '\t' '\n' |
    while read -r group; do [ -n "$group" ] && aws logs delete-log-group --region "$region" --log-group-name "$group" && echo "deleted $group"; done
done
```

Run it only after `npm run destroy`. While the stack exists, the same filter matches the stack's own log groups.

## Before production

- Use your own domain on the CloudFront distribution, so the issuer and the MCP URL don't change if you replace the distribution.
- Turn on AWS WAF (see above) before you share the URL beyond people you trust. Without it, one caller can use up the shared sign-in throttles and registration limit and slow sign-in for everyone. Consider the AWS managed rule groups for known bad inputs and IP reputation too.
- Consider `-c mfa=true` and `-c reservedConcurrency`. The second matters because any `client_id` that's a URL makes the function fetch that address for up to 3 seconds, so a flood of sign-in requests could otherwise use up the account's Lambda concurrency.
- Set the table and the user pool to `RemovalPolicy.RETAIN`, and turn on point-in-time recovery.
- Keep what the job function can reach small. `taskJob` can read and write only the `TASK#` and `USER#` items of the DynamoDB table (a `dynamodb:LeadingKeys` condition in `infra/stack.ts`), so grants, refresh tokens and registered clients are out of its reach. Add permissions for your own work one resource at a time, and drop `USER#` once the sample notes are gone.
- Check the throttles against your traffic. The API's stage throttle is 50 requests a second for all callers together, and every poll counts. At one poll every 10 seconds, about 500 tasks being watched at once use all of it, and sign-in slows down with them. Durable functions also have a default quota on running executions per Region, and every task that waits for an answer is one running execution. Check both in Service Quotas. Every poll of a task that is still open and older than 15 seconds also calls `GetDurableExecution` (see "Long-running tools with MCP Tasks" above), about 8,600 calls a day for one task that waits a day for approval at a 10-second poll. Lambda doesn't bill those calls, but they count against the account's `GetDurableExecution` quota (600 requests a second in eu-west-1 at the time of writing).
- Decide what a task nobody answers should cost you. A task that asks for approval keeps its execution open until the approval wait ends (24 hours in `src/tasks/limits.ts`). Shorten it if your users won't answer that late.
- Keep old job versions: an execution stays on the version that started it, and `currentVersionOptions` in `infra/stack.ts` retains them for that reason. Old versions don't cost anything, but they pile up.
- Run `npm run test:live:tasks` and `npm run test:conformance` after every deploy and after every upgrade of the MCP SDK, because the Tasks API in it is experimental.
- Give users a page to see and revoke their grants (`store.revokeGrant`). Revoking ends every token from that grant at once, because `/mcp` checks the grant on each request.

## License

MIT
