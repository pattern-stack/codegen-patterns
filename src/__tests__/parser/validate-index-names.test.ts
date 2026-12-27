/**
 * One index name, one table (DDL-1): the whole-set check, over a clean pair with one line changed; that the names it
 * checks are the ones the tables print, over every fixture set; and that both commands run it.
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { customFieldIndexesOf, plainIndexesOf, uniqueIndexesOf, validateIndexNames } from '../../parser/validate-index-names';
import { findYamlFiles } from '../../utils/find-yaml-files';
import { baselineSet, type DefinitionSet, REPO_ROOT } from '../derived/_inputs';
import { RENDER_MATRIX } from '../derived/_render-matrix';
import { backendLocalsFor } from '../derived/_render';
import { parseRaw, type RawYaml } from './inheritance-family';

const entity = (name: string, over: Partial<RawYaml> = {}): RawYaml => ({
	entity: { name, plural: `${name}s` },
	fields: { due_at: { type: 'datetime' }, code: { type: 'string', required: true } },
	...over,
});
const messages = (...raws: RawYaml[]) =>
	validateIndexNames(raws.map((r, i) => parseRaw(r, `e${i}.yaml`)), { tenancyColumn: 'tenant_id' }).map((i) => i.message);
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
		const scoped = entity('invoice', {
			tenant_scoped: true,
			unique_indexes: [{ fields: ['code'], where: 'due_at IS NOT NULL', name: 'live_code' }],
			behaviors: ['external_id_tracking'],
		});
		const named = (name: string) => entity('receipt', { indexes: [{ fields: ['code'], name }] });
		for (const name of ['live_code', 'live_code_no_tenant', 'uq_invoices_tenant_provider_external_id', 'uq_invoices_provider_external_id']) {
			expect(messages(scoped, named(name))).toHaveLength(1);
		}
		expect(messages(scoped, named('live_code_no_tenants'))).toEqual([]);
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

describe('the names it checks are the ones the tables print', () => {
	const sets: [string, DefinitionSet][] = [
		['the baseline', baselineSet()],
		['the scaffold', directory('test/scaffold/entities')],
		['the smoke set', directory('test/smoke/fixtures')],
		...RENDER_MATRIX.map((c): [string, DefinitionSet] => [c.id, c]),
	];
	it.each(sets)('%s', (_name, set) => {
		const parsed = new Map(set.entities.map((d) => [d.entity.name, parseRaw(structuredClone(d) as unknown as RawYaml)]));
		const checked: Record<string, string[]> = {};
		const printed: Record<string, string[]> = {};
		for (const [name, entity] of parsed) {
			const base = entity.inherits ? parsed.get(entity.inherits.base) : undefined;
			const options = { tenancyColumn: 'tenant_id' };
			// The value tables' own indexes are printed in another file: `custom-field-tables.test.ts` holds those names.
			const custom = customFieldIndexesOf(entity, [...parsed.values()]).filter((i) => !entity.customFields?.indexes.includes(i.name));
			checked[name] = [...plainIndexesOf(entity, base, options), ...uniqueIndexesOf(entity, base, options), ...custom].map((i) => i.name).sort();
			const locals = backendLocalsFor(set, name, { ownedTableNames: [...parsed.values()].map((e) => e.table) }) as unknown as {
				tableConstraints: { builder: string; name: string; source: string }[];
			};
			printed[name] = locals.tableConstraints
				.filter((c) => ['index', 'unique', 'uniqueIndex'].includes(c.builder) && !c.source.startsWith('inherits / match'))
				.map((c) => c.name)
				.sort();
		}
		expect(checked).toEqual(printed);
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
});
