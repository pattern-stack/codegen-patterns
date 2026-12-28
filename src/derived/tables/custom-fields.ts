/**
 * The facts of typed custom fields (FIELDS-1): the two tables an entity with `custom_fields:` has, and what the entity
 * that defines the fields, the one that holds their options and every entity a key points at must offer them.
 *
 * The two tables are facts, not entities of the set: an entity gets an `id`, routes, commands and a feed unless every
 * reader skips it, and one that forgot would hand out everybody's values. Only who prints a table asks for them.
 *
 * The tenant is in a key exactly when both of its ends have one.
 *
 * Text is the target's (`src/targets/`). Hygen-safe: reached from `entity-locals.js`.
 */

import { createHash } from 'node:crypto';

import { camelCase } from '../../config/file-naming.js';
import { sqlTableName } from '../../config/table-naming.js';
import {
	CUSTOM_FIELD_TYPES,
	type CustomFieldSet,
	customFieldSetOf,
	type CustomFieldTypeRow,
	definitionTypesOf,
	REFERENCE_VALUE,
} from '../../schema/custom-fields.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { memberTenantColumn } from '../../schema/tenancy.js';
import { targetPairRow } from '../../targets/pairs.js';
import type { PredicateSegment } from '../constraints/predicate.js';
import type { CheckFact, ForeignKeyFact, IndexFact, KeyTarget, UniqueFact } from '../constraints/types.js';
import { uniqueFactsOf, uniqueNames } from '../constraints/uniques.js';
import { pascalCase } from '../api/names.js';
import type { ColumnFact, ColumnKind } from './types.js';

export interface CustomFieldTablesInput {
	/** Every entity definition of the project. */
	readonly definitions: Iterable<EntityDefinition>;
	/** The project's `tenancy.column`. */
	readonly tenancyColumn: string;
	/** The project's `tables.prefix`. */
	readonly tablePrefix: string;
}

export interface CustomFieldTable {
	/** The SQL name. */
	readonly name: string;
	/** The generated export. */
	readonly export: string;
	/** The generated name of one row's type (`CustomerFieldValue`), and of an insert's. */
	readonly rowType: string;
	readonly insertType: string;
	/** Each entity whose table a key points at, once, in the keys' order. */
	readonly targets: ReadonlyArray<{ readonly entity: string; readonly export: string }>;
	readonly columns: readonly ColumnFact[];
	readonly primaryKey: ReadonlyArray<{ readonly column: string; readonly prop: string }>;
	/** `<table>_pkey`, as Postgres names a key by itself; shortened as every other name is. */
	readonly primaryKeyName: string;
	readonly foreignKeys: readonly ForeignKeyFact[];
	readonly checks: readonly CheckFact[];
	readonly indexes: readonly IndexFact[];
}

/** Custom fields need Postgres, so its limit on a name is theirs. */
const MAX_BYTES = targetPairRow({ database: 'postgres', orm: 'drizzle' }).identifierMaxBytes!;

/**
 * A name of the two tables as Postgres can keep it: one over the limit becomes its start and a hash of the whole, since
 * the author writes none of its parts but the entity's name.
 */
export function customFieldIdentifier(name: string): string {
	if (Buffer.byteLength(name) <= MAX_BYTES) return name;
	const hash = createHash('sha256').update(name).digest('hex').slice(0, 8);
	return `${Buffer.from(name).subarray(0, MAX_BYTES - hash.length - 1).toString()}_${hash}`;
}

interface TableName {
	/** The SQL name in full: what the table's keys, checks and indexes are named from. */
	readonly whole: string;
	readonly name: string;
	readonly export: string;
	/** The types the file exports for this table. */
	readonly rowType: string;
	readonly insertType: string;
}

/** The names of an owner's two tables: `<owner>_field_values` and `<owner>_field_choices`, under the tables' prefix. */
export function customFieldTableNames(
	owner: { readonly name: string; readonly table_prefix?: string },
	tablePrefix: string,
): { readonly values: TableName; readonly choices: TableName } {
	const named = (row: 'value' | 'choice'): TableName => {
		const plural = `${owner.name}_field_${row}s`;
		const whole = sqlTableName({ name: owner.name, plural, table_prefix: owner.table_prefix }, tablePrefix);
		const rowType = pascalCase(`${owner.name}_field_${row}`);
		return { whole, name: customFieldIdentifier(whole), export: plural, rowType, insertType: `${rowType}Insert` };
	};
	return { values: named('value'), choices: named('choice') };
}

