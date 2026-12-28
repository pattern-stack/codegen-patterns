/**
 * One index name, one table (DDL-1): the whole-set check, over a clean pair with one line changed; that the names it
 * checks are the ones the tables print, over every fixture set; and that both commands run it.
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { customFieldKeysOf, plainIndexesOf, uniqueIndexesOf, validateIndexNames } from '../../parser/validate-index-names';
import { lookupIndexOf } from '../../derived/constraints/declared';
import type { IndexFact } from '../../derived/constraints/types';
import { findYamlFiles } from '../../utils/find-yaml-files';
import { baselineSet, type DefinitionSet, REPO_ROOT } from '../derived/_inputs';
import { RENDER_MATRIX } from '../derived/_render-matrix';
import { DEFAULT_TARGET_PAIR, targetPairRow } from '../../targets/pairs';
import { exampleDocuments } from '../_custom-fields';
import { backendLocalsFor } from '../derived/_render';
import { parseRaw, type RawYaml } from './inheritance-family';

const entity = (name: string, over: Partial<RawYaml> = {}): RawYaml => ({
	entity: { name, plural: `${name}s` },
	fields: { due_at: { type: 'datetime' }, code: { type: 'string', required: true } },
	...over,
});
const messages = (...raws: RawYaml[]) =>
	validateIndexNames(raws.map((r, i) => parseRaw(r, `e${i}.yaml`)), { tenancyColumn: 'tenant_id', target: DEFAULT_TARGET_PAIR }).map((i) => i.message);
const partial = { fields: ['due_at'], where: 'due_at IS NOT NULL', name: 'due_idx' };

describe('index names over the whole set', () => {
	it('two entities may index the same columns: the default name starts with the table', () => {
		expect(messages(entity('invoice', { indexes: [{ fields: ['due_at'] }] }), entity('receipt', { indexes: [{ fields: ['due_at'] }] }))).toEqual([]);
	});

	it('refuses one written name on two entities, naming both and where', () => {
		expect(messages(entity('invoice', { indexes: [{ fields: ['code'] }, partial] }), entity('receipt', { indexes: [partial] }))).toEqual([
			"'invoice' (indexes[1]) and 'receipt' (indexes[0]) both name an index 'due_idx'. A database has one list of index names for all its tables: give one of them another name.",
		]);
	});

	it('a unique is an index too', () => {
		expect(messages(entity('invoice', { indexes: [partial] }), entity('receipt', { unique_indexes: [{ fields: ['code'], name: 'due_idx' }] }))).toHaveLength(1);
	});

	it('reads the second index a unique needs for the rows with no tenant, and an identity', () => {
		const invoice = (tenant_scoped: RawYaml['tenant_scoped']) =>
			entity('invoice', {
				tenant_scoped,
				unique_indexes: [{ fields: ['code'], where: 'due_at IS NOT NULL', name: 'live_code' }],
				behaviors: ['external_id_tracking'],
			});
		const scoped = invoice({ nullable: true });
		const named = (name: string) => entity('receipt', { indexes: [{ fields: ['code'], name }] });
		for (const name of ['live_code', 'live_code_no_tenant', 'uq_invoices_tenant_provider_external_id', 'uq_invoices_provider_external_id']) {
			expect(messages(scoped, named(name))).toHaveLength(1);
		}
		expect(messages(scoped, named('live_code_no_tenants'))).toEqual([]);
		// With a tenant for every row (KEY-1's default) there is no second index, so its name is free.
		for (const name of ['live_code_no_tenant', 'uq_invoices_provider_external_id']) expect(messages(invoice(true), named(name))).toEqual([]);
	});

	it('knows a rule per person has two indexes where one for everybody has one (UNIQUE-1)', () => {
		const task = (over: Partial<RawYaml> = {}) => entity('task', { tenant_scoped: { nullable: true }, unique_indexes: [{ fields: ['code'] }], ...over });
		const named = entity('receipt', { indexes: [{ fields: ['code'], name: 'tasks_code_uniq' }] });
		expect(messages(task(), named)).toEqual([]);
		expect(messages(task({ behaviors: ['user_tracking'] }), named)).toHaveLength(1);
		expect(messages(task({ behaviors: ['user_tracking'], unique_indexes: [{ fields: ['code'], user: false }] }), named)).toEqual([]);
		const columns = uniqueIndexesOf(parseRaw(task({ behaviors: ['user_tracking'] }), 'task.yaml'), undefined, { tenancyColumn: 'tenant_id', target: DEFAULT_TARGET_PAIR }).map((i) => i.lookup.columns);
		expect(columns).toEqual([['tenant_id', 'code', 'user_id'], ['code', 'user_id']]);
	});

	it("reads a custom-field value table's key, which the generator names (UPSERT-1)", () => {
		const required = { type: 'uuid', required: true };
		const values = entity('answer', {
			fields: { entity_type: { type: 'string', required: true }, entity_id: required, field_definition_id: required, user_id: required },
			eav_value_table: true,
			eav_definition_table: 'field_definition',
		});
		expect(messages(values, entity('receipt', { indexes: [{ fields: ['code'], name: 'uq_answers_current_value' }] }))).toEqual([
			"'answer' (its custom-field key) and 'receipt' (indexes[0]) both name an index 'uq_answers_current_value'. A database has one list of index names for all its tables: give one of them another name.",
		]);
	});

	it('reads the uniques a version_of brings', () => {
		const version = entity('list_version', {
			relationships: { list: { type: 'version_of', target: 'list', foreign_key: 'list_id', inverse: 'versions' } },
		});
		const named = (name: string) => entity('receipt', { indexes: [{ fields: ['code'], name }] });
		expect(messages(version, named('list_versions_one_draft_uniq'))[0]).toContain('relationships.list (version_of)');
		expect(messages(version, named('list_versions_list_id_number_uniq'))).toHaveLength(1);
	});

	it("reads default names: a written one can meet another table's", () => {
		const tenant = (name: string, over: Partial<RawYaml> = {}) => entity(name, { tenant_scoped: true, ...over });
		const named = (name: string) => entity('receipt', { indexes: [{ fields: ['code'], name }] });
		expect(messages(entity('invoice', { fields: { code: { type: 'string', index: true } } }), named('invoices_code_idx'))).toHaveLength(1);
		expect(messages(tenant('invoice'), named('invoices_tenant_id_idx'))).toHaveLength(1);
		expect(messages(tenant('invoice', { indexes: [{ fields: ['code'] }] }), named('invoices_tenant_id_code_idx'))).toHaveLength(1);
		expect(messages(tenant('invoice', { indexes: [{ fields: ['code'], tenant: false }] }), named('invoices_code_idx'))).toHaveLength(1);
		expect(messages(tenant('invoice', { indexes: [{ fields: ['code'] }] }), named('invoices_code_idx'))).toEqual([]);
	});

	it('refuses an index named like a table: a database has one list for both', () => {
		expect(messages(entity('invoice'), entity('receipt', { indexes: [{ ...partial, name: 'invoices' }] }))).toEqual([
			"'receipt' (indexes[0]) names an index 'invoices', which is the table of 'invoice'. A database has one list of names for its tables and indexes: give the index another name.",
		]);
	});

	it("reads a part's key, which is indexed without being asked", () => {
		const line = entity('line', { relationships: { invoice: { type: 'part_of', target: 'invoice', foreign_key: 'invoice_id', inverse: 'lines' } } });
		expect(messages(entity('invoice'), line, entity('receipt', { indexes: [{ fields: ['code'], name: 'lines_invoice_id_idx' }] }))).toHaveLength(1);
	});

	it("reads the index of a field's foreign_key to a generated table, and none for a table of the app's", () => {
		const refers = (table: string) =>
			entity('line', { fields: { invoice_id: { type: 'uuid', foreign_key: `${table}.id` } } });
		const taken = entity('receipt', { indexes: [{ fields: ['code'], name: 'lines_invoice_id_idx' }] });
		expect(messages(entity('invoice'), refers('invoices'), taken)).toHaveLength(1);
		expect(messages(entity('invoice'), refers('app_invoices'), taken)).toEqual([]);
	});

	it('leaves two equal names within one entity to the table check', () => {
		expect(messages(entity('invoice', { indexes: [partial, partial] }))).toEqual([]);
	});
});

/** A directory's own entity files, raw, as hygen reads them. */
const directory = (dir: string): DefinitionSet => ({
	entities: findYamlFiles(join(REPO_ROOT, dir))
		.filter((file) => dirname(file) === join(REPO_ROOT, dir))
		.map((file) => parseYaml(readFileSync(file, 'utf8')) as RawYaml)
		.filter((raw) => raw.entity) as unknown as DefinitionSet['entities'],
	junctions: [],
});

