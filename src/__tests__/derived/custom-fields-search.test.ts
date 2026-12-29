/**
 * An entity with custom fields has a search, whether or not its YAML declares one (FIELDS-2): the derivation says so once,
 * and the templates print it, over every way in the entity has.
 */
import { beforeAll, describe, expect, it } from 'bun:test';
import type { Command } from '@pattern-stack/wiring/commands';

import { invokeCommand } from '../../../runtime/commands';
import { exampleDefinitions } from '../_custom-fields';
import type { EntityApiSurface } from '../../derived/api/types';
import { anyClass, evaluate } from './_evaluate';
import { type DefinitionSet, deriveSet, parsedSet } from './_inputs';
import { renderAllBackendFiles } from './_render';

const HONO = { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } };

const setOf = (edit?: (docs: Record<string, any>) => void): DefinitionSet => parsedSet({ entities: exampleDefinitions(edit) as never, junctions: [] });
const customerOf = (edit?: (docs: Record<string, any>) => void) => deriveSet(setOf(edit)).get('customer')!;

/** Everything of a surface that is the search, or feeds it: its name, and the YAML it came from. */
const searchOf = (surface: EntityApiSurface) => {
	const at = ({ origin }: { origin: { from: string; at?: { path: readonly unknown[] } } }) => (origin.from === 'yaml' ? origin.at!.path.join('.') : origin.from);
	return {
		repository: surface.repository.methods.filter((m) => m.kind === 'fields_search').map(at),
		service: surface.service.methods.filter((m) => m.kind === 'search').map(at),
		useCase: surface.useCases.filter((u) => u.kind === 'search').map(at),
		command: surface.commands.filter((c) => c.kind === 'search').map(at),
		route: surface.http.routes.filter((r) => r.path.endsWith('/search')).map(at),
	};
};
const FIELDS = ['custom_fields'];
const NONE: string[] = [];

describe('which entities have a search', () => {
	it('one with custom fields and no `queries:` has it, whole, because of them', () => {
		expect(searchOf(customerOf())).toEqual({ repository: FIELDS, service: FIELDS, useCase: FIELDS, command: FIELDS, route: FIELDS });
		expect(searchOf(customerOf((docs) => (docs.customer.custom_fields = true)))).toEqual({ repository: FIELDS, service: FIELDS, useCase: FIELDS, command: FIELDS, route: FIELDS });
	});

	it('one that declares its search keeps it as the reason, and takes custom fields too', () => {
		const declared = ['queries.1'];
		const both = customerOf((docs) => (docs.customer.queries = [{ by: ['name'] }, { name: 'search', filters: ['status'], search: 'name' }]));
		expect(searchOf(both)).toEqual({ repository: FIELDS, service: declared, useCase: declared, command: declared, route: declared });
	});

	it('one with other queries alone has it because of its custom fields', () => {
		expect(searchOf(customerOf((docs) => (docs.customer.queries = [{ by: ['name'] }]))).service).toEqual(FIELDS);
	});

	it('one without custom fields has none, and one that defines them has none', () => {
		const without = customerOf((docs) => delete docs.customer.custom_fields);
		expect(searchOf(without)).toEqual({ repository: NONE, service: NONE, useCase: NONE, command: NONE, route: NONE });
		const surfaces = deriveSet(setOf());
		for (const name of ['warehouse', 'field_definition', 'field_option']) {
			expect([name, searchOf(surfaces.get(name)!)]).toEqual([name, { repository: NONE, service: NONE, useCase: NONE, command: NONE, route: NONE }]);
		}
	});

	it('the page asks the repository for them, and only where there are any', () => {
		const calls = (surface: EntityApiSurface) => surface.service.methods.find((m) => m.kind === 'page')!.alsoCalls!.map((c) => c.method);
		expect(calls(customerOf())).toEqual(['count', 'customFieldsSearch']);
		expect(calls(customerOf((docs) => delete docs.customer.custom_fields))).toEqual(['count']);
	});
});

describe('what an entity keeps to itself, its search does too', () => {
	const cases: Record<string, { edit: (docs: Record<string, any>) => void; route: string[]; command: string[] }> = {
		'api: false': { edit: (docs) => (docs.customer.api = false), route: NONE, command: FIELDS },
		'generate: { commands: false }': { edit: (docs) => (docs.customer.generate = { commands: false }), route: NONE, command: NONE },
		'expose: [mcp]': { edit: (docs) => (docs.customer.entity.expose = ['mcp']), route: NONE, command: FIELDS },
		'expose: [rest]': { edit: (docs) => (docs.customer.entity.expose = ['rest']), route: FIELDS, command: FIELDS },
	};
	for (const [what, { edit, route, command }] of Object.entries(cases)) {
		it(`${what}: the service and its use case stay for the app's own code`, () => {
			expect(searchOf(customerOf(edit))).toEqual({ repository: FIELDS, service: FIELDS, useCase: FIELDS, command, route });
		});
	}
});

