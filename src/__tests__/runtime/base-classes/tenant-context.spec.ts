/**
 * TEN-1 (#585) — the tenant axis of the requester ALS (ADR-042).
 *
 * The three-state contract is the load-bearing part, and it is the part
 * ADR-042's sketch got wrong: a context that carries NO tenant must throw, not
 * return `undefined`. `undefined` would flow into the predicate,
 * produce no filter, and read the union of every tenant — the exact failure the
 * feature exists to prevent, arriving silently.
 */
import { describe, expect, it } from 'bun:test';

import {
  MissingTenantIdError,
  NO_TENANT,
  SYSTEM_ACTOR_ID,
  getTenantId,
  requireRequester,
  tryGetRequester,
  withAllTenants,
  withNoRequester,
  withOrgScope,
  withRequester,
  withSuperuserScope,
  withTenantScope,
  withUserScope,
  isTheAppItself,
  systemActor,
  type RequesterContext,
} from '../../../../runtime/base-classes/tenant-context';
import { SYSTEM_ROLE } from '../../../../runtime/access/names';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';
import { grantedLevels, MissingGrantsError } from '../../../../runtime/access';
import { testAccess } from '../../../../runtime/access/testing';
import { tenantRunScope } from '../../../../runtime/subsystems/jobs/tenant-run-scope';

const OWNER = 'WidgetRepository';

describe('getTenantId — three states', () => {
  it('no context at all → throws (missing boundary)', () => {
    expect(() => getTenantId(OWNER)).toThrow(
      /No requester context active/,
    );
  });

  it('a context with no tenantId → MissingTenantIdError, NOT undefined', async () => {
    await withRequester({ userId: 'u1', organizationId: null }, async () => {
      expect(() => getTenantId(OWNER)).toThrow(MissingTenantIdError);
    });
  });

  it('the error names the repository that raised it', async () => {
    await withRequester({ userId: 'u1', organizationId: null }, async () => {
      try {
        getTenantId(OWNER);
        throw new Error('expected a throw');
      } catch (err) {
        expect(err).toBeInstanceOf(MissingTenantIdError);
        expect((err as MissingTenantIdError).owner).toBe(OWNER);
        expect((err as Error).message).toContain(OWNER);
        expect((err as Error).name).toBe('MissingTenantIdError');
      }
    });
  });

  it('a tenant string passes', async () => {
    await withRequester(
      { userId: 'u1', organizationId: null, tenantId: 't-a' },
      async () => {
        expect(getTenantId(OWNER)).toBe('t-a');
      },
    );
  });

  it('an explicit null passes — cross-tenant background work is legal', async () => {
    await withRequester(
      { userId: 'u1', organizationId: null, tenantId: null },
      async () => {
        expect(getTenantId(OWNER)).toBeNull();
      },
    );
  });
});

describe('withNoRequester — an entry point starts as nobody', () => {
  it('inside a context there is none, across an await, and the context is back after it', async () => {
    await withRequester({ userId: 'u1', tenantId: 't-a' }, async () => {
      await withNoRequester(async () => {
        expect(tryGetRequester()).toBeUndefined();
        await new Promise((r) => setTimeout(r, 1));
        expect(tryGetRequester()).toBeUndefined();
        // No way out of a scope: a scoped table throws, and so do the hatches.
        expect(() => getTenantId(OWNER)).toThrow(/No requester context active/);
        expect(() => withAllTenants(async () => 1)).toThrow(/No requester context active/);
      });
      expect(requireRequester().userId).toBe('u1');
    });
  });

  it('a lazy query it returns is built inside, as in withRequester', async () => {
    const lazy: PromiseLike<string> = {
      then: (done) => Promise.resolve(done!(tryGetRequester()?.userId ?? 'nobody')) as never,
    };
    expect(await withRequester({ userId: 'u1' }, () => withNoRequester(() => lazy))).toBe('nobody');
  });
});