/**
 * Sets no fixture holds, each a place where the name check reads something only it reads: the table printed from the
 * same YAML must hold the same indexes.
 */
const lineSet = (line: Partial<RawYaml>, others: RawYaml[] = [entity('invoice')]): DefinitionSet =>
	({ entities: [...others, entity('line', line)], junctions: [] }) as unknown as DefinitionSet;
const toInvoice = { invoice: { type: 'belongs_to', target: 'invoice', foreign_key: 'invoice_id' } };
const keyed = (over: Partial<RawYaml> = {}) => lineSet({ relationships: toInvoice, ...over });
const fields = (invoiceId: Record<string, unknown>) => ({ code: { type: 'string' }, due_at: { type: 'datetime' }, invoice_id: { type: 'uuid', ...invoiceId } });
const onKey = (where: string) => ({ fields: ['invoice_id'], where, name: 'one_of' });

const HAND_MADE: [string, DefinitionSet, DefinitionSet['entities'][number]?][] = [
	['timestamps and soft delete under a tenant', lineSet({ tenant_scoped: true, behaviors: ['timestamps', 'soft_delete'] })],
	['a gin index that starts with a key', keyed({ indexes: [{ fields: ['invoice_id', 'code'], using: 'gin' }] })],
	['a key that says index: false', keyed({ fields: fields({ index: false }) })],
	['a unique over other rows', keyed({ unique_indexes: [onKey('code IS NOT NULL')] })],
	['an index over other rows', keyed({ indexes: [onKey('code IS NOT NULL')] })],
	['a unique over the rows that have the key', keyed({ unique_indexes: [onKey('invoice_id IS NOT NULL')] })],
	['an index over the rows that have the key', keyed({ indexes: [onKey('invoice_id IS NOT NULL')] })],
	[
		'the tenant column with a foreign_key',
		lineSet({ tenant_scoped: true, fields: { code: { type: 'string' }, tenant_id: { type: 'uuid', required: true, foreign_key: 'tenants.id' } } }, [entity('tenant')]),
	],
	['a unique over the tenant column alone', lineSet({ tenant_scoped: true, behaviors: ['user_tracking'], unique_indexes: [{ fields: ['tenant_id'] }] }, [])],
	['the same, one for everybody', lineSet({ tenant_scoped: true, behaviors: ['user_tracking'], unique_indexes: [{ fields: ['tenant_id'], user: false }] }, [])],
];

