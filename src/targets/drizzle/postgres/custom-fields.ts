/**
 * The `drizzle` + `postgres` file of an entity's custom field tables (FIELDS-1): the facts of
 * `src/derived/tables/custom-fields.ts` → a module of two `pgTable`s. Every constraint is written by the pair's
 * constraint renderer.
 *
 * Hygen-safe: reached from `entity-locals.js`.
 */

import type { CustomFieldTable } from '../../../derived/tables/custom-fields.js';
import type { ColumnFact, ColumnKind } from '../../../derived/tables/types.js';
import { rowFor } from '../../../utils/keyed-row.js';
import type { CustomFieldRenderer } from '../../renderers.js';
import { renderColumnDefault, textChoicesColumn, timestampColumn } from './columns.js';
import { drizzlePostgresConstraints as constraints } from './constraints.js';

interface ColumnText {
	/** The `pg-core` builder the call imports. */
	readonly builder: string;
	call(column: ColumnFact): string;
}

/** `<builder>('<name>')`. */
const plain = (builder: string): ColumnText => ({ builder, call: (c) => `${builder}('${c.name}')` });

/** Each kind's column. A `date` is a string here: the value is a day, in no time zone. */
const COLUMN_TEXT: Readonly<Record<ColumnKind, ColumnText>> = {
	uuid: plain('uuid'),
	string: plain('text'),
	integer: plain('integer'),
	decimal: plain('numeric'),
	boolean: plain('boolean'),
	date: { builder: 'date', call: (c) => `date('${c.name}', { mode: 'string' })` },
	instant: { builder: 'timestamp', call: (c) => timestampColumn(c.name, c.withTimezone === true) },
	json: plain('jsonb'),
	enum: { builder: 'text', call: (c) => textChoicesColumn(c.name, c.choices ?? []) },
};

const textOf = (c: ColumnFact) => rowFor(`custom field column '${c.name}' kind`, COLUMN_TEXT, c.kind);

function columnLine(c: ColumnFact): string {
	const notNull = c.nullable ? '' : '.notNull()';
	const fallback = c.default !== null && 'value' in c.default ? renderColumnDefault(c.default.value, 'text') : '';
	return `    ${c.prop}: ${textOf(c).call(c)}${notNull}${fallback},`;
}

function tableText(t: CustomFieldTable): string {
	const entries = [
		`primaryKey({ name: '${t.primaryKeyName}', columns: [${t.primaryKey.map((k) => `tCols.${k.prop}`).join(', ')}] })`,
		...t.foreignKeys.map((f) => constraints.foreignKey(f, 'tCols')),
		...t.checks.map((c) => constraints.check(c, 'tCols')),
		...t.indexes.map((i) => constraints.index(i, 'tCols')),
	];
	return [
		`export const ${t.export} = pgTable(`,
		`  '${t.name}',`,
		'  {',
		...t.columns.map(columnLine),
		'  },',
		'  (tCols) => [',
		...entries.map((entry) => `    ${entry},`),
		'  ],',
		');',
		'',
		`export type ${t.rowType} = InferSelectModel<typeof ${t.export}>;`,
		`export type ${t.insertType} = typeof ${t.export}.$inferInsert;`,
	].join('\n');
}

export const drizzlePostgresCustomFields: CustomFieldRenderer = {
	file(tables, importOf) {
		const columns = tables.flatMap((t) => t.columns);
		const builders = new Set(['pgTable', 'primaryKey', ...columns.map((c) => textOf(c).builder)]);
		if (tables.some((t) => t.foreignKeys.length > 0)) builders.add('foreignKey');
		if (tables.some((t) => t.checks.length > 0)) builders.add('check');
		if (tables.some((t) => t.indexes.length > 0)) builders.add('index');
		const targets = new Map(tables.flatMap((t) => t.targets).map((target) => [target.export, target]));
		return [
			'import {',
			...[...builders].sort().map((builder) => `  ${builder},`),
			"} from 'drizzle-orm/pg-core';",
			"import { sql, type InferSelectModel } from 'drizzle-orm';",
			...[...targets.values()].map((target) => `import { ${target.export} } from '${importOf(target.entity)}';`),
			'',
			tables.map(tableText).join('\n\n'),
		].join('\n');
	},
};
