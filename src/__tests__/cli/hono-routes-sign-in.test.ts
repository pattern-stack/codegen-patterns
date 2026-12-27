/**
 * A generated way in needs somebody signed in, in every Hono app: REST, tRPC, MCP. Where the requester port names nobody, each
 * answers 401, and an app with no port doesn't start. Over the generated `createApp`, on entities nobody owns, with a stand-in
 * database that records what reached it. The Nest half is `generated-routes-sign-in.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Hono } from 'hono';

import { scopedClient } from '../../../runtime/base-classes/scoped-client';
import type { RequesterPort } from '../../../runtime/requester';
import { grantEverything } from '../../../test/_grant-everything';

const REPO = path.resolve(import.meta.dir, '../../..');
setDefaultTimeout(180_000);

const field = (name: string, type = 'string') => `  ${name}: { type: ${type}, required: true }\n`;
/** One of each kind of file that prints routes, and a closed entity, which prints none. No row of any depends on who is asking. */
const ENTITIES: Record<string, string> = {
	note: `entity: { name: note, plural: notes }\nfields:\n${field('title')}queries:\n  - name: search\n    filters:\n      - title\n`,
	lead: `entity: { name: lead, plural: leads, pattern: Integrated }\neav: true\nfields:\n${field('name')}${field('user_id', 'uuid')}`,
	field_definition: `entity: { name: field_definition, plural: field_definitions }\nfields:\n${field('entity_type')}${field('key')}`,
	field_value:
		`entity: { name: field_value, plural: field_values, pattern: Metadata }\neav_value_table: true\neav_definition_table: field_definition\napi: false\ngenerate: { commands: false }\nfields:\n` +
		field('entity_type') + field('entity_id', 'uuid') + field('field_definition_id', 'uuid') + field('user_id', 'uuid') + field('value', 'json'),
	document: 'entity: { name: document, plural: documents }\ndiscriminator: kind\nfields:\n  kind: { type: enum, choices: [memo, report], required: true }\n' + field('title'),
	report: `entity: { name: report, plural: reports }\ninherits: document\nfields:\n${field('quarter')}`,
	person: `entity: { name: person, plural: persons }\nfields:\n${field('name')}`,
	// A link is an entity (PART-3), so its ways in are an entity's. This one keeps what a vendor sent on the server.
	person_note:
		'entity: { name: person_note, plural: person_notes }\nbehaviors: [external_id_tracking]\nfields:\n  type: { type: enum, choices: [wrote, reviewed], required: true }\n' +
		'relationships:\n  person: { type: belongs_to, target: person, foreign_key: person_id }\n  note: { type: belongs_to, target: note, foreign_key: note_id }\n' +
		'unique_indexes:\n  - { fields: [person_id, note_id, type], natural_key: true }\nqueries:\n  - { name: search, filters: [type] }\n',
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hono-routes-sign-in-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const load = (file: string) => import(path.join(root, 'src', file)) as Promise<Record<string, any>>;

/** The guide's port for development, as printed. */
function printedPort(): string {
	const guide = fs.readFileSync(path.join(REPO, 'docs/CONSUMER-SETUP.md'), 'utf8');
	const blocks = [...guide.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map(([, code]) => code!).filter((code) => code.startsWith('// src/requester.ts\n'));
	expect(blocks).toHaveLength(1);
	return blocks[0]!;
}

/** What reached the database. It answers one note to anything about notes alone, and nothing else. */
const statements: string[] = [];
const ID = '00000000-0000-4000-8000-000000000001';
let start: (options?: { requester?: RequesterPort; listenOn?: string }) => Hono;
let guides: RequesterPort;

beforeAll(async () => {
	const write = (name: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	};
	write(
		'codegen.config.yaml',
		'runtime: vendored\ntarget: { database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }\n' +
			'paths:\n  entities: entities\n  backend_src: src\ngenerate: { trpc: true, mcp: true }\nopenapi: { enabled: true }\n',
	);
	for (const [name, yaml] of Object.entries(ENTITIES)) write(`entities/${name}.yaml`, yaml);
	const paths = { '@shared/http/page': [`${REPO}/runtime/http/pagination`], '@shared/*': [`${REPO}/runtime/shared/*`, `${REPO}/runtime/*`] };
	write('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', paths } }));
	write('src/requester.ts', printedPort());
	fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
	grantEverything(root);
	const run = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--cwd', root], { cwd: REPO, encoding: 'utf8' });
	if (run.status !== 0) throw new Error(`entity new failed:\n${run.stdout}${run.stderr}`);

	guides = (await load('requester.ts')).requester;
	const { createApp } = await load('generated/http.ts');
	const { compose, defineSystem } = await load('generated/wiring.ts');
	const { MODULES } = await load('generated/composition.ts');
	const { accessSystem } = await load('generated/access-system.ts');
	const { relations, SCOPES } = await load('generated/relations.ts');
	const { notes } = await load('modules/notes/note.entity.ts');
	const note: Record<string, unknown> = { id: ID, title: 'nobody owns me' };
	const client = {
		query: async ({ text }: { text: string }) => {
			statements.push(text);
			if (text.includes('count(')) return { rows: [[1]] };
			return { rows: text.includes('"notes"') && !text.includes('"person_notes"') ? [Object.keys(getColumns(notes)).map((key) => note[key] ?? null)] : [] };
		},
	};
	const db = scopedClient(drizzle({ client: client as never, relations }), SCOPES);
	// The one setting group the app reads: the HTTP layer's, with nothing set.
	const settings = defineSystem({ name: 'settings', uses: [], create: () => ({ http: {} }) });
	const app = compose({ systems: [settings, defineSystem({ name: 'database', uses: [], create: () => ({ db }) }), accessSystem], modules: MODULES });
	start = (options) => createApp(app, { listenOn: '0.0.0.0', ...options });
});