interface Printed {
	builder: string;
	name: string;
	source: string;
	fact?: IndexFact;
}
type Columns = Record<string, readonly (string | null)[]>;

/** A table's plain indexes by name, with the columns of each: as the name check reads them, and as the table prints them. */
const checkedColumns = (indexes: ReturnType<typeof plainIndexesOf>): Columns =>
	Object.fromEntries(indexes.map((i) => [i.name, i.lookup.columns]));
const printedColumns = (constraints: Printed[], pair: ReturnType<typeof targetPairRow>): Columns =>
	Object.fromEntries(constraints.filter((c) => c.builder === 'index').map((c) => [c.name, lookupIndexOf(c.fact as IndexFact, pair).columns]));

describe('the names it checks are the ones the tables print', () => {
	const sets: [string, DefinitionSet][] = [
		['the baseline', baselineSet()],
		['the scaffold', directory('test/scaffold/entities')],
		['the smoke set', directory('test/smoke/fixtures')],
		...HAND_MADE.map(([name, set]): [string, DefinitionSet] => [name, set]),
		...RENDER_MATRIX.map((c): [string, DefinitionSet] => [c.id, c]),
	];
	it.each(sets)('%s', (_name, set) => {
		const parsed = new Map(set.entities.map((d) => [d.entity.name, parseRaw(structuredClone(d) as unknown as RawYaml)]));
		const checked: Record<string, string[]> = {};
		const printed: Record<string, string[]> = {};
		const checkedOn: Record<string, Columns> = {};
		const printedOn: Record<string, Columns> = {};
		for (const [name, entity] of parsed) {
			const base = entity.inherits ? parsed.get(entity.inherits.base) : undefined;
			const options = { tenancyColumn: 'tenant_id', entities: [...parsed.values()], target: DEFAULT_TARGET_PAIR };
			checked[name] = [...plainIndexesOf(entity, base, options), ...uniqueIndexesOf(entity, base, options), ...customFieldKeysOf(entity, base, options)].map((i) => i.name).sort();
			const locals = backendLocalsFor(set, name, { ownedTableNames: options.entities.map((e) => e.table) }) as unknown as {
				tableConstraints: Printed[];
			};
			checkedOn[name] = checkedColumns(plainIndexesOf(entity, base, options));
			printedOn[name] = printedColumns(locals.tableConstraints, DEFAULT_TARGET_PAIR);
			printed[name] = locals.tableConstraints
				.filter((c) => ['index', 'unique', 'uniqueIndex'].includes(c.builder) && !c.source.startsWith('the target of a key in another table'))
				.map((c) => c.name)
				.sort();
		}
		expect(checked).toEqual(printed);
		expect(checkedOn).toEqual(printedOn);
	});

	it('the same on SQLite, where a unique with equal empty values serves no key', () => {
		const part = entity('line', {
			tenant_scoped: true,
			behaviors: ['timestamps', 'soft_delete'],
			relationships: { invoice: { type: 'part_of', target: 'invoice', foreign_key: 'invoice_id', inverse: 'lines' } },
			unique_indexes: [{ fields: ['invoice_id', 'code'] }],
		});
		const set = lineSet(part, [entity('invoice', { tenant_scoped: true })]);
		const parsed = parseRaw(structuredClone(part), 'line.yaml');
		const target = targetPairRow({ database: 'sqlite', orm: 'drizzle' });
		const options = { tenancyColumn: 'tenant_id', entities: [parsed, parseRaw(entity('invoice', { tenant_scoped: true }), 'invoice.yaml')], target };
		const checked = [...plainIndexesOf(parsed, undefined, options), ...uniqueIndexesOf(parsed, undefined, options)].map((i) => i.name);
		const locals = backendLocalsFor(set, 'line', { target: { database: 'sqlite', orm: 'drizzle' } }) as unknown as {
			tableConstraints: Printed[];
		};
		expect(checkedColumns(plainIndexesOf(parsed, undefined, options))).toEqual(printedColumns(locals.tableConstraints, target));
		expect(checked).toContain('lines_invoice_id_idx');
		const printed = locals.tableConstraints.filter((c) => ['index', 'unique', 'uniqueIndex'].includes(c.builder)).map((c) => c.name);
		expect(checked.sort()).toEqual(printed.sort());
	});
});

