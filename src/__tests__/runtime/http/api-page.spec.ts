/** The API document's page on Hono (HONO-2): on a real port, under `@hono/node-server`, with the package Nest's own brings. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

import { useApiPage } from '../../../../runtime/http/api-page';
import { NEST_SWAGGER_PLUGINS, tagGroupHeadings } from '../../../../runtime/http/tag-group-headings';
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
			expect(text).toContain(
				'SwaggerUIBundle(Object.assign({"url":"/api/docs-json","dom_id":"#swagger-ui","validatorUrl":null,"docExpansion":"list","persistAuthorization":true}, { plugins: [' +
					`${tagGroupHeadings}] }))`,
			);
			// Nothing in the plugin ends the script it is written into.
			expect(text.match(/<\/script/g)).toHaveLength(2);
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

it('loads, and builds its page, where code from strings is forbidden', () => {
	const dir = mkdtempSync(join(tmpdir(), 'api-page-strict-'));
	try {
		const entry = join(dir, 'entry.ts');
		writeFileSync(
			entry,
			`import { Hono } from '${createRequire(import.meta.url).resolve('hono')}';
import { useApiPage } from '${join(import.meta.dir, '../../../../runtime/http/api-page')}';
import { NEST_SWAGGER_PLUGINS } from '${join(import.meta.dir, '../../../../runtime/http/tag-group-headings')}';
const app = new Hono();
useApiPage(app, { path: '/docs', title: 'x', swaggerUi: '.' });
void (async () => {
	const answer = await app.request('/docs');
	console.log(answer.status, (await answer.text()).includes('tag-group-heading'), NEST_SWAGGER_PLUGINS.length);
})();
`,
		);
		const out = join(dir, 'bundle.mjs');
		const built = spawnSync(process.execPath, ['build', entry, '--target=node', `--outfile=${out}`], { encoding: 'utf8' });
		expect([built.status, built.stderr]).toEqual([0, expect.anything()]);
		const ran = spawnSync('node', ['--disallow-code-generation-from-strings', out], { encoding: 'utf8' });
		expect([ran.status, ran.stdout.trim(), ran.stderr]).toEqual([0, '200 true 2', '']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it('finds the package where the app has it installed', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'api-page-'));
	try {
		mkdirSync(join(dir, 'node_modules'));
		symlinkSync(SWAGGER_UI, join(dir, 'node_modules', 'swagger-ui-dist'));
		for (const file of ['api-page.ts', 'tag-group-headings.ts']) copyFileSync(join(import.meta.dir, '../../../../runtime/http', file), join(dir, file));
		const found = (await import(join(dir, 'api-page.ts'))) as { useApiPage: typeof useApiPage };
		const app = new Hono();
		found.useApiPage(app, { path: '/docs', title: 'x' });
		expect((await app.request('/docs/swagger-ui.css')).status).toBe(200);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("the groups' headings", () => {
	type Element = { type: unknown; props: Record<string, unknown> | null; children: unknown[] };
	const Original = () => null;
	const list = <T>(items: T[]) => ({ find: (of: (item: T) => boolean) => items.find(of), includes: (item: T) => items.includes(item) });
	const map = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });

	/** The plugin, from its own source as the browser gets it, over a page with these tags shown and these groups. */
	function page(shown: string[], groups: Array<{ name: string; tags: string[] }> | undefined) {
		const closed = new Set<string>();
		const plugin = new Function(`return (${tagGroupHeadings})`)() as (system: unknown) => {
			wrapComponents: { OperationTag: (original: unknown) => (props: { tag: string }) => Element };
		};
		const draw = plugin({
			React: { createElement: (type: unknown, props: Element['props'], ...children: unknown[]) => ({ type, props, children }) },
			specSelectors: {
				specJson: () => map({ 'x-tagGroups': groups && list(groups.map((g) => map({ name: g.name, tags: list(g.tags) }))) }),
				taggedOperations: () => ({ keySeq: () => ({ toArray: () => shown }) }),
			},
			getConfigs: () => ({ docExpansion: 'list' }),
			layoutSelectors: { isShown: ([, tag]: string[], byDefault: boolean) => byDefault && !closed.has(tag!) },
			layoutActions: { show: ([, tag]: string[], open: boolean) => void (open ? closed.delete(tag!) : closed.add(tag!)) },
		}).wrapComponents.OperationTag(Original);
		return {
			closed,
			/** The heading over `tag`, `'end'` for the line that ends a group, or null. */
			over(tag: string) {
				const drawn = draw({ tag });
				if (drawn.type === Original) return null;
				const children = drawn.children as Element[];
				expect(children.at(-1)!.type).toBe(Original);
				if (children.length === 2) {
					expect([children[0]!.type, children[0]!.props, children[0]!.children]).toEqual(['hr', { className: 'tag-group-end' }, []]);
					return 'end' as const;
				}
				const button = children[1]!;
				const [name, count] = button.children as [string, Element];
				return { type: button.type, ...button.props, name, count: count.children[0] } as Record<string, unknown> & { onClick: () => void };
			},
			/** The heading over `tag`, which must have one. */
			heading(tag: string) {
				const found = this.over(tag);
				if (found === null || found === 'end') throw new Error(`no heading over ${tag}`);
				return found;
			},
		};
	}
	const groups = [
		{ name: 'Work <b>', tags: ['gone', 'projects', 'tasks'] },
		{ name: 'People', tags: ['customers'] },
		{ name: 'Empty', tags: ['nothing'] },
	];
	const shown = ['projects', 'tasks', 'customers', 'loose', 'stray'];

	it("is above the first tag of a group that the page shows, and above no other that follows it, with the document's name as text", () => {
		const at = page(shown, groups);
		expect(at.over('projects')).toMatchObject({ type: 'button', 'aria-expanded': true, name: 'Work <b>', count: '2 tags' });
		expect(at.over('customers')).toMatchObject({ name: 'People', count: '1 tag' });
		expect([at.over('tasks'), at.over('stray')]).toEqual([null, null]);
	});

	it('ends a group before a tag of no group that follows it, with a line, and no line before a tag of none', () => {
		const at = page(shown, groups);
		expect([at.over('loose'), at.over('stray')]).toEqual(['end', null]);
		expect(page(['loose', 'projects'], groups).over('loose')).toBeNull();
	});

	it("says the group again where the page comes back to it, with the whole group's count and click", () => {
		const at = page(['projects', 'customers', 'tasks', 'loose'], groups);
		expect(['projects', 'customers', 'tasks'].map((tag) => at.heading(tag).name)).toEqual(['Work <b>', 'People', 'Work <b>']);
		expect(at.heading('tasks').count).toBe('2 tags');
		at.heading('tasks').onClick();
		expect([...at.closed]).toEqual(['projects', 'tasks']);
		// The line between two tags of one group, too: the second has its heading again.
		const apart = page(['projects', 'loose', 'tasks'], groups);
		expect([apart.over('loose'), apart.heading('tasks').name]).toEqual(['end', 'Work <b>']);
	});

	it('closes and opens all of its group, and no other', () => {
		const at = page(shown, groups);
		at.heading('projects').onClick();
		expect([...at.closed]).toEqual(['projects', 'tasks']);
		expect(at.heading('projects')['aria-expanded']).toBe(false);
		expect(at.heading('customers')['aria-expanded']).toBe(true);
		at.heading('projects').onClick();
		expect([...at.closed]).toEqual([]);
		// With one of them open it still says open, and closes the rest.
		at.closed.add('projects');
		expect(at.heading('projects')['aria-expanded']).toBe(true);
		at.heading('projects').onClick();
		expect([...at.closed]).toEqual(['projects', 'tasks']);
	});

	it('leaves a document without groups as it is', () => {
		const at = page(shown, undefined);
		expect(shown.map((tag) => at.over(tag))).toEqual([null, null, null, null, null]);
	});

	it("goes to Nest after its own download plugin, as source that Nest's script takes as it is", () => {
		expect(NEST_SWAGGER_PLUGINS).toHaveLength(2);
		expect(String(NEST_SWAGGER_PLUGINS[1])).toBe(tagGroupHeadings);
		expect(String(NEST_SWAGGER_PLUGINS[0])).toContain('return SwaggerUIBundle.plugins.DownloadUrl(system);');
		for (const plugin of NEST_SWAGGER_PLUGINS) expect(String(plugin)).not.toMatch(/\$|<\//);
	});
});
