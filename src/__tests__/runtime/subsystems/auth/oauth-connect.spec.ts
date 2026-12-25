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
import {
  enterRequest,
  NOBODY,
  systemActor,
  withAllTenants,
  withNoRequester,
  withOrgScope,
  withRequester,
  withSuperuserScope,
  withTenantScope,
  withUserScope,
  type RequesterContext,
} from '../../../../../runtime/base-classes/tenant-context';
import { testAccess } from '../../../../../runtime/access/testing';
import { MemoryEventBus } from '../../../../../runtime/subsystems/events/event-bus.memory-backend';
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
    ["the starter in the same tenant, with another reach now: the connect's own", ann('t-1'), admin, ann('t-1')],
    ['the roles they had there, then nobody', { ...ann('t-1'), roles: ['member', 'admin'] }, NOBODY, { ...ann('t-1'), roles: ['member', 'admin'] }],
    ['the roles they had there, not the ones they have now', { ...ann('t-1'), roles: ['member'] }, { ...ann('t-1'), roles: ['owner'] }, { ...ann('t-1'), roles: ['member'] }],
    ['no role stays none: not the default one', { ...ann(), roles: [] }, null, { ...ann(), roles: [] }],
    ['a key with a role and no person', ann(), { roles: ['member'] }, 'oauth_connect_refused'],
    ['somebody else', ann(), { userId: 'bob' }, 'oauth_connect_refused'],
    ['the starter, whom somebody else acts as', ann('t-1'), { ...ann('t-1'), actedBy: 'bob' }, 'oauth_connect_refused'],
    ['the starter, who acts as themselves', { ...ann('t-1'), actedBy: 'ann' }, { ...ann('t-1'), actedBy: 'ann' }, ann('t-1')],
    ["somebody else, who may write anybody's rows", ann(), { userId: 'bob', scope: 'superuser' }, 'oauth_connect_refused'],
  ];
  for (const [when, started, finished, answer] of cases) {
    it(when, async () => expect(await savedAs(started, finished)).toStrictEqual(answer));
  }
});

describe('a connect for one user, started while another is the requester', () => {
  it("says whose id to pass, and names no user, and stores nothing", async () => {
    const store = { ttlMs: 1, generate: () => { throw new Error('stored') }, consume: () => { throw new Error('unused') } };
    const start = () => startOAuthConnect(store, { ...crm, userId: 'ann' });
    const message = await withRequester({ userId: 'bob' }, start).then(() => 'started', (err: Error) => err.message);
    expect(message).toMatch(/Pass the `userId` of the requester/);
    expect(message).not.toMatch(/ann|bob/);
  });

  it('is refused for a key with a role and no person: there is nobody to connect an account for', async () => {
    const store = { ttlMs: 1, generate: () => { throw new Error('stored') }, consume: () => { throw new Error('unused') } };
    const start = () => startOAuthConnect(store, { ...crm, userId: '' });
    expect(await withRequester({ roles: ['member'] }, start).then(() => 'started', (err: { code?: string }) => err.code)).toBe('person_required');
  });

  it("starts for a user when the requester is the app's own work, which names nobody", async () => {
    const start = () => startOAuthConnect(new MemoryOAuthStateStore(), { ...crm, userId: 'ann' });
    expect((await withRequester(systemActor('t-1'), start)).state).toBeString();
  });
});

describe('a connect in a request where an admin acts as Ann', () => {
  const acting: RequesterContext = { userId: 'ann', tenantId: 't-1', roles: ['member'], actedBy: 'admin' };
  const connects = (userId: string) => async () =>
    startOAuthConnect(new MemoryOAuthStateStore(), { ...crm, userId }).then(() => 'started', (err: { code?: string }) => err.code);

  // Each enters a requester of its own, and most of them say nothing of the admin.
  const inside: Record<string, (fn: () => Promise<unknown>) => Promise<unknown>> = {
    'as the request says it': (fn) => fn(),
    withUserScope: (fn) => withUserScope('ann', null, fn),
    withOrgScope: (fn) => withOrgScope('ann', 'o', ['ann'], fn),
    withSuperuserScope: (fn) => withSuperuserScope('ann', fn),
    withTenantScope: (fn) => withTenantScope('t-2', fn),
    withAllTenants: (fn) => withAllTenants(fn),
    'runAs as Ann': (fn) => testAccess().runAs({ userId: 'ann', roles: [] }, fn),
    "runAs as the app's own work": (fn) => testAccess().runAs(systemActor('t-1'), fn),
    "a step's `enterRequest`, built from parts": (fn) => enterRequest({ userId: 'ann', tenantId: 't-2' }, fn),
    "a step's `enterRequest` with an empty `actedBy`": (fn) => enterRequest({ userId: 'ann', actedBy: '' }, fn),
    'nobody, then Ann': (fn) => enterRequest(NOBODY, () => withUserScope('ann', null, fn)),
    'one inside the other': (fn) => testAccess().runAs(systemActor('t-1'), () => withUserScope('ann', null, fn)),
  };
  for (const [where, enter] of Object.entries(inside)) {
    it(`is refused: ${where}`, async () => {
      expect(await enterRequest(acting, () => enter(connects('ann')))).toBe('acting_as_another');
    });
  }

  it("starts as the admin themselves: the account is theirs, and is saved as theirs", async () => {
    expect(await enterRequest(acting, () => testAccess().runAs({ userId: 'admin', roles: [] }, connects('admin')))).toBe('started');
  });

  it('starts in the next request, which says for itself who is there, wherever it arrived', async () => {
    expect(await enterRequest(acting, () => withNoRequester(() => enterRequest({ userId: 'ann' }, connects('ann'))))).toBe('started');
  });

  it('starts where a step says that who is really there is Ann herself, and where nobody ever said', async () => {
    expect(await enterRequest(acting, () => enterRequest({ userId: 'ann', actedBy: 'ann' }, connects('ann')))).toBe('started');
    expect(await enterRequest({ userId: 'ann', actedBy: '' }, connects('ann'))).toBe('started');
  });

  it('is refused in a handler the memory bus runs inside the request; the event says nothing of the admin', async () => {
    const bus = new MemoryEventBus(testAccess());
    const heard: unknown[] = [];
    bus.subscribe('note.added', async (event) => {
      heard.push(await withUserScope('ann', null, connects('ann')), JSON.stringify(event).includes('admin'));
    });
    await enterRequest(acting, () =>
      bus.publish({ id: 'e-1', type: 'note.added', aggregateId: 'n-1', aggregateType: 'note', payload: {}, occurredAt: new Date(0) }),
    );
    expect(heard).toEqual(['acting_as_another', false]);
  });
});
