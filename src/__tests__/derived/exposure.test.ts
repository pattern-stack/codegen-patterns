/**
 * `expose:` (ADR-051 §2): which ways in an entity has, the one reader of it, and the rule that an entity hidden from a
 * way in can't be read there through a neighbour.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { exposure, waysInOf } from '../../derived/api/exposure';
import { exposureIssues } from '../../derived/api/neighbours';
import { asksForFeed } from '../../derived/sync';
import { deriveProjectApiSurface, loadProjectApiContext } from '../../derived/api/project';
import { buildEntityApiFile } from '../../emitters/frontend/emit-api';
import { buildEntityFieldsFile } from '../../emitters/frontend/emit-fields';
import { buildLookupsFile, buildResolversFile, lookupFullFetchNames } from '../../emitters/frontend/emit-store';
import { loadFrontendEmitContext } from '../../emitters/frontend/load-context';
import { CodegenConfigSchema } from '../../schema/codegen-config.schema';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import type { WayIn } from '../../schema/expose';
import { projectWaysIn, WAYS_IN } from '../../targets/ways-in';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A project of these YAMLs, one per entity. */
function project(...yamls: string[]) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'expose-'));
	dirs.push(root);
	const entitiesDir = path.join(root, 'entities');
	fs.mkdirSync(entitiesDir);
	for (const yaml of yamls) fs.writeFileSync(path.join(entitiesDir, `${/name: (\w+)/.exec(yaml)![1]}.yaml`), yaml);
	const load = () => loadProjectApiContext(root, null, { entitiesDir, junctionsDir: path.join(root, 'none'), relationshipsDir: path.join(root, 'none') });
	return { root, entitiesDir, load };
}

const entity = (name: string, { head = '', rest = '' }: { head?: string; rest?: string } = {}) =>
	`entity:\n  name: ${name}\n  plural: ${name}s\n${head}fields:\n  title:\n    type: string\n    required: true\n${rest}`;
const belongsTo = (target: string, type = 'belongs_to', extra = '') =>
	`relationships:\n  ${target}:\n    type: ${type}\n    target: ${target}\n    foreign_key: ${target}_id\n${extra}`;
const messages = (raw: unknown) => {
	const result = EntityDefinitionSchema.safeParse(raw);
	return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};
const EVERY: readonly WayIn[] = ['rest', 'trpc', 'mcp'];

describe('expose: in the YAML', () => {
	const base = { entity: { name: 'note', plural: 'notes' }, fields: { title: { type: 'string' } } };
	const says = (expose: unknown, top: object = {}) => messages({ ...base, ...top, entity: { ...base.entity, expose } });

	it('takes the ways in, any of them, or nothing at all', () => {
		for (const expose of [undefined, ['rest'], ['trpc', 'mcp'], ['rest', 'trpc', 'mcp']]) expect(says(expose)).toEqual([]);
	});

	it.each([
		['repository', ['repository'], {}, "every entity has one. Delete the whole 'expose' line, unless you mean to hide the entity"],
		['electric', ['rest', 'electric'], {}, "write 'sync: electric'"],
		['an unknown word', ['graphql'], {}, 'expected one of'],
		['an empty list', [], {}, "write 'api: false'"],
		['a list beside api: false', ['rest'], { api: false }, "'api: false' says there are none"],
		['a list beside api: { enabled: false }', ['rest'], { api: { enabled: false } }, "'api: false' says there are none"],
		['a list beside commands: false', ['rest'], { generate: { commands: false } }, "every way in runs the entity's commands"],
	])('refuses %s, saying what to write', (_what, expose, top, text) => {
		const [message, ...more] = says(expose, top);
		expect(message).toContain(text);
		expect(message).toStartWith('entity.expose');
		expect(more).toEqual([]);
	});
});

