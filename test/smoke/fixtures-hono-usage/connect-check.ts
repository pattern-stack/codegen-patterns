/**
 * Connecting an outside account (AUTH-2), as a person does it: the generated Hono app with identity (workspace in the path),
 * auth, the connections starter made `tenant_scoped`, and a provider the smoke makes up (`connect-provider.ts`), driven by
 * a browser with a cookie jar (`connect-browser.ts`) over real ports and Postgres. Copied into the smoke project's `src/`;
 * the compile half type-checks it, `--postgres <url>` runs it.
 *
 * Each of these was broken once in a generated project, and the check named it:
 * - the person check (`starter`, oauth-connect.ts): somebody else signed in to the starter's browser gets a 302;
 * - the cookie check (the two tests of `browserKey`, oauth-connect.ts): a browser with nobody signed in gets a 302;
 * - `connectRoutes` mounted above `whoIsAsking` (http.ts): the callback crashes, "closeConnect: No requester context active";
 * - `step` taken off `connect` (shared/http/connect.ts): a workspace that isn't yours answers 401, not 403 `not-a-member`;
 * - the access token stored as it came (the starter's grant use case): the read of every table finds it;
 * - the tenant not kept with the state (oauth-connect.ts): the callback is a 500, since the row has no workspace.
 */
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from 'pg';
import { composeApp } from './compose';
import { Browser, type Visit } from './connect-browser';
import { madeUpProvider } from './connect-provider';
import { createApp } from './generated/http';
import { systemActor } from './shared/base-classes/tenant-context';

const assert: (ok: unknown, what: string) => asserts ok = (ok, what) => {
  if (!ok) throw new Error(`connect-check: ${what}`);
};
const same = (actual: unknown, expected: unknown, what: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: got ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
/** A visit, as a failure prints it. */
const seen = (visit: Visit): string => `${visit.status} ${visit.location ?? visit.text}`;
const refused = (visit: Visit, status: number, code: string, what: string): void => {
  assert(visit.status === status && visit.body['code'] === code, `${what} is ${status} '${code}': ${seen(visit)}`);
};

/** The name people reach the app by, where the check plays a proxy that ends TLS. */
const PUBLIC = 'app.acme.test';

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

/** A row of any table, as the database writes it as text. */
type Dump = Record<string, string[]>;

/**
 * Every row of every table. The check's own reads are not the app's work, so each table is named as Postgres quotes it
 * only where it must (`%I`): the actor tripwire knows a statement on an entity by its quoted name.
 */
async function dump(url: string): Promise<Dump> {
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    const tables = await db.query<{ name: string }>(
      `select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname not in ('pg_catalog', 'information_schema') order by 1`,
    );
    const all: Dump = {};
    for (const { name } of tables.rows) {
      all[name] = (await db.query<{ row: string }>(`select row_to_json(t)::text as row from ${name} t order by 1`)).rows.map((r) => r.row);
    }
    return all;
  } finally {
    await db.end();
  }
}

interface Connection {
  id: string;
  user_id: string;
  workspace_id: string;
  provider: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string;
  status: string;
  external_account_id: string;
}

