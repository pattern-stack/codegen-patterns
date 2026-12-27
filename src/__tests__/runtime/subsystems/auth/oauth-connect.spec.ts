/**
 * The check of an OAuth connect (AUTH-1), called with the exact `Cookie` header a server hands a route, and as each kind
 * of requester that may be there. The routes are in `oauth-connect.http.spec.ts`; `fetch` can't send these headers byte for byte.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  DrizzleOAuthStateStore,
  finishOAuthConnect,
  MemoryOAuthStateStore,
  startOAuthConnect,
  type IOAuthStateStore,
} from '../../../../../runtime/subsystems/auth/core';
import { systemActor, withRequester, type RequesterContext } from '../../../../../runtime/base-classes/tenant-context';
import { getLoggerFactory, setLoggerFactory, type LoggerFactory } from '../../../../../runtime/logger';

let boundBefore: LoggerFactory;
beforeEach(() => {
  boundBefore = getLoggerFactory();
  const quiet = () => {};
  setLoggerFactory(() => ({ debug: quiet, log: quiet, warn: quiet, error: quiet }));
});
afterEach(() => setLoggerFactory(boundBefore));

const crm = { provider: 'crm', callbackUrl: 'https://app.example.test/auth/crm/callback' };

/** A connect Mallory started, and what the route makes of a `Cookie` header that comes back for it. */
async function finishedWith(header: (cookie: string) => string, store: IOAuthStateStore = new MemoryOAuthStateStore()) {
  const { state, setCookie } = await startOAuthConnect(store, { ...crm, userId: 'mallory' });
  const cookies = header(setCookie.split(';')[0]!);
  return finishOAuthConnect(store, { ...crm, state, cookies }).then(
    ({ userId }) => `finished for ${userId}`,
    (err: { code?: string }) => err.code,
  );
}

describe('the cookie of an OAuth connect', () => {
  it('is found among others, with the spaces and tabs a header may have', async () => {
    expect(await finishedWith((c) => c)).toBe('finished for mallory');
    expect(await finishedWith((c) => `theme=dark;\t ${c} ; session=ann`)).toBe('finished for mallory');
  });

  // A browser lets another subdomain set `<byte>__Host-…`: to it, that is an ordinary name.
  for (const byte of ['\u00a0', '\v', '\f', '\ufeff', '\u2000']) {
    it(`is not the cookie whose name has U+${byte.charCodeAt(0).toString(16).padStart(4, '0')} in front`, async () => {
      expect(await finishedWith((c) => `${byte}${c}`)).toBe('oauth_connect_refused');
      expect(await finishedWith((c) => `session=ann; ${byte}${c}`)).toBe('oauth_connect_refused');
    });
  }
});

describe('a state with no key hash', () => {
  // `''` is the column's default: what a row has that an older release wrote.
  for (const kept of ['', undefined]) {
    it(`is refused when the store returns ${JSON.stringify(kept)}, with the real cookie and with an empty one`, async () => {
      const store = new MemoryOAuthStateStore();
      const keyless: IOAuthStateStore = {
        ttlMs: store.ttlMs,
        generate: (record) => store.generate({ ...record, browserKeyHash: kept as string }),
        consume: (state) => store.consume(state),
      };
      expect(await finishedWith((c) => c, keyless)).toBe('oauth_connect_refused');
      expect(await finishedWith((c) => c.replace(/=.*/, '='), keyless)).toBe('oauth_connect_refused');
    });
  }
});

/** The Drizzle store over a table that keeps one row, as Postgres would: a column that was given nothing is null. */
function drizzleStore(): IOAuthStateStore {
  let kept: Record<string, unknown> | undefined;
  const asStored = (row: object) => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, value ?? null]));
  const db = {
    insert: () => ({ values: async (row: object) => void (kept = asStored(row)) }),
    delete: () => ({ where: () => ({ returning: async () => (kept ? [kept] : []) }) }),
  };
  return new DrizzleOAuthStateStore(db as never);
}