describe("the options of a custom field: the unique of an option's key serves the key to its definition", () => {
	const noTenant = (docs: Record<string, any>) => {
		for (const doc of Object.values(docs)) {
			delete doc.tenant_scoped;
			delete doc.fields.tenant_id;
		}
	};
	const ownIndex = (docs: Record<string, any>) => {
		docs.field_option.fields.field_id = { type: 'uuid', required: true, index: true };
	};
	it.each<[string, (docs: Record<string, any>) => void, string[]]>([
		['with a tenant', () => {}, []],
		['without one', noTenant, []],
		['index: true, with a tenant', ownIndex, ['field_options_field_id_idx']],
		['index: true, without one', (docs) => (noTenant(docs), ownIndex(docs)), ['field_options_field_id_idx']],
	])('%s', (_name, edit, own) => {
		const entities = Object.values(exampleDocuments(edit));
		const parsed = entities.map((doc) => parseRaw(structuredClone(doc)));
		const option = parsed.find((e) => e.name === 'field_option')!;
		const onKey = (names: string[]) => names.filter((name) => name.includes('field_id'));
		expect(onKey(plainIndexesOf(option, undefined, { tenancyColumn: 'tenant_id', entities: parsed, target: DEFAULT_TARGET_PAIR }).map((i) => i.name))).toEqual(own);
		const set = { entities, junctions: [] } as unknown as DefinitionSet;
		const locals = backendLocalsFor(set, 'field_option', { ownedTableNames: parsed.map((e) => e.table) }) as unknown as {
			tableConstraints: { builder: string; name: string }[];
		};
		expect(onKey(locals.tableConstraints.filter((c) => c.builder === 'index').map((c) => c.name))).toEqual(own);
	});

	it("a family child's carries the tenant of its base", () => {
		const base = parseRaw(entity('choice', { tenant_scoped: true }), 'choice.yaml');
		const docs = exampleDocuments((d) => {
			delete d.field_option.tenant_scoped;
		});
		const parsed = Object.values(docs).map((doc) => parseRaw(doc));
		const option = parsed.find((e) => e.name === 'field_option')!;
		const keys = customFieldKeysOf(option, base, { tenancyColumn: 'tenant_id', entities: parsed, target: DEFAULT_TARGET_PAIR });
		expect(keys.map((k) => k.lookup.columns)).toEqual([['tenant_id', 'field_id', 'key']]);
	});
});