export async function connectCheck(url: string): Promise<void> {
  const provider = await madeUpProvider();
  Object.assign(process.env, {
    ACME_MAIL_BASE_URL: provider.url,
    ACME_MAIL_CLIENT_ID: provider.clientId,
    ACME_MAIL_CLIENT_SECRET: provider.clientSecret,
    // Composing needs Google's too. Nothing here connects Google.
    GOOGLE_CLIENT_ID: 'made-up-client',
    GOOGLE_CLIENT_SECRET: 'made-up-secret',
  });
  const stops: Array<() => Promise<void>> = [() => provider.stop()];

  /** The app, composed with these settings and served; a setting given as `undefined` is unset. */
  const running = async (settings: Record<string, string | undefined>, port = 0) => {
    for (const [name, value] of Object.entries(settings)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const app = composeApp({ databaseUrl: url });
    await app.start();
    const http = createApp(app, { listenOn: '127.0.0.1' });
    const server = await new Promise<ServerType>((resolve) => {
      const s: ServerType = serve({ fetch: http.fetch, port, hostname: '127.0.0.1' }, () => resolve(s));
    });
    stops.push(async () => {
      await new Promise((resolve) => server.close(resolve));
      await app.stop();
    });
    return { app, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };

  try {
    const port = await freePort();
    const appAt = `http://localhost:${port}`;
    const callbackAt = `${appAt}/auth/acme-mail/callback`;
    provider.redirectUris.add(callbackAt);
    // With HTTP_ORIGINS unset: the provider's redirect is a GET that names no page.
    const { app } = await running({ AUTH_REDIRECT_URI_BASE: appAt, HTTP_ORIGINS: undefined, HTTP_HOSTS: undefined }, port);

    // People and their workspaces: Ada is in North, which is hers, and in South, which is Ben's. Ben is not in North.
    const users = app.module('identity').user.useCases;
    const asTheApp = <T>(fn: () => Promise<T>) => app.system('access').runAs(systemActor(null), fn);
    const person = async (name: string) => (await asTheApp(() => users.create.execute({ email: `${name}@connect.test`, displayName: name }))).id;
    const [ada, ben] = [await person('ada'), await person('ben')];
    const post = async (path: string, who: string, body: unknown): Promise<Record<string, unknown>> => {
      const res = await fetch(`${appAt}${path}`, {
        method: 'POST',
        headers: { cookie: `smoke_session=${who}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      assert(res.status === 201, `POST ${path}: ${res.status} ${text}`);
      return JSON.parse(text) as Record<string, unknown>;
    };
    const workspace = async (who: string, slug: string) => ((await post('/workspaces', who, { name: slug, slug }))['workspace'] as { id: string }).id;
    const north = await workspace(ada, 'north');
    const south = await workspace(ben, 'south');
    await post(`/w/${south}/memberships`, ben, { userId: ada, role: 'member' });

    const tokensIn = (all: Dump): string[] =>
      [...provider.tokens.access, ...provider.tokens.refresh].filter((token) => JSON.stringify(all).includes(token));
    const connections = async (): Promise<Connection[]> => ((await dump(url))['public.connections'] ?? []).map((row) => JSON.parse(row) as Connection);

    /** Opens `connect` and reads the provider's consent page: where each of its two links goes. */
    const toConsent = async (browser: Browser, origin: string, inWorkspace: string) => {
      const connect = await browser.go(`${origin}/w/${inWorkspace}/auth/acme-mail/connect?redirect=/settings`);
      assert(connect.status === 302 && connect.location!.startsWith(`${provider.url}/authorize?`), `connect sends the browser to the provider: ${seen(connect)}`);
      const consent = await browser.go(connect.location!, connect.url);
      assert(consent.status === 200, `the provider shows its consent page: ${seen(consent)} (${provider.refused.join('; ')})`);
      const link = (id: string): string => new RegExp(`id="${id}" href="([^"]+)"`).exec(consent.text)![1]!.replaceAll('&amp;', '&');
      return { consentAt: consent.url, allow: link('allow'), deny: link('deny') };
    };
    /** Approves at the provider and follows it back. */
    const approve = async (browser: Browser, consent: { consentAt: string; allow: string }): Promise<Visit> => browser.go(consent.allow, consent.consentAt);
    /** A callback that is refused: its status, no code traded and no row written or changed. */
    const savesNothing = async (what: string, call: () => Promise<Visit>, status: number, code?: string): Promise<Visit> => {
      const before = { connections: await connections(), codes: provider.counts.codes };
      const visit = await call();
      assert(visit.status === status && (code === undefined || visit.body['code'] === code), `${what} is ${status}${code ? ` '${code}'` : ''}: ${seen(visit)}`);
      same(await connections(), before.connections, `${what} saves nothing`);
      same(provider.counts.codes, before.codes, `${what} trades no code`);
      return visit;
    };

    // Ada connects her account, in North: out to the provider, back, and on to the page she asked for.
    const adasBrowser = new Browser().signedIn(appAt, ada);
    const consent = await toConsent(adasBrowser, appAt, north);
    assert(consent.allow.startsWith(`${callbackAt}?`) && !consent.allow.includes(north), `the callback's address names no workspace: ${consent.allow}`);
    assert(adasBrowser.cookieNames('localhost').some((name) => name.startsWith('oauth-connect-')), `connect gives its browser a cookie: ${adasBrowser.cookieNames('localhost')}`);
    const back = await approve(adasBrowser, consent);
    assert(back.status === 302 && back.sentTo === '/settings', `the callback lands on /settings: ${seen(back)} (${provider.refused.join('; ')})`);
    same(adasBrowser.cookieNames('localhost'), ['smoke_session'], "the callback takes the connect's cookie back");
    const [saved, ...others] = await connections();
    assert(saved && others.length === 0, `one connection is saved: ${JSON.stringify([saved, ...others])}`);
    same(
      [saved.user_id, saved.workspace_id, saved.provider, saved.status, saved.external_account_id],
      [ada, north, 'acme-mail', 'active', 'made-up-account'],
      "the row is Ada's, in the workspace the connect started in",
    );
    same(provider.counts, { codes: 1, refreshes: 0 }, 'the provider traded one code');
    const afterConnect = await dump(url);
    assert(JSON.stringify(afterConnect).includes(saved.id), 'the read of every table reaches the connection');
    same(tokensIn(afterConnect), [], 'no token is in any column of any table');

    // A token for the account, asked as an app's job asks: the first one has expired, so the provider is asked, and what it gives is kept.
    const mail = app.system('acmeMailProvider').auth;
    const token = () => app.system('access').runAs(systemActor(north), () => mail.resolve(saved.id));
    const first = await token();
    same(provider.counts.refreshes, 1, 'an expired token is refreshed at the provider');
    same(first.accessToken, provider.tokens.access.at(-1), "and it is the provider's new one");
    const [refreshed] = await connections();
    assert(
      refreshed!.access_token_encrypted !== saved.access_token_encrypted && refreshed!.refresh_token_encrypted !== saved.refresh_token_encrypted,
      'the stored row has the new tokens',
    );
    same((await token()).accessToken, first.accessToken, 'a token that is still good is the kept one');
    same(provider.counts.refreshes, 1, 'and the provider is not asked again');
    same(tokensIn(await dump(url)), [], 'nor is a refreshed token in any column');

    // Refused before anything is stored.
    const untouched = async (what: string, browser: Browser, path: string, status: number, code: string): Promise<void> => {
      const before = await dump(url);
      refused(await browser.go(`${appAt}${path}`), status, code, what);
      same(await dump(url), before, `${what} stores nothing`);
    };
    for (const path of ['/auth/acme-mail/connect', `/w/${north}/auth/acme-mail/connect`]) {
      await untouched(`GET ${path} with nobody signed in`, new Browser(), path, 401, 'unauthenticated');
    }
    await untouched("a connect in a workspace that isn't yours", new Browser().signedIn(appAt, ben), `/w/${north}/auth/acme-mail/connect`, 403, 'not-a-member');

    // Somebody is sent Ada's way back, without her browser's cookie: signed in as themselves, or not signed in at all.
    for (const [who, browser] of [['Ben', new Browser().signedIn(appAt, ben)], ['nobody', new Browser()]] as const) {
      const sent = await toConsent(adasBrowser, appAt, north);
      await savesNothing(`a callback in another browser, signed in as ${who}`, () => browser.go(sent.allow, sent.consentAt), 403, 'oauth_connect_refused');
    }
    // Ada's browser changes hands before the provider sends it back.
    const handedOver = await toConsent(adasBrowser, appAt, north);
    const bensTurn = adasBrowser.copy().signedIn(appAt, ben);
    await savesNothing('a callback in her browser with somebody else signed in', () => approve(bensTurn, handedOver), 403, 'oauth_connect_refused');
    // The same way back twice, with the cookie still there the second time.
    const twice = await toConsent(adasBrowser, appAt, north);
    const again = adasBrowser.copy();
    const once = await approve(adasBrowser, twice);
    assert(once.status === 302 && once.sentTo === '/settings', `a second connect of the same account: ${seen(once)}`);
    same((await connections()).map((c) => [c.id, c.status]), [[saved.id, 'active']], 'connecting again keeps the one row');
    await savesNothing('the same callback a second time', () => approve(again, twice), 403, 'oauth_connect_refused');
    // "No, thanks" at the provider. (Her jar still has the cookies of the connects others took over.)
    const held = adasBrowser.cookieNames('localhost');
    const declined = await toConsent(adasBrowser, appAt, north);
    const no = await savesNothing('a callback that says no', () => adasBrowser.go(declined.deny, declined.consentAt), 400);
    same(no.body['message'], "Missing 'code' query param", 'what it says');
    same(adasBrowser.cookieNames('localhost'), held, "and that connect's cookie is gone");

    // The provider that says `auth.connect: false` has no page and no way back.
    const unconnectable = await adasBrowser.go(`${appAt}/w/${north}/auth/acme-robot/connect`);
    assert(unconnectable.status === 404 && unconnectable.body['message'] === `Cannot GET /w/${north}/auth/acme-robot/connect`, `connect for a provider nobody connects: ${seen(unconnectable)}`);
    const robot = await adasBrowser.go(`${appAt}/auth/acme-robot/callback?code=x&state=y`, `${provider.url}/`);
    assert(robot.status === 404 && robot.body['message'] === 'Cannot GET /auth/acme-robot/callback?code=x&state=y', `nor a callback: ${seen(robot)}`);

    // Another workspace of hers: the account is saved where the connect started, and North's is as it was.
    const [inNorth] = await connections();
    const there = await toConsent(adasBrowser, appAt, south);
    const fromThere = await approve(adasBrowser, there);
    assert(fromThere.status === 302, `a connect in South: ${seen(fromThere)}`);
    const rows = await connections();
    same(rows.map((c) => [c.user_id, c.workspace_id]).sort(), [[ada, north], [ada, south]].sort(), 'a connection in each workspace, both hers');
    same(rows.find((c) => c.workspace_id === north), inNorth, "North's is untouched");

    // Behind a proxy, under a public name. The app answers that name only when HTTP_HOSTS has it.
    const publicAt = `https://${PUBLIC}`;
    provider.redirectUris.add(`${publicAt}/auth/acme-mail/callback`);
    const misnamed = await running({ AUTH_REDIRECT_URI_BASE: publicAt, HTTP_HOSTS: 'other.acme.test' });
    const named = await running({ AUTH_REDIRECT_URI_BASE: publicAt, HTTP_HOSTS: PUBLIC });
    let serving = named.origin;
    const proxied = new Browser((at) => (at.hostname === PUBLIC ? serving : at.origin)).signedIn(publicAt, ada);
    const abroad = await toConsent(proxied, publicAt, north);
    assert(proxied.cookieNames(PUBLIC).some((name) => name.startsWith('__Host-oauth-connect-')), `over https the cookie is a __Host- one: ${proxied.cookieNames(PUBLIC)}`);
    serving = misnamed.origin;
    const unnamed = await savesNothing('a callback under a name HTTP_HOSTS does not have', () => approve(proxied, abroad), 403, 'foreign_host');
    assert(String(unnamed.body['message']).includes(`'${PUBLIC}'`) && String(unnamed.body['message']).includes('HTTP_HOSTS'), `the refusal names it: ${seen(unnamed)}`);
    refused(await proxied.go(`${publicAt}/w/${north}/auth/acme-mail/connect`), 403, 'foreign_host', 'nor does a connect start there');
    serving = named.origin;
    const passed = await approve(proxied, abroad);
    assert(passed.status === 302 && passed.sentTo === '/settings', `with the name in HTTP_HOSTS it passes: ${seen(passed)}`);

    same(tokensIn(await dump(url)), [], 'and no token the provider gave is anywhere');
    same(provider.refused, [], 'the provider turned nothing down');
  } finally {
    for (const stop of stops.reverse()) await stop();
  }
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/connect-check.ts <postgres url>');
  await connectCheck(url);
  console.log('connect-check: OK');
}