describe('escape hatches', () => {
  it('withTenantScope swaps the tenant and keeps the user identity', async () => {
    await withRequester(
      { userId: 'u1', organizationId: 'org-1', tenantId: 't-a' },
      async () => {
        await withTenantScope('t-b', async () => {
          const ctx = requireRequester();
          expect(ctx.tenantId).toBe('t-b');
          expect(ctx.userId).toBe('u1');
          expect(ctx.organizationId).toBe('org-1');
          expect(ctx.tenantScope).toBe('tenant');
        });
        // The outer context is untouched once the callback returns.
        expect(requireRequester().tenantId).toBe('t-a');
      },
    );
  });

  it('withTenantScope(null) selects the null partition', async () => {
    await withRequester(
      { userId: 'u1', organizationId: null, tenantId: 't-a' },
      async () => {
        await withTenantScope(null, async () => {
          expect(getTenantId(OWNER)).toBeNull();
        });
      },
    );
  });

  it('withAllTenants sets tenantScope: all and keeps the tenant readable', async () => {
    await withRequester(
      { userId: 'u1', organizationId: null, tenantId: 't-a' },
      async () => {
        await withAllTenants(async () => {
          const ctx = requireRequester();
          expect(ctx.tenantScope).toBe('all');
          expect(ctx.tenantId).toBe('t-a');
        });
      },
    );
  });

  // Both hatches read `requireRequester()` while building the new context, so
  // they throw SYNCHRONOUSLY rather than returning a rejected promise — the
  // same shape as calling `requireRequester()` directly. A caller that only
  // attaches `.catch()` would miss it, which is why it is pinned here.
  it('withTenantScope requires an outer context — a boundary is still a boundary', () => {
    expect(() => withTenantScope('t-b', async () => 1)).toThrow(
      /No requester context active/,
    );
  });

  it('withAllTenants requires an outer context', () => {
    expect(() => withAllTenants(async () => 1)).toThrow(
      /No requester context active/,
    );
  });

  it('withAllTenants nested inside withTenantScope keeps the inner tenant', async () => {
    await withRequester(
      { userId: 'u1', organizationId: null, tenantId: 't-a' },
      async () => {
        await withTenantScope('t-b', async () => {
          await withAllTenants(async () => {
            expect(requireRequester().tenantId).toBe('t-b');
            expect(requireRequester().tenantScope).toBe('all');
          });
        });
      },
    );
  });
});

describe('propagation', () => {
  it('the tenant survives an await boundary', async () => {
    await withRequester(
      { userId: 'u1', organizationId: null, tenantId: 't-a' },
      async () => {
        await new Promise((r) => setTimeout(r, 1));
        expect(tryGetRequester()?.tenantId).toBe('t-a');
      },
    );
  });

  it('leaves no context behind once the callback returns', async () => {
    await withRequester(
      { userId: 'u1', organizationId: null, tenantId: 't-a' },
      async () => undefined,
    );
    expect(tryGetRequester()).toBeUndefined();
  });
});

describe('what a scope helper does to the actor (ACCESS-2a)', () => {
  const grants = new Map([['task.read', new Set(['tenant'])]]);
  const actor = { userId: 'u1', kind: 'agent' as const, tenantId: 't-a', roles: ['owner'], grants };
  const inside = (enter: (fn: () => unknown) => Promise<unknown>) => withRequester(actor, () => enter(() => requireRequester()));

  it('withTenantScope and withAllTenants move the rows, and keep who is asking: roles, kind and grants', async () => {
    expect(await inside((fn) => withTenantScope('t-b', fn))).toEqual({ ...actor, tenantId: 't-b', tenantScope: 'tenant' });
    expect(await inside((fn) => withAllTenants(fn))).toEqual({ ...actor, tenantScope: 'all' });
  });

  it('withUserScope, withOrgScope and withSuperuserScope build a new requester: none of the outer actor, so a check throws', async () => {
    for (const enter of [
      (fn: () => unknown) => withUserScope('u1', null, fn),
      (fn: () => unknown) => withOrgScope('u1', 'org', ['u1'], fn),
      (fn: () => unknown) => withSuperuserScope('u1', fn),
    ]) {
      const requester = (await inside(enter)) as RequesterContext;
      expect([requester.roles, requester.kind, requester.grants]).toEqual([undefined, undefined, undefined]);
      expect(() => grantedLevels(requester, 'task.read')).toThrow(MissingGrantsError);
    }
  });
});

