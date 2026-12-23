/**
 * An actor for a test (ACCESS-2a): a test says what the actor holds, not which role, so it needs no role source and no
 * config. Not in `index.ts`: no app loads it by accident.
 */
import { withRequester, type RequesterContext } from '../base-classes/tenant-context';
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
