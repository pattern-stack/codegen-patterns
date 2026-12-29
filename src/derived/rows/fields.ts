/** A table's columns that leave the server, as the properties of a row. Pure. */

import { camelCase } from '../../config/file-naming.js';
import { roleRelationId } from '../../roles/derive.js';
import { holdsKey } from '../../schema/relationship-kinds.js';
import { versionRelationshipOf } from '../../schema/versions.js';
import { outputColumns } from '../tables/columns.js';
import { relationshipsOf, type EntityTableDefinition } from '../tables/entity.js';
import type { JunctionColumn } from '../tables/junction.js';
import type { ColumnFact, ColumnKind, ColumnOrigin } from '../tables/types.js';
import type { DateKind, RowField } from './types.js';

export function dateKind(kind: ColumnKind, withTimezone: boolean | null): DateKind | null {
	if (kind !== 'instant') return null;
	if (withTimezone === null) throw new Error('[codegen] rows: a moment that does not say whether it has a time zone.');
	return withTimezone ? 'timestamptz' : 'timestamp';
}

/** The relationship whose key `column` is, as the YAML has it. */
function keyOf(definition: EntityTableDefinition, column: string): string {
	const entity = definition.entity.name;
	for (const [name, rel] of Object.entries(relationshipsOf(definition))) {
		if (!holdsKey(rel) || rel.foreign_key !== column) continue;
		const role = (rel as { role?: string }).role;
		return role ? roleRelationId(entity, role) : `${entity}.relationships.${name}`;
	}
	throw new Error(`[codegen] rows: '${entity}' has the key column '${column}' and no relationship that holds it.`);
}

/** The YAML behind a column, by what made it. */
const FROM: Readonly<Record<ColumnOrigin, (definition: EntityTableDefinition, column: string) => string>> = {
	id: (d) => `${d.entity.name}.id`,
	inherited: (d) => `${d.entity.name}.inherits`,
	belongs_to: keyOf,
	// A `user_id` that no field declares is the one `user_tracking` adds (USER-1).
	field: (d, column) => (d.fields?.[column] ? `${d.entity.name}.fields.${column}` : `${d.entity.name}.behaviors.user_tracking`),
	match: (d) => `${d.entity.name}.relationships`,
	version: (d) => `${d.entity.name}.relationships.${versionRelationshipOf(d)?.name}`,
	'behavior:external_id_tracking': (d) => `${d.entity.name}.behaviors.external_id_tracking`,
	'behavior:timestamps': (d) => `${d.entity.name}.behaviors.timestamps`,
	'behavior:soft_delete': (d) => `${d.entity.name}.behaviors.soft_delete`,
	'integration:deleted_at_source': (d) => `${d.entity.name}.behaviors.soft_delete`,
	tenant: (d) => `${d.entity.name}.tenant_scoped`,
	custom_fields: (d) => `${d.entity.name}.custom_fields`,
};

/** The properties of an entity's own table: its columns that leave the server, in the table's order. */
export function tableFields(definition: EntityTableDefinition, columns: readonly ColumnFact[]): RowField[] {
	return outputColumns(columns).map((c) => ({
		prop: c.prop,
		column: c.name,
		kind: c.kind,
		isArray: c.isArray,
		nullable: c.nullable,
		choices: c.choices,
		choicesOf: (c.origin === 'field' ? definition.fields?.[c.name]?.choices_of : undefined) ?? null,
		date: dateKind(c.kind, c.withTimezone),
		origin: c.origin,
		from: FROM[c.origin](definition, c.name),
	}));
}

/** Where each column of a link comes from: the key of its YAML that has it, or takes it away. */
const LINK_FROM: Readonly<Record<JunctionColumn['origin'], (column: string) => string>> = {
	end: () => 'between',
	role: () => 'fields.role',
	field: (column) => `fields.${column}`,
	is_primary: () => 'is_primary',
	temporal: () => 'temporal',
	sourced: () => 'sourced',
	timestamps: () => 'timestamps',
};

/** A link's properties: every column its table has (`junctionTable`). */
export function linkFields(link: string, columns: readonly JunctionColumn[], behaviorsTimezone: boolean): RowField<JunctionColumn['origin']>[] {
	return columns.map((c) => ({
		prop: camelCase(c.name),
		column: c.name,
		kind: c.kind,
		isArray: c.isArray,
		nullable: c.nullable,
		choices: c.choices,
		choicesOf: null,
		date: dateKind(c.kind, c.withTimezone === 'project' ? behaviorsTimezone : c.withTimezone),
		origin: c.origin,
		from: `${link}.${LINK_FROM[c.origin](c.name)}`,
	}));
}
