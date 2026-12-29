/**
 * REF-1 through the locals the templates print: every foreign key has an index unless its field says `index: false` or
 * something on the table already serves it. One case per kind of edge.
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import junctionPrompt from '../../../templates/junction/new/prompt.js';
import type { DefinitionSet } from '../derived/_inputs';
import { backendLocalsFor } from '../derived/_render';

type Raw = Record<string, unknown>;
interface Constraint {
	name: string;
	builder: string;
	expr: string;
}

const definition = (name: string, over: Raw = {}): Raw => ({
	entity: { name, plural: `${name}s` },
	fields: { code: { type: 'string', required: true }, position: { type: 'integer', required: true } },
	...over,
});
const belongsTo = (target: string, over: Raw = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...over });
const partOf = (target: string) => ({ type: 'part_of', target, foreign_key: `${target}_id`, inverse: 'lines' });

/** The indexes and uniques of one table of the set, by name; `subject` is the entity under test. */
function table(subject: Raw, others: Raw[] = [definition('order')], overrides: Raw = {}): Constraint[] {
	const name = (subject.entity as { name: string }).name;
	const set = { entities: [subject, ...others], junctions: [] } as unknown as DefinitionSet;
	const locals = backendLocalsFor(set, name, overrides) as unknown as { tableConstraints: Constraint[] };
	return locals.tableConstraints;
}
const indexes = (constraints: Constraint[]) => constraints.filter((c) => c.builder === 'index').map((c) => c.name);
const printed = (constraints: Constraint[], name: string) => constraints.find((c) => c.name === name)?.expr;

const line = (over: Raw = {}) => definition('line', over);
const toOrder = { order: belongsTo('order') };

describe('a belongs_to', () => {
	it('has an index on its key alone', () => {
		const t = table(line({ relationships: toOrder }));
		expect(indexes(t)).toEqual(['lines_order_id_idx']);
		expect(printed(t, 'lines_order_id_idx')).toBe("index('lines_order_id_idx').on(tCols.orderId)");
	});

	it('has none when its field says index: false, and one still when it says index: true beside a unique', () => {
		const field = (index: boolean) => ({ order_id: { type: 'uuid', index }, code: { type: 'string' }, position: { type: 'integer' } });
		expect(indexes(table(line({ relationships: toOrder, fields: field(false) })))).toEqual([]);
		const both = line({ relationships: toOrder, fields: field(true), unique_indexes: [{ fields: ['order_id', 'position'] }] });
		expect(indexes(table(both))).toEqual(['lines_order_id_idx']);
	});

	it('has none when an index or a unique already starts with the key', () => {
		expect(indexes(table(line({ relationships: toOrder, unique_indexes: [{ fields: ['order_id', 'position'] }] })))).toEqual([]);
		expect(indexes(table(line({ relationships: toOrder, indexes: [{ fields: ['order_id', 'code'] }] })))).toEqual(['lines_order_id_code_idx']);
		const oneToOne = line({ relationships: toOrder, fields: { order_id: { type: 'uuid', unique: true } } });
		expect(indexes(table(oneToOne))).toEqual([]);
	});

	it('has one beside a gin index that starts with the key: gin does not serve the look-up', () => {
		const t = table(line({ relationships: toOrder, indexes: [{ fields: ['order_id', 'code'], using: 'gin' }] }));
		expect(indexes(t)).toEqual(['lines_order_id_idx', 'lines_order_id_code_idx']);
	});

	it('has one beside a unique that covers other rows', () => {
		const t = table(line({ relationships: toOrder, unique_indexes: [{ fields: ['order_id'], where: 'code IS NOT NULL', name: 'one_line' }] }));
		expect(indexes(t)).toEqual(['lines_order_id_idx']);
	});

	it('to the entity itself has one: deleting a row looks for its children', () => {
		const category = definition('category', { entity: { name: 'category', plural: 'categories' }, relationships: { parent: belongsTo('category', { foreign_key: 'parent_id' }) } });
		expect(indexes(table(category, []))).toEqual(['categories_parent_id_idx']);
	});
});

