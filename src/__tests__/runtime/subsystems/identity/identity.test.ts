/**
 * Identity (ID-1), the runtime: the registries and their names, the workspace sources, the `lookup` resolver's four
 * outcomes, both requester caches (the Postgres one over a fake listener), the workspace operations' rules, and the
 * 401 / 403 / 409 bodies. The smoke's Postgres leg runs the real thing across two apps.
 */
import { describe, expect, it } from 'bun:test';

import {
  IDENTITY_REQUESTER_CHANNEL,
  LookupRequesterResolver,
  MemoryRequesterCache,
  PostgresRequesterCache,
  REQUESTER_CACHES,
  REQUESTER_CACHE_NAMES,
  REQUESTER_RESOLVERS,
  REQUESTER_RESOLVER_NAMES,
  ROLES,
  ROLE_RIGHTS,
  WORKSPACE_SOURCES,
  WORKSPACE_SOURCE_NAMES,
  requestFacts,
} from '../../../../../runtime/subsystems/identity/core';
import { Access } from '../../../../../runtime/access/access';
import { testAccess } from '../../../../../runtime/access/testing';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';
import { NO_TENANT, requireRequester, withRequester, type RequesterContext } from '../../../../../runtime/base-classes/tenant-context';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, errorBody, type AppError } from '../../../../../runtime/errors';
import { IdentityConfigSchema } from '../../../../schema/codegen-config.schema';

import { A, B, TX, W, W2, fakeWorkspaces } from './fake-workspaces';

describe('the registries', () => {
  it('every name has a row, and no row lacks a name', () => {
    expect(Object.keys(WORKSPACE_SOURCES).sort()).toEqual([...WORKSPACE_SOURCE_NAMES].sort());
    expect(Object.keys(REQUESTER_RESOLVERS).sort()).toEqual([...REQUESTER_RESOLVER_NAMES].sort());
    expect(Object.keys(REQUESTER_CACHES).sort()).toEqual([...REQUESTER_CACHE_NAMES].sort());
    expect(Object.keys(ROLE_RIGHTS).sort()).toEqual([...ROLES].sort());
  });

  it('the config defaults to header + lookup on postgres, and refuses a value with no row, naming the rows', () => {
    expect(IdentityConfigSchema.parse({})).toEqual({ workspace_from: 'header', requester: { resolver: 'lookup', cache: 'postgres' } });
    const bad = IdentityConfigSchema.safeParse({ workspace_from: 'cookie' });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain('header');
    expect(JSON.stringify(bad.error?.issues)).toContain('path');
    expect(IdentityConfigSchema.safeParse({ requester: { cache: 'redis' } }).success).toBe(false);
  });
});

describe('workspace sources', () => {
  it('header: X-Workspace, case-insensitively; a malformed id is named; none is null', () => {
    const header = WORKSPACE_SOURCES.header();
    expect(header.routePrefix).toBe('');
    expect(header.workspaceOf(requestFacts('/x', { 'x-workspace': W.toUpperCase() }))).toEqual({ workspaceId: W });
    expect(header.workspaceOf(requestFacts('/x', { 'X-Workspace': 'acme' }))).toEqual({ malformed: 'acme' });
    expect(header.workspaceOf(requestFacts('/x'))).toBeNull();
  });

  it('path: /w/<id>/…, with the route prefix the HTTP layer mounts under', () => {
    const p = WORKSPACE_SOURCES.path();
    expect(p.routePrefix).toBe('/w/:workspaceId');
    expect(p.workspaceOf(requestFacts(`/w/${W}/contacts`))).toEqual({ workspaceId: W });
    expect(p.workspaceOf(requestFacts(`/w/${W}`))).toEqual({ workspaceId: W });
    expect(p.workspaceOf(requestFacts('/w/acme/contacts'))).toEqual({ malformed: 'acme' });
    expect(p.workspaceOf(requestFacts('/contacts'))).toBeNull();
  });
});