async function ask(http: Hono, method: string, url: string, { headers = {}, body }: { headers?: Record<string, string>; body?: unknown } = {}) {
	statements.length = 0;
	const sent = method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(body ?? { title: 'written' }) };
	const res = await http.request(url, { method, headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers }, ...sent });
	const text = await res.text();
	return { status: res.status, text, reached: statements.length };
}
const NOTE_ROUTES = [['GET', '/notes', 200], ['GET', `/notes/${ID}`, 200], ['GET', '/notes/search', 200], ['POST', '/notes', 201], ['PATCH', `/notes/${ID}`, 200], ['DELETE', `/notes/${ID}`, 204]] as const;
/** Every REST route the app has but the API document and its page, as a request that names a row. */
const restRoutes = (http: Hono) =>
	http.routes
		.filter(({ method, path: at }) => method !== 'ALL' && !at.endsWith('-json') && at !== '/docs' && !at.startsWith('/docs/'))
		.map(({ method, path: at }): [string, string] => [method, at.replace(':id', ID)])
		.filter(([method, url], i, all) => all.findIndex(([m, u]) => m === method && u === url) === i);
const TRPC = [
	['GET', '/trpc/notes.list'],
	['GET', `/trpc/notes.find?input=${encodeURIComponent(JSON.stringify({ id: ID }))}`],
	['POST', '/trpc/notes.create'],
	['GET', '/trpc/notes.list,leads.list?batch=1&input=%7B%7D'],
	['GET', '/trpc/personNotes.list'],
] as const;
const tool = (name: string, args: object) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const MCP = [
	{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
	tool('find_records', { entity: 'note' }),
	tool('create_record', { entity: 'note', values: { title: 'written' } }),
	tool('find_records', { entity: 'person_note' }),
];

const NOBODY = { statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'nobody is signed in, and this needs somebody who is: sign in, then try again' };
/** Whose requests each app refuses: each has a port that names nobody, or only blanks. */
const STRANGERS: Record<string, RequesterPort> = {
	'a port that names nobody': { resolve: async () => ({ requester: {} }) },
	'a port that names a tenant and nobody': { resolve: async () => ({ requester: { tenantId: ID } }) },
	'a port that splits a roles header nobody sent': { resolve: async ({ header }) => ({ requester: { userId: ' ', roles: (header('x-roles') ?? '').split(',') } }) },
};

describe.each(Object.entries(STRANGERS))('a stranger, in an app with %s', (_name, requester) => {
	const http = () => start({ requester });

	it('is a 401 on every REST route, and nothing reaches the database', async () => {
		const routes = restRoutes(http());
		for (const [method, url] of NOTE_ROUTES) expect(routes).toContainEqual([method, url]);
		for (const prefix of ['documents', 'field_definitions', 'leads', 'person_notes', 'persons', 'reports']) expect([prefix, routes.some(([, url]) => url.startsWith(`/${prefix}`))]).toEqual([prefix, true]);
		for (const [method, url] of routes) {
			const { status, text, reached } = await ask(http(), method, url);
			expect([method, url, status, JSON.parse(text), reached]).toEqual([method, url, 401, NOBODY, 0]);
		}
	});

	it("is a 401 whatever was sent: who is asking comes before a body, a key or an id that isn't right", async () => {
		const strange = [['POST', '/notes', { headers: { 'content-type': 'text/plain' } }], ['GET', '/notes?nope=1', {}], ['GET', '/notes/nope', {}]] as const;
		for (const [method, url, sent] of strange) expect([url, (await ask(http(), method, url, sent)).status]).toEqual([url, 401]);
	});

	it('is a 401 over tRPC, in a batch too', async () => {
		for (const [method, url] of TRPC) {
			const { status, text, reached } = await ask(http(), method, url);
			const answers = [JSON.parse(text)].flat() as { error: { data: { refusal: { body: unknown } } } }[];
			expect([url, status, reached]).toEqual([url, 401, 0]);
			for (const { error } of answers) expect(error.data.refusal.body).toEqual(NOBODY);
		}
	});

	it('is a 401 over MCP, the list of tools included', async () => {
		for (const body of MCP) {
			const { status, text, reached } = await ask(http(), 'POST', '/mcp', { body });
			expect([body.method, status, JSON.parse(text), reached]).toEqual([body.method, 401, NOBODY, 0]);
		}
	});

	it("is a 403 before that, at a name that isn't the app's or from another site's page, and nothing reaches the database", async () => {
		const app = start({ requester, listenOn: '127.0.0.1' });
		const foreign = [['foreign_host', { host: 'some-site.example' }], ['foreign_page', { host: 'localhost', origin: 'https://some-site.example' }]] as const;
		for (const [method, url, body] of [...restRoutes(app), ['GET', '/docs'], ['GET', '/docs-json'], ...TRPC, ...MCP.map((sent) => ['POST', '/mcp', sent] as const)] as [string, string, unknown?][]) {
			for (const [code, headers] of foreign) {
				const { status, text, reached } = await ask(app, method, url, { headers, body });
				expect([method, url, status, JSON.parse(text).code, reached]).toEqual([method, url, 403, code, 0]);
			}
			expect([method, url, (await ask(app, method, url, { headers: { host: 'localhost' }, body })).status]).toEqual([method, url, url.startsWith('/docs') ? 200 : 401]);
		}
	});

	it('still gets the API document and its page, a 404 for an unknown path, and the routes the app mounts itself', async () => {
		const app = http();
		app.get('/health', (c) => c.json({ up: true }));
		for (const [url, status] of [['/docs-json', 200], ['/docs', 200], ['/nope', 404], ['/health', 200]] as const) expect([url, (await ask(app, 'GET', url)).status]).toEqual([url, status]);
	});
});

it("an app with no requester port doesn't start, and nothing of it has run", () => {
	statements.length = 0;
	for (const options of [undefined, {}]) {
		expect(() => start(options)).toThrow(/^nobody can sign in to this app, so every route of [^]* would answer 401\. Pass your sign-in, createApp\(app, \{ listenOn, requester \}\)/);
	}
	expect(statements).toEqual([]);
});

describe("the guide's port for development", () => {
	const before = process.env.DEV_KEY;
	afterAll(() => {
		if (before === undefined) delete process.env.DEV_KEY;
		else process.env.DEV_KEY = before;
	});

	it('serves whoever sends the key on every way in, and nobody else', async () => {
		process.env.DEV_KEY = 'something-long';
		const http = start({ requester: guides });
		const headers = { 'x-dev-key': 'something-long' };
		for (const [method, url, status] of NOTE_ROUTES) {
			const answer = await ask(http, method, url, { headers });
			expect([method, url, answer.status, answer.reached > 0]).toEqual([method, url, status, true]);
			expect((await ask(http, method, url, { headers: { 'x-dev-key': 'another' } })).status).toBe(401);
		}
		for (const [method, url] of TRPC) expect([url, (await ask(http, method, url, { headers })).status]).toEqual([url, 200]);
		for (const body of MCP) expect([body.method, (await ask(http, 'POST', '/mcp', { headers, body })).status]).toEqual([body.method, 200]);
	});

	it("on a link too, a column no answer holds is in none, and is refused as a sort and as a filter", async () => {
		process.env.DEV_KEY = 'something-long';
		const http = start({ requester: guides });
		const headers = { 'x-dev-key': 'something-long' };
		for (const url of ['/person_notes', '/person_notes?sort_by=external_id', '/person_notes/search?type=wrote']) {
			expect([url, (await ask(http, 'GET', url, { headers })).status, statements.length > 0]).toEqual([url, 200, true]);
			expect(statements.join('\n')).toContain('"external_id"');
			expect(statements.join('\n')).not.toContain('provider');
		}
		for (const url of ['/person_notes?sort_by=provider', '/person_notes/search?type=wrote&sort_by=provider_metadata', '/person_notes/search?provider=crm']) {
			const { status, reached } = await ask(http, 'GET', url, { headers });
			expect([url, status, reached]).toEqual([url, 400, 0]);
		}
	});

	it('signs nobody in while no key is set', async () => {
		delete process.env.DEV_KEY;
		const http = start({ requester: guides });
		for (const headers of [{}, { 'x-dev-key': '' }, { 'x-dev-key': 'undefined' }] as Record<string, string>[]) expect((await ask(http, 'GET', '/notes', { headers })).status).toBe(401);
	});
});
