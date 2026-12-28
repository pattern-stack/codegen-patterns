/**
 * An OAuth connect is finished by the browser that started it, and the person who did (AUTH-1), over HTTP on Express, on
 * Fastify and on Hono (AUTH-2): one list for the three, and what only Hono has after it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { assertUserInScope } from '../../../../../runtime/base-classes/scope-filters';
import type { RequesterContext } from '../../../../../runtime/base-classes/tenant-context';
import { MemoryOAuthStateStore } from '../../../../../runtime/subsystems/auth';
import { getLoggerFactory, setLoggerFactory, type LoggerFactory } from '../../../../../runtime/logger';
import type { RequesterPort } from '../../../../../runtime/requester';
import {
  SERVERS,
  headerOf,
  rawRequest,
  startHonoApp,
  type HonoAppOptions,
  type OAuthApp,
  type OAuthAppOptions,
  type ServerName,
} from './_oauth-app';

let app: OAuthApp;
let running: OAuthApp | undefined;
let logged: string[];
let boundBefore: LoggerFactory;

beforeEach(() => {
  logged = [];
  boundBefore = getLoggerFactory();
  const line = (message: unknown) => void logged.push(String(message));
  setLoggerFactory(() => ({ debug: line, log: line, warn: line, error: line }));
});
afterEach(async () => {
  setLoggerFactory(boundBefore);
  await running?.close();
  running = undefined;
});

const REFUSED = {
  statusCode: 403,
  error: 'Forbidden',
  code: 'oauth_connect_refused',
  message:
    'this connect was started in another browser or by somebody else, or it has expired or been used: start the connect again',
};
const NOT_A_PATH = {
  statusCode: 400,
  error: 'Bad Request',
  code: 'redirect_not_a_path',
  message: 'redirect must be a path on this site, such as /settings/connections',
};

const whereTo = (res: Response) => res.headers.get('location')!;
const connectCookies = (cookies: { name: string }[]) => cookies.filter((c) => c.name.includes('oauth-connect-'));

/** A refusal: the one answer, the provider never called, nothing saved, no reason and no secret given away. */
async function expectRefused(res: Response, secrets: string[] = []): Promise<void> {
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual(REFUSED);
  expect(app.crm.exchanged).toEqual([]);
  expect(app.mail.exchanged).toEqual([]);
  expect(app.saved).toEqual([]);
  expect(logged).toHaveLength(1);
  expect(logged[0]).toMatch(/^refused the callback of a '(crm|mail)' connect: /);
  for (const secret of secrets) expect(logged[0]).not.toContain(secret);
}

/** Each case of the list that a server can't run, and why: its title says so too. */
const skipped: string[] = [];
const cannot = (title: string, reason: string): void => {
  skipped.push(`${title}: ${reason}`);
  it.skip(`${title} (skipped: ${reason})`, () => {});
};