describe('the lookup resolver', () => {
  const roles = new Map([[`${A}:${W}`, 'owner']]);
  const lookedUpAs: RequesterContext[] = [];
  const resolver = new LookupRequesterResolver({
    access: testAccess({ grants: { system: {}, owner: { 'invoice.delete': ['tenant'] } }, defaultRole: 'owner' }),
    principals: { principalOf: async (r) => r.header('X-Principal') ?? null },
    workspaces: WORKSPACE_SOURCES.header(),
    cache: new MemoryRequesterCache({
      lookup: async (k) => {
        lookedUpAs.push(requireRequester());
        return roles.get(`${k.principalId}:${k.workspaceId}`) ?? null;
      },
    }),
  });
  const facts = (who?: string, workspace?: string) => requestFacts('/x', { 'X-Principal': who, 'X-Workspace': workspace });

  it('four outcomes: unauthenticated, bad-workspace, not-a-member, a requester with its role', async () => {
    expect(await resolver.resolve(facts())).toMatchObject({ refusal: { reason: 'unauthenticated' } });
    expect(await resolver.resolve(facts(A, 'acme'))).toMatchObject({ refusal: { reason: 'bad-workspace' } });
    expect(await resolver.resolve(facts(B, W))).toMatchObject({ refusal: { reason: 'not-a-member' } });
    expect(await resolver.resolve(facts(A, W))).toEqual({ requester: { userId: A, tenantId: W, roles: ['owner'] } });
  });

  it('says who is signed in where only the workspace was refused, and never for a principal that is no user', async () => {
    for (const workspace of ['acme', W]) expect(await resolver.resolve(facts(B.toUpperCase(), workspace))).toMatchObject({ signedInAs: B });
    for (const [who, workspace] of [[undefined, W], ['auth0|42', W], ['auth0|42', 'acme']]) {
      expect(await resolver.resolve(facts(who, workspace))).not.toHaveProperty('signedInAs');
    }
  });

  it('every refusal says what to do instead', async () => {
    for (const out of [await resolver.resolve(facts()), await resolver.resolve(facts(A, 'acme')), await resolver.resolve(facts(B, W))]) {
      expect('refusal' in out && out.refusal.instead.length > 0).toBe(true);
    }
  });

  it("a principal that isn't a user id is unauthenticated, not an error; ids match whatever their case", async () => {
    expect(await resolver.resolve(facts('auth0|42', W))).toMatchObject({ refusal: { reason: 'unauthenticated' } });
    expect(await resolver.resolve(facts(A.toUpperCase(), W.toUpperCase()))).toEqual({
      requester: { userId: A, tenantId: W, roles: ['owner'] },
    });
  });

  it('no workspace named: no tenant, and no roles, said as [] so no default role is theirs', async () => {
    expect(await resolver.resolve(facts(A))).toEqual({ requester: { userId: A, roles: [] } });
  });

  describe('runAs: work with no request that acts for a person (ACCESS-2b-1)', () => {
    /** Who the work ran as, and whether it may delete an invoice. */
    const asked = () => ({ who: requireRequester(), may: new Access<string>().allows('invoice.delete') });

    it('runs as them, in the workspace, with what their role there grants; whoever started it', async () => {
      const { who, may } = await withRequester({ userId: B, roles: ['somebody else'] }, () =>
        resolver.runAs({ principalId: A.toUpperCase(), workspaceId: W.toUpperCase() }, asked),
      );
      expect(who).toMatchObject({ userId: A, tenantId: W, roles: ['owner'] });
      expect([who.kind, may]).toEqual([undefined, true]);
    });

    it('in no workspace: no tenant and no role, so nothing is granted, the default role included', async () => {
      const { who, may } = await resolver.runAs({ principalId: A }, asked);
      expect([who.roles, 'tenantId' in who, may]).toEqual([[], false, false]);
    });

    it.each([SYSTEM_TENANT, NO_TENANT])("a step that hands on its run's %s names no workspace", async (workspaceId) => {
      const { who } = await resolver.runAs({ principalId: A, workspaceId }, asked);
      expect([who.roles, 'tenantId' in who]).toEqual([[], false]);
      // A request can't say it: its workspace source refuses anything but an id.
      expect(await resolver.resolve(facts(A, workspaceId))).toMatchObject({ refusal: { reason: 'bad-workspace' } });
    });

    it.each([
      ['a stranger to the workspace', { principalId: B, workspaceId: W }, ForbiddenError, 'not-a-member'],
      ['an id that is no user', { principalId: 'auth0|42', workspaceId: W }, UnauthorizedError, 'unauthenticated'],
      ['an id that is no workspace', { principalId: A, workspaceId: 'acme' }, BadRequestError, 'bad-workspace'],
    ])('%s is refused with the error a request gets, and nothing runs', async (_what, who, error, code) => {
      let ran = false;
      const refused = await resolver.runAs(who, () => (ran = true)).then(() => null, (err: unknown) => err);
      expect(refused).toBeInstanceOf(error);
      expect([(refused as AppError).code, ran]).toEqual([code, false]);
    });

    it('no refusal names who or which workspace: a page may show it. The ids are in the cause, for a log', async () => {
      for (const who of [{ principalId: B, workspaceId: W }, { principalId: 'ada@home.test', workspaceId: W }]) {
        const refused = (await resolver.runAs(who, () => null).catch((err: unknown) => err)) as AppError;
        expect((refused.cause as Error).message).toBe(`user ${who.principalId}, workspace ${W}`);
        for (const said of [JSON.stringify(errorBody(refused)), JSON.stringify(await resolver.resolve(facts(who.principalId, W)).then((asked) => 'refusal' in asked && asked.refusal))]) {
          expect([who.principalId, W].filter((id) => said.includes(id))).toEqual([]);
        }
      }
      expect(await resolver.resolve(facts(B, W))).toMatchObject({ refusal: { detail: "you aren't a member of this workspace" } });
    });
  });

  it('a membership is looked up as the app itself, in no tenant: finding out who asks is nobody\'s request', () => {
    expect(lookedUpAs.length).toBeGreaterThan(0);
    for (const who of lookedUpAs) expect([who.kind, who.roles, 'tenantId' in who]).toEqual(['system', ['system'], false]);
  });
});