describe('both commands refuse it', () => {
	const roots: string[] = [];
	afterAll(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	});
	it.each([[['entity', 'validate']], [['entity', 'new', '--all', '--force']]])(
		'%j',
		(args) => {
			mkdirSync(join(REPO_ROOT, 'test/tmp'), { recursive: true });
			const root = mkdtempSync(join(REPO_ROOT, 'test/tmp/index-names-'));
			roots.push(root);
			mkdirSync(join(root, 'entities'));
			writeFileSync(join(root, 'codegen.config.yaml'), 'runtime: vendored\npaths:\n  entities: entities\n');
			for (const name of ['invoice', 'receipt']) {
				writeFileSync(join(root, 'entities', `${name}.yaml`), JSON.stringify(entity(name, { indexes: [partial] })));
			}
			const r = spawnSync('bun', [join(REPO_ROOT, 'src/cli/index.ts'), ...args], { cwd: root, encoding: 'utf8' });
			expect(r.status).toBe(1);
			expect(`${r.stdout}${r.stderr}`).toContain("'invoice' (indexes[0]) and 'receipt' (indexes[0]) both name an index 'due_idx'");
		},
		60_000,
	);

	// A SQLite unique with equal empty values serves no key, so a part under one keeps its own index, and its name is
	// taken. By the Postgres rule there is no such index, so a command that asks by it says nothing.
	it.each([[['entity', 'validate', '--json']], [['project', 'inspect', '--kind', 'analyze', '--json']], [['project', 'graph', '--json']]])(
		"%j asks by the project's own database",
		(args) => {
			mkdirSync(join(REPO_ROOT, 'test/tmp'), { recursive: true });
			const root = mkdtempSync(join(REPO_ROOT, 'test/tmp/index-names-'));
			roots.push(root);
			mkdirSync(join(root, 'entities'));
			writeFileSync(join(root, 'codegen.config.yaml'), 'runtime: package\ntarget: { database: sqlite, orm: drizzle }\npaths:\n  entities: entities\n');
			const scoped = { tenant_scoped: true, fields: { code: { type: 'string', required: true }, tenant_id: { type: 'uuid', required: true } } };
			const set = [
				entity('invoice', scoped),
				entity('line', {
					...scoped,
					relationships: { invoice: { type: 'part_of', target: 'invoice', foreign_key: 'invoice_id', inverse: 'lines' } },
					unique_indexes: [{ fields: ['invoice_id', 'code'] }],
				}),
				entity('receipt', { indexes: [{ fields: ['code'], name: 'lines_invoice_id_idx' }] }),
			];
			for (const raw of set) writeFileSync(join(root, 'entities', `${(raw.entity as { name: string }).name}.yaml`), JSON.stringify(raw));
			const r = spawnSync('bun', [join(REPO_ROOT, 'src/cli/index.ts'), ...args], { cwd: root, encoding: 'utf8' });
			expect(`${r.stdout}${r.stderr}`).toContain("both name an index 'lines_invoice_id_idx'");
			expect(r.status).toBe(1);
		},
		60_000,
	);
});
