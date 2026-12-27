/**
 * For this repo's own tests of what a service does (ACCESS-2c-2): the same service, with each call made as whoever is asking
 * already and holding these permissions. Their tenant and their user stay, so a test of what a caller sees keeps its own
 * requesters, and none of its calls change.
 *
 * Not for an app: one that wrapped its service with it would pass a test of a job's step that forgot to say who it runs as.
 * An app's tests say who is asking, around the call (`asActor`, `runtime/access/testing.ts`).
 */
import { TENANT_LEVEL } from '../runtime/access/names';
import { tryGetRequester, withRequester } from '../runtime/base-classes/tenant-context';

export function acting<S extends object>({ holds }: { readonly holds: readonly string[] }, service: S): S {
	const grants = new Map(holds.map((permission) => [permission, new Set([TENANT_LEVEL])]));
	return new Proxy(service, {
		get(target, property) {
			// On the service itself, so what it calls of its own is asked under the same requester and wrapped once.
			const value = Reflect.get(target, property, target) as unknown;
			if (typeof value !== 'function') return value;
			return (...args: unknown[]) => withRequester({ ...tryGetRequester(), grants }, () => value.apply(target, args) as unknown);
		},
	});
}
