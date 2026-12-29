/**
 * A `WorkspaceService` over in-memory rows (ID-1), for the runtime's unit tests: what each write invalidated and
 * evicted, and which transaction each lock was read in. The smoke's Postgres leg runs the real thing.
 */
import { WorkspaceService, type MembershipRecord, type MembershipRows } from '../../../../../runtime/subsystems/identity/core';
import { requireRequester, withRequester } from '../../../../../runtime/base-classes/tenant-context';
import { MissingReferenceError } from '../../../../../runtime/db-constraint-errors';

export const W = '11111111-1111-4111-8111-111111111111';
/** The second workspace made. */
export const W2 = '22222222-2222-4222-8222-222222222222';
export const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
/** The transaction every change runs in. */
export const TX = { tx: true };

export function fakeWorkspaces() {
  const users = new Set([A, B]);
  const workspaces: Array<{ id: string; name: string; slug: string }> = [];
  const memberships: MembershipRecord[] = [];
  let n = 0;
  const invalidated: string[] = [];
  const evicted: string[] = [];
  const lockedIn: unknown[] = [];
  let failCreate: unknown = null;
  /** The users as their reference shape, plus the email `ownRow` alone reads. */
  const profiles = new Map([
    [A, { id: A, displayName: 'Ann', email: 'ann@example.test' }],
    [B, { id: B, displayName: null, email: 'bob@example.test' }],
  ]);
  /** The workspaces `memberRows` was read for, one entry a statement. */
  const listedFor: string[] = [];
  const rows: MembershipRows = {
    create: async (input) => {
      if (failCreate) throw failCreate;
      // As the repository asks (REF-2): a membership names a workspace only for somebody who can read it, inside the one they name.
      const { tenantScope, tenantId } = requireRequester();
      if (tenantScope !== 'all' && input.workspaceId !== tenantId) throw new MissingReferenceError('workspace_id', String(input.workspaceId), 'workspaces');
      const m = { id: `m${++n}`, ...input } as MembershipRecord;
      memberships.push(m);
      return m;
    },
    update: async (id, input) => Object.assign(memberships.find((m) => m.id === id)!, input),
    delete: async (id) => memberships.splice(memberships.findIndex((m) => m.id === id), 1)[0] ?? null,
    findByWorkspaceIdAndUserId: async (w, u) => memberships.find((m) => m.workspaceId === w && m.userId === u) ?? null,
    findByUserId: async (u) => memberships.filter((m) => m.userId === u),
    findByWorkspaceId: async (w) => memberships.filter((m) => m.workspaceId === w),
  };
  /** As the user repository scopes a person (`seen_through`, PEOPLE-1): themselves, a member of the workspace named, or anybody inside `withAllTenants`. */
  const sees = (id: string): boolean => {
    const { tenantScope, tenantId, userId } = requireRequester();
    return tenantScope === 'all' || userId === id || memberships.some((m) => m.userId === id && m.workspaceId === tenantId);
  };
  const service = new WorkspaceService({
    db: { transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(TX) } as never,
    workspaces: {
      create: async (input) => {
        const w = { id: workspaces.length === 0 ? W : W2, ...input };
        workspaces.push(w);
        return w;
      },
      // As the repository scopes them (TEN-2): the one the request names, or all of them inside `withAllTenants`.
      findByIds: async (ids) => {
        const { tenantScope, tenantId } = requireRequester();
        return workspaces.filter((w) => ids.includes(w.id) && (tenantScope === 'all' || w.id === tenantId));
      },
    },
    memberships: rows,
    users: { findById: async (id) => (users.has(id) && sees(id) ? { id } : null) },
    memberRows: async (w) => {
      listedFor.push(w);
      return memberships
        .filter((m) => m.workspaceId === w)
        .map((m) => {
          const profile = profiles.get(m.userId);
          return { user: profile && sees(m.userId) ? { id: m.userId, displayName: profile.displayName } : null, role: m.role };
        });
    },
    ownRow: async (u) => (sees(u) ? (profiles.get(u) ?? null) : null),
    cache: {
      invalidate: async (k) => void invalidated.push(`${k.principalId}:${k.workspaceId}`),
      evict: (k) => void evicted.push(`${k.principalId}:${k.workspaceId}`),
    },
    workspaceSource: { instead: 'name the workspace somehow' },
    membershipForUpdate: async (w, u, tx) => {
      lockedIn.push(tx);
      return memberships.find((m) => m.workspaceId === w && m.userId === u) ?? null;
    },
    ownersForUpdate: async (w, tx) => {
      lockedIn.push(tx);
      return memberships.filter((m) => m.workspaceId === w && m.role === 'owner').map((m) => m.userId);
    },
  });
  /** Run as this user of W, with these roles there. */
  const as = (userId: string, ...roles: string[]) => <T>(fn: () => Promise<T>) => withRequester({ userId, tenantId: W, roles }, fn);
  return { service, memberships, profiles, listedFor, invalidated, evicted, lockedIn, as, failWith: (err: unknown) => (failCreate = err) };
}