/** The value columns of an owner's table that are indexed, and the choices' index: the names, for who checks them. */
export function customFieldIndexNames(
	owner: { readonly name: string; readonly table_prefix?: string },
	references: readonly string[],
	tablePrefix: string,
): string[] {
	const { values, choices } = customFieldTableNames(owner, tablePrefix);
	return [...valueColumnsOf(references).map((v) => indexName(values.whole, v.column)), indexName(choices.whole, 'option_id')];
}

const indexName = (table: string, column: string) => customFieldIdentifier(`${table}_${column}_idx`);

interface Column {
	readonly column: string;
	readonly prop: string;
}
const col = (column: string): Column => ({ column, prop: camelCase(column) });

/** One end of a key: the table pointed at, and its own name for the tenant column (`null` when it has none). */
interface End {
	readonly entity: string;
	readonly export: string;
	readonly table: string;
	readonly tenant: string | null;
}

interface Context {
	readonly set: CustomFieldSet<EntityDefinition>;
	endOf(name: string): End;
}

function contextOf(input: CustomFieldTablesInput): Context | null {
	const byName = new Map([...input.definitions].map((d) => [d.entity.name, d]));
	const set = customFieldSetOf(byName.values());
	if (!set) return null;
	const endOf = (name: string): End => {
		const def = byName.get(name);
		if (!def) throw new Error(`[codegen] custom fields: there is no entity '${name}'.`);
		const base = typeof def.inherits === 'string' ? def.inherits : def.inherits?.base;
		return {
			entity: name,
			export: def.entity.plural,
			table: sqlTableName(def.entity, input.tablePrefix),
			tenant: memberTenantColumn(def.tenant_scoped, base === undefined ? undefined : byName.get(base)?.tenant_scoped, input.tenancyColumn),
		};
	};
	return { set, endOf };
}

const optionsEntityOf = (set: CustomFieldSet<EntityDefinition>): string => set.definitions.defines_custom_fields!.options;

const column = (name: string, kind: ColumnKind, more: Partial<ColumnFact> = {}): ColumnFact => ({
	...col(name),
	name,
	path: [name],
	origin: 'custom_fields',
	kind,
	isArray: false,
	nullable: false,
	default: null,
	choices: null,
	maxLength: null,
	withTimezone: kind === 'instant' ? true : null,
	time: kind === 'date' ? 'day' : kind === 'instant' ? 'moment' : null,
	generatedId: false,
	...more,
});

const enumColumn = (name: string, choices: readonly string[], fixed?: string): ColumnFact =>
	column(name, 'enum', { choices, default: fixed === undefined ? null : { value: fixed } });

/** `<column> <op>`, as a CHECK or a partial index writes it. */
const about = (name: string, text: string): PredicateSegment[] => [col(name), { text }];

/** One value column of the values table: a type's, or a reference's. */
interface ValueColumn {
	readonly column: string;
	/** The definition's `type` whose value is here. */
	readonly type: string;
	readonly row: CustomFieldTypeRow;
}

function valueColumnsOf(references: readonly string[]): ValueColumn[] {
	return [
		...Object.entries(CUSTOM_FIELD_TYPES).flatMap(([type, row]) => (row.valueColumn === null ? [] : [{ column: row.valueColumn, type, row }])),
		...references.map((type) => ({ column: `${type}_value`, type, row: REFERENCE_VALUE })),
	];
}

/** `case when type = 'x' then x_value is not null [and <rule>] else x_value is null end`: exactly the type's column. */
function valueCheck(table: string, { column: name, type, row }: ValueColumn): CheckFact {
	const value = col(name);
	return {
		name: customFieldIdentifier(`${table}_${name}_check`),
		expression: [
			{ text: 'case when ' },
			col('type'),
			{ text: ` = '${type}' then ` },
			value,
			{ text: ' is not null' },
			...(row.rule === null ? [] : [{ text: ' and ' }, ...row.rule(value)]),
			{ text: ' else ' },
			value,
			{ text: ' is null end' },
		],
	};
}

function valueIndex(table: string, owner: string, { column: name, row }: ValueColumn): IndexFact {
	const on = (key: KeyTarget) => ({ on: key, order: 'asc' as const, nulls: null, opclass: null });
	const keys = row.index!({ field: col('field_id'), value: col(name), record: col(`${owner}_id`) });
	return { name: indexName(table, name), method: 'btree', keys: keys.map(on), where: about(name, ' is not null') };
}