describe('what is printed', () => {
	const files = (edit?: (docs: Record<string, any>) => void, overrides?: Record<string, unknown>) => renderAllBackendFiles(setOf(edit), ['customer'], overrides);
	const file = (rendered: Map<string, string>, end: string) => [...rendered].find(([to]) => to.endsWith(end))?.[1];
	const withSearch = (docs: Record<string, any>) => (docs.customer.queries = [{ name: 'search', filters: ['status'] }]);
	const without = (docs: Record<string, any>) => delete docs.customer.custom_fields;

	it('Nest: the search reads the query through queryReader, and its schema takes fields', () => {
		for (const edit of [undefined, withSearch]) {
			const controller = file(files(edit), 'customer-search.controller.ts')!;
			expect(controller).toMatch(/new ZodValidationPipe\(\w+, queryReader\(\[\]\)\)/);
			expect(controller).toContain('fields: customFieldsFilterSchema.optional()');
			expect(controller.includes("name: 'status'")).toBe(edit === withSearch);
		}
	});

	it('Hono: the same of its one search route, and of no other', () => {
		const routes = file(files(undefined, HONO), 'customer.routes.ts')!;
		expect(routes.match(/queryReader\(\[\]\)\(queryOf\(c\)\)/g)).toHaveLength(1);
		expect(routes).toMatch(/'\/customers\/search'[^]{0,160}queryReader\(\[\]\)\(queryOf\(c\)\)/);
		// `/customers/:id` would take the word for an id.
		expect(routes.indexOf("'/customers/search'")).toBeLessThan(routes.indexOf("'/customers/:id'"));
	});

	it('the document says fields.{key} in words, beside the declared filters, and where a sort puts what has no value', () => {
		for (const [end, overrides] of [['customer-search.controller.ts', {}], ['customer.routes.ts', HONO]] as const) {
			const text = file(files(withSearch, overrides), end)!;
			expect([end, text.includes('fields.{key}'), text.includes('fields.<key> sorts by a custom field: rows without it come last, both ways.')]).toEqual([end, true, true]);
			expect(text).toContain('A number, a day or a moment also takes a range, as fields.budget.over=100, with from (this or more), to (this or less), over (more than this), under (less than this).');
		}
	});

	it('an entity without custom fields says nothing of them, with a search of its own or none, on either target', () => {
		for (const overrides of [{}, HONO]) {
			for (const queries of [undefined, [{ name: 'search', filters: ['status'], search: 'name' }]]) {
				const rendered = files((docs) => (without(docs), queries && (docs.customer.queries = queries)), overrides);
				expect(rendered.size).toBeGreaterThan(5);
				for (const [to, text] of rendered) expect([to, text.match(/customFields?\w*|queryReader|fields\.[<{]|ValueSort/i)?.[0]]).toEqual([to, undefined]);
			}
		}
	});
});

describe('the commands of an entity with custom fields', () => {
	let commands: readonly Command<unknown, unknown, unknown>[];
	let ran: unknown[] = [];
	const useCases = new Proxy({}, { get: () => ({ execute: async (...args: unknown[]) => (ran.push(args[0]), null) }) });
	beforeAll(async () => {
		const rendered = renderAllBackendFiles(setOf((docs) => (docs.customer.queries = [{ name: 'search', filters: ['status'] }])), ['customer', 'warehouse', 'field_definition', 'field_option'], HONO);
		const path = [...rendered.keys()].find((to) => to.endsWith('customer.commands.ts'))!;
		commands = (await evaluate(rendered, path, { 'generated/relations.ts': anyClass() })).customerCommands as typeof commands;
	});
	const call = async (verb: string, input: unknown): Promise<string[]> => {
		ran = [];
		const outcome = await invokeCommand(commands.find((c) => c.name === `customer ${verb}`)!, useCases, input, {});
		return outcome.ok ? [] : (outcome.refusal.data as { issues: { message: string }[] }).issues.map((i) => i.message);
	};

	it('search takes fields beside a declared filter and hands them on as they were sent', async () => {
		const sent = { fields: { stage: 'won', tags: ['food', 'rent'], vip: true, budget: 7 }, status: 'open', sort_by: 'fields.due_date' };
		expect(await call('search', sent)).toEqual([]);
		expect(ran).toEqual([sent]);
	});

	it('search refuses a key that would be dropped, or that is no filter, and nothing runs', async () => {
		expect(await call('search', JSON.parse('{ "fields": { "__proto__": "x" } }'))).toEqual(['There is no such custom field.']);
		expect((await call('search', { stage: 'won' }))[0]).toStartWith("Unknown 'stage'.");
		expect(ran).toEqual([]);
	});

	it('a list given a custom field is told where its filters are', async () => {
		expect((await call('list', { 'fields.stage': 'won' }))[0]).toEndWith('Its filters are on its search: status, fields.<key>.');
		expect(ran).toEqual([]);
	});
});