/** A listener that only records what the cache asks of it; the test plays the connection. */
function fakeListener() {
  const state: { hooks?: { onNotify: (p: string) => void; onConnect: () => void; onDrop: () => void }; started: boolean } = {
    started: false,
  };
  return {
    state,
    listener: (hooks: NonNullable<typeof state.hooks>) => {
      state.hooks = hooks;
      return { start: async () => void (state.started = true), stop: async () => void (state.started = false) };
    },
  };
}

describe('the postgres requester cache', () => {
  const setup = () => {
    let role: string | null = 'member';
    let lookups = 0;
    const fake = fakeListener();
    const sent: string[] = [];
    const cache = new PostgresRequesterCache(
      { db: {} as never, lookup: async () => (lookups++, role) },
      { listener: fake.listener },
    );
    const tx = { execute: async (q: { queryChunks?: unknown[] }) => void sent.push(JSON.stringify(q)) } as never;
    return { cache, fake, tx, sent, setRole: (r: string | null) => (role = r), lookups: () => lookups };
  };
  const key = { principalId: A, workspaceId: W };

  it('stores nothing until the listener connects, then caches', async () => {
    const t = setup();
    await t.cache.start();
    await t.cache.role(key);
    await t.cache.role(key);
    expect(t.lookups()).toBe(2);
    t.fake.state.hooks!.onConnect();
    await t.cache.role(key);
    await t.cache.role(key);
    expect(t.lookups()).toBe(3);
    expect(t.cache.size).toBe(1);
  });

  it('a notification evicts; invalidate notifies on the transaction and evicts here at once', async () => {
    const t = setup();
    t.fake.state.hooks!.onConnect();
    await t.cache.role(key);
    t.setRole('admin');
    t.fake.state.hooks!.onNotify(`${A}:${W}`.toUpperCase());
    expect(await t.cache.role(key)).toBe('admin');
    t.setRole(null);
    await t.cache.invalidate(key, t.tx);
    expect(t.sent.join()).toContain(IDENTITY_REQUESTER_CHANNEL);
    t.cache.evict(key);
    expect(await t.cache.role(key)).toBeNull();
  });

  it("a fill that read before an eviction doesn't store after it", async () => {
    let release!: () => void;
    const fake = fakeListener();
    const cache = new PostgresRequesterCache(
      { db: {} as never, lookup: () => new Promise((r) => (release = () => r('member'))) },
      { listener: fake.listener },
    );
    fake.state.hooks!.onConnect();
    const fill = cache.role(key);
    fake.state.hooks!.onNotify(`${A}:${W}`);
    release();
    expect(await fill).toBe('member');
    expect(cache.size).toBe(0);
  });

  it('a connect clears what was cached before it (the reconnect after a drop that went unnoticed)', async () => {
    const t = setup();
    t.fake.state.hooks!.onConnect();
    await t.cache.role(key);
    expect(t.cache.size).toBe(1);
    t.fake.state.hooks!.onConnect();
    expect(t.cache.size).toBe(0);
  });

  it('an entry is served no longer than its maximum age', async () => {
    let now = 1_000;
    let lookups = 0;
    const cache = new MemoryRequesterCache({ lookup: async () => (lookups++, 'member'), maxAgeMs: 100, now: () => now });
    await cache.role(key);
    await cache.role(key);
    expect(lookups).toBe(1);
    now += 100;
    await cache.role(key);
    expect(lookups).toBe(2);
  });

  it('a drop stops caching and clears; a reconnect clears again and caches', async () => {
    const t = setup();
    t.fake.state.hooks!.onConnect();
    await t.cache.role(key);
    t.fake.state.hooks!.onDrop();
    expect(t.cache.caching).toBe(false);
    expect(t.cache.size).toBe(0);
    await t.cache.role(key);
    expect(t.cache.size).toBe(0);
    t.fake.state.hooks!.onConnect();
    expect(t.cache.caching).toBe(true);
    await t.cache.role(key);
    expect(t.cache.size).toBe(1);
  });
});