describe('exposure, the one reader', () => {
	const of = (extra: object = {}, expose?: WayIn[]) => ({ entity: { name: 'note', ...(expose ? { expose } : {}) }, ...extra });

	it('says yes to every way in when nothing says otherwise', () => {
		expect(waysInOf(of())).toEqual(['rest', 'trpc', 'mcp']);
		expect(exposure(of(), 'sync')).toEqual({ exposed: true });
	});

	it('names the line that says no', () => {
		expect(exposure(of({}, ['rest']), 'mcp')).toEqual({ exposed: false, at: ['entity', 'expose'] });
		expect(exposure(of({ generate: { commands: false } }), 'trpc')).toEqual({ exposed: false, at: ['generate', 'commands'] });
		for (const way of [...EVERY, 'sync'] as const) {
			expect(exposure(of({ api: false }), way)).toEqual({ exposed: false, at: ['api'] });
			expect(exposure(of({ api: { enabled: false } }), way)).toEqual({ exposed: false, at: ['api', 'enabled'] });
		}
	});

	it('a feed answers to api: alone', () => {
		expect(exposure(of({ generate: { commands: false } }, ['trpc']), 'sync')).toEqual({ exposed: true });
		// So what `expose:` leaves out takes no feed away, whether the entity asks for one or the project's default does.
		expect(asksForFeed(of({}, ['trpc']), 'electric')).toBe(true);
		expect(asksForFeed({ entity: { name: 'note', expose: ['trpc'], sync: 'electric' } }, 'api')).toBe(true);
		expect(asksForFeed(of({ api: false }), 'electric')).toBe(false);
	});

	it('decides the routes, and the surface says which line removed them', () => {
		const { entities } = deriveProjectApiSurface(
			project(entity('note', { head: '  expose: [trpc]\n' }), entity('task', { rest: 'generate:\n  commands: false\n' })).load(),
		);
		expect(entities.note!.http).toMatchObject({ enabled: false, routes: [], disabledBy: { path: ['entity', 'expose'] } });
		expect(entities.note!.http).not.toHaveProperty('routesFunction');
		expect(entities.note!.commands.length).toBeGreaterThan(0);
		expect(entities.task!.http).toMatchObject({ enabled: false, routes: [], disabledBy: { path: ['generate', 'commands'] } });
	});

	it("the frontend's capabilities are its routes: an entity that syncs and has no REST has none", () => {
		const { root, entitiesDir } = project(entity('note', { head: '  expose: [trpc]\n  sync: electric\n' }), entity('task', { head: '  expose: [trpc]\n' }));
		const { ctx } = loadFrontendEmitContext(root, { generate: { frontend: true }, frontend: { sync: { mode: 'api' } } } as never, { entitiesDir }) as { ctx: Parameters<typeof buildEntityFieldsFile>[1] };
		// A task loads over REST and has none, so the browser does not have it.
		expect(ctx.entities.map((e) => e.name)).toEqual(['note']);
		const out = buildEntityFieldsFile(ctx.entities[0]!, ctx);
		for (const capability of ['create', 'update', 'delete', 'list', 'get']) expect(out).toContain(`${capability}: false,`);
	});
});

describe('the browser client of an entity that syncs and has no REST (TRPC-1)', () => {
	const client = () => {
		const note = entity('note', { head: '  sync: electric\n', rest: 'generate:\n  commands: false\n' });
		const page = entity('page', { rest: 'relationships:\n  note:\n    type: belongs_to\n    target: note\n    foreign_key: note_id\n' }).replace('required: true\n', 'required: true\n    max_length: 40\n');
		const { root, entitiesDir } = project(note, page);
		return (loadFrontendEmitContext(root, { generate: { frontend: true } } as never, { entitiesDir }) as { ctx: Parameters<typeof buildEntityFieldsFile>[1] }).ctx;
	};
	const named = (ctx: ReturnType<typeof client>, name: string) => ctx.entities.find((e) => e.name === name)!;

	it('requests nothing: each method rejects with the line that removed its route', () => {
		const ctx = client();
		const out = buildEntityApiFile(named(ctx, 'note'), ctx);
		expect(out).not.toContain('request');
		for (const [method, route] of [['list', 'list'], ['listAll', 'list'], ['get', 'get'], ['create', 'create'], ['update', 'update'], ['delete', 'delete']]) {
			const at = out.indexOf(`\t${method}: `);
			expect(out.slice(at, out.indexOf('),\n', at))).toContain(`"note has no ${route} route: note.generate.commands"`);
		}
		expect(buildEntityApiFile(named(ctx, 'page'), ctx)).toContain("request<Page<Page>>('GET', `/pages");
	});

	it("is left out of the store's full load, which one failed request would fail whole", () => {
		const ctx = client();
		expect([...lookupFullFetchNames(ctx)]).toEqual(['page']);
		for (const file of [buildLookupsFile(ctx), buildResolversFile(ctx)]) {
			expect(file).toContain('pageApi.listAll()');
			expect(file).not.toContain('noteApi');
		}
	});
});

