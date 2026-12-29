/**
 * The typed custom fields (FIELDS-1): a field a tenant adds while the app runs. An entity says `custom_fields:`; one
 * entity of the project defines them (`defines_custom_fields:`), with another holding the options of a choice.
 *
 * Here: the types a custom field may have, and what one file may say. Hygen-safe: reached from `entity-locals.js`.
 */

import type { PredicateSegment } from '../derived/constraints/predicate.js';
import { postgresIsNumber } from '../derived/constraints/range.js';
import type { KeyTarget } from '../derived/constraints/types.js';
import { holdsKey } from './relationship-kinds.js';
import type { ColumnKind } from '../derived/tables/types.js';
import { type PatternDeclaration, resolvedBehaviorNames } from '../patterns/implied-behaviors.js';

export interface CustomFieldTypeRow {
	/** The column of the value table this type's value is kept in; `null` for `options`, whose choices have a table. */
	readonly valueColumn: string | null;
	readonly kind: ColumnKind;
	/** What a value of this type must also be, beyond being there; `null` for none. */
	readonly rule: ((column: PredicateSegment) => readonly PredicateSegment[]) | null;
	/** The keys of this column's index, in order; `null` for a type with no value column. */
	readonly index: ((keys: IndexedBy) => ReadonlyArray<KeyTarget>) | null;
}

/** What a value's index may be keyed by. */
export interface IndexedBy {
	/** The custom field. */
	readonly field: KeyTarget;
	/** The value itself. */
	readonly value: { readonly column: string; readonly prop: string };
	/** The record the value is of. */
	readonly record: KeyTarget;
}

/** Field X has value Y: the record comes last, so a filter needn't open the table. */
const byField = ({ field, value, record }: IndexedBy) => [field, value, record];
/** A long text is indexed by its first 100 characters: a btree entry has a size limit. */
const byFieldAndStart = ({ field, value, record }: IndexedBy) => [
	field,
	{ expression: [{ text: 'left(' }, value, { text: ', 100)' }] },
	record,
];

/** A value that points at a row: two fields may point at one entity, so the field comes after it. */
export const REFERENCE_VALUE: CustomFieldTypeRow & { readonly index: NonNullable<CustomFieldTypeRow['index']> } = {
	valueColumn: null,
	kind: 'uuid',
	rule: null,
	index: ({ field, value, record }) => [value, field, record],
};

const finite = (column: PredicateSegment): readonly PredicateSegment[] => [{ text: 'isfinite(' }, column, { text: ')' }];

/** One row per type, in the order every list of types is written. */
const TYPES = {
	text: { valueColumn: 'text_value', kind: 'string', rule: (c) => [c, { text: " <> ''" }], index: byFieldAndStart },
	number: { valueColumn: 'number_value', kind: 'decimal', rule: postgresIsNumber, index: byField },
	boolean: { valueColumn: 'boolean_value', kind: 'boolean', rule: null, index: byField },
	date: { valueColumn: 'date_value', kind: 'date', rule: finite, index: byField },
	moment: { valueColumn: 'moment_value', kind: 'instant', rule: finite, index: byField },
	option: { valueColumn: 'option_value', kind: 'uuid', rule: null, index: ({ value, record }) => [value, record] },
	options: { valueColumn: null, kind: 'uuid', rule: null, index: null },
} as const satisfies Record<string, CustomFieldTypeRow>;

export type CustomFieldType = keyof typeof TYPES;

export const CUSTOM_FIELD_TYPES: Readonly<Record<CustomFieldType, CustomFieldTypeRow>> = TYPES;

/** The columns codegen adds to the entity that defines custom fields. */
export const DEFINITION_COLUMNS = ['entity_type', 'key', 'type'] as const;

/** An option's key is no longer than this: an index refuses a text of thousands of characters, with no error a caller could read. */
export const MAX_OPTION_KEY = 255;

/** One place a definition names a column of its own table to hold a key. */
export interface KeyColumn {
	readonly column: string;
	/** The YAML key that names it. */
	readonly key: 'foreign_key' | 'column';
	/** Where: `relationships.<name>` or `roles.<name>`. */
	readonly path: readonly [block: 'relationships' | 'roles', name: string];
}

export interface KeyHolder {
	readonly relationships?: Readonly<Record<string, unknown>> | null;
	readonly roles?: Readonly<Record<string, unknown>> | null;
}

