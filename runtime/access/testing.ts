/**
 * For tests (ACCESS-2a): an actor that holds what the test says, with no role source and no config; an access step to
 * build a bus, a runner or a jobs engine with; and a check that a service's every method asks (ACCESS-2c-2). Not in
 * `index.ts`: no app loads it by accident.
 */
import { withRequester, type RequesterContext } from '../base-classes/tenant-context';
import { ForbiddenError } from '../errors';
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

// `any` is no method: `analytics` is typed so, and every service would owe a row for it.
type IsAny<T> = 0 extends 1 & T ? true : false;
type PublicMethods<S> = {
  [K in keyof S]-?: IsAny<S[K]> extends true ? never : NonNullable<S[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof S];
// `inTransaction` (PART-4) reads and writes nothing itself: what runs in it asks for itself.
type AsksNothing = 'inTransaction';

/** One row for each public method of `S`, with arguments to call it with. A method without a row doesn't compile. */
export type Calls<S> = { readonly [K in Exclude<PublicMethods<S>, AsksNothing>]: readonly unknown[] };

/**
 * Calls each method as somebody who holds nothing, and throws naming every one that did anything but refuse them. Build the
 * service over `untouched` parts: a method that reads or writes before it asks then fails by name. One that has to read
 * first, because its permission depends on the row, gets a stub.
 *
 *   await assertEveryMethodAsks(new ProjectService(untouched('projects')), { archive: ['id'], findById: ['id'], … });
 */
export async function assertEveryMethodAsks<S extends object>(service: S, calls: Calls<S>): Promise<void> {
  const rows = Object.entries(calls) as [string, readonly unknown[]][];
  const wrong: string[] = [];
  for (const [name, args] of rows) {
    const did = await asActor({ holds: [] }, async () => {
      const method = (service as Record<string, unknown>)[name];
      if (typeof method !== 'function') return 'is no method of it';
      try {
        // Inside the `try`: a method that isn't `async` refuses by throwing.
        await method.apply(service, [...args]);
        return 'answered';
      } catch (err: unknown) {
        if (err instanceof ForbiddenError && err.code === 'not_granted') return null;
        return `failed before it asked: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
    if (did !== null) wrong.push(`${name}: ${did}`);
  }
  if (rows.length === 0) wrong.push('no method was given');
  if (wrong.length > 0) {
    throw new Error(
      `${service.constructor.name}: somebody who holds no permission was not refused.\n  ${wrong.join('\n  ')}\n` +
        "Start each with this.access.require('<permission>'), or this.requireRead() for a read.",
    );
  }
}

/** What an `untouched` part throws. */
export class TouchedError extends Error {
  override readonly name = 'TouchedError';
}

/** A repository or a port that throws when anything on it is touched, naming what. */
export function untouched<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, property) {
      // Asked by an `await`, and by whoever prints it: neither is the code under test.
      if (property === 'then' || typeof property === 'symbol') return undefined;
      throw new TouchedError(`${name}.${property} was touched`);
    },
  });
}