describe('the ways in a project generates', () => {
	const parse = (raw: object) => CodegenConfigSchema.safeParse({ runtime: 'package', ...raw });
	const hono = { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } };

	it('REST comes with the HTTP layer', () => {
		expect(projectWaysIn({ target: {}, generate: {} })).toEqual(['rest']);
		expect(projectWaysIn({ target: hono.target, generate: {} })).toEqual(['rest']);
		expect(projectWaysIn({ target: { wiring: 'pattern-stack', http: 'none' }, generate: {} })).toEqual([]);
	});

	it('every way in with a switch refuses each target its row does not name', () => {
		for (const row of Object.values(WAYS_IN)) {
			if (row.generateKey === null) continue;
			for (const target of [{ database: 'postgres', orm: 'drizzle' }, { ...hono.target, http: 'none' }, hono.target]) {
				const app = { wiring: 'nest', http: 'nest', ...target };
				const supported = (row.apps as readonly { wiring: string; http: string }[]).some((a) => a.wiring === app.wiring && a.http === app.http);
				const result = parse({ target, generate: { [row.generateKey]: true } });
				expect(result.success).toBe(supported);
				if (!result.success) {
					expect(result.error.issues.map((i) => i.path.join('.'))).toEqual([`generate.${row.generateKey}`]);
					expect(result.error.issues[0]!.message).toContain(row.unsupported);
				}
			}
		}
	});
});