/** The key columns of `def`'s own table that the YAML names, of those in `columns`. */
export function namedKeyColumns(def: KeyHolder, columns: readonly string[]): KeyColumn[] {
	const relationships = Object.entries((def.relationships ?? {}) as Record<string, { type: string; foreign_key?: string }>).flatMap(
		([name, rel]): KeyColumn[] =>
			holdsKey(rel) && rel.foreign_key !== undefined ? [{ column: rel.foreign_key, key: 'foreign_key', path: ['relationships', name] }] : [],
	);
	const roles = Object.entries((def.roles ?? {}) as Record<string, { column?: string }>).flatMap(([name, role]): KeyColumn[] =>
		role.column === undefined ? [] : [{ column: role.column, key: 'column', path: ['roles', name] }],
	);
	return [...relationships, ...roles].filter((named) => columns.includes(named.column));
}

export type CustomFieldsDeclaration = true | { readonly references?: readonly string[] };

/** The entities a custom field of this entity may point at, by name. */
export function referencesOf(declaration: CustomFieldsDeclaration): string[] {
	return declaration === true ? [] : [...(declaration.references ?? [])].sort();
}

/** The parts of one entity definition this file reads. */
interface CustomFieldsInput {
	readonly entity: { readonly name: string } & PatternDeclaration;
	readonly custom_fields?: CustomFieldsDeclaration;
	readonly defines_custom_fields?: { readonly options: string };
	readonly eav?: boolean;
	readonly behaviors?: readonly (string | { name: string })[] | null;
	readonly fields?: Readonly<Record<string, unknown>> | null;
	readonly relationships?: Readonly<Record<string, unknown>> | null;
	readonly roles?: Readonly<Record<string, unknown>> | null;
	readonly inherits?: unknown;
	readonly discriminator?: string;
}

export interface CustomFieldsIssue {
	readonly path: (string | number)[];
	readonly message: string;
}

/** What one file may not say. The rules over the whole set are `validateCustomFields`'s. */
export function customFieldIssues(def: CustomFieldsInput): CustomFieldsIssue[] {
	const { name } = def.entity;
	const issues: CustomFieldsIssue[] = [];
	const refuse = (path: (string | number)[], message: string) => issues.push({ path, message });

	if (def.custom_fields !== undefined) {
		if (def.eav === true) {
			refuse(['custom_fields'], `'${name}' has 'custom_fields' and 'eav: true', two ways to keep the same thing: remove 'eav: true'.`);
		}
		const references = def.custom_fields === true ? [] : (def.custom_fields.references ?? []);
		references.forEach((reference, i) => {
			const path = ['custom_fields', 'references'];
			if (Object.hasOwn(CUSTOM_FIELD_TYPES, reference)) {
				refuse(path, `custom_fields.references: '${reference}' is a type of custom field. Give that entity another name, or take it out.`);
			}
			if (references.indexOf(reference) !== i) refuse(path, `custom_fields.references lists '${reference}' twice.`);
		});
		for (const [what, block, names] of [
			['field', 'fields', def.fields],
			['relationship', 'relationships', def.relationships],
			['role', 'roles', def.roles],
		] as const) {
			if (names && Object.hasOwn(names, 'fields')) {
				refuse([block, 'fields'], `'${name}' has custom fields, and its answers keep them under 'fields': rename the ${what} 'fields'.`);
			}
		}
	}

	if (def.defines_custom_fields !== undefined) {
		const behaviors = resolvedBehaviorNames(def.behaviors ?? [], def.entity);
		if (!behaviors.includes('soft_delete')) {
			refuse(
				['behaviors'],
				`'${name}' defines custom fields, so it needs 'soft_delete' under 'behaviors:'. A field in use can't be deleted for good; this is how one is retired, and its values come back with it.`,
			);
		}
		if (behaviors.includes('user_tracking')) {
			refuse(['behaviors'], `'${name}' defines custom fields and is user_tracking: what a key means would depend on who asks. Remove user_tracking.`);
		}
		if (def.inherits !== undefined || def.discriminator !== undefined) {
			refuse(
				[def.inherits !== undefined ? 'inherits' : 'discriminator'],
				`'${name}' defines custom fields, and a family can't: the keys need every column on one table.`,
			);
		}
		const added = `'${name}' defines custom fields, so codegen adds 'entity_type', 'key' and 'type' with their rules: `;
		for (const column of DEFINITION_COLUMNS) {
			if (def.fields && Object.hasOwn(def.fields, column)) refuse(['fields', column], `${added}remove '${column}' under 'fields:'.`);
		}
		for (const { column, key, path } of namedKeyColumns(def, DEFINITION_COLUMNS)) {
			refuse([...path, key], `${added}remove '${key}: ${column}' under '${path.join('.')}'.`);
		}
	}
	return issues;
}

