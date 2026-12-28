/**
 * The workspace commands (ID-1b): each input checked by its schema before the service sees it, and each thing the
 * service refuses coming back as a refusal (never a throw), with the reason and the Nest body. The smoke's Postgres
 * leg runs them through `<generated>/commands.ts` against a real database.
 */
import { describe, expect, it } from 'bun:test';

import {
  WORKSPACE_SOURCES,
  WORKSPACE_SOURCE_NAMES,
  workspaceCommandsFor,
  type WorkspaceCommandApis,
} from '../../../../../runtime/subsystems/identity/core';
import { WORKSPACE_EXPOSE } from '../../../../../runtime/subsystems/identity/names';
import { withRequester } from '../../../../../runtime/base-classes/tenant-context';
import { TENANT_LEVEL } from '../../../../../runtime/access/names';
import { SUCCESS_STATUS, invokeCommand } from '../../../../../runtime/commands';
import { allOnApis, type Command } from '@pattern-stack/wiring/commands';

import { A, B, W, fakeWorkspaces } from './fake-workspaces';

const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

/** Any workspace command, its input and result loosely typed (as `<generated>/commands.ts` holds them). */
type AnyCommand = Command<WorkspaceCommandApis>;

/** A project's own limits (its `workspace.yaml`'s), smaller than the shipped ones, so the test sees them used. */
const LIMITS = { name: 40, slug: 12 };
const COMMANDS = workspaceCommandsFor({ source: WORKSPACE_SOURCES.header(), limits: LIMITS });
const named = (name: string): AnyCommand => COMMANDS.find((c) => c.name === name)!;
const workspaceCreateCommand = named('workspace create');
const workspaceListMineCommand = named('workspace list-mine');
const membershipAddCommand = named('membership add');
const membershipChangeRoleCommand = named('membership change-role');
const membershipRemoveCommand = named('membership remove');
const membershipListCommand = named('membership list');
const userMeCommand = named('user me');

/** What a requester granted `membership.list_members` carries. */
const MAY_LIST = new Map([['membership.list_members', new Set([TENANT_LEVEL])]]);

/** A fake workspaces module with A owning W; `as(who, role)` runs a command as that member of W. */
const setup = async () => {
  const t = fakeWorkspaces();
  const apis = { service: t.service };
  await withRequester({ userId: A }, () => invokeCommand(workspaceCreateCommand, apis, { name: 'Acme', slug: 'acme' }, {}));
  const as = (userId: string, role: string) => (command: AnyCommand, raw: unknown) =>
    withRequester({ userId, tenantId: W, roles: [role] }, () => invokeCommand(command, apis, raw, {}));
  return { ...t, apis, as };
};

describe('where the workspace commands are offered (ADR-051)', () => {
  it('each carries its row, and the rows are in the list\'s order, which the generated router counts on', () => {
    expect(COMMANDS.map((c) => c.name)).toEqual(Object.keys(WORKSPACE_EXPOSE) as never);
    for (const command of COMMANDS) expect(command.expose).toEqual(WORKSPACE_EXPOSE[command.name as keyof typeof WORKSPACE_EXPOSE]);
  });

  it('a command that changes who is a member is not offered to an agent', () => {
    expect(COMMANDS.filter((c) => c.expose.mcp !== undefined).map((c) => c.name as string)).toEqual(['workspace create', 'workspace list-mine', 'membership list', 'user me']);
    expect(COMMANDS.every((c) => c.expose.trpc !== undefined)).toBe(true);
  });
});