describe('the tenant', () => {
	const scoped = (over: Raw) => line({ tenant_scoped: true, ...over });
	const orders = [definition('order', { tenant_scoped: true })];
	const unique = { unique_indexes: [{ fields: ['order_id', 'position'] }] };

	// A scoped table's unique is over (tenant_id, order_id, position); a held reference's key names the tenant.
	const plain = { order: belongsTo('order', { cross_tenant: true }) };

	it('a held reference gets one index, on the reference alone', () => {
		const t = table(scoped({ relationships: toOrder }), orders);
		expect(indexes(t)).toEqual(['lines_tenant_id_idx', 'lines_order_id_idx']);
		expect(printed(t, 'lines_order_id_idx')).toBe("index('lines_order_id_idx').on(tCols.orderId)");
	});

	it('a held key carries it, so a unique behind the tenant serves', () => {
		for (const relationships of [toOrder, { order: partOf('order') }]) {
			expect(indexes(table(scoped({ relationships, ...unique }), orders))).toEqual(['lines_tenant_id_idx']);
		}
	});

	it('a cross_tenant key does not, so it gets its own index beside the same unique', () => {
		expect(indexes(table(scoped({ relationships: plain, ...unique }), orders))).toEqual(['lines_tenant_id_idx', 'lines_order_id_idx']);
	});

	it("an index the author wrote with the tenant in front serves a held key, and not a plain one", () => {
		const own = (relationships: Raw, entry: Raw) => indexes(table(scoped({ relationships, indexes: [entry] }), orders));
		expect(own(toOrder, { fields: ['order_id'] })).toEqual(['lines_tenant_id_idx', 'lines_tenant_id_order_id_idx']);
		expect(own(plain, { fields: ['order_id'] })).toEqual(['lines_tenant_id_idx', 'lines_order_id_idx', 'lines_tenant_id_order_id_idx']);
		expect(own(plain, { fields: ['order_id'], tenant: false })).toEqual(['lines_tenant_id_idx', 'lines_order_id_idx']);
	});

	it("the tenant's own key has the tenant index and no second one", () => {
		const t = table(scoped({ relationships: { tenant: belongsTo('tenant') } }), [definition('tenant')]);
		expect(indexes(t)).toEqual(['lines_tenant_id_idx']);
	});
});

// SQLite writes a unique whose empty values are equal over expressions, which no look-up on the column can use.
describe('a unique whose empty values are equal', () => {
	const sqlite = { target: { database: 'sqlite', orm: 'drizzle' } };
	const part = line({
		tenant_scoped: true,
		relationships: { order: partOf('order') },
		unique_indexes: [{ fields: ['order_id', 'position'] }],
	});
	const oneToOne = line({ relationships: toOrder, unique_indexes: [{ fields: ['order_id'], nulls_not_distinct: true }] });
	const orders = [definition('order', { tenant_scoped: true })];

	it('serves a key on Postgres', () => {
		expect(indexes(table(part, orders))).toEqual(['lines_tenant_id_idx']);
		expect(indexes(table(oneToOne))).toEqual([]);
	});

	it('serves none on SQLite, so the key keeps its own index', () => {
		expect(indexes(table(part, orders, sqlite))).toEqual(['lines_tenant_id_idx', 'lines_order_id_idx']);
		expect(indexes(table(oneToOne, [definition('order')], sqlite))).toEqual(['lines_order_id_idx']);
	});
});

