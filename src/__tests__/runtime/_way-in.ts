/**
 * A way in as `createApp` mounts it: who is asking first, once for the request, then the handler. `requester` null: an app
 * with no port.
 */
import { Hono } from 'hono';
import type { GrantResolver } from '../../../runtime/access';
import { mountWayIn, useNestFallbacks, whoIsAsking } from '../../../runtime/http/hono';
import type { RequesterPort, WayInHandler } from '../../../runtime/requester';

export function servedWayIn(
	handler: WayInHandler,
	{ path, requester, access, prefix = '' }: { path: string; requester: RequesterPort | null; access: GrantResolver; prefix?: string },
): (request: Request) => Promise<Response> {
	const app = new Hono();
	app.use('*', whoIsAsking(requester, access));
	mountWayIn(app, { path, prefix, handler });
	useNestFallbacks(app);
	return async (request) => await app.fetch(request);
}