describe('the workspace commands', () => {
  it('seven, each named, with an effect a caller can trust', () => {
    expect(COMMANDS.map((c) => [c.name, c.effect])).toEqual([
      ['workspace create', 'side-effect'],
      ['workspace list-mine', 'read'],
      ['membership add', 'side-effect'],
      ['membership change-role', 'idempotent'],
      ['membership remove', 'side-effect'],
      ['membership list', 'read'],
      ['user me', 'read'],
    ]);
  });

  it("each is routed: the workspace at the root, a membership change under the source's prefix", () => {
    const routes = (prefix: string) =>
      workspaceCommandsFor({ source: { routePrefix: prefix }, limits: LIMITS }).map((c) => `${c.http.verb} ${c.http.path} ${c.http.success}`);
    expect(routes(WORKSPACE_SOURCES.header().routePrefix)).toEqual([
      'POST /workspaces 201',
      'GET /workspaces/mine 200',
      'POST /memberships 201',
      'PATCH /memberships/:userId 200',
      'DELETE /memberships/:userId 204',
      'GET /memberships 200',
      'GET /users/me 200',
    ]);
    expect(routes(WORKSPACE_SOURCES.path().routePrefix).slice(2)).toEqual([
      'POST /w/:workspaceId/memberships 201',
      'PATCH /w/:workspaceId/memberships/:userId 200',
      'DELETE /w/:workspaceId/memberships/:userId 204',
      'GET /w/:workspaceId/memberships 200',
      // Who you are is at the root, whatever names the workspace.
      'GET /users/me 200',
    ]);
  });

  it("every source's routes: under identity's own segments, binding only input fields, filed under the segment, the status its verb's", () => {
    for (const name of WORKSPACE_SOURCE_NAMES) {
      const source = WORKSPACE_SOURCES[name]();
      for (const c of workspaceCommandsFor({ source, limits: LIMITS })) {
        const own = c.http.path.startsWith(source.routePrefix) ? c.http.path.slice(source.routePrefix.length) : c.http.path;
        // Identity's own plurals, which no other entity can take.
        expect(['workspaces', 'memberships', 'users']).toContain(own.split('/')[1]!);
        expect(c.http.tag).toBe(own.split('/')[1]!);
        const fields = Object.keys((c.input as unknown as { shape: Record<string, unknown> }).shape);
        for (const p of c.http.binding.path) {
          expect(fields).toContain(p);
          expect(c.http.path).toContain(`/:${p}`);
        }
        expect(c.http.success).toBe(SUCCESS_STATUS[c.http.verb]);
        // A command with input fields takes them from the body or the path, never neither.
        const bound = new Set([...c.http.binding.path, ...(c.http.binding.body ? fields : [])]);
        expect(fields.every((f) => bound.has(f))).toBe(true);
      }
    }
  });

  it('re-targeted onto a larger app (as the commands table does), each keeps its binding', () => {
    const outer = allOnApis(COMMANDS, (app: { workspaces: WorkspaceCommandApis }) => app.workspaces);
    expect(outer.map((c) => (c as { http?: { path: string } }).http?.path)).toEqual([
      '/workspaces',
      '/workspaces/mine',
      '/memberships',
      '/memberships/:userId',
      '/memberships/:userId',
      '/memberships',
      '/users/me',
    ]);
  });

  it("workspace create checks the project's limits, as given: one over is invalid-input, at the limit is accepted", async () => {
    const t = await setup();
    const create = (slug: string) => withRequester({ userId: A }, () => invokeCommand(workspaceCreateCommand, t.apis, { name: 'N', slug }, {}));
    const over = await create('s'.repeat(LIMITS.slug + 1));
    expect(over.ok ? null : over.refusal.reason).toBe('invalid-input');
    expect((await create('s'.repeat(LIMITS.slug))).ok).toBe(true);
  });

  it('create, list, add, change and remove, through invokeCommand', async () => {
    const t = await setup();
    expect(await withRequester({ userId: A }, () => invokeCommand(workspaceListMineCommand, t.apis, {}, {}))).toEqual({
      ok: true,
      result: [{ workspace: { id: W, name: 'Acme', slug: 'acme' }, role: 'owner' }],
    });
    const added = await t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' });
    expect(added).toMatchObject({ ok: true, result: { workspaceId: W, userId: B, role: 'member' } });
    expect(await t.as(A, 'owner')(membershipChangeRoleCommand, { userId: B, role: 'admin' })).toMatchObject({
      ok: true,
      result: { userId: B, role: 'admin' },
    });
    expect(await t.as(A, 'owner')(membershipRemoveCommand, { userId: B })).toEqual({ ok: true, result: undefined });
    expect(t.memberships.map((m) => m.userId)).toEqual([A]);
  });

  it("an input its schema refuses never reaches the service: it's invalid-input, naming the field", async () => {
    const t = await setup();
    const cases: Array<[AnyCommand, unknown, string]> = [
      [workspaceCreateCommand, { name: '', slug: 'x' }, 'name'],
      [workspaceCreateCommand, { name: 'x', slug: 's'.repeat(LIMITS.slug + 1) }, 'slug'],
      [membershipAddCommand, { userId: 'not-a-uuid', role: 'member' }, 'userId'],
      [membershipAddCommand, { userId: B, role: 'boss' }, 'role'],
      [membershipChangeRoleCommand, { userId: B }, 'role'],
      [membershipRemoveCommand, {}, 'userId'],
    ];
    for (const [command, raw, field] of cases) {
      const out = await t.as(A, 'owner')(command, raw);
      expect(out.ok).toBe(false);
      if (out.ok) continue;
      expect(out.refusal.reason).toBe('invalid-input');
      expect(JSON.stringify(out.refusal.data)).toContain(field);
    }
    expect(t.memberships.map((m) => m.userId)).toEqual([A]);
  });

  it("what the service refuses is a refusal, with its reason, what to do instead, and the Nest body's code", async () => {
    const t = await setup();
    const refusalOf = async (out: Promise<{ ok: boolean; refusal?: { reason: string; instead: string; data?: Record<string, unknown> } }>) => {
      const o = await out;
      expect(o.ok).toBe(false);
      expect(o.refusal!.instead.length).toBeGreaterThan(0);
      return { reason: o.refusal!.reason, status: o.refusal!.data?.statusCode, code: o.refusal!.data?.code };
    };
    // Nobody signed in.
    expect(await refusalOf(withRequester({}, () => invokeCommand(workspaceCreateCommand, t.apis, { name: 'B', slug: 'b' }, {})))).toMatchObject({
      reason: 'unauthenticated',
      status: 401,
    });
    // A member may add nobody.
    await t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' });
    expect(await refusalOf(t.as(B, 'member')(membershipAddCommand, { userId: C, role: 'member' }))).toMatchObject({
      reason: 'forbidden',
      status: 403,
    });
    // Twice is a conflict; a user who doesn't exist, or isn't a member, is not found.
    expect(await refusalOf(t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' }))).toMatchObject({
      reason: 'conflict',
      status: 409,
      code: 'already_a_member',
    });
    expect(await refusalOf(t.as(A, 'owner')(membershipAddCommand, { userId: C, role: 'member' }))).toMatchObject({
      reason: 'not-found',
      status: 404,
    });
    expect(await refusalOf(t.as(A, 'owner')(membershipRemoveCommand, { userId: C }))).toMatchObject({ reason: 'not-found' });
    // The last owner stays.
    expect(await refusalOf(t.as(A, 'owner')(membershipChangeRoleCommand, { userId: A, role: 'member' }))).toMatchObject({
      reason: 'conflict',
      code: 'last_owner',
    });
    // Without a workspace, a membership change is a bad request that says how to name one.
    const none = await withRequester({ userId: A }, () => invokeCommand(membershipRemoveCommand, t.apis, { userId: B }, {}));
    expect(none).toMatchObject({ ok: false, refusal: { reason: 'bad-request', data: { code: 'workspace_required' } } });
  });

  it('a crash still throws: only a caller\'s mistake is a refusal', async () => {
    const t = await setup();
    t.failWith(new Error('the database went away'));
    await expect(t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' })).rejects.toThrow('the database went away');
  });
});

describe('who is in the workspace, and who am I', () => {
  const listAs = (apis: WorkspaceCommandApis, requester: Parameters<typeof withRequester>[0], raw: unknown = {}) =>
    withRequester(requester, () => invokeCommand(membershipListCommand, apis, raw, {}));
  const meAs = (apis: WorkspaceCommandApis, requester: Parameters<typeof withRequester>[0], raw: unknown = {}) =>
    withRequester(requester, () => invokeCommand(userMeCommand, apis, raw, {}));
  const reason = (outcome: unknown) => (outcome as { refusal?: { reason: string; data: { code?: string } } }).refusal;
  const granted = (userId: string, extra: object = {}) => ({ userId, tenantId: W, roles: ['member'], grants: MAY_LIST, ...extra });

  it('lists each member as their reference shape and role, in one read of the request’s workspace', async () => {
    const t = await setup();
    await t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' });
    const outcome = await listAs(t.apis, granted(A));
    expect(outcome).toMatchObject({
      result: [
        { user: { id: A, displayName: 'Ann' }, role: 'owner' },
        { user: { id: B, displayName: null }, role: 'member' },
      ],
    });
    expect(t.listedFor).toEqual([W]);
    const raw = JSON.stringify(outcome);
    for (const leak of ['@', 'invitedBy', 'workspaceId', 'createdAt']) expect(raw).not.toContain(leak);
  });

  it('refuses, without reading: nobody, no workspace (a superuser too), and no grant', async () => {
    const t = await setup();
    expect(reason(await listAs(t.apis, {}))?.reason).toBe('unauthenticated');
    for (const nowhere of [{ userId: A, roles: [], grants: MAY_LIST }, { userId: A, roles: ['owner'], grants: MAY_LIST, tenantScope: 'all' as const }]) {
      expect(reason(await listAs(t.apis, nowhere))?.data.code).toBe('workspace_required');
    }
    const taken = await listAs(t.apis, granted(A, { roles: ['owner'], grants: new Map() }));
    expect(reason(taken)?.reason).toBe('forbidden');
    expect(t.listedFor).toEqual([]);
  });

  it('takes nothing: an id, a workspace or anything else sent is refused before the service', async () => {
    const t = await setup();
    for (const raw of [{ userId: B }, { workspaceId: B }, { id: B }]) {
      expect(reason(await listAs(t.apis, granted(A), raw))?.reason).toBe('invalid-input');
      expect(reason(await meAs(t.apis, { userId: A }, raw))?.reason).toBe('invalid-input');
    }
    expect(t.listedFor).toEqual([]);
  });

  it('answers the caller alone, in any workspace or none, and needs no grant', async () => {
    const t = await setup();
    for (const requester of [{ userId: A }, { userId: A, tenantId: W, roles: ['member'] }]) {
      expect(await meAs(t.apis, requester)).toMatchObject({ result: { id: A, displayName: 'Ann', email: 'ann@example.test' } });
    }
    expect(await meAs(t.apis, { userId: B })).toMatchObject({ result: { id: B, displayName: null } });
  });

  it('adds somebody who shares no workspace with the caller, and lists them from then on (PEOPLE-1)', async () => {
    const t = await setup();
    expect(await t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' })).toMatchObject({ result: { userId: B } });
    expect((await listAs(t.apis, granted(B)) as { result: unknown[] }).result).toHaveLength(2);
  });

  it('answers somebody just removed, who still names the workspace: they see themselves (PEOPLE-1)', async () => {
    const t = await setup();
    await t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' });
    await t.as(A, 'owner')(membershipRemoveCommand, { userId: B });
    expect(await meAs(t.apis, { userId: B, tenantId: W, roles: ['member'] })).toMatchObject({ result: { id: B } });
  });

  it('leaves a member out whose own row isn’t there to see, and never answers a null user (PEOPLE-1)', async () => {
    const t = await setup();
    await t.as(A, 'owner')(membershipAddCommand, { userId: B, role: 'member' });
    t.profiles.delete(B);
    expect((await listAs(t.apis, granted(A)) as { result: unknown[] }).result).toEqual([{ user: { id: A, displayName: 'Ann' }, role: 'owner' }]);
  });

  it('refuses nobody, a person whose row is gone, and a key with no person', async () => {
    const t = await setup();
    expect(reason(await meAs(t.apis, {}))?.reason).toBe('unauthenticated');
    t.profiles.delete(A);
    expect(reason(await meAs(t.apis, { userId: A }))?.reason).toBe('unauthenticated');
    expect(reason(await meAs(t.apis, { roles: ['system'], tenantId: W }))?.data.code).toBe('person_required');
  });
});