describe.each([
  ['memory', () => new MemoryOAuthStateStore()],
  ['drizzle', drizzleStore],
] as Array<[string, () => IOAuthStateStore]>)('who an account is saved as, over the %s state store', (_name, makeStore) => {
  const asked = <T>(requester: RequesterContext | null, fn: () => Promise<T>) => (requester ? withRequester(requester, fn) : fn());
  /** Ann starts a connect as `started`, and her browser comes back as `finished`. */
  const savedAs = async (started: RequesterContext | null, finished: RequesterContext | null) => {
    const store = makeStore();
    const { state, setCookie } = await asked(started, () => startOAuthConnect(store, { ...crm, userId: 'ann' }));
    const finish = () => finishOAuthConnect(store, { ...crm, state, cookies: setCookie.split(';')[0]! });
    return asked(finished, finish).then(
      ({ storeAs }) => storeAs,
      (err: { code?: string }) => err.code,
    );
  };

  const ann = (tenantId?: string | null): RequesterContext => (tenantId === undefined ? { userId: 'ann' } : { userId: 'ann', tenantId });
  const admin: RequesterContext = { ...ann('t-1'), scope: 'org', orgUserIds: ['ann', 'bob'], roles: ['admin'] };
  const cases: Array<[string, RequesterContext | null, RequesterContext | null, RequesterContext | 'oauth_connect_refused']> = [
    ['no tenant, then nobody', ann(), null, ann()],
    ['no tenant, then a tenant: it keeps none', ann(), { tenantId: 't-2' }, ann()],
    ['no tenant, then signed in to one: it keeps none', ann(), ann('t-2'), ann()],
    ['no tenant, then the partition with none: it keeps none', ann(), ann(null), ann()],
    ['a tenant, then nobody', ann('t-1'), null, ann('t-1')],
    ['a tenant, then another one and no user', ann('t-1'), { tenantId: 't-2' }, ann('t-1')],
    ['a tenant, then signed in to another, with a wider reach', ann('t-1'), { ...admin, tenantId: 't-2' }, ann('t-1')],
    ['a tenant, then signed in with none', ann('t-1'), ann(), ann('t-1')],
    ['a tenant, then a blank user id in another one', ann('t-1'), { userId: ' ', tenantId: 't-2' }, ann('t-1')],
    ["a tenant, then the app's own work", ann('t-1'), systemActor('t-1'), ann('t-1')],
    ['a tenant with no user signed in, then nobody', { tenantId: 't-1' }, null, ann('t-1')],
    ['the partition with no tenant, then nobody', ann(null), null, ann(null)],
    ['the partition with no tenant, then a tenant', ann(null), ann('t-2'), ann(null)],
    ['the starter in the same tenant: kept as they are', ann('t-1'), admin, admin],
    ['the starter in no tenant, as before: kept as they are', ann(), { ...ann(), roles: ['admin'] }, { ...ann(), roles: ['admin'] }],
    ['somebody else', ann(), { userId: 'bob' }, 'oauth_connect_refused'],
    ["somebody else, who may write anybody's rows", ann(), { userId: 'bob', scope: 'superuser' }, 'oauth_connect_refused'],
  ];
  for (const [when, started, finished, answer] of cases) {
    it(when, async () => expect(await savedAs(started, finished)).toStrictEqual(answer));
  }
});

describe('a connect for one user, started while another is the requester', () => {
  it("names the two methods that disagree, and no user, and stores nothing", async () => {
    const store = { ttlMs: 1, generate: () => { throw new Error('stored') }, consume: () => { throw new Error('unused') } };
    const start = () => startOAuthConnect(store, { ...crm, userId: 'ann' });
    const message = await withRequester({ userId: 'bob' }, start).then(() => 'started', (err: Error) => err.message);
    expect(message).toMatch(/getCurrentUserId.*resolveRequester/s);
    expect(message).not.toMatch(/ann|bob/);
  });

  it("starts for a user when the requester is the app's own work, which names nobody", async () => {
    const start = () => startOAuthConnect(new MemoryOAuthStateStore(), { ...crm, userId: 'ann' });
    expect((await withRequester(systemActor('t-1'), start)).state).toBeString();
  });
});