// ---------------------------------------------------------------------------
// The whole set
// ---------------------------------------------------------------------------

/** The parts of one definition of a set this file reads. */
export interface CustomFieldsMember {
	readonly entity: { readonly name: string };
	readonly custom_fields?: CustomFieldsDeclaration;
	readonly defines_custom_fields?: { readonly options: string };
	readonly fields?: Readonly<Record<string, unknown>> | null;
}

/** A project's one set of custom fields: who defines them, who holds the options, who has them. */
export interface CustomFieldSet<T extends CustomFieldsMember> {
	readonly definitions: T;
	/** `undefined` when `options:` names no entity of the set (`validateCustomFields` refuses that). */
	readonly option: T | undefined;
	/** The entities with `custom_fields:`, by name, each with what its custom fields may point at. */
	readonly owners: ReadonlyArray<{ readonly definition: T; readonly references: readonly string[] }>;
}

const byName = (a: CustomFieldsMember, b: CustomFieldsMember) => (a.entity.name < b.entity.name ? -1 : 1);

/** `null` when no entity of the set defines custom fields. */
export function customFieldSetOf<T extends CustomFieldsMember>(all: Iterable<T>): CustomFieldSet<T> | null {
	const members = [...all].sort(byName);
	const definitions = members.find((d) => d.defines_custom_fields !== undefined);
	if (!definitions) return null;
	const options = definitions.defines_custom_fields!.options;
	return {
		definitions,
		option: members.find((d) => d.entity.name === options),
		owners: members.flatMap((d) => (d.custom_fields === undefined ? [] : [{ definition: d, references: referencesOf(d.custom_fields) }])),
	};
}

/** The types a definition may have, in the order every list of them is written: the types, then the references by name. */
export function definitionTypesOf(references: Iterable<string>): string[] {
	return [...Object.keys(CUSTOM_FIELD_TYPES), ...[...new Set(references)].sort()];
}

/**
 * What marks a column codegen added to the YAML's own fields, and, with `numbered_within`, one the server numbers within
 * the rows that share that column when a create leaves it out. Neither is a YAML key.
 */
const ADDED = { added_for_custom_fields: true, required: true } as const;

const addedEnum = (choices: readonly string[]) => ({ type: 'enum', choices: [...choices], ...ADDED });

/**
 * `def` with the columns codegen adds to it: the entity that defines custom fields gets `entity_type`, `key` and `type`,
 * the one that holds their options `key` and `position`; any other comes back as it is. Every loader of a set of
 * definitions returns them through this, so whoever reads a definition's fields reads these too.
 *
 * A column the YAML declares itself is left as written, for the refusal to see.
 */
export function withCustomFieldColumns<T extends CustomFieldsMember>(def: T, definitions: Iterable<CustomFieldsMember>): T {
	const set = customFieldSetOf(definitions);
	let added: Record<string, unknown>;
	if (def.defines_custom_fields !== undefined) {
		const owners = set?.owners ?? [];
		added = {
			entity_type: addedEnum(owners.map((o) => o.definition.entity.name)),
			key: { type: 'string', max_length: 63, example: 'budget', ...ADDED },
			type: addedEnum(definitionTypesOf(owners.flatMap((o) => o.references))),
		};
	} else if (set?.definitions.defines_custom_fields?.options === def.entity.name) {
		added = {
			key: { type: 'string', min_length: 1, max_length: MAX_OPTION_KEY, example: 'won', ...ADDED },
			position: { type: 'integer', numbered_within: 'field_id', ...ADDED },
		};
	} else {
		return def;
	}
	const fields: Record<string, unknown> = { ...def.fields };
	for (const [name, field] of Object.entries(added)) {
		const own = fields[name] as { added_for_custom_fields?: boolean } | undefined;
		if (own === undefined || own.added_for_custom_fields) fields[name] = field;
	}
	return { ...def, fields };
}
