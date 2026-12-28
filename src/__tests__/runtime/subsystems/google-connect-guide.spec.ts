/**
 * The guide's "Connect Google" files: the guide shows them whole, byte for byte, and the strategy does what the guide says.
 * Google is never called: `fetch` is handed in.
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { GOOGLE_SCOPES, GoogleStrategy } from '../../../../test/smoke/fixtures-hono-usage/google/google.strategy';
import { ConnectionBrokenError } from '../../../../runtime/subsystems/auth/core';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** Where each file goes in an app, and where it is here. */
const FILES: ReadonlyArray<[inTheApp: string, file: string, language: string]> = [
  ['definitions/providers/google.yaml', 'google.yaml', 'yaml'],
  ['src/integrations/providers/google/strategy.ts', 'google.strategy.ts', 'ts'],
  ['src/integrations/providers/google/google.provider.factory.ts', 'google.provider.factory.ts', 'ts'],
  ['entities/email.yaml', 'email.yaml', 'yaml'],
  ['entities/meeting.yaml', 'meeting.yaml', 'yaml'],
  ['src/google-token.ts', 'google-token.ts', 'ts'],
  ['src/google-job.ts', 'google-job.ts', 'ts'],
];

describe('the guide', () => {
  const guide = read('docs/consumer/auth.md');

  test.each(FILES)('shows %s as the file that is compiled', (inTheApp, file, language) => {
    expect(guide).toContain(`\`${inTheApp}\`:\n\n\`\`\`${language}\n${read(`test/smoke/fixtures-hono-usage/google/${file}`)}\`\`\`\n`);
  });

  test('shows every one of the files', () => {
    expect(fs.readdirSync(path.join(ROOT, 'test/smoke/fixtures-hono-usage/google')).sort()).toEqual(FILES.map(([, file]) => file).sort());
  });

  test("the YAML's scopes are the ones Google is asked for", () => {
    expect(parse(read('test/smoke/fixtures-hono-usage/google/google.yaml')).auth.scopes).toEqual(GOOGLE_SCOPES);
  });
});

const NOW = Date.UTC(2030, 0, 1);
const idToken = (claims: object): string => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
const granted = {
  access_token: 'made-up-access',
  refresh_token: 'made-up-refresh',
  expires_in: 3600,
  scope: 'openid https://www.googleapis.com/auth/calendar.readonly',
  id_token: idToken({ sub: 'made-up-subject' }),
};

/** A strategy over a `fetch` that answers once, with what it was asked and what it stored. */
function strategy(answer: { status?: number; body: object }, stored: { refreshToken: string | null } = { refreshToken: 'old-refresh' }) {
  const asked: Array<{ url: string; body: Record<string, string> }> = [];
  const persisted: unknown[] = [];
  const google = new GoogleStrategy({
    clientId: 'made-up-client',
    clientSecret: 'made-up-secret',
    now: () => NOW,
    connectionReader: {
      findByIdDecrypted: async (id) => ({ id, provider: 'google', accessToken: 'old-access', expiresAt: new Date(NOW), ...stored }),
    },
    tokenWriter: { persistRefresh: async (update) => void persisted.push(update) },
    fetch: async (url, init) => {
      asked.push({ url: String(url), body: Object.fromEntries(new URLSearchParams(String(init?.body))) });
      return Response.json(answer.body, { status: answer.status ?? 200 });
    },
  });
  return { google, asked, persisted };
}

const redirectUri = 'http://localhost:3000/auth/google/callback';

describe('the Google strategy', () => {
  test('asks for offline access, for consent every time, and lets the person pick the account', () => {
    const url = new URL(strategy({ body: {} }).google.buildAuthorizeUrl({ state: 'a-state', redirectUri }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'made-up-client',
      redirect_uri: redirectUri,
      state: 'a-state',
      scope: 'openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly',
      access_type: 'offline',
      prompt: 'consent select_account',
    });
  });

  test('exchanges the code, names the account by `sub`, and keeps the scopes that were granted', async () => {
    const { google, asked } = strategy({ body: granted });
    expect(await google.exchangeCodeForTokens({ code: 'a-code', redirectUri })).toEqual({
      accessToken: 'made-up-access',
      refreshToken: 'made-up-refresh',
      expiresAt: new Date(NOW + 3_600_000),
      externalAccountId: 'made-up-subject',
      scope: ['openid', 'https://www.googleapis.com/auth/calendar.readonly'],
    });
    expect(asked).toEqual([
      {
        url: 'https://oauth2.googleapis.com/token',
        body: {
          grant_type: 'authorization_code',
          code: 'a-code',
          redirect_uri: redirectUri,
          client_id: 'made-up-client',
          client_secret: 'made-up-secret',
        },
      },
    ]);
  });

  test('refuses a code Google refuses, and an answer that names no account', async () => {
    const refused = strategy({ status: 400, body: { error: 'invalid_grant' } }).google;
    await expect(refused.exchangeCodeForTokens({ code: 'a-code', redirectUri })).rejects.toThrow('Google refused the code: 400');
    const nameless = strategy({ body: { ...granted, id_token: undefined } }).google;
    await expect(nameless.exchangeCodeForTokens({ code: 'a-code', redirectUri })).rejects.toThrow('no id token');
  });

  test.each([
    ['with a new refresh token', 'new-refresh'],
    ['without one, which keeps the old', undefined],
  ])('refreshes %s', async (_name, refreshToken) => {
    const { google, asked, persisted } = strategy({ body: { access_token: 'new-access', expires_in: 3600, refresh_token: refreshToken } });
    expect(await google.resolve('c1')).toEqual({ accessToken: 'new-access' });
    expect(asked[0]!.body).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'old-refresh',
      client_id: 'made-up-client',
      client_secret: 'made-up-secret',
    });
    expect(persisted).toEqual([{ connectionId: 'c1', accessToken: 'new-access', refreshToken, expiresAt: new Date(NOW + 3_600_000) }]);
  });

  test('calls `invalid_grant` a broken connection', async () => {
    const { google, persisted } = strategy({ status: 400, body: { error: 'invalid_grant' } });
    await expect(google.resolve('c1')).rejects.toThrow(ConnectionBrokenError);
    expect(persisted).toEqual([]);
  });
});