describe('the memory requester cache', () => {
  it("a fill racing a change doesn't store the old role after the change's eviction", async () => {
    let release!: () => void;
    const cache = new MemoryRequesterCache({ lookup: () => new Promise((r) => (release = () => r('member'))) });
    const key = { principalId: A, workspaceId: W };
    const fill = cache.role(key);
    cache.evict(key);
    release();
    expect(await fill).toBe('member');
    expect(cache.size).toBe(0);
  });
});

describe('the workspace operations', () => {
  const setup = fakeWorkspaces;

  it('the creator owns the new workspace, in one transaction with the invalidation; listMine shows it', async () => {
    const t = setup();
    const created = await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    expect(created.role).toBe('owner');
    expect(t.memberships).toEqual([{ id: 'm1', workspaceId: W, userId: A, role: 'owner' }]);
    expect(t.invalidated).toEqual([`${A}:${W}`]);
    expect(t.evicted).toEqual([`${A}:${W}`]);
    expect(await withRequester({ userId: A }, () => t.service.listMine())).toEqual([
      { workspace: { id: W, name: 'Acme', slug: 'acme' }, role: 'owner' },
    ]);
  });

  it('somebody in two workspaces lists both, whichever one the request names, or none; and no other', async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Beta', slug: 'beta' }));
    await t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }));
    for (const tenantId of [W, W2, null, undefined]) {
      const mine = await withRequester({ userId: A, tenantId }, () => t.service.listMine());
      expect(mine.map(({ workspace }) => workspace.name)).toEqual(['Acme', 'Beta']);
      const theirs = await withRequester({ userId: B, tenantId }, () => t.service.listMine());
      expect(theirs.map(({ workspace }) => workspace.name)).toEqual(['Acme']);
    }
  });

  it('the rights table: a member adds nobody, an admin makes no owner, an unknown user is not found, twice is a conflict', async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    // By message: a requester whose roles were never read is a ForbiddenError too (role_unresolved).
    await expect(t.as(B, 'member')(() => t.service.addMember({ userId: B, role: 'member' }))).rejects.toThrow("can't add members");
    await expect(t.as(B, 'admin')(() => t.service.addMember({ userId: B, role: 'owner' }))).rejects.toThrow("can't make someone an owner");
    // Several roles have the rights of any of them.
    await t.as(A, 'member', 'admin')(() => t.service.addMember({ userId: B, role: 'admin' }));
    await expect(t.as(A, 'member', 'admin')(() => t.service.changeRole({ userId: B, role: 'owner' }))).rejects.toThrow("can't grant or take away 'owner'");
    await t.as(A, 'admin', 'owner')(() => t.service.changeRole({ userId: B, role: 'owner' }));
    await t.as(A, 'admin', 'owner')(() => t.service.removeMember({ userId: B }));
    await expect(t.as(A, 'owner')(() => t.service.addMember({ userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', role: 'member' }))).rejects.toBeInstanceOf(NotFoundError);
    await t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }));
    await expect(t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }))).rejects.toBeInstanceOf(ConflictError);
    expect(t.invalidated).toContain(`${B}:${W}`);
  });

  it('the last owner stays: not demoted, not removed; another owner first, then either', async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    await t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }));
    await expect(t.as(A, 'owner')(() => t.service.changeRole({ userId: A, role: 'admin' }))).rejects.toBeInstanceOf(ConflictError);
    await expect(t.as(A, 'owner')(() => t.service.removeMember({ userId: A }))).rejects.toBeInstanceOf(ConflictError);
    await t.as(A, 'owner')(() => t.service.changeRole({ userId: B, role: 'owner' }));
    await t.as(A, 'owner')(() => t.service.removeMember({ userId: A }));
    expect(t.memberships.map((m) => [m.userId, m.role])).toEqual([[B, 'owner']]);
    // The owners were read inside the write's own transaction (locked there by the generated module).
    expect(t.lockedIn.length).toBeGreaterThan(0);
    expect(t.lockedIn.every((tx) => tx === TX)).toBe(true);
  });

  it('two adds of one user at once: the unique index refuses the second, as already_a_member', async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    t.failWith(Object.assign(new Error('duplicate key'), { code: '23505', detail: 'Key (workspace_id, user_id)=(x, y) already exists.' }));
    await expect(t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }))).rejects.toMatchObject({
      status: 409,
      code: 'already_a_member',
    });
  });

  it('a request state with a workspace and no role, absent or none, has no rights', async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    await expect(t.as(B)(() => t.service.removeMember({ userId: B }))).rejects.toMatchObject({ code: 'role_unresolved' });
    await expect(withRequester({ userId: B, tenantId: W }, () => t.service.removeMember({ userId: B }))).rejects.toMatchObject({
      code: 'role_unresolved',
    });
  });

  it('no refusal names a person or a workspace by id: a page shows it as it is', async () => {
    const t = setup();
    const nobody = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    await t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }));
    const refused = [
      () => t.as(A, 'owner')(() => t.service.addMember({ userId: nobody, role: 'member' })),
      () => t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' })),
      () => t.as(A, 'owner')(() => t.service.changeRole({ userId: nobody, role: 'admin' })),
      () => t.as(A, 'owner')(() => t.service.removeMember({ userId: A })),
      () => t.as(B)(() => t.service.removeMember({ userId: B })),
    ];
    const said = await Promise.all(refused.map((ask) => ask().then(() => 'not refused', (err: AppError) => err.message)));
    expect(said).toEqual([
      'there is no such user',
      'this person is already a member of this workspace',
      "this person isn't a member of this workspace",
      "the last owner of this workspace can't be removed: make another member an owner first",
      'no role in this workspace was resolved for this request',
    ]);
  });

  it('the last owner stays whatever the case of the id sent (ids are normalised where they come in)', async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    await expect(t.as(A, 'owner')(() => t.service.removeMember({ userId: A.toUpperCase() }))).rejects.toMatchObject({ code: 'last_owner' });
    await expect(t.as(A, 'owner')(() => t.service.changeRole({ userId: A.toUpperCase(), role: 'member' }))).rejects.toMatchObject({
      code: 'last_owner',
    });
    await expect(t.as(A, 'owner')(() => t.service.addMember({ userId: 'not-an-id', role: 'member' }))).rejects.toMatchObject({
      code: 'bad_user_id',
    });
  });

  it("the target's membership is read inside the change's transaction, and the rights judged on it", async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    await t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }));
    // B became an owner after an admin's request started: the admin's remove is judged on the locked row, and refused.
    t.memberships.find((m) => m.userId === B)!.role = 'owner';
    t.lockedIn.length = 0;
    await expect(t.as(A, 'admin')(() => t.service.removeMember({ userId: B }))).rejects.toBeInstanceOf(ForbiddenError);
    expect(t.lockedIn).toEqual([TX]);
  });

  it("a request with no workspace is told what the configured source wants", async () => {
    const t = setup();
    await expect(withRequester({ userId: A, roles: ['owner'] }, () => t.service.addMember({ userId: B, role: 'member' }))).rejects.toThrow(
      'name the workspace somehow',
    );
  });

  it('anyone may leave; nobody signed in is unauthorized; an unknown role is refused', async () => {
    const t = setup();
    await withRequester({ userId: A }, () => t.service.createWorkspace({ name: 'Acme', slug: 'acme' }));
    await t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'member' }));
    await t.as(B, 'member')(() => t.service.removeMember({ userId: B }));
    await expect(withRequester({}, () => t.service.listMine())).rejects.toMatchObject({ status: 401, code: 'unauthenticated' });
    // A key with a role is somebody, and no person who could have a workspace.
    await expect(withRequester({ roles: ['member'] }, () => t.service.listMine())).rejects.toMatchObject({ status: 403, code: 'person_required' });
    await expect(t.as(A, 'owner')(() => t.service.addMember({ userId: B, role: 'boss' }))).rejects.toThrow(/isn't a role/);
  });
});

describe('the new errors carry Nest bodies', () => {
  it('401, 403, 409', () => {
    expect(errorBody(new UnauthorizedError('nobody is signed in'))).toEqual({ message: 'nobody is signed in', error: 'Unauthorized', statusCode: 401 });
    expect(errorBody(new ForbiddenError('no'))).toEqual({ message: 'no', error: 'Forbidden', statusCode: 403 });
    expect(errorBody(new ConflictError('last', { code: 'last_owner' }))).toEqual({
      statusCode: 409,
      error: 'Conflict',
      code: 'last_owner',
      message: 'last',
    });
  });
});