describe('the other kinds of edge', () => {
	it('a part_of has one, and none when a unique starts with its key', () => {
		expect(indexes(table(line({ relationships: { order: partOf('order') } })))).toEqual(['lines_order_id_idx']);
		const served = line({ relationships: { order: partOf('order') }, unique_indexes: [{ fields: ['order_id', 'position'] }] });
		expect(indexes(table(served))).toEqual([]);
	});

	it('a version_of has none: its unique (owner, number) starts with the key', () => {
		const version = definition('version', { relationships: { order: { type: 'version_of', target: 'order', foreign_key: 'order_id', inverse: 'versions' } } });
		const t = table(version);
		expect(indexes(t)).toEqual([]);
		expect(t.map((c) => c.name)).toContain('versions_order_id_number_uniq');
	});

	it('a key with match: has one on the reference alone', () => {
		const orders = [definition('order', { fields: { code: { type: 'string', required: true }, position: { type: 'integer', required: true }, region: { type: 'string', required: true } } })];
		const t = table(line({ relationships: { order: belongsTo('order', { match: { region: 'region' } }) } }), orders);
		expect(indexes(t)).toEqual(['lines_order_id_idx']);
	});

	it("a family child's key to its base has none: it is the primary key", () => {
		const base = definition('document', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['letter'], required: true } } });
		const child = definition('letter', { inherits: 'document', fields: { code: { type: 'string', required: true } } });
		expect(indexes(table(child, [base]))).toEqual([]);
	});

	it('a role has one, and index: false on its field turns it off', () => {
		const user = definition('user', { pattern: 'Actor' });
		const task = (fields?: Raw) => definition('task', { roles: { owner: { target: 'user', column: 'owner_id', cardinality: 'one' } }, ...(fields ? { fields } : {}) });
		expect(indexes(table(task(), [user]))).toEqual(['tasks_owner_id_idx']);
		expect(indexes(table(task({ owner_id: { type: 'uuid' } }), [user]))).toEqual(['tasks_owner_id_idx']);
		expect(indexes(table(task({ owner_id: { type: 'uuid', index: false } }), [user]))).toEqual([]);
	});

	it("user_tracking's user_id is indexed as it always was, a key or not, served or not", () => {
		const user = definition('user');
		const author = { author: belongsTo('user') };
		expect(indexes(table(line({ behaviors: ['user_tracking'] }), [user]))).toEqual(['lines_user_id_idx']);
		const served = line({ behaviors: ['user_tracking'], relationships: author, unique_indexes: [{ fields: ['user_id', 'code'] }] });
		expect(indexes(table(served, [user]))).toEqual(['lines_user_id_idx']);
	});

	const reference = (over: Raw = {}) => ({ code: { type: 'string' }, order_id: { type: 'uuid', foreign_key: 'orders.id', ...over } });

	it("a field's foreign_key to a generated table has one, unless index: false or a unique serves it", () => {
		expect(indexes(table(line({ fields: reference() })))).toEqual(['lines_order_id_idx']);
		expect(indexes(table(line({ fields: reference({ index: true }) })))).toEqual(['lines_order_id_idx']);
		expect(indexes(table(line({ fields: reference({ index: false }) })))).toEqual([]);
		expect(indexes(table(line({ fields: reference({ unique: true }) })))).toEqual([]);
	});

	it("a field's foreign_key to a table of the app's has none: the column has no foreign key", () => {
		expect(indexes(table(line({ fields: reference() }), [], { ownedTableNames: ['lines'] }))).toEqual([]);
	});

	it('SQLite gets the same', () => {
		const sqlite = { target: { database: 'sqlite', orm: 'drizzle' } };
		expect(indexes(table(line({ relationships: toOrder }), [definition('order')], sqlite))).toEqual(['lines_order_id_idx']);
	});
});

describe('a name over 63 bytes', () => {
	const long = 'quarterly_reconciliation_statement_line';
	const over = (extra: Raw = {}) =>
		definition(long, { relationships: { originating_purchase_order: belongsTo('order', { foreign_key: 'originating_purchase_order_id' }) }, ...extra });
	const name = `${long}s_originating_purchase_order_id_idx`;
	const message = (entry: string, instead = '') =>
		`[codegen] '${long}': the name '${name}' (belongs_to 'originating_purchase_order_id' index) is ${name.length} bytes; ` +
		`Postgres keeps 63 and would truncate it. Declare the index yourself, with a shorter name: ${entry}${instead}. ` +
		'Or shorten the table name with `entity.table:` (TABLE-0), which renames the table.';
	const plainEntry = 'indexes: [{ fields: [originating_purchase_order_id], name: a_shorter_one }]';

	it('stops with the line to write', () => {
		expect(() => table(over())).toThrow(message(plainEntry));
		expect(() => table(over({ tenant_scoped: true }))).toThrow(
			message('indexes: [{ fields: [originating_purchase_order_id], tenant: false, name: a_shorter_one }]'),
		);
	});

	// With `index: true` kept, the entry would leave the same message.
	it('says to take index: true away, where the field says it', () => {
		const field = { originating_purchase_order_id: { type: 'uuid', index: true }, code: { type: 'string' }, position: { type: 'integer' } };
		expect(() => table(over({ fields: field }))).toThrow(message(plainEntry, ', in place of its `index: true`'));
	});

	it('the line it gives serves the key, so nothing else is printed', () => {
		const entry = { fields: ['originating_purchase_order_id'], name: 'a_shorter_one' };
		expect(indexes(table(over({ indexes: [entry] })))).toEqual(['a_shorter_one']);
		expect(indexes(table(over({ tenant_scoped: true, indexes: [{ ...entry, tenant: false }] })))).toEqual([`${long}s_tenant_id_idx`, 'a_shorter_one']);
	});
});

