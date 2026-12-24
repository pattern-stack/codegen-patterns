/**
 * A process of its own for `hono.spec.ts`: the runtime's app on `@hono/node-server`, as the scaffolded `main.ts` serves it,
 * or with `wrapped` as a `main.ts` does that puts something of its own around `fetch`.
 */
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { useNestBodyLimit, useNestFallbacks } from '../../../../../runtime/http/hono';

const app = new Hono();
useNestBodyLimit(app);
app.get('/ok', (c) => c.text('ok'));
// Who is asking takes a moment to say, as a real sign-in does.
app.post('/signed-in-only', async (c) => {
	await new Promise((resolve) => setTimeout(resolve, 5));
	return c.text('who are you?', 401);
});
useNestFallbacks(app);
const fetch = process.argv[2] === 'wrapped' ? (request: Request) => app.fetch(request) : app.fetch;
serve({ fetch, port: 0, hostname: '127.0.0.1' }, ({ port }) => console.log(`port ${port}`));