describe('an entity is checked against the whole set', () => {
	const issues = (ways: readonly WayIn[], ...yamls: string[]) => exposureIssues(project(...yamls).load().relations, ways);

	it('a way in the project does not generate is refused, naming what it does', () => {
		const [issue, ...more] = issues(['rest'], entity('note', { head: '  expose: [rest, mcp]\n' }));
		expect(more).toEqual([]);
		expect(issue!.entity).toBe('note');
		expect(issue!.message).toContain('does not generate mcp');
		expect(issue!.message).toContain('It generates rest');
	});

	const hidden = entity('account', { head: '  expose: [rest]\n' });

	it('a reference to an entity hidden from a way in is refused, naming both and the two ways out', () => {
		const [issue, ...more] = issues(EVERY, hidden, entity('contact', { rest: belongsTo('account') }));
		expect(more).toEqual([]);
		expect(issue!.entity).toBe('account');
		expect(issue!.message).toContain("'account' is not exposed to trpc and mcp, and 'contact' is");
		expect(issue!.message).toContain('contact.relationships.account');
		expect(issue!.message).toContain("Expose 'account' to trpc and mcp too");
		expect(issue!.message).toContain("'api: false'");
	});

	it('only the ways in the project generates count, and only the ones the reader has', () => {
		expect(issues(['rest'], hidden, entity('contact', { rest: belongsTo('account') }))).toEqual([]);
		expect(issues(EVERY, hidden, entity('contact', { head: '  expose: [rest]\n', rest: belongsTo('account') }))).toEqual([]);
	});

	it('an entity with no way in is left out of every read, so it is no leak', () => {
		expect(issues(EVERY, entity('account', { rest: 'api: false\n' }), entity('contact', { rest: belongsTo('account') }))).toEqual([]);
	});

	it('a part, and what the part refers to, is reached through its owner', () => {
		const line = (head = '') => entity('line', { head, rest: belongsTo('contact', 'part_of', '    inverse: lines\n') });
		expect(issues(EVERY, entity('contact'), line('  expose: [rest]\n')).map((i) => i.entity)).toEqual(['line']);

		const lineOfProduct = `${line()}  product:\n    type: belongs_to\n    target: product\n    foreign_key: product_id\n`;
		const found = issues(EVERY, entity('contact'), lineOfProduct, entity('product', { head: '  expose: [rest]\n' }));
		expect(found.map((i) => i.message).join('\n')).toContain("reading 'contact' there shows its product (line.relationships.product)");
		expect(found.map((i) => i.message).join('\n')).toContain("reading 'line' there shows its product");
	});

	it('an allowed include reaches its target', () => {
		// The owner's own `has_many` is in no shape: only the include reads it.
		const contacts = 'relationships:\n  contacts:\n    type: has_many\n    target: contact\n    foreign_key: account_id\n';
		const account = (api = '') => entity('account', { rest: `${contacts}${api}` });
		const contact = entity('contact', { head: '  expose: [rest]\n', rest: belongsTo('account') });
		expect(issues(EVERY, account(), contact)).toEqual([]);
		const [issue] = issues(EVERY, account('api:\n  includes:\n    list: { max_depth: 1, paths: [contacts] }\n'), contact);
		expect(issue!.entity).toBe('contact');
		expect(issue!.message).toContain("account.api.includes.list: 'contacts'");
	});

	describe('custom fields', () => {
		const values = (head = '', rest = '') =>
			entity('field_value', {
				head,
				rest: `eav_value_table: true\neav_definition_table: field_definition\n${rest}`,
			}).replace('fields:\n', 'fields:\n  entity_type: { type: string, required: true }\n  entity_id: { type: uuid, required: true }\n  field_definition_id: { type: uuid, required: true }\n  user_id: { type: uuid, required: true }\n  value: { type: json }\n');
		const names = (head = '') => entity('field_definition', { head });
		const lead = (head = '') => entity('lead', { head, rest: 'eav: true\n' });
		const RESTED = '  expose: [rest]\n';

		it('an entity reaches the ones that hold its custom fields: hidden from a way in, they are refused there', () => {
			const found = issues(EVERY, lead(), values(RESTED), names(RESTED));
			expect(found.map((i) => i.entity)).toEqual(['field_value', 'field_definition']);
			expect(found[0]!.message).toContain("'field_value' is not exposed to trpc and mcp, and 'lead' is: it holds the custom fields");
			expect(found[0]!.message).toContain("leave trpc and mcp out of the 'expose:' of 'lead'");
			expect(issues(EVERY, lead(), values(), names(RESTED)).map((i) => i.entity)).toEqual(['field_definition']);
		});

		it('is allowed when they have every way in the reader has, and for a reader with no custom fields', () => {
			expect(issues(EVERY, lead(), values(), names())).toEqual([]);
			expect(issues(EVERY, lead(RESTED), values(RESTED), names(RESTED))).toEqual([]);
			expect(issues(EVERY, entity('lead'), values(RESTED), names(RESTED))).toEqual([]);
		});

		it("'api: false' on them takes away their own ways in: the fields are still their owner's", () => {
			const closed = (yaml: string) => `${yaml}api: false\n`;
			expect(issues(EVERY, lead(), closed(values()), closed(names()))).toEqual([]);
		});
	});

	describe('a base and its kinds', () => {
		const communication = (head = '') =>
			`entity:\n  name: communication\n  plural: communications\n${head}discriminator: kind\nfields:\n  kind:\n    type: enum\n    required: true\n    choices: [email]\n`;
		const email = (head = '', rest = '') => entity('email', { head, rest: `inherits: communication\n${rest}` });
		const RESTED = '  expose: [rest]\n';

		it('a kind hidden where its base is exposed is refused, naming both and the two ways out', () => {
			const [issue, ...more] = issues(EVERY, communication(), email(RESTED));
			expect(more).toEqual([]);
			expect(issue!.entity).toBe('email');
			expect(issue!.message).toContain("'email' is not exposed to trpc and mcp, and its base 'communication' is: listing, changing and deleting");
			expect(issue!.message).toContain("Expose 'email' to trpc and mcp too, or leave trpc and mcp out of the 'expose:' of 'communication'");
			// Each way out, taken.
			expect(issues(EVERY, communication(), email())).toEqual([]);
			expect(issues(EVERY, communication(RESTED), email(RESTED))).toEqual([]);
		});

		it('only over the ways in the project generates', () => {
			expect(issues(['rest'], communication(), email(RESTED))).toEqual([]);
		});

		it("a kind with 'api: false' is allowed: it has no routes of its own, and its rows are its base's", () => {
			expect(issues(EVERY, communication(), email('', 'api: false\n'))).toEqual([]);
		});

		it("a kind exposed where its base is hidden is allowed: the base's columns are its own", () => {
			expect(issues(EVERY, communication(RESTED), email())).toEqual([]);
			expect(issues(EVERY, `${communication()}api: false\n`, email())).toEqual([]);
		});
	});
});
