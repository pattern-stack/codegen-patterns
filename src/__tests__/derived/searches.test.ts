/**
 * Which columns a search may name (HIDDEN-1, `searchIssues`), column by column: the ones no answer holds, by what made them, a name
 * the table doesn't have, and the ones that pass. That every command stops on an issue, on each target: `cli/search-columns.test.ts`.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';

import { loadProjectApiContext } from '../../derived/api/project';
import { searchIssues, type SearchInput } from '../../derived/api/searches';
import { baseOf, entity, kindOf, refersTo, type Doc } from './sync/_sync';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const NEST = { ways: ['rest'], commands: false } as const;
const HONO = { ways: ['rest', 'trpc', 'mcp'], commands: true } as const;

function issuesOf(set: Doc[], project: Pick<SearchInput, 'ways' | 'commands'> = NEST) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'searches-'));
	dirs.push(root);
	for (const doc of set) fs.writeFileSync(path.join(root, `${(doc.entity as { name: string }).name}.yaml`), yaml.stringify(doc));
	const { relations } = loadProjectApiContext('/app/src', null, {
		entitiesDir: root,
		junctionsDir: path.join(root, 'none'),
		relationshipsDir: path.join(root, 'none'),
	});
	return searchIssues({ ...project, relations });
}

const by = (...filters: string[]): Doc => ({ queries: [{ name: 'search', filters }] });
const string = { type: 'string', nullable: true };
const synced = (more: Doc): Doc => entity('contact', {}, { behaviors: ['external_id_tracking'], ...more });

describe('a search over a column no answer holds is refused, and says what keeps it in', () => {
	const kept = "'external_id_tracking' keeps it on the server";
	const added = 'it is the tenant column codegen adds';
	const CASES: Record<string, { doc: Doc; column: string; why: string; shown: string }> = {
		'what a vendor sent': { doc: synced(by('provider_metadata')), column: 'provider_metadata', why: kept, shown: 'id, name, external_id' },
		'a `provider` the YAML declares beside the behavior': {
			doc: synced({ ...by('provider'), fields: { name: string, provider: string } }),
			column: 'provider',
			why: kept,
			shown: 'id, name, external_id',
		},
		'a name written in camelCase': { doc: synced(by('providerMetadata')), column: 'providerMetadata', why: kept, shown: 'id, name, external_id' },
		'the tenant column codegen adds': { doc: entity('contact', {}, { tenant_scoped: true, ...by('tenant_id') }), column: 'tenant_id', why: added, shown: 'id, name' },
		"a family's base": {
			doc: baseOf('contact', ['person'], {}, { behaviors: ['external_id_tracking'], ...by('kind', 'provider') }),
			column: 'provider',
			why: kept,
			shown: 'id, kind, external_id',
		},
	};
	for (const [name, { doc, column, why, shown }] of Object.entries(CASES)) {
		it(name, () => {
			const set = name === "a family's base" ? [doc, kindOf('person', 'contact')] : [doc];
			expect(issuesOf(set)).toEqual([
				{
					entity: 'contact',
					message: `'contact': its search filters by '${column}' ('queries[0].filters'), which no answer of 'contact' holds: ${why}. Whoever can search by a value finds it out. What to do instead:`,
					instead: [
						`filter by a column an answer holds: ${shown}`,
						'or write a route of your own over the contact service, which says who may ask',
						"or, if only your own code searches, set 'generate: { commands: false }' at the top level",
					],
				},
			]);
		});
	}

	it('a `match:` copy: the value is on the parent, so that is where to read it', () => {
		const order = entity('order', {}, { fields: { region: { type: 'string', required: true } } });
		const line = entity('line', {}, {
			relationships: { order: { type: 'belongs_to', target: 'order', foreign_key: 'order_id', match: { order_region: 'region' } } },
			...by('order_region'),
		});
		expect(issuesOf([order, line], HONO)).toEqual([
			{
				entity: 'line',
				message:
					"'line': its search filters by 'order_region' ('queries[0].filters'), which no answer of 'line' holds: it is a copy of a parent's column, there for the database to check. Whoever can search by a value finds it out. What to do instead:",
				instead: [
					"read it on the parent, as 'region' of 'order'",
					'to find rows by it, write a route of your own over the line service, which says who may ask',
					"or, if only your own code searches, set 'generate: { commands: false }' at the top level",
				],
			},
		]);
	});

	// The parent has to be somewhere the caller can read it.
	const line = (column: string) =>
		entity('line', {}, {
			relationships: { order: { type: 'belongs_to', target: 'order', foreign_key: 'order_id', match: { [`order_${column}`]: column } } },
			...by(`order_${column}`),
		});
	const region = { fields: { region: { type: 'string', required: true } } };
	const UNREADABLE: Record<string, [Doc, string]> = {
		'whose answer leaves the column out too': [entity('order', {}, { behaviors: ['external_id_tracking'], fields: { provider: string } }), 'provider'],
		'that is `api: false`': [entity('order', {}, { ...region, api: false }), 'region'],
		'that has no commands': [entity('order', {}, { ...region, generate: { commands: false } }), 'region'],
	};
	for (const [name, [order, column]] of Object.entries(UNREADABLE)) {
		it(`a copy from a parent ${name}: nobody is sent there`, () => {
			for (const project of [NEST, HONO]) {
				expect(issuesOf([order, line(column)], project).map((i) => i.instead)).toEqual([
					[
						'filter by a column an answer holds: id, order_id, name',
						'or write a route of your own over the line service, which says who may ask',
						"or, if only your own code searches, set 'generate: { commands: false }' at the top level",
					],
				]);
			}
		});
	}

	it('a copy from a parent with a way in the project does not generate: only where it does', () => {
		const set = [entity('order', { expose: ['trpc'] }, region), line('region')];
		expect(issuesOf(set, NEST)[0]!.instead[0]).toStartWith('filter by a column an answer holds:');
		expect(issuesOf(set, HONO)[0]!.instead[0]).toBe("read it on the parent, as 'region' of 'order'");
	});

	it('the line it asks for is enough, on every target', () => {
		for (const project of [NEST, HONO]) expect(issuesOf([synced({ ...by('provider'), generate: { commands: false } })], project)).toEqual([]);
	});

	it('names the entry of `queries:` it stands in', () => {
		const doc = synced({ queries: [{ by: ['name'] }, { name: 'search', filters: ['name'], search: 'provider' }] });
		expect(issuesOf([doc]).map((i) => i.message)).toEqual([expect.stringContaining("looks for text in 'provider' ('queries[1].search')")]);
	});
});

describe('a search over a column the table does not have is refused', () => {
	const near = { message: "'contact': its search filters by 'nmae' ('queries[0].filters'), and 'contact' has no such column. Did you mean 'name'?", instead: [] };

	it('with the nearest name', () => {
		expect(issuesOf([entity('contact', {}, by('nmae'))])).toEqual([{ entity: 'contact', ...near }]);
	});

	it('with the columns there are, when none is near', () => {
		expect(issuesOf([entity('contact', {}, { queries: [{ name: 'search', filters: ['name'], search: 'description' }] })])).toEqual([
			{
				entity: 'contact',
				message: "'contact': its search looks for text in 'description' ('queries[0].search'), and 'contact' has no such column.",
				instead: ['look in a text column an answer holds: name'],
			},
		]);
	});

	it('in a closed entity too: its own code would read a column that is not there', () => {
		expect(issuesOf([entity('contact', {}, { api: false, generate: { commands: false }, ...by('nmae') })], HONO)).toEqual([{ entity: 'contact', ...near }]);
	});

	it('never by naming a column that stays inside', () => {
		const [issue] = issuesOf([synced(by('provder'))]);
		expect(issue!.message).toEndWith('has no such column.');
		expect(issue!.instead).toEqual(['filter by a column an answer holds: id, name, external_id']);
	});
});

describe('a search over a column of the wrong kind is refused', () => {
	const note = (queries: Doc, more: Doc = {}): Doc =>
		entity('note', {}, {
			behaviors: ['timestamps', 'external_id_tracking'],
			fields: {
				name: string,
				size: { type: 'integer' },
				state: { type: 'enum', choices: ['open', 'done'] },
				tags: { type: 'string_array' },
				extra: { type: 'json' },
			},
			queries: [{ name: 'search', filters: ['name'], ...queries }],
			...more,
		});

	for (const column of ['id', 'created_at', 'createdAt', 'size', 'state', 'tags', 'extra']) {
		it(`text is looked for in text: not in ${column}`, () => {
			expect(issuesOf([note({ search: column })])).toEqual([
				{
					entity: 'note',
					message: `'note': its search looks for text in '${column}' ('queries[0].search'), which is not a text column.`,
					instead: ['look in a text column an answer holds: name, external_id'],
				},
			]);
		});
	}

	for (const column of ['tags', 'extra']) {
		it(`a filter compares one value: not ${column}`, () => {
			expect(issuesOf([note({ filters: [column] })], HONO)).toEqual([
				{
					entity: 'note',
					message: `'note': its search filters by '${column}' ('queries[0].filters'), which holds JSON or a list, and a filter compares one value.`,
					instead: ['filter by a column an answer holds: id, name, size, state, external_id, created_at, updated_at'],
				},
			]);
		});
	}

	it('in a closed entity too: its own code would fail on it, and may look in what stays inside', () => {
		const [issue] = issuesOf([note({ search: 'id' }, { api: false, generate: { commands: false } })], HONO);
		expect(issue!.instead).toEqual(['look in a text column: name, external_id, provider']);
	});

	it('with no text column at all, the line goes', () => {
		expect(issuesOf([entity('tick', {}, { fields: { size: { type: 'integer' } }, queries: [{ name: 'search', filters: ['size'], search: 'size' }] })])).toEqual([
			{
				entity: 'tick',
				message: "'tick': its search looks for text in 'size' ('queries[0].search'), which is not a text column.",
				instead: ["leave 'search:' out, 'tick' has no text column an answer holds"],
			},
		]);
	});

	it('is what the advice of the other refusals keeps to', () => {
		expect(issuesOf([note({ filters: ['provider'], search: 'provider' })]).map((i) => i.instead[0])).toEqual([
			'filter by a column an answer holds: id, name, size, state, external_id, created_at, updated_at',
			'look in a text column an answer holds: name, external_id',
		]);
		expect(issuesOf([note({ filters: ['weight'], search: 'description' })]).map((i) => i.instead)).toEqual([
			['filter by a column an answer holds: id, name, size, state, external_id, created_at, updated_at'],
			['look in a text column an answer holds: name, external_id'],
		]);
		// The nearest name is one the key can take.
		expect(issuesOf([note({ filters: ['created_att'], search: 'created_att' })]).map((i) => i.instead)).toEqual([[], ['look in a text column an answer holds: name, external_id']]);
	});
});

describe('a second search is refused: only the first would be generated', () => {
	const two = (more: Doc = {}) =>
		synced({ queries: [{ name: 'search', filters: ['name'] }, { by: ['name'] }, { name: 'search', filters: ['provider'] }], ...more });
	const refused = {
		entity: 'contact',
		message: "'contact': 'queries[2]' is a second search, and an entity has one.",
		instead: ["put its filters in the first, 'queries[0]': a caller sends the ones it needs", "or, if only your own code asks, make it a 'by:' query"],
	};

	it('whoever can reach it', () => {
		expect(issuesOf([two()])).toEqual([refused]);
		expect(issuesOf([two({ api: false, generate: { commands: false } })], HONO)).toEqual([refused]);
	});

	it('beside what is wrong with the first', () => {
		const doc = synced({ queries: [{ name: 'search', filters: ['nmae'] }, { name: 'search', filters: ['name'] }] });
		expect(issuesOf([doc]).map((i) => i.message)).toEqual([
			"'contact': its search filters by 'nmae' ('queries[0].filters'), and 'contact' has no such column. Did you mean 'name'?",
			"'contact': 'queries[1]' is a second search, and an entity has one.",
		]);
	});
});

describe('the columns a refusal offers', () => {
	const secret = { fields: { name: string, token_encrypted: string } };
	const offered = (doc: Doc, project?: Pick<SearchInput, 'ways' | 'commands'>) => issuesOf([doc], project).flatMap((issue) => issue.instead)[0];

	it('hold no encrypted one, for a filter or for text', () => {
		expect(offered(synced({ ...secret, ...by('provider') }))).toBe('filter by a column an answer holds: id, name, external_id');
		expect(offered(synced({ ...secret, queries: [{ name: 'search', filters: ['name'], search: 'provider' }] }))).toBe('look in a text column an answer holds: name, external_id');
	});

	it('hold none where only your own code searches either', () => {
		const closed = synced({ ...secret, queries: [{ name: 'search', filters: ['name'], search: 'provider_metadata' }] });
		expect(offered(closed, { ways: [], commands: false })).toBe('look in a text column: name, external_id, provider');
	});
});

describe('what passes', () => {
	const PASSES: Record<string, Doc[]> = {
		"what other systems join on, and the behaviors' times": [synced({ behaviors: ['external_id_tracking', 'timestamps', 'soft_delete'], ...by('external_id', 'created_at', 'updated_at', 'deleted_at') })],
		'the id and a key, in either spelling': [entity('account'), refersTo('contact', 'account', {}, by('id', 'account_id', 'accountId'))],
		'the user column': [entity('contact', {}, { behaviors: ['user_tracking'], ...by('user_id') })],
		'a tenant column the YAML declares': [
			entity('contact', {}, { tenant_scoped: true, fields: { name: string, tenant_id: { type: 'uuid', nullable: true } }, ...by('tenant_id') }),
		],
		"a version's number": [
			entity('form'),
			entity('form_version', {}, { relationships: { form: { type: 'version_of', target: 'form', foreign_key: 'form_id', inverse: 'versions' } }, ...by('number') }),
		],
		'a `by:` query over a column that stays inside: it has no route and no command': [synced({ queries: [{ by: ['provider'] }] })],
		'an entity with no `queries:`': [synced({})],
	};
	for (const [name, set] of Object.entries(PASSES)) {
		it(name, () => {
			for (const project of [NEST, HONO]) expect(issuesOf(set, project)).toEqual([]);
		});
	}

	it('any column, where the project generates no way to the search', () => {
		const doc = synced(by('provider'));
		expect(issuesOf([doc], { ways: [], commands: false })).toEqual([]);
		// Closed to REST by the entity itself: on Nest nothing is left, on Hono the command is.
		const trpcOnly = { ...doc, entity: { name: 'contact', plural: 'contacts', expose: ['trpc'] } };
		expect(issuesOf([trpcOnly], NEST)).toEqual([]);
		expect(issuesOf([trpcOnly], HONO)).toHaveLength(1);
	});
});
