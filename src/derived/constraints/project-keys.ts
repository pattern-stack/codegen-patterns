/**
 * Every key of a project's tables (KEY-1, DATABASE-1): the composite ones a relationship or a family holds and those of the
 * custom field tables. Derived over the whole set from `deriveEntityKeys` and
 * `customFieldTablesOf`, which the tables are rendered from, so what the database is checked against is what was generated.
 *
 * SQL names only: a table by its SQL name (TABLE-0), a key by its constraint's. What a database makes of them is its
 * renderer's (`src/targets/postgres/database-steps.ts`).
 */

import { inheritsOf } from '../../schema/inheritance.js';
import { sqlTableName, type TableNamingSource } from '../../config/table-naming.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { customFieldTablesOf } from '../tables/custom-fields.js';
import {
	deriveEntityKeys,
	familyKeys,
	keyColumnNullable,
	keyName,
	neededColumnCheckName,
	tenantColumnIn,
	type KeyContext,
	type KeyDefinition,
} from './keys.js';
import type { StoredKey, StoredRequired, StoredTable } from './types.js';
import { hasColumnDefault, type FieldNullabilityDeclaration } from '../../schema/field-nullability.js';

export interface ProjectKeysInput {
	/** Every entity's definition, by name. */
	readonly definitions: ReadonlyMap<string, KeyDefinition & { readonly entity: TableNamingSource }>;
	readonly tenancyColumn: string;
	/** The project's `tables.prefix`. */
	readonly tablePrefix: string;
	/** How much of a name the database keeps (`TARGET_PAIRS`), for a constraint whose name gives way to it. */
	readonly identifierMaxBytes: number | null;
}

export interface ProjectKeys {
	/** The composite keys, by entity name and then in declaration order. */
	readonly keys: readonly StoredKey[];
	/** Every column of a tenant, a reference or a key that must not be empty, once each, in the same order. */
	readonly required: readonly StoredRequired[];
	/** Every entity's table and its custom fields', whether or not anything above is on it. Not a junction's. */
	readonly tables: readonly StoredTable[];
}

export function deriveProjectKeys(input: ProjectKeysInput): ProjectKeys {
	const ctx: KeyContext = { definition: (name) => input.definitions.get(name), tenancyColumn: input.tenancyColumn };
	const tableOf = (name: string) => {
		const def = input.definitions.get(name);
		if (!def) throw new Error(`[codegen] '${name}' has no entity YAML, so its table's name is unknown.`);
		return sqlTableName(def.entity, input.tablePrefix);
	};
	const keys: StoredKey[] = [];
	const required: Array<Omit<StoredRequired, 'holds'>> = [];
	const tenants = new Map<string, string | null>();
	const tables: StoredTable[] = [];
	for (const name of [...input.definitions.keys()].sort()) {
		const def = input.definitions.get(name)!;
		const table = tableOf(name);
		const tenantColumn = tenantColumnIn(def, ctx);
		tenants.set(table, tenantColumn);
		tables.push({ on: name, table });
		const filled = (column: string) => {
			const field = def.fields?.[column] as FieldNullabilityDeclaration | null | undefined;
			return field != null && hasColumnDefault(field);
		};
		/** A column that must not be empty, unless another key said so already. */
		const mustHave = (column: string, hasDefault = filled(column)) => {
			if (!required.some((r) => r.table === table && r.column === column)) required.push({ on: `${name}.${column}`, table, column, filled: hasDefault });
		};
		if (tenantColumn !== null && !keyColumnNullable(def, tenantColumn, ctx)) mustHave(tenantColumn);
		for (const key of deriveEntityKeys(def, ctx)) {
			const on = `${name}.${key.relationship}`;
			const besides = key.beside.map(([local]) => local);
			if (!key.nullable) mustHave(key.column);
			for (const column of besides) if (!keyColumnNullable(def, column, ctx)) mustHave(column);
			if (key.beside.length === 0) continue;
			keys.push({
				on,
				table,
				name: keyName(table, key, input.identifierMaxBytes),
				columns: [key.column, ...besides],
				target: tableOf(key.target),
				targetColumns: ['id', ...key.beside.map(([, target]) => target)],
				onDelete: key.onDelete,
				onUpdate: key.onUpdate,
				clears: key.clears,
				needs: key.needs.map((column) => ({
					check: neededColumnCheckName(table, key.column, column, input.identifierMaxBytes),
					reference: key.column,
					column,
				})),
				filled: [key.column, ...besides].filter(filled),
			});
		}
		for (const own of customFieldTablesOf(name, { definitions: input.definitions.values() as Iterable<EntityDefinition>, tenancyColumn: input.tenancyColumn, tablePrefix: input.tablePrefix })) {
			// No YAML names these tables, so what is said of one names the table.
			tables.push({ on: own.name, table: own.name });
			const columnOf = (column: string) => own.columns.find((c) => c.name === column)!;
			for (const key of own.foreignKeys) {
				for (const column of key.columns) {
					const { nullable, default: preset } = columnOf(column);
					if (nullable || required.some((r) => r.table === own.name && r.column === column)) continue;
					required.push({ on: `${own.name}.${column}`, table: own.name, column, filled: preset !== null });
				}
				if (key.columns.length === 1) continue;
				keys.push({
					on: `${own.name}.${key.columns[0]}`,
					table: own.name,
					name: key.name,
					columns: key.columns,
					target: key.targetTable,
					targetColumns: key.targetColumns,
					onDelete: key.onDelete,
					onUpdate: key.onUpdate,
					clears: key.clears,
					needs: [],
					filled: key.columns.filter((column) => columnOf(column).default !== null),
				});
			}
		}
		const base = inheritsOf(def as never);
		if (base === null) continue;
		for (const { holds, name: keyed, columns, targetColumns, onUpdate } of familyKeys(def, table, ctx)) {
			// Its copy of the kind or the tenant is always NOT NULL (R10); its id is its primary key. The kind's has a default: `as`.
			const copied = columns.filter((column) => column !== 'id');
			for (const column of copied) mustHave(column, holds === 'kind');
			keys.push({
				on: `${name}.inherits`,
				table,
				name: keyed,
				columns,
				target: tableOf(base.base),
				targetColumns,
				onDelete: 'cascade',
				onUpdate,
				clears: null,
				needs: [],
				filled: holds === 'kind' ? copied : [],
			});
		}
	}
	const holds = ({ table, column }: { table: string; column: string }) =>
		tenants.get(table) === column || keys.some((key) => key.table === table && key.columns.includes(column));
	return { keys, required: required.map((r) => ({ ...r, holds: holds(r) })), tables };
}
