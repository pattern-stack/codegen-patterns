/** The API document's page on Hono (HONO-2): on a real port, under `@hono/node-server`, with the package Nest's own brings. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

import { useApiPage } from '../../../../runtime/http/api-page';
import { useAddressCheck, useNestFallbacks } from '../../../../runtime/http/hono';

const nestSwagger = createRequire(import.meta.url).resolve('@nestjs/swagger');
const SWAGGER_UI = dirname(createRequire(nestSwagger).resolve('swagger-ui-dist/package.json'));

async function served(swaggerUi: string | null) {
	const app = new Hono({ strict: false });
	useAddressCheck(app, { settings: { origins: undefined, hosts: undefined }, listenOn: '127.0.0.1' });
	useApiPage(app, { path: '/docs', title: 'Tasks <and> notes', swaggerUi });
	app.get('/docs-json', (c) => c.json({ openapi: '3.0.0', info: { title: 'x', version: '1' }, paths: {} }));
	const mounted = new Hono({ strict: false }).route('/api', app);
	useNestFallbacks(mounted);
	const server = await new Promise<ReturnType<typeof serve>>((ready) => {
		const s: ReturnType<typeof serve> = serve({ fetch: mounted.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => ready(s));
	});
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { get: (at: string, headers: Record<string, string> = {}) => fetch(base + at, { headers }), close: () => new Promise((closed) => server.close(closed)) };
}

describe('with swagger-ui-dist', () => {
	let app: Awaited<ReturnType<typeof served>>;
	beforeAll(async () => {
		app = await served(SWAGGER_UI);
	});
	afterAll(() => app.close());

	it('is a page that asks this app for its files and its document, and nobody else for anything', async () => {
		for (const at of ['/api/docs', '/api/docs/']) {
			const answer = await app.get(at);
			const text = await answer.text();
			expect([answer.status, answer.headers.get('content-type')]).toEqual([200, expect.stringContaining('text/html')]);
			expect(text).toContain('<title>Tasks &lt;and&gt; notes</title>');
			expect(text).toContain('SwaggerUIBundle({"url":"/api/docs-json","dom_id":"#swagger-ui","validatorUrl":null})');
			expect([...text.matchAll(/(?:src|href)="([^"]*)"/g)].map((m) => m[1])).toEqual(['/api/docs/swagger-ui.css', '/api/docs/favicon-32x32.png', '/api/docs/swagger-ui-bundle.js']);
			const policy = answer.headers.get('content-security-policy')!.split('; ');
			expect(policy).toContain("default-src 'self'");
			expect(policy).toContain("frame-ancestors 'self'");
		}
	});

	it('serves those files, each as what it is, and no other file of the package', async () => {
		for (const [name, type] of [['swagger-ui.css', 'text/css'], ['swagger-ui-bundle.js', 'application/javascript'], ['favicon-32x32.png', 'image/png']]) {
			const answer = await app.get(`/api/docs/${name}`);
			expect([name, answer.status, answer.headers.get('content-type')]).toEqual([name, 200, expect.stringContaining(type!)]);
			expect((await answer.arrayBuffer()).byteLength).toBe(Bun.file(join(SWAGGER_UI, name!)).size);
		}
		for (const name of ['package.json', 'index.html', 'swagger-initializer.js', '..%2Fpackage.json', '%2e%2e%2fpackage.json', 'swagger-ui.css.map']) {
			expect([name, (await app.get(`/api/docs/${name}`)).status]).toEqual([name, 404]);
		}
	});

	it('is behind the address check, its files too', async () => {
		for (const at of ['/api/docs', '/api/docs/swagger-ui-bundle.js']) {
			const answer = await app.get(at, { origin: 'https://some-site.example' });
			expect([at, answer.status]).toEqual([at, 403]);
		}
	});
});

describe('without the package', () => {
	it('says which to add, and has no files', async () => {
		const app = await served(null);
		const answer = await app.get('/api/docs');
		expect(answer.status).toBe(200);
		expect(await answer.text()).toContain('needs the <code>swagger-ui-dist</code> package');
		expect((await app.get('/api/docs/swagger-ui.css')).status).toBe(404);
		await app.close();
	});
});

it('finds the package where the app has it installed', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'api-page-'));
	try {
		mkdirSync(join(dir, 'node_modules'));
		symlinkSync(SWAGGER_UI, join(dir, 'node_modules', 'swagger-ui-dist'));
		copyFileSync(join(import.meta.dir, '../../../../runtime/http/api-page.ts'), join(dir, 'api-page.ts'));
		const found = (await import(join(dir, 'api-page.ts'))) as { useApiPage: typeof useApiPage };
		const app = new Hono();
		found.useApiPage(app, { path: '/docs', title: 'x' });
		expect((await app.request('/docs/swagger-ui.css')).status).toBe(200);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
