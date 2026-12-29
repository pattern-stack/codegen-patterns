/**
 * A made-up OAuth provider for the connect check (AUTH-2): a server of its own on its own port, with a consent page and a
 * token endpoint. Every key and token it knows is made up here.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MadeUpProvider {
  /** Its own address. The browser and the app both reach it there. */
  url: string;
  clientId: string;
  clientSecret: string;
  /** The redirect addresses the app is registered with, as at a real provider. */
  redirectUris: Set<string>;
  /** How many codes and refresh tokens were traded for tokens. */
  counts: { codes: number; refreshes: number };
  /** Every token it has given out. */
  tokens: { access: string[]; refresh: string[] };
  /** What it turned down, for a failing check to print. */
  refused: string[];
  stop(): Promise<void>;
}

const html = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

export async function madeUpProvider(): Promise<MadeUpProvider> {
  /** A code works once. */
  const codes = new Map<string, { redirectUri: string; challenge: string | null }>();
  const provider: MadeUpProvider = {
    url: '',
    clientId: 'made-up-client',
    clientSecret: `made-up-secret-${randomUUID()}`,
    redirectUris: new Set(),
    counts: { codes: 0, refreshes: 0 },
    tokens: { access: [], refresh: [] },
    refused: [],
    stop: () => new Promise((done) => server.close(() => done())),
  };

  const refuse = (res: ServerResponse, error: string, why: string): void => {
    provider.refused.push(why);
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error, error_description: why }));
  };

  /** `GET /authorize`: the consent page, with a link that says yes and one that says no. */
  const authorize = (query: URLSearchParams, res: ServerResponse): void => {
    const redirectUri = query.get('redirect_uri') ?? '';
    const state = query.get('state') ?? '';
    const challenge = query.get('code_challenge');
    if (query.get('client_id') !== provider.clientId) return refuse(res, 'invalid_client', 'unknown client_id');
    if (!provider.redirectUris.has(redirectUri)) return refuse(res, 'invalid_request', `redirect_uri '${redirectUri}' is not registered`);
    if (query.get('response_type') !== 'code') return refuse(res, 'unsupported_response_type', 'response_type is not code');
    if (!state) return refuse(res, 'invalid_request', 'no state');
    if (challenge !== null && query.get('code_challenge_method') !== 'S256') return refuse(res, 'invalid_request', 'the challenge method is not S256');
    const code = `made-up-code-${randomUUID()}`;
    codes.set(code, { redirectUri, challenge });
    const back = (params: Record<string, string>): string => {
      const url = new URL(redirectUri);
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
      return html(url.href);
    };
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(`<!doctype html><p>Acme Mail asks: may this app read your mail?</p><a id="allow" href="${back({ code, state })}">Allow</a> <a id="deny" href="${back({ error: 'access_denied', state })}">No, thanks</a>`);
  };

  const give = (res: ServerResponse, expiresIn: number): void => {
    const access = `made-up-access-${randomUUID()}`;
    const refresh = `made-up-refresh-${randomUUID()}`;
    provider.tokens.access.push(access);
    provider.tokens.refresh.push(refresh);
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: expiresIn, account_id: 'made-up-account' }));
  };

  /** `POST /token`: a code for tokens that expire at once, or the newest refresh token for tokens that are good for an hour. */
  const token = (form: URLSearchParams, res: ServerResponse): void => {
    if (form.get('client_id') !== provider.clientId || form.get('client_secret') !== provider.clientSecret) return refuse(res, 'invalid_client', 'wrong client or secret');
    if (form.get('grant_type') === 'authorization_code') {
      const issued = codes.get(form.get('code') ?? '');
      if (!issued) return refuse(res, 'invalid_grant', 'unknown or used code');
      codes.delete(form.get('code')!);
      if (form.get('redirect_uri') !== issued.redirectUri) return refuse(res, 'invalid_grant', 'another redirect_uri than the code was given for');
      const verifier = form.get('code_verifier');
      if (issued.challenge !== null && createHash('sha256').update(verifier ?? '').digest('base64url') !== issued.challenge) {
        return refuse(res, 'invalid_grant', 'the verifier does not match the challenge');
      }
      provider.counts.codes += 1;
      return give(res, 0);
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (!provider.tokens.refresh.includes(form.get('refresh_token') ?? '')) return refuse(res, 'invalid_grant', 'unknown refresh token');
      provider.counts.refreshes += 1;
      return give(res, 3600);
    }
    return refuse(res, 'unsupported_grant_type', 'unknown grant_type');
  };

  const answer = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://provider.invalid');
    if (req.method === 'GET' && url.pathname === '/authorize') return authorize(url.searchParams, res);
    if (req.method === 'POST' && url.pathname === '/token') {
      let body = '';
      req.on('data', (chunk) => (body += String(chunk)));
      req.on('end', () => token(new URLSearchParams(body), res));
      return;
    }
    res.writeHead(404).end();
  };

  const server = createServer(answer);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  provider.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return provider;
}