/** What both tables of `owner` have, with `between` after the two ids. */
function sharedColumns(owner: string, tenant: string | null, between: readonly ColumnFact[]): ColumnFact[] {
	return [
		column(`${owner}_id`, 'uuid'),
		column('field_id', 'uuid'),
		...between,
		...(tenant === null ? [] : [column(tenant, 'uuid')]),
		enumColumn('entity_type', [owner], owner),
	];
}

const valueTableColumns = (owner: string, tenant: string | null, values: readonly ValueColumn[]): ColumnFact[] => [
	...sharedColumns(owner, tenant, []),
	enumColumn('type', values.map((x) => x.type)),
	...values.map((x) => column(x.column, x.row.kind, { nullable: true })),
];

const choiceTableColumns = (owner: string, tenant: string | null): ColumnFact[] => [
	...sharedColumns(owner, tenant, [column('option_id', 'uuid')]),
	enumColumn('type', ['options'], 'options'),
];

const twiceIn = (columns: readonly ColumnFact[]): string | null =>
	columns.find((c, i) => columns.findIndex((other) => other.name === c.name) !== i)?.name ?? null;

/**
 * A column one of the two tables would have twice, since the record's (`<owner>_id`) and the tenant's take their names
 * from the author, or `null`.
 */
export function customFieldColumnTwice(owner: string, references: readonly string[], tenant: string | null): string | null {
	return twiceIn(valueTableColumns(owner, tenant, valueColumnsOf(references))) ?? twiceIn(choiceTableColumns(owner, tenant));
}

/** `[]` for an entity without `custom_fields:`, else its values table and its choices table. */
export function customFieldTablesOf(owner: string, input: CustomFieldTablesInput): CustomFieldTable[] {
	const context = contextOf(input);
	const entry = context?.set.owners.find((o) => o.definition.entity.name === owner);
	if (!context || !entry) return [];
	const { set, endOf } = context;
	const names = customFieldTableNames(entry.definition.entity, input.tablePrefix);
	const ownerEnd = endOf(owner);
	const definitionsEnd = endOf(set.definitions.entity.name);
	const optionEnd = endOf(optionsEntityOf(set));
	// The value tables take the owner's name for the tenant column.
	const tenant = ownerEnd.tenant;
	const record = `${owner}_id`;
	const values = valueColumnsOf(entry.references);

	/** A key: the reference, the matched columns, the tenant. */
	const key = (
		table: TableName,
		reference: string,
		end: End,
		matched: ReadonlyArray<readonly [local: string, target: string]>,
		onDelete: ForeignKeyFact['onDelete'],
	): ForeignKeyFact => {
		const tenanted = tenant !== null && end.tenant !== null;
		const columns = [reference, ...matched.map(([local]) => local), ...(tenanted ? [tenant] : [])];
		const targetColumns = ['id', ...matched.map(([, target]) => target), ...(tenanted ? [end.tenant!] : [])];
		return {
			name: customFieldIdentifier(`${table.whole}_${reference}_${tenanted ? 'tenant_' : ''}fk`),
			props: columns.map(camelCase),
			columns,
			targetExport: end.export,
			targetTable: end.table,
			targetProps: targetColumns.map(camelCase),
			targetColumns,
			onDelete,
			onUpdate: null,
			clears: null,
		};
	};
	const ownerKey = (t: TableName) => key(t, record, ownerEnd, [], 'cascade');
	const fieldKey = (t: TableName) => key(t, 'field_id', definitionsEnd, [['entity_type', 'entity_type'], ['type', 'type']], 'no action');
	const optionKey = (t: TableName, reference: string) => key(t, reference, optionEnd, [['field_id', 'field_id']], 'no action');
	const ownerCheck = (t: TableName): CheckFact => ({
		name: customFieldIdentifier(`${t.whole}_entity_type_check`),
		expression: about('entity_type', ` = '${owner}'`),
	});

	const table = (
		t: TableName,
		ends: readonly End[],
		columns: readonly ColumnFact[],
		primaryKey: readonly string[],
		rest: Pick<CustomFieldTable, 'foreignKeys' | 'checks' | 'indexes'>,
	): CustomFieldTable => {
		// `validateCustomFields` refuses these over the set; this is for a caller that never asked it.
		const twice = twiceIn(columns);
		if (twice !== null) {
			throw new Error(`[codegen] custom fields of '${owner}': the table '${t.name}' would have two columns '${twice}'. Give the entity another name.`);
		}
		const targets = [...new Map(ends.map((end) => [end.export, { entity: end.entity, export: end.export }])).values()];
		const { name, rowType, insertType } = t;
		const primaryKeyName = customFieldIdentifier(`${t.whole}_pkey`);
		return { name, export: t.export, rowType, insertType, targets, columns, primaryKey: primaryKey.map(col), primaryKeyName, ...rest };
	};

	// The tenant ends both primary keys. A record has one tenant, so it keeps no more and no fewer rows apart; but an upsert
	// has to name it, so another tenant's finds no row to overwrite and its insert is refused by the record's key.
	const keyedByTenant = tenant === null ? [] : [tenant];
	const { values: v, choices: c } = names;
	const referred = entry.references.map((reference) => endOf(reference));
	const valueTable = table(
		v,
		[ownerEnd, definitionsEnd, optionEnd, ...referred],
		valueTableColumns(owner, tenant, values),
		[record, 'field_id', ...keyedByTenant],
		{
			foreignKeys: [
				ownerKey(v),
				fieldKey(v),
				optionKey(v, CUSTOM_FIELD_TYPES.option.valueColumn!),
				// The row it points at goes, and the value with it.
				...entry.references.map((reference) => key(v, `${reference}_value`, endOf(reference), [], 'cascade')),
			],
			checks: [
				ownerCheck(v),
				{ name: customFieldIdentifier(`${v.whole}_type_check`), expression: about('type', " <> 'options'") },
				...values.map((x) => valueCheck(v.whole, x)),
			],
			indexes: values.map((x) => valueIndex(v.whole, owner, x)),
		},
	);
	const choiceTable = table(
		c,
		[ownerEnd, definitionsEnd, optionEnd],
		choiceTableColumns(owner, tenant),
		[record, 'field_id', 'option_id', ...keyedByTenant],
		{
			foreignKeys: [ownerKey(c), fieldKey(c), optionKey(c, 'option_id')],
			checks: [ownerCheck(c), { name: customFieldIdentifier(`${c.whole}_type_check`), expression: about('type', " = 'options'") }],
			indexes: [
				{
					name: indexName(c.whole, 'option_id'),
					method: 'btree',
					keys: ['option_id', record].map((name) => ({ on: col(name), order: 'asc', nulls: null, opclass: null })),
					where: null,
				},
			],
		},
	);
	return [valueTable, choiceTable];
}

