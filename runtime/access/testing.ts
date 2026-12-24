/**
 * For tests (ACCESS-2a): an actor that holds what the test says, with no role source and no config; and an access step to
 * build a bus, a runner or a jobs engine with. Not in `index.ts`: no app loads it by accident.
 */
import { withRequester, type RequesterContext } from '../base-classes/tenant-context';
import { createGrantResolver, type GrantResolver, type GrantResolverOptions } from './grant-resolver';
import { TENANT_LEVEL } from './names';

/** Who a test acts as when it doesn't say: a uuid, so it can be stamped on a row. */
export const TEST_ACTOR_ID = '00000000-0000-4000-8000-00000000ac70';

export interface TestActor extends Omit<RequesterContext, 'grants'> {
  /** The permissions the actor holds, each on every row of the tenant. `[]`: somebody who may do nothing. */
  readonly holds: readonly string[];
}

/** Run `fn` as this actor. */
export function asActor<T>(actor: TestActor, fn: () => PromiseLike<T> | T): Promise<T> {
  const { holds, ...requester } = actor;
  const grants = new Map(holds.map((permission) => [permission, new Set([TENANT_LEVEL])]));
  return withRequester({ userId: TEST_ACTOR_ID, ...requester, grants }, fn);
}

/**
 * The access step for a test that builds something the app's own work runs in. `system` is declared and holds nothing,
 * unless the test grants it: `testAccess({ grants: { system: { 'task.read': ['tenant'] } } })`.
 */
export function testAccess(options: Partial<Omit<GrantResolverOptions, 'source'>> = {}): GrantResolver {
  return createGrantResolver({ source: 'config', grants: { system: {} }, defaultRole: null, tenants: false, ...options });
}
