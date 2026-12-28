/**
 * Which connect routes the generated app has (AUTH-2), with no database: nobody is signed in, and nothing here asks for a row.
 * Copied into the smoke project's `src/` and run.
 */
import { composeApp } from './compose';
import { createApp } from './generated/http';

const same = (actual: unknown, expected: unknown, what: string): void => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`routes-check: ${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
};

// Made-up keys for both apps: composing needs them, and nothing here sends them anywhere.
Object.assign(process.env, {
  ACME_MAIL_CLIENT_ID: 'made-up-client',
  ACME_MAIL_CLIENT_SECRET: 'made-up-secret',
  GOOGLE_CLIENT_ID: 'made-up-client',
  GOOGLE_CLIENT_SECRET: 'made-up-secret',
});
const app = composeApp({ databaseUrl: 'postgresql://stub:stub@127.0.0.1:1/stub' });
const http = createApp(app, { listenOn: '127.0.0.1' });
same(
  [...new Set(http.routes.map((r) => r.path).filter((p) => p.includes('/auth/')))].sort(),
  [
    '/auth/acme-mail/callback',
    '/auth/acme-mail/connect',
    '/auth/google/callback',
    '/auth/google/connect',
    '/w/:workspaceId/auth/acme-mail/connect',
    '/w/:workspaceId/auth/google/connect',
  ],
  'the connect routes',
);

const ask = async (path: string) => {
  const res = await http.request(path, { headers: { host: 'localhost' } });
  const { message, code } = (await res.json()) as { message?: string; code?: string };
  return [res.status, code, message];
};
// The provider a person connects has a callback, which gets as far as asking for the state. The other's address is the app's own to use.
same(await ask('/auth/acme-mail/callback'), [400, undefined, "Missing 'state' query param"], 'the callback of acme-mail');
same(await ask('/auth/acme-robot/callback?state=x'), [404, undefined, 'Cannot GET /auth/acme-robot/callback?state=x'], 'the callback of acme-robot');
same((await ask('/auth/acme-mail/connect')).slice(0, 2), [401, 'unauthenticated'], 'connect with nobody signed in');
console.log('routes-check: OK');
process.exit(0);