describe('systemActor (ACCESS-2a)', () => {
  it("is the app's own work, in one tenant: the sentinel id, the system role, every user's rows, no grants yet", () => {
    expect(JSON.parse(JSON.stringify(systemActor('t-a')))).toEqual({
      userId: SYSTEM_ACTOR_ID,
      kind: 'system',
      roles: [SYSTEM_ROLE],
      organizationId: null,
      scope: 'superuser',
      tenantId: 't-a',
    });
    expect(systemActor(null).tenantId).toBeNull();
  });

  it('no tenant named is not the null partition: there is no tenant key, so a scoped repository throws', async () => {
    expect('tenantId' in systemActor(undefined)).toBe(false);
    expect(systemActor(null)).toHaveProperty('tenantId', null);
    expect(() => getTenantId('strict', 'TaskRepository')).toThrow();
    await withRequester(systemActor(undefined), () => {
      expect(() => getTenantId('strict', 'TaskRepository')).toThrow(MissingTenantIdError);
    });
  });

  it("reads a run's two words, which are strings, and takes any other string as a tenant", () => {
    expect(systemActor(SYSTEM_TENANT)).toEqual(systemActor(null));
    expect(systemActor(NO_TENANT)).toEqual(systemActor(undefined));
    expect(systemActor('__system').tenantId).toBe('__system');
    expect(NO_TENANT).not.toBe(SYSTEM_TENANT);
  });

  it("is what a job run enters as, with what the role holds; the run's words are the actor's to read", async () => {
    const access = testAccess({ grants: { system: { 'task.read': ['tenant'] } } });
    const as = (tenantId: string) => tenantRunScope(access)({ tenantId } as never, async () => requireRequester());
    const grants = new Map([['task.read', new Set(['tenant'])]]);
    expect(await as('t-a')).toEqual({ ...systemActor('t-a'), grants });
    expect(await as(SYSTEM_TENANT)).toEqual({ ...systemActor(null), grants });
    expect(await as(NO_TENANT)).toEqual({ ...systemActor(undefined), grants });
  });
});

describe("a run's words for having no tenant are read at the one door (ACCESS-2b-1)", () => {
  const access = testAccess();
  const tenantIn = () => {
    const who = requireRequester();
    return 'tenantId' in who ? who.tenantId : 'none named';
  };
  /** Every call a job's step can hand its own run's `tenantId` to. */
  const DOORS: Array<[string, (tenantId: string) => Promise<unknown>]> = [
    ['nothing: the actor the engine set', async () => tenantIn()],
    ['access.runAs, for a person', (tenantId) => access.runAs({ userId: 'u', tenantId, roles: ['member'] }, tenantIn)],
    ['access.runAs(systemActor(…))', (tenantId) => access.runAs(systemActor(tenantId), tenantIn)],
    ['withTenantScope', (tenantId) => withTenantScope(tenantId, tenantIn)],
    ['withRequester', (tenantId) => withRequester({ userId: 'u', tenantId }, tenantIn)],
  ];

  it.each(DOORS)('%s', async (_door, enter) => {
    const inARunOf = (tenantId: string) => tenantRunScope(access)({ tenantId } as never, () => enter(tenantId));
    expect(await Promise.all([inARunOf('t-a'), inARunOf(SYSTEM_TENANT), inARunOf(NO_TENANT)])).toEqual(['t-a', null, 'none named']);
  });

  it('a role source is asked about the tenant, never about the word', async () => {
    expect((await access.withGrants({ userId: 'u', tenantId: SYSTEM_TENANT, roles: [] })).tenantId).toBeNull();
    expect('tenantId' in (await access.withGrants({ userId: 'u', tenantId: NO_TENANT, roles: [] }))).toBe(false);
  });
});

describe('isTheAppItself (ACCESS-2b-1)', () => {
  it('only what systemActor made, and what was copied from it in code', async () => {
    const actor = systemActor('t');
    expect(isTheAppItself(actor)).toBe(true);
    expect(isTheAppItself({ ...actor, tenantId: 'other' })).toBe(true);
    expect(await withRequester(actor, () => withTenantScope('other', () => isTheAppItself(requireRequester())))).toBe(true);
    // And entered where an admin acts as somebody, which adds who is really there and changes nothing else.
    const entered = await withRequester({ userId: 'ben', actedBy: 'admin' }, () => withRequester(actor, () => requireRequester()));
    expect([isTheAppItself(entered), entered]).toEqual([true, { ...actor, actedBy: 'admin' }]);
  });

  it('nothing a sign-in can build: not a copy of every field it shows, nor the actor itself sent and read back', () => {
    expect(isTheAppItself({ userId: SYSTEM_ACTOR_ID, kind: 'system', roles: [SYSTEM_ROLE], organizationId: null, scope: 'superuser' })).toBe(false);
    expect(isTheAppItself(JSON.parse(JSON.stringify(systemActor('t'))))).toBe(false);
  });
});

describe('SYSTEM_ACTOR_ID', () => {
  it('is a stable sentinel that cannot collide with a real user id', () => {
    expect(SYSTEM_ACTOR_ID).toBe('__system__');
  });
});