/** The column sets beside `id` that `name` must have unique, for the value tables' keys to point at. */
export function customFieldKeyTargets(name: string, input: CustomFieldTablesInput): string[][] {
	const definitions = [...input.definitions];
	const all = { ...input, definitions };
	const context = contextOf(all);
	const target = definitions.find((d) => d.entity.name === name);
	if (!context || !target) return [];
	const targets = new Map<string, string[]>();
	for (const owner of context.set.owners) {
		for (const table of customFieldTablesOf(owner.definition.entity.name, all)) {
			for (const key of table.foreignKeys) {
				const columns = key.targetColumns.filter((c) => c !== 'id');
				if (key.targetExport === target.entity.plural && columns.length > 0) targets.set([...columns].sort().join(), columns);
			}
		}
	}
	return [...targets.values()];
}

export interface CustomFieldRules {
	readonly uniques: ReadonlyArray<{ readonly fact: UniqueFact; readonly columns: readonly string[]; readonly comment: string }>;
	readonly checks: ReadonlyArray<{ readonly fact: CheckFact; readonly comment: string }>;
	/**
	 * For a column a `match:` derives and a check here holds: a value the check allows. A write whose parent isn't there stores
	 * it, so that the foreign key refuses the row and not the check, which the database asks first.
	 */
	readonly anyValues: Readonly<Record<string, string>>;
}

/** The types of a field that has options: a choice of one, or of several. */
const OPTION_TYPES = ['option', 'options'] as const;

/**
 * One key a tenant (when there is one) keeps once: a field's within its entity's live fields, an option's within its field.
 * What the table prints, the name check and the rule for a reference's index all read it.
 */
export function customFieldKeyUniques(table: string, tenant: string | null, of: 'definitions' | 'options'): readonly UniqueFact[] {
	const columns = [of === 'definitions' ? 'entity_type' : 'field_id', 'key'];
	return uniqueFactsOf({
		keys: columns.map((c) => ({ name: c, prop: camelCase(c), nullable: false })),
		tenant: tenant === null ? null : { name: tenant, prop: camelCase(tenant), nullable: false },
		person: null,
		live: null,
		where: of === 'definitions' ? about('deleted_at', ' is null') : null,
		nullsNotDistinct: undefined,
		names: uniqueNames(table, columns, tenant, `${table}_key_uniq`),
	});
}