describe.each(Object.keys(SERVERS) as ServerName[])('an OAuth connect on %s', (server) => {
  const start = async (options?: OAuthAppOptions) => (app = running = await SERVERS[server](options));

  it("saves the person's own account, sends them where they asked to go, and removes its cookie", async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const connect = await ann.open('/auth/crm/connect?redirect=/settings/done');
    expect(connect.status).toBe(302);
    expect(connectCookies(ann.cookies)).toHaveLength(1);
    const callback = await ann.open(app.crm.approve(whereTo(connect), 'ann'));
    expect(callback.status).toBe(302);
    expect(whereTo(callback)).toBe('/settings/done');
    expect(app.saved.map((g) => [g.userId, g.accessToken])).toEqual([['ann', 'access token of ann']]);
    expect(connectCookies(ann.cookies)).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('works for a browser that is no longer signed in when it comes back', async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const connect = await ann.open('/auth/crm/connect');
    ann.signOut();
    const callback = await ann.open(app.crm.approve(whereTo(connect), 'ann'));
    expect(whereTo(callback)).toBe('/settings/connections?connected=crm');
    expect(app.saved.map((g) => g.userId)).toEqual(['ann']);
    // With the role she had when she started: the app's default one.
    expect(app.savedAs).toEqual([{ userId: 'ann', roles: ['member'] }]);
  });

  const others: Array<[string, Omit<RequesterContext, 'userId'>]> = [
    ['a user', {}],
    ['an admin of an organization the starter is in', { scope: 'org', orgUserIds: ['ann', 'bob'] }],
    ['a superuser', { scope: 'superuser' }],
    ['a key with a role and no person', { userId: undefined, roles: ['member'] } as never],
  ];
  for (const [who, reach] of others) {
    it(`refuses the same browser when somebody else is signed in by then: ${who}`, async () => {
      await start({ requesterOf: (userId) => (userId === 'bob' ? { userId, ...reach } : { userId }) });
      const shared = app.browser().signIn('ann');
      const connect = await shared.open('/auth/crm/connect');
      shared.signIn('bob');
      const back = app.crm.approve(whereTo(connect), 'bob');
      const callback = await shared.open(back);
      expect(app.saved.map((g) => `${g.accessToken}, saved as ${g.userId}'s`)).toEqual([]);
      expect(app.crm.exchanged).toEqual([]);
      const state = new URL(whereTo(connect)).searchParams.get('state')!;
      await expectRefused(callback, [state, 'crm-code-1', 'ann', 'bob']);
      expect(logged[0]).toContain('somebody else is signed in');
      expect(connectCookies(shared.cookies)).toEqual([]);
      // The state is used up, as at every refusal: the starter starts again.
      logged = [];
      await expectRefused(await shared.signIn('ann').open(back));
    });
  }

  // Ann starts in `ann-co`. A connection is a tenant's here, and other people's jobs in a tenant read it.
  const inAnnCo: RequesterContext = { userId: 'ann', tenantId: 'ann-co', roles: ['member'] };
  const backAs: Array<[string, RequesterContext | null, RequesterContext | undefined, RequesterContext]> = [
    ['nobody is signed in any more', null, undefined, inAnnCo],
    ['nobody is, and the request names another tenant', null, { tenantId: 'bob-co' }, inAnnCo],
    [
      'she switched to another workspace, where she may do more',
      { userId: 'ann', tenantId: 'bob-co', roles: ['owner'], scope: 'superuser' },
      undefined,
      inAnnCo,
    ],
    ['she is still there', inAnnCo, undefined, inAnnCo],
  ];
  for (const [when, requester, boundary, savedAs] of backAs) {
    it(`saves it in the tenant the connect was started in: ${when}`, async () => {
      let ann = inAnnCo;
      await start({ tenantScoped: true, boundary, requesterOf: (user) => (user ? ann : {}) });
      const browser = app.browser().signIn('ann');
      const connect = await browser.open('/auth/crm/connect');
      if (requester) ann = requester;
      else browser.signOut();
      const callback = await browser.open(app.crm.approve(whereTo(connect), 'ann'));
      expect([callback.status, app.savedAs]).toEqual([302, [savedAs]]);
    });
  }

  // A sign-in runs as the app itself: Ann's key is a row somebody else made, which she can't read.
  for (const onlyNamesUsers of [false, true]) {
    const title = `connects for whoever asked, when only the app may look them up${onlyNamesUsers ? ' (`getCurrentUserId` alone)' : ''}`;
    if (onlyNamesUsers && server === 'Hono') {
      cannot(title, "`getCurrentUserId` is `IUserContext`'s, and a requester port has no such method");
      continue;
    }
    it(title, async () => {
      const asked: string[] = [];
      const lookUp = (user: string) => (asked.push(user), assertUserInScope('the-admin-who-made-the-key', 'ApiKeyRepository'));
      await start({ lookUp, onlyNamesUsers });
      const ann = app.browser().signIn('ann');
      const connect = await ann.open('/auth/crm/connect');
      expect([connect.status, asked]).toEqual([302, ['ann']]);
      await ann.open(app.crm.approve(whereTo(connect), 'ann'));
      expect(app.saved.map((g) => g.userId)).toEqual(['ann']);
      expect(app.savedAs.map((r) => r.userId)).toEqual(['ann']);
    });
  }

  /** A store that counts the states made in it. */
  const counting = () => {
    const store = new MemoryOAuthStateStore();
    const made: string[] = [];
    const generate: typeof store.generate = async (record) => {
      const state = await store.generate(record);
      made.push(state);
      return state;
    };
    return { made, store: { ttlMs: store.ttlMs, generate, consume: (state: string) => store.consume(state) } };
  };
  /** `an-admin` acts as Ann; anybody else is themselves, and says so. */
  const actingAsAnn = (user: string): RequesterContext =>
    user ? { userId: user === 'an-admin' ? 'ann' : user, actedBy: user, tenantId: 'ann-co' } : {};

  it("starts none for an admin who acts as somebody: the account would be the admin's, saved as that person's", async () => {
    const { made, store } = counting();
    await start({ store, requesterOf: actingAsAnn });
    const admin = app.browser().signIn('an-admin');
    const connect = await admin.open('/auth/crm/connect?redirect=/settings');
    expect([connect.status, await connect.json()]).toEqual([
      403,
      {
        statusCode: 403,
        error: 'Forbidden',
        code: 'acting_as_another',
        message:
          'you are acting as somebody else, and this would save your own account as theirs: stop acting as them to connect yours, or have them connect it',
      },
    ]);
    expect([connect.headers.getSetCookie(), made, app.saved]).toEqual([[], [], []]);
  });

  it('refuses the callback to an admin who acts as the person who started it, in the same browser', async () => {
    await start({ requesterOf: actingAsAnn });
    const shared = app.browser().signIn('ann');
    const connect = await shared.open('/auth/crm/connect');
    shared.signIn('an-admin');
    await expectRefused(await shared.open(app.crm.approve(whereTo(connect), 'an-admin')), ['an-admin', 'ann']);
    expect(logged[0]).toContain('is acting as the person who started it');
  });

  it('connects for somebody who acts as nobody but themselves', async () => {
    await start({ requesterOf: actingAsAnn });
    const ann = app.browser().signIn('ann');
    const callback = await ann.open(app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann'));
    // What it is saved as is the state's; who is really there is the callback request's own word.
    expect([callback.status, app.savedAs]).toEqual([302, [{ userId: 'ann', tenantId: 'ann-co', roles: ['member'], actedBy: 'ann' }]]);
  });

  it('connects for the user the requester names, and asks `getCurrentUserId` for no other', async () => {
    await start({ requesterOf: (user) => (user ? { userId: 'ann', tenantId: 'ann-co' } : {}) });
    const ann = app.browser().signIn('a-session-of-anns');
    await ann.open(app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann'));
    expect(app.savedAs).toEqual([{ userId: 'ann', tenantId: 'ann-co', roles: ['member'] }]);
  });

  it('starts none for nobody (401) or for a key with no person (403), before a state is made', async () => {
    const store = new MemoryOAuthStateStore();
    let made = 0;
    await start({
      store: { ttlMs: store.ttlMs, generate: (r) => (made++, store.generate(r)), consume: (s) => store.consume(s) },
      requesterOf: (user) => (user ? { roles: ['member'] } : {}),
    });
    const code = async (browser: ReturnType<OAuthApp['browser']>) => ((await (await browser.open('/auth/crm/connect')).json()) as { code: string }).code;
    expect([await code(app.browser()), await code(app.browser().signIn('a-key')), made]).toEqual(['unauthenticated', 'person_required', 0]);
  });

  for (const [who, signIn] of [['signed in', true], ['signed out', false]] as const) {
    it(`never saves the account of someone else (${who}) who approves on a link they were sent`, async () => {
      await start();
      const connect = await app.browser().signIn('mallory').open('/auth/crm/connect');
      const ann = app.browser();
      if (signIn) ann.signIn('ann');
      const callback = await ann.open(app.crm.approve(whereTo(connect), 'ann'));
      expect(app.saved.map((g) => `${g.accessToken}, saved as ${g.userId}'s`)).toEqual([]);
      const state = new URL(whereTo(connect)).searchParams.get('state')!;
      await expectRefused(callback, [state, 'crm-code-1', 'mallory', 'ann']);
      expect(logged[0]).toContain('the browser has no cookie from it');
      expect(logged[0]).toContain('or over http: they must start on https://app.example.test');
    });
  }

  it('refuses someone else who has a connect of their own under way', async () => {
    await start();
    const connect = await app.browser().signIn('mallory').open('/auth/crm/connect');
    const ann = app.browser().signIn('ann');
    await ann.open('/auth/crm/connect');
    await expectRefused(await ann.open(app.crm.approve(whereTo(connect), 'ann')));
    expect(connectCookies(ann.cookies)).toHaveLength(1);
  });

  it("refuses a cookie that has the connect's name and another value, and removes it", async () => {
    await start();
    const mallory = app.browser().signIn('mallory');
    const connect = await mallory.open('/auth/crm/connect');
    const { name, value } = connectCookies(mallory.cookies)[0] as { name: string; value: string };
    const ann = app.browser();
    ann.set({ name, value: `${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}` });
    await expectRefused(await ann.open(app.crm.approve(whereTo(connect), 'ann')), [value]);
    expect(logged[0]).toContain("the key in the browser's cookie is not this connect's");
    expect(connectCookies(ann.cookies)).toEqual([]);
  });

  it('refuses the browser that started it once its cookie is gone', async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const back = app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann');
    ann.cookies = ann.cookies.filter((c) => c.name === 'session');
    await expectRefused(await ann.open(back));
  });

  it('uses the state up when it refuses: the link that was sent on is dead, for its owner too', async () => {
    await start();
    const mallory = app.browser().signIn('mallory');
    const back = app.crm.approve(whereTo(await mallory.open('/auth/crm/connect')), 'ann');
    await expectRefused(await app.browser().open(back));
    logged = [];
    await expectRefused(await mallory.open(back));
    expect(logged[0]).toContain('unknown or already used');
  });

  it('finishes two connects started at once in one browser, in either order', async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const [crm, mail, crmAgain] = await Promise.all(
      ['crm', 'mail', 'crm'].map((p) => ann.open(`/auth/${p}/connect?redirect=/from-${p}`)),
    );
    expect(connectCookies(ann.cookies)).toHaveLength(3);
    expect(whereTo(await ann.open(app.crm.approve(whereTo(crmAgain!), 'ann')))).toBe('/from-crm');
    expect(whereTo(await ann.open(app.mail.approve(whereTo(mail!), 'ann')))).toBe('/from-mail');
    expect(whereTo(await ann.open(app.crm.approve(whereTo(crm!), 'ann')))).toBe('/from-crm');
    expect(app.saved.map((g) => g.provider)).toEqual(['crm', 'mail', 'crm']);
    expect(connectCookies(ann.cookies)).toEqual([]);
  });

  it('answers a callback once: a second one is refused, with the cookie still there or not', async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const back = app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann');
    const before = [...ann.cookies];
    await ann.open(back);
    for (const cookies of [ann.cookies, before]) {
      ann.cookies = [...cookies];
      const again = await ann.open(back);
      expect(again.status).toBe(403);
      expect(await again.json()).toEqual(REFUSED);
    }
    expect(app.crm.exchanged).toHaveLength(1);
    expect(app.saved).toHaveLength(1);
  });

  it("refuses one provider's state at another provider's callback", async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const back = app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann');
    await expectRefused(await ann.open(back.replace('/auth/crm/', '/auth/mail/')));
  });

  it('gives an unknown, an expired and a foreign state the same answer', async () => {
    let now = 0;
    await start({ store: new MemoryOAuthStateStore({ now: () => now, ttlMs: 1_000 }) });
    const ann = app.browser().signIn('ann');
    await expectRefused(await ann.open('/auth/crm/callback?code=c&state=never-made'), ['never-made']);
    logged = [];
    const back = app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann');
    now = 1_000;
    await expectRefused(await ann.open(back));
    expect(logged[0]).toContain('its state has expired');
  });

  it('refuses a state that was stored without a key, as one made before the upgrade was', async () => {
    const store = new MemoryOAuthStateStore();
    await start({
      store: {
        ttlMs: store.ttlMs,
        generate: ({ browserKeyHash: _dropped, ...record }) => store.generate(record as never),
        consume: (state) => store.consume(state),
      },
    });
    const ann = app.browser().signIn('ann');
    await expectRefused(await ann.open(app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann')));
  });

  it("sets a cookie only this host can set, for the state's lifetime (https)", async () => {
    await start({ store: new MemoryOAuthStateStore({ ttlMs: 90_000 }) });
    const res = await app.browser().signIn('ann').open('/auth/crm/connect');
    const lines = res.headers.getSetCookie();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^__Host-oauth-connect-[0-9a-f]{16}=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=90; Secure$/,
    );
  });

  it('works over http, where a browser would drop a Secure cookie', async () => {
    await start({ base: 'http://app.example.test' });
    const ann = app.browser().signIn('ann');
    const connect = await ann.open('/auth/crm/connect');
    expect(connect.headers.getSetCookie()[0]).toMatch(
      /^oauth-connect-[0-9a-f]{16}=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/,
    );
    await ann.open(app.crm.approve(whereTo(connect), 'ann'));
    expect(app.saved).toHaveLength(1);
    expect(connectCookies(ann.cookies)).toEqual([]);
  });

  it('works under a global prefix, and still refuses a stranger there', async () => {
    await start({ base: 'https://app.example.test/api', prefix: 'api' });
    const ann = app.browser().signIn('ann');
    const back = app.crm.approve(whereTo(await ann.open('/api/auth/crm/connect')), 'ann');
    expect(new URL(back).pathname).toBe('/api/auth/crm/callback');
    expect((await ann.open(back)).status).toBe(302);
    expect(app.saved).toHaveLength(1);
    const other = app.crm.approve(whereTo(await ann.open('/api/auth/crm/connect')), 'mallory');
    expect((await app.browser().open(other)).status).toBe(403);
    expect(app.saved).toHaveLength(1);
  });

  it("keeps the cookies the app's own code put on the same answer", async () => {
    await start({ appCookie: 'theme=dark; Path=/' });
    const ann = app.browser().signIn('ann');
    await ann.open('/auth/crm/connect');
    expect(ann.cookies.map((c) => c.name.replace(/-[0-9a-f]{16}$/, ''))).toEqual(['session', 'theme', '__Host-oauth-connect']);
  });

  it('removes the cookie when the person says no at the provider', async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const connect = await ann.open('/auth/crm/connect');
    const state = new URL(whereTo(connect)).searchParams.get('state');
    expect((await ann.open(`/auth/crm/callback?error=access_denied&state=${state}`)).status).toBe(400);
    expect(connectCookies(ann.cookies)).toEqual([]);
    expect(app.saved).toEqual([]);
  });

  it('answers a repeated or a missing code or state with a 400', async () => {
    await start();
    for (const [query, missing] of [['state=a&state=b&code=c', 'state'], ['state=a&code=c&code=d', 'code'], ['code=c', 'state'], ['state=a', 'code']]) {
      const res = await app.browser().open(`/auth/crm/callback?${query}`);
      expect([res.status, await res.json()]).toEqual([400, { statusCode: 400, error: 'Bad Request', message: `Missing '${missing}' query param` }]);
    }
    expect(app.crm.exchanged).toEqual([]);
  });

  for (const redirect of [
    'https://elsewhere.example.test',
    'https://app.example.test/settings',
    '//elsewhere.example.test/x',
    '/\\elsewhere.example.test',
    '\\\\elsewhere.example.test',
    '/\t/elsewhere.example.test',
    '/\n/elsewhere.example.test',
    '\t//elsewhere.example.test',
    '/.//elsewhere.example.test',
    '/a/..//elsewhere.example.test',
    '//',
    'javascript:alert(1)',
    'settings',
    '',
  ]) {
    it(`refuses to end a connect at ${JSON.stringify(redirect)}`, async () => {
      const store = new MemoryOAuthStateStore();
      let made = 0;
      await start({
        store: { ttlMs: store.ttlMs, generate: (r) => (made++, store.generate(r)), consume: (s) => store.consume(s) },
      });
      const res = await app.browser().signIn('ann').open(`/auth/crm/connect?redirect=${encodeURIComponent(redirect)}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(NOT_A_PATH);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(made).toBe(0);
    });
  }

  it('refuses a repeated redirect', async () => {
    await start();
    const res = await app.browser().signIn('ann').open('/auth/crm/connect?redirect=/a&redirect=//elsewhere.example.test');
    expect(res.status).toBe(400);
  });

  it('ends a connect at any path on this site, query and fragment kept', async () => {
    await start();
    const ann = app.browser().signIn('ann');
    for (const [asked, followed] of [
      ['/', '/'],
      ['/settings?tab=crm&next=https://x.example.test/#top', '/settings?tab=crm&next=https://x.example.test/#top'],
      ['/a//b', '/a//b'],
      ['/réglages', '/r%C3%A9glages'],
    ] as const) {
      const connect = await ann.open(`/auth/crm/connect?redirect=${encodeURIComponent(asked)}`);
      expect(whereTo(await ann.open(app.crm.approve(whereTo(connect), 'ann')))).toBe(followed);
    }
  });

  it('sends an authorize URL with a space in it as a URL parser writes it', async () => {
    await start({ authorizeAlso: '&scope=read write' });
    const location = whereTo(await app.browser().signIn('ann').open('/auth/crm/connect'));
    const state = new URL(location).searchParams.get('state');
    expect(location).toBe(
      `https://crm.example.test/authorize?state=${state}&redirect_uri=https%3A%2F%2Fapp.example.test%2Fauth%2Fcrm%2Fcallback&scope=read%20write`,
    );
  });

  it('answers an exchange that fails with a 500, and removes the cookie all the same', async () => {
    await start({ exchangeFails: true });
    const ann = app.browser().signIn('ann');
    const back = app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann');
    expect(connectCookies(ann.cookies)).toHaveLength(1);
    const callback = await ann.open(back);
    expect([callback.status, await callback.json()]).toEqual([500, { statusCode: 500, message: 'Internal server error' }]);
    expect([app.crm.exchanged.length, app.saved]).toEqual([1, []]);
    expect(connectCookies(ann.cookies)).toEqual([]);
  });

  it('knows no provider called `constructor`', async () => {
    await start();
    const res = await app.browser().signIn('ann').open('/auth/constructor/connect');
    expect([res.status, await res.json()]).toEqual([
      404,
      // Hono has no route for a name that isn't connected, so it is the app's own unknown-route answer.
      { statusCode: 404, error: 'Not Found', message: server === 'Hono' ? 'Cannot GET /auth/constructor/connect' : "Unknown provider 'constructor'" },
    ]);
  });

  // Nest's Fastify adapter tells a trailing slash apart, on every route of the app: no address of the two is found there.
  const found = server !== 'Fastify';
  it(`${found ? 'answers' : 'does not find'} both addresses with a trailing slash`, async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const connect = await ann.open('/auth/crm/connect/?redirect=/settings');
    expect(connect.status).toBe(found ? 302 : 404);
    const back = app.crm.approve(whereTo(await ann.open('/auth/crm/connect?redirect=/settings')), 'ann');
    const callback = await ann.open(back.replace('/callback?', '/callback/?'));
    expect([callback.status, callback.headers.get('location')]).toEqual(found ? [302, '/settings'] : [404, null]);
  });
});

