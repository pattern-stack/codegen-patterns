/**
 * The feeds' route on Hono as a person's own app has it: an outer app with `cors()` in front, on `@hono/node-server` as `main.ts`
 * starts it. That server puts a `Response` of its own in place of the global one, and `cors()` copies the answer, so this is a
 * process of its own (`../routes.spec.ts` runs it on Bun and on Node). Prints what each answer says about being kept.
 */
import { serve } from '@hono/node-server';
import { pgTable, uuid } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { TENANT_LEVEL } from '../../../../../runtime/access/names';
import { tableScope, UNSCOPED } from '../../../../../runtime/base-classes/scope-filters';
import { withRequester } from '../../../../../runtime/base-classes/tenant-context';
import { UnauthorizedError } from '../../../../../runtime/errors';
import { useNestFallbacks } from '../../../../../runtime/http/hono';
import { feedRoutes } from '../../../../../runtime/sync/hono';

const quiet = () => {};
Object.assign(console, { error: quiet, warn: quiet });

const stop = new AbortController();
const feeds = { labels: { id: 'labels', scope: tableScope(pgTable('labels', { id: uuid('id').primaryKey() }), UNSCOPED), columns: ['id'], load: 'whole' as const, permissions: ['label.read'] } };
// Electric itself is not asked: nothing listens there, which is a 502 of the gateway's own.
const settings = { electricUrl: 'http://127.0.0.1:1', electricSecret: undefined, electricInsecure: 'true' };
const app = new Hono();
app.route(
	'/',
	feedRoutes({ feeds, settings, stopping: stop.signal }, async (c, next) => {
		if (c.req.query('as') === 'nobody') throw new UnauthorizedError('sign in');
		if (c.req.query('as') === 'a-crash') throw new Error('the database is down');
		await withRequester({ userId: 'ada', grants: new Map([['label.read', new Set([TENANT_LEVEL])]]) }, next);
	}),
);
useNestFallbacks(app);

const front = new Hono().use(cors()).all('*', (c) => app.fetch(c.req.raw, c.env as object));
const server = serve({ fetch: front.fetch, port: 0, hostname: '127.0.0.1' }, async (at) => {
	for (const when of ['serving', 'stopping']) {
		if (when === 'stopping') stop.abort();
		for (const as of ['ada', 'nobody', 'a-crash']) {
			const answer = await fetch(`http://127.0.0.1:${at.port}/sync/shape?feed=labels&offset=-1&as=${as}`, { headers: { origin: 'https://app.example.com' } });
			await answer.text();
			console.log(`${when}, ${as}: ${answer.status} ${answer.headers.get('cache-control')}${answer.headers.get('connection') === 'close' ? ', closed' : ''}`);
		}
	}
	server.close(() => process.exit(0));
	(server as { closeAllConnections?: () => void }).closeAllConnections?.();
});
