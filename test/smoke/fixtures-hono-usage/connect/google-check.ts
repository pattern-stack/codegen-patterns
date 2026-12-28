/**
 * The guide's Google files, run: the composed app over Postgres, with a `fetch` that plays Google's token endpoint (Google is
 * never called). A person connects, `googleToken` (the page's own file) gives them a token and nobody else one, the page's job
 * (`google-job.ts`) goes through the households, past an account that fails and one whose person left, two people of one household save the same meeting and each keeps a
 * row of their own, an expiring token is refreshed and stored, `invalid_grant` marks the connection, and the generated sink
 * writes a synced email as that person's own. It also runs the two mistakes the page names: the job as no household, and a
 * meeting saved under Google's id alone. Copied into the smoke project's `src/`; `--postgres` runs it.
 */
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from 'pg';
import { composeApp } from './compose';
import { Browser } from './connect-browser';
import { createApp } from './generated/http';
import { forEveryGoogleAccount, saveMeetings } from './google-job';
import { googleToken } from './google-token';
import { EmailSink } from './integrations/mail/sinks/email.sink';
import { systemActor } from './shared/base-classes/tenant-context';

const assert: (ok: unknown, what: string) => asserts ok = (ok, what) => {
  if (!ok) throw new Error(`google-check: ${what}`);
};
const same = (actual: unknown, expected: unknown, what: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

/** Google's token endpoint, in this process. A refresh token in `dead` is answered with `invalid_grant`. */
const google = { exchanges: 0, refreshes: 0, dead: new Set<string>() };
const passThrough = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith('https://')) return passThrough(input, init);
  assert(url === 'https://oauth2.googleapis.com/token', `nothing else is called outside: ${url}`);
  const form = new URLSearchParams(String(init?.body));
  if (form.get('grant_type') === 'authorization_code') {
    google.exchanges += 1;
    const sub = form.get('code')!;
    // Good for a minute: inside the five minutes in which a token is refreshed before use.
    return Response.json({
      access_token: `access-${sub}`,
      refresh_token: `refresh-${sub}`,
      expires_in: 60,
      scope: 'openid https://www.googleapis.com/auth/gmail.readonly',
      id_token: `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`,
    });
  }
  if (google.dead.has(form.get('refresh_token')!)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
  google.refreshes += 1;
  return Response.json({ access_token: `refreshed-${google.refreshes}`, expires_in: 60 });
}) as typeof fetch;