it('skips one case of the list, and says which', () => {
  expect(skipped).toEqual([
    "connects for whoever asked, when only the app may look them up (`getCurrentUserId` alone): `getCurrentUserId` is `IUserContext`'s, and a requester port has no such method",
  ]);
});

describe('an OAuth connect on Hono alone', () => {
  const start = async (options?: HonoAppOptions) => (app = running = await startHonoApp(options));

  /** An app that names its workspace in the path, and else in a cookie. */
  const byWorkspace = (users: RequesterPort): RequesterPort => ({
    resolve: async (request) => {
      const outcome = await users.resolve(request);
      if ('refusal' in outcome) return outcome;
      const tenantId = /^\/w\/([^/]+)/.exec(request.path)?.[1] ?? /(?:^|; )workspace=([^;]+)/.exec(request.header('cookie') ?? '')?.[1];
      return { requester: { ...outcome.requester, ...(tenantId === undefined ? {} : { tenantId }) } };
    },
  });

  for (const [from, under, savedIn] of [
    ["under a workspace's prefix, and saves it there when the callback names another", '/w/ann-co', 'ann-co'],
    ['at the root, in the workspace the request names', '', 'bob-co'],
  ] as const) {
    it(`connects ${from}`, async () => {
      await start({ tenantScoped: true, workspacePrefix: '/w/:workspaceId', requesterPort: byWorkspace });
      const ann = app.browser().signIn('ann');
      ann.set({ name: 'workspace', value: 'bob-co' });
      const connect = await ann.open(`${under}/auth/crm/connect`);
      expect(connect.status).toBe(302);
      const callback = await ann.open(app.crm.approve(whereTo(connect), 'ann'));
      expect([callback.status, app.savedAs]).toEqual([302, [{ userId: 'ann', tenantId: savedIn, roles: ['member'] }]]);
    });
  }

  // On record (AUTH-2): a port that turns somebody away leaves them unseen at the callback, as one that crashes does.
  it("saves it as the starter's when the port answers `not-a-member` for whoever is signed in at the callback", async () => {
    await start({
      requesterPort: (users) => ({
        resolve: async (request) =>
          request.path.endsWith('/callback') && request.header('cookie')?.includes('session=bob')
            ? { refusal: { reason: 'not-a-member', detail: 'bob is not a member here', instead: 'ask to be added' } }
            : users.resolve(request),
      }),
    });
    const shared = app.browser().signIn('ann');
    const connect = await shared.open('/auth/crm/connect');
    shared.signIn('bob');
    const callback = await shared.open(app.crm.approve(whereTo(connect), 'bob'));
    expect(callback.status).toBe(302);
    expect(app.saved.map((g) => `${g.accessToken}, saved as ${g.userId}'s`)).toEqual(["access token of bob, saved as ann's"]);
  });

  it("leaves every name that isn't connected to the app's own routes", async () => {
    await start({ ownRoutes: ['/auth/github/connect', '/auth/github/callback', '/auth/crm-2/callback'] });
    const nobody = app.browser();
    for (const path of ['/auth/github/connect', '/auth/github/callback', '/auth/crm-2/callback']) {
      const res = await nobody.open(`${path}?code=c&state=s`);
      expect([path, res.status, await res.text()]).toEqual([path, 200, `the app's own ${path}`]);
    }
    expect((await nobody.open('/auth/crm/connect')).status).toBe(401);
  });

  it('crashes a callback mounted above `whoIsAsking`, and saves nothing', async () => {
    await start({ aboveTheLookUp: true });
    const ann = app.browser().signIn('ann');
    const connect = await ann.open('/auth/crm/connect');
    expect(connect.status).toBe(302);
    const callback = await ann.open(app.crm.approve(whereTo(connect), 'ann'));
    expect([callback.status, await callback.json()]).toEqual([500, { statusCode: 500, message: 'Internal server error' }]);
    expect([app.crm.exchanged, app.saved]).toEqual([[], []]);
    expect(logged.join('\n')).toContain('GET /auth/crm/callback crashed');
  });

  const signedInAsAnn = 'cookie: session=ann';
  const codeOf = (body: string): unknown => (JSON.parse(body) as { code?: unknown }).code;

  it('refuses the public name in `Host` until `HTTP_HOSTS` holds it', async () => {
    const answer = async (options?: HonoAppOptions) => {
      await running?.close();
      await start(options);
      return rawRequest(app.port, '/auth/crm/connect', ['host: app.example.test', signedInAsAnn]);
    };
    const refused = await answer();
    expect([refused.status, codeOf(refused.body), headerOf(refused, 'set-cookie')]).toEqual([403, 'foreign_host', undefined]);
    expect((await answer({ hosts: 'app.example.test' })).status).toBe(302);
  });

  it("passes the provider's redirect with no `HTTP_ORIGINS`, and refuses a form its page posts", async () => {
    await start();
    const ann = app.browser().signIn('ann');
    const back = new URL(app.crm.approve(whereTo(await ann.open('/auth/crm/connect')), 'ann'));
    const [held] = connectCookies(ann.cookies) as { name: string; value: string }[];
    const host = `host: 127.0.0.1:${app.port}`;
    const cookie = `${signedInAsAnn}; ${held!.name}=${held!.value}`;
    const form = await rawRequest(
      app.port,
      '/auth/crm/callback',
      [host, cookie, 'origin: https://crm.example.test', 'sec-fetch-site: cross-site', 'content-type: application/x-www-form-urlencoded'],
      { method: 'POST', body: back.search.slice(1) },
    );
    expect([form.status, codeOf(form.body), app.crm.exchanged]).toEqual([403, 'foreign_page', []]);
    const redirect = await rawRequest(app.port, `${back.pathname}${back.search}`, [host, cookie, 'sec-fetch-site: cross-site']);
    expect([redirect.status, app.saved.map((g) => g.userId)]).toEqual([302, ['ann']]);
  });
});
