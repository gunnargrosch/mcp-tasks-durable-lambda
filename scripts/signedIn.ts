import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AdminCreateUserCommand, AdminDeleteUserCommand, AdminSetUserPasswordCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import {
  Client, StreamableHTTPClientTransport, UnauthorizedError,
  type OAuthClientInformationMixed, type OAuthClientMetadata, type OAuthClientProvider, type OAuthDiscoveryState, type OAuthTokens,
} from '@modelcontextprotocol/client';
import { chromium } from 'playwright';
import { stackOutputs, type StackOutputs } from './outputs.js';

/**
 * Shared by the live scripts that need a signed-in client: creates a throwaway Cognito user, signs in through the managed login and
 * the consent page in a real browser (Playwright; run `npx playwright install chromium` once), hands over the tokens, and deletes
 * the user afterwards, whatever happens.
 */

/** Claude Code's real Client ID Metadata Document, so the server sees a client it knows. */
const CLIENT_ID_METADATA_URL = 'https://claude.ai/oauth/claude-code-client-metadata';

export class Provider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = '';
  authorizationUrl?: URL;
  discovery?: OAuthDiscoveryState;
  clientMetadataUrl = CLIENT_ID_METADATA_URL;
  constructor(readonly redirectUrl: string) {}
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'mcp-tasks live script', redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }
  clientInformation() { return this.info; }
  saveClientInformation(info: OAuthClientInformationMixed) { this.info = info; }
  tokens() { return this.saved; }
  saveTokens(tokens: OAuthTokens) { this.saved = tokens; }
  redirectToAuthorization(url: URL) { this.authorizationUrl = url; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
  saveDiscoveryState(state: OAuthDiscoveryState) { this.discovery = state; }
  discoveryState() { return this.discovery; }
}

export interface SignedIn {
  outputs: StackOutputs;
  mcpUrl: URL;
  provider: Provider;
  /** A transport that sends the signed-in user's token. Pass `fetch` to see or change the requests. */
  transport: (fetch?: typeof globalThis.fetch) => StreamableHTTPClientTransport;
}

export async function withSignedInUser<T>(run: (signedIn: SignedIn) => Promise<T>): Promise<T> {
  const outputs = await stackOutputs();
  const mcpUrl = new URL(outputs.McpUrl);
  const cognito = new CognitoIdentityProviderClient({});
  const email = `live-script-${randomBytes(4).toString('hex')}@example.com`;
  const password = `${randomBytes(12).toString('base64url')}aA1!`;
  await cognito.send(new AdminCreateUserCommand({
    UserPoolId: outputs.UserPoolId, Username: email, MessageAction: 'SUPPRESS',
    UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
  }));
  try {
    await cognito.send(new AdminSetUserPasswordCommand({ UserPoolId: outputs.UserPoolId, Username: email, Password: password, Permanent: true }));

    // Listens on 127.0.0.1 for the redirect, as a desktop MCP client does.
    let resolve!: (params: URLSearchParams) => void;
    const received = new Promise<URLSearchParams>((r) => { resolve = r; });
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/plain' }).end('Signed in. You can close this tab.');
      resolve(url.searchParams);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const provider = new Provider(`http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`);
    const transport = (fetch?: typeof globalThis.fetch) => new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider, ...(fetch && { fetch }) });

    // The first connect has no token: the server answers 401, the SDK finds the sign-in and hands the URL to the provider.
    await new Client({ name: 'live-script', version: '1.0.0' }).connect(transport()).then(
      () => { throw new Error('expected the server to ask for sign-in'); },
      (error) => { if (!(error instanceof UnauthorizedError)) throw error; },
    );
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(provider.authorizationUrl!.href);
      await page.waitForURL(/amazoncognito\.com/);
      await page.fill('input[name="username"]', email);
      await page.fill('input[name="password"]', password);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.waitForURL(/\/callback\?/);
      await page.getByRole('button', { name: 'Allow' }).click();
      const params = await received;
      await transport().finishAuth(params);
    } finally {
      await browser.close();
      server.close();
    }
    return await run({ outputs, mcpUrl, provider, transport });
  } finally {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: outputs.UserPoolId, Username: email }));
  }
}