/** The uniques and checks of the entity that defines the custom fields, and of the one that holds their options. */
export function customFieldRules(name: string, input: CustomFieldTablesInput): CustomFieldRules {
	const context = contextOf(input);
	const none: CustomFieldRules = { uniques: [], checks: [], anyValues: {} };
	if (!context) return none;
	const { set, endOf } = context;
	const defines = name === set.definitions.entity.name;
	if (!defines && name !== optionsEntityOf(set)) return none;

	const { table, tenant } = endOf(name);
	const list = (items: readonly string[]) => items.map((i) => `'${i}'`).join(', ');
	const check = (column: string, expression: PredicateSegment[], comment: string) => ({
		fact: { name: `${table}_${column}_check`, expression },
		comment,
	});
	const unique = (of: 'definitions' | 'options', within: string, comment: string) =>
		customFieldKeyUniques(table, tenant, of).map((fact) => ({ fact, columns: [...(tenant === null ? [] : [tenant]), within, 'key'], comment }));

	if (!defines) {
		return {
			uniques: unique('options', 'field_id', "defines_custom_fields: an option's key, once per field"),
			checks: [
				check('type', about('type', ` in (${list(OPTION_TYPES)})`), 'defines_custom_fields: only a choice has options'),
				check('key', about('key', " <> ''"), "defines_custom_fields: an option's key is not empty"),
			],
			anyValues: { type: OPTION_TYPES[0] },
		};
	}

	// Which references each entity's fields may point at.
	const referring = set.owners.filter((o) => o.references.length > 0);
	const anyEntity = definitionTypesOf([]);
	const types: PredicateSegment[] = [
		...about('type', ` in (${list(anyEntity)})`),
		...referring.flatMap((o) => [
			{ text: ' or (' },
			...about('entity_type', ` = '${o.definition.entity.name}' and `),
			...about('type', ` in (${list(o.references)}))`),
		]),
	];
	return {
		uniques: unique('definitions', 'entity_type', "defines_custom_fields: a field's key, once per entity"),
		checks: [
			check('entity_type', about('entity_type', ` in (${list(set.owners.map((o) => o.definition.entity.name))})`), 'defines_custom_fields: an entity with custom fields'),
			check('type', types, 'defines_custom_fields: a type, or what that entity may point at'),
			check('key', about('key', " ~ '^[A-Za-z][A-Za-z0-9_]*$'"), "defines_custom_fields: a field's key is a name"),
		],
		anyValues: {},
	};
}

/** A table as the store of custom field values names it: its export, and its property for the tenant (`null` when it has none). */
export interface CustomFieldStoreTable {
	readonly entity: string;
	readonly export: string;
	readonly tenantProp: string | null;
}

/** What the runtime's store of an entity's custom field values is told (FIELDS-2): which tables, and which property holds what. */
export interface CustomFieldStoreFacts {
	readonly record: CustomFieldStoreTable;
	/** The exports of the owner's own two tables. */
	readonly values: string;
	readonly choices: string;
	/** The record's id on both of them. */
	readonly recordIdProp: string;
	readonly definitions: CustomFieldStoreTable;
	readonly options: CustomFieldStoreTable;
	/** Each entity a field may point at, with the property of its value column. */
	readonly references: ReadonlyArray<CustomFieldStoreTable & { readonly prop: string }>;
}

/** `null` for an entity without `custom_fields:`. */
export function customFieldStoreOf(owner: string, input: CustomFieldTablesInput): CustomFieldStoreFacts | null {
	const context = contextOf(input);
	const entry = context?.set.owners.find((o) => o.definition.entity.name === owner);
	if (!context || !entry) return null;
	const { set, endOf } = context;
	const table = (name: string): CustomFieldStoreTable => {
		const end = endOf(name);
		return { entity: name, export: end.export, tenantProp: end.tenant === null ? null : camelCase(end.tenant) };
	};
	const names = customFieldTableNames(entry.definition.entity, input.tablePrefix);
	return {
		record: table(owner),
		values: names.values.export,
		choices: names.choices.export,
		recordIdProp: camelCase(`${owner}_id`),
		definitions: table(set.definitions.entity.name),
		options: table(optionsEntityOf(set)),
		references: entry.references.map((name) => ({ ...table(name), prop: camelCase(`${name}_value`) })),
	};
}