describe('a junction', () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	/** The junction's table indexes, from the real prompt over a project of the named entities. */
	async function junction(body = '', between: [string, string] = ['project', 'tag']): Promise<string[]> {
		const dir = mkdtempSync(join(tmpdir(), 'junction-reference-index-'));
		dirs.push(dir);
		mkdirSync(join(dir, 'entities'));
		for (const name of [...between, 'account']) {
			writeFileSync(join(dir, 'entities', `${name}.yaml`), `entity:\n  name: ${name}\n  plural: ${name}s\n`);
		}
		writeFileSync(join(dir, 'codegen.config.yaml'), '');
		writeFileSync(join(dir, 'junction.yaml'), `pattern: Junction\nbetween: [${between.join(', ')}]\n${body}`);
		const cwd = process.cwd();
		process.chdir(dir);
		try {
			const locals = (await junctionPrompt.prompt({ args: { yaml: join(dir, 'junction.yaml') } })) as { payloadIndexes: Constraint[] };
			return locals.payloadIndexes.map((c) => c.name);
		} finally {
			process.chdir(cwd);
		}
	}

	it("indexes its right end: the primary key starts with the left one", async () => {
		expect(await junction()).toEqual(['project_tags_right_idx']);
	});

	const account = (over: string) => `fields:\n  account_id: { type: uuid, foreign_key: accounts.id${over} }\n`;

	it("indexes a payload field's foreign_key, unless index: false", async () => {
		expect(await junction(account(''))).toEqual(['project_tags_right_idx', 'project_tags_account_id_idx']);
		expect(await junction(account(', index: true'))).toEqual(['project_tags_right_idx', 'project_tags_account_id_idx']);
		expect(await junction(account(', index: false'))).toEqual(['project_tags_right_idx']);
	});

	const between: [string, string] = ['purchase_requisition', 'cost_allocation_rule'];

	// The name is short whatever the right end is called: a junction has no `indexes:` to write a shorter one in.
	it('names the right end by the table alone', async () => {
		// `sourced: false`: with `confidence`, the name of its check would be over the limit.
		expect(await junction('sourced: false\n', between)).toEqual(['purchase_requisition_cost_allocation_rules_right_idx']);
	});

	it('leaves the right end without an index, with a warning, where even that is over 63 bytes', async () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		const long: [string, string] = ['quarterly_reconciliation_statement', 'originating_purchase_order'];
		const table = 'quarterly_reconciliation_statement_originating_purchase_orders';
		try {
			expect(await junction('sourced: false\n', long)).toEqual([]);
			expect(warn.mock.calls.flat().join('\n')).toContain(`'${table}' has no index '${table}_right_idx'`);
		} finally {
			warn.mockRestore();
		}
	});

	it.each(['', ', index: true'])("refuses a payload key's name over 63 bytes%s, naming what a junction can write", async (more) => {
		const payload = `fields:\n  originating_account_reference_id: { type: uuid, foreign_key: accounts.id${more} }\n`;
		await expect(junction(payload, between)).rejects.toThrow(
			'Postgres keeps 63 and would truncate it. A junction has no `indexes:`: say `index: false` on the field, for no index, ' +
				'or shorten the table name with `table:` at the top of the junction file, which renames the table.',
		);
	});
});