export async function googleCheck(url: string): Promise<void> {
  const port = await freePort();
  const appAt = `http://localhost:${port}`;
  Object.assign(process.env, {
    AUTH_REDIRECT_URI_BASE: appAt,
    GOOGLE_CLIENT_ID: 'made-up-client',
    GOOGLE_CLIENT_SECRET: 'made-up-secret',
    ACME_MAIL_CLIENT_ID: 'made-up-client',
    ACME_MAIL_CLIENT_SECRET: 'made-up-secret',
  });
  const app = composeApp({ databaseUrl: url });
  await app.start();
  const http = createApp(app, { listenOn: '127.0.0.1' });
  // A route of the app's own, as the page means it: it runs as whoever is signed in. `user` is here to ask for somebody else's.
  let workspace = '';
  http.get('/w/:workspaceId/my-google-token', async (c) => c.json({ token: await googleToken(app, c.req.query('user')!) }));
  const server = await new Promise<ServerType>((resolve) => {
    const s: ServerType = serve({ fetch: http.fetch, port, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    const users = app.module('identity').user.useCases;
    const access = app.system('access');
    const person = async (name: string) =>
      (await access.runAs(systemActor(null), () => users.create.execute({ email: `${name}@google.test`, displayName: name }))).id;
    const [ada, ben, cy] = [await person('ada'), await person('ben'), await person('cy')];
    const household = async (owner: string, name: string) => {
      const made = await passThrough(`${appAt}/workspaces`, {
        method: 'POST',
        headers: { cookie: `smoke_session=${owner}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name, slug: name }),
      });
      assert(made.status === 201, `a workspace: ${made.status}`);
      return ((await made.json()) as { workspace: { id: string } }).workspace.id;
    };
    // Ada and Ben share a household; Cy has another.
    workspace = await household(ada, 'east');
    const west = await household(cy, 'west');
    const joined = await passThrough(`${appAt}/w/${workspace}/memberships`, {
      method: 'POST',
      headers: { cookie: `smoke_session=${ada}`, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: ben, role: 'member' }),
    });
    assert(joined.status === 201, `Ben joins: ${joined.status}`);

    const row = async () =>
      (await db.query<{ status: string; access: string; external: string }>(
        'select status, access_token_encrypted as access, external_account_id as external from connections where user_id = $1',
        [ada],
      )).rows[0]!;

    const connect = async (sub: string, who = ada, at = workspace) => {
      const browser = new Browser().signedIn(appAt, who);
      const out = await browser.go(`${appAt}/w/${at}/auth/google/connect?redirect=/settings`);
      assert(out.status === 302 && out.location!.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'), `connect goes to Google: ${out.status} ${out.text}`);
      const state = new URL(out.location!).searchParams.get('state')!;
      const back = await browser.go(`${appAt}/auth/google/callback?code=${sub}&state=${state}`, 'https://accounts.google.com/');
      assert(back.status === 302 && back.sentTo === '/settings', `the callback: ${back.status} ${back.text}`);
    };
    const inRequest = async (who: string, user: string) => {
      const res = await passThrough(`${appAt}/w/${workspace}/my-google-token?user=${user}`, { headers: { cookie: `smoke_session=${who}` } });
      const text = await res.text();
      assert(res.status === 200, `the route: ${res.status} ${text}`);
      return (JSON.parse(text) as { token: { accessToken: string; scopes: string[] } | null }).token;
    };
    const inJob = () => access.runAs(systemActor(workspace), () => googleToken(app, ada));

    await connect('sub-1');
    same((await row()).external, 'sub-1', 'the account is the `sub`');

    same(await inRequest(ben, ada), null, "somebody else gets no token of Ada's");
    same(google.refreshes, 0, 'and Google is not asked for one');
    const before = await row();
    same(
      await inRequest(ada, ada),
      { accessToken: 'refreshed-1', scopes: ['openid', 'https://www.googleapis.com/auth/gmail.readonly'] },
      'Ada gets a refreshed token',
    );
    assert((await row()).access !== before.access, 'the refreshed token is stored');
    same((await inJob())?.accessToken, 'refreshed-2', 'a job gets one too');

    // The mistake: the job run as no household, against rows that belong to one. Nothing is thrown.
    same(await access.runAs(systemActor(null), () => googleToken(app, ada)), null, 'the job as no household');
    same((await row()).status, 'active', 'and the connection is left as it was');

    await connect('sub-2', ben);
    await connect('sub-3', cy, west);

    const events = async (externalId: string) =>
      (await db.query<{ user_id: string; workspace_id: string; title: string }>(
        `select user_id, workspace_id, title from meetings where external_id like '%' || $1 order by title`,
        [externalId],
      )).rows;

    // The mistake: one event, two people, saved under Google's id alone. The second writes over the first one's row.
    const meetings = app.module('work').repositories.meeting;
    for (const [userId, title] of [[ada, "Ada's copy"], [ben, "Ben's copy"]] as const) {
      await access.runAs(systemActor(workspace), () => meetings.integrationUpsertOne({ externalId: 'bare', title, userId }, 'google'));
    }
    same(await events('bare'), [{ user_id: ada, workspace_id: workspace, title: "Ben's copy" }], 'under the id alone');

    // The page's job: every account, household by household. Google gives Ada and Ben one id for their shared event.
    const seen: string[] = [];
    const sync = () =>
      forEveryGoogleAccount(app, async (account) => {
        assert(account.accessToken.startsWith('refreshed-'), `a token in the job: ${account.accessToken}`);
        seen.push(account.userId);
        await saveMeetings(app, account, [{ id: 'shared', title: `of ${account.userId}` }]);
      });
    await sync();
    same([...seen].sort(), [ada, ben, cy].sort(), 'the job reaches every account in every household');
    await sync();
    const byUser = (a: { user_id: string }, b: { user_id: string }) => a.user_id.localeCompare(b.user_id);
    same(
      (await events('shared')).sort(byUser),
      [
        { user_id: ada, workspace_id: workspace, title: `of ${ada}` },
        { user_id: ben, workspace_id: workspace, title: `of ${ben}` },
        { user_id: cy, workspace_id: west, title: `of ${cy}` },
      ].sort(byUser),
      'a row each, however often the job runs',
    );

    // Each reads their own rows through the app's own route, and not the other's. Ada's row saved under the id alone holds
    // what Ben's sync wrote: she reads it, he does not.
    for (const [who, own] of [[ada, ["Ben's copy", `of ${ada}`]], [ben, [`of ${ben}`]]] as [string, string[]][]) {
      const res = await passThrough(`${appAt}/w/${workspace}/meetings`, { headers: { cookie: `smoke_session=${who}` } });
      const text = await res.text();
      assert(res.status === 200, `the list route: ${res.status} ${text}`);
      same([...text.matchAll(/"title":"([^"]*)"/g)].map((m) => m[1]).sort(), own.sort(), 'what one person of the household reads');
    }

    // One account that fails doesn't stop the others, whoever comes first, and the job says so at the end.
    for (const unlucky of [ada, ben, cy]) {
      const reached: string[] = [];
      const failure = await forEveryGoogleAccount(app, async ({ userId }) => {
        if (userId === unlucky) throw new Error('made to fail');
        reached.push(userId);
      }).then(() => null, (error: unknown) => error);
      assert(failure instanceof AggregateError && failure.errors.length === 1, `the job says that one account failed: ${failure}`);
      same(reached.sort(), [ada, ben, cy].filter((id) => id !== unlucky).sort(), 'the other accounts are reached');
    }

    // Ben leaves the household and doesn't disconnect: his account is still there, and the job leaves it alone.
    const left = await passThrough(`${appAt}/w/${workspace}/memberships/${ben}`, { method: 'DELETE', headers: { cookie: `smoke_session=${ben}` } });
    assert(left.status === 204, `Ben leaves: ${left.status}`);
    same((await db.query('select status from connections where user_id = $1', [ben])).rows, [{ status: 'active' }], "Ben's connection stays");
    const afterwards: string[] = [];
    await forEveryGoogleAccount(app, async ({ userId }) => void afterwards.push(userId));
    same(afterwards.sort(), [ada, cy].sort(), 'the job no longer reads the account of somebody who left');

    // Then the app disconnects him, as the page says, and his tokens are gone.
    const bens = (await db.query<{ id: string }>('select id from connections where user_id = $1', [ben])).rows[0]!.id;
    await access.runAs(systemActor(workspace), () => app.system('connections').connections.disconnect(bens));
    same(
      (await db.query('select status, access_token_encrypted as access, refresh_token_encrypted as refresh from connections where id = $1', [bens])).rows,
      [{ status: 'revoked', access: null, refresh: null }],
      'the app disconnects somebody who left',
    );

    google.dead.add('refresh-sub-1');
    same(await inRequest(ada, ada), null, 'invalid_grant in a request');
    same((await row()).status, 'requires_reauth', 'marked from a request');
    await connect('sub-1');
    same((await row()).status, 'active', 'connecting again mends it');
    same(await inJob(), null, 'invalid_grant in a job');
    same((await row()).status, 'requires_reauth', 'marked from a job');

    // The generated sink, as a run for Ada calls it: the email is hers, and nobody else reads it.
    const sink = new EmailSink(app.module('work').repositories.email, 'google');
    const saved = await access.runAs(systemActor(workspace), () => sink.upsertByExternalId(ada, { externalId: 'm1', subject: 'hello' } as never, 'google'));
    const owner = await db.query<{ user_id: string }>('select user_id from emails where id = $1', [saved.id]);
    same(owner.rows[0]?.user_id, ada, 'the synced email belongs to the person whose account it came from');
  } finally {
    await db.end();
    await new Promise((resolve) => server.close(resolve));
    await app.stop();
  }
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/google-check.ts <postgres url>');
  await googleCheck(url);
  console.log('google-check: OK');
}
