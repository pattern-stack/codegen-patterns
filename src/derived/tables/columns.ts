/**
 * `deriveTableColumns`: every column a generated entity table has, as facts, in the order the table declares them
 * (TGT-2a). The ONE owner of "which columns does this table have": the Postgres template prints its own text per group
 * and reads this list for every column lookup (`entity-locals.js`'s `tableColumns`); the SQLite DDL renders it whole.
 *
 * Order (the Postgres template's, `entity.ejs.t`): `id`; a child's inherited kind / tenant copies; `belongs_to` foreign
 * keys; `match:`-derived columns; declared fields (a `user_id` that `user_tracking` adds is the last of them, USER-1); a
 * version's own (`version_of`); `external_id_tracking`'s three; an emitted tenant column; `timestamps`; `soft_delete`.
 *
 * Pure, and hygen-safe (reached from `entity-locals.js`): it imports only shipped `src/` modules.
 */

import { deriveFieldFacts } from '../columns/fields.js';
import type { FieldFacts } from '../columns/types.js';
import type { ColumnDefault, ColumnFact, ColumnKind, ColumnOrigin } from './types.js';
import { NOW } from '../../schema/field-time.js';
import { VERSION_COLUMNS } from '../../schema/versions.js';

/** A `match:`-derived column, as `matchedColumns` (`./entity.ts`) resolves it. */
export interface MatchedColumnInput {
	readonly column: string;
	readonly prop: string;
	readonly nullable: boolean;
	/** `fk`: the target's `id`; `field`: one of the target's fields. */
	readonly kind: 'fk' | 'field';
	/** The target field's YAML, when `kind` is `field`. */
	readonly field?: Readonly<Record<string, unknown>>;
	/** The target field's enum, when it is one. */
	readonly enumRef?: { readonly choices: readonly string[] } | null;
}

export interface TableColumnsInput {
	/** A joined-table child: its `id` is the base row's, so the application does not make one. */
	readonly isChild: boolean;
	/**
	 * A child's copies of its base's kind (fixed to `as`) and tenant columns; `null` for any other entity. `emitted`: codegen adds the
	 * tenant column to the base, whose YAML doesn't declare it.
	 */
	readonly inherited: {
		readonly kind: { readonly column: string; readonly prop: string; readonly as: string };
		readonly tenant: { readonly column: string; readonly prop: string; readonly emitted: boolean } | null;
	} | null;
	readonly matched: readonly MatchedColumnInput[];
	readonly belongsTo: readonly { readonly field: string; readonly camelField: string; readonly nullable: boolean }[];
	/** The declared fields that are columns (a `belongs_to` FK field is the `belongs_to` column instead). */
	readonly fields: readonly FieldFacts[];
	/** `version_of` (VERSION-1): the entity is a version, so it has a version's columns; `null` when it is not one. */
	readonly version: { readonly withTimezone: boolean } | null;
	readonly externalIdTracking: boolean;
	/** The tenant column this entity emits itself; `null` when it is not tenant-scoped or adopts a declared column. */
	readonly tenant: { readonly column: string; readonly prop: string; readonly nullable: boolean } | null;
	readonly timestamps: { readonly withTimezone: boolean } | null;
	readonly softDelete: { readonly withTimezone: boolean } | null;
	/** A synced entity with `soft_delete` (SYNC-DELETE-1): the column only the sync writes, in `deleted_at`'s zone. */
	readonly deletedAtSource: { readonly withTimezone: boolean } | null;
}

const FIELD_KINDS: Readonly<Record<string, ColumnKind>> = {
	string: 'string',
	integer: 'integer',
	decimal: 'decimal',
	boolean: 'boolean',
	uuid: 'uuid',
	date: 'date',
	datetime: 'instant',
	json: 'json',
};

const plain = {
	path: [] as readonly string[],
	isArray: false,
	default: null,
	choices: null,
	maxLength: null,
	withTimezone: null,
	time: null,
	generatedId: false,
} as const;

/** One declared field's column. An unrecognised type stores text, as every target's renderer treats it. */
export function fieldColumn(f: FieldFacts, origin: ColumnFact['origin'] = 'field'): ColumnFact {
	// An incomplete record (e.g. a template's processed field, which leaves facts out) must not become a TEXT column
	// with an `undefined` default by accident: refuse it (CLAUDE.md gate rule c).
	if (typeof f.elementType !== 'string' || typeof f.isArray !== 'boolean' || (f.hasDefault && f.default === undefined)) {
		throw new Error(`deriveTableColumns: '${f.name}' is not a complete FieldFacts (elementType / isArray / default).`);
	}
	const kind: ColumnKind = f.hasChoices ? 'enum' : (FIELD_KINDS[f.elementType] ?? 'string');
	let def: ColumnDefault | null = null;
	if (f.hasDefault) {
		def = (kind === 'instant' || kind === 'date') && typeof f.default === 'string' && NOW.test(f.default)
			? { now: true }
			: { value: f.default };
	}
	return {
		name: f.name,
		prop: f.camelName,
		path: [f.name],
		origin,
		kind,
		isArray: f.isArray,
		nullable: f.nullable,
		default: def,
		choices: f.hasChoices ? (f.choices ?? null) : null,
		maxLength: kind === 'string' ? f.maxLength : null,
		withTimezone: kind === 'instant' ? f.withTimezone : null,
		time: f.time,
		generatedId: false,
	};
}

export function deriveTableColumns(input: TableColumnsInput): ColumnFact[] {
	const cols: ColumnFact[] = [
		{ ...plain, name: 'id', prop: 'id', path: ['id'], origin: 'id', kind: 'uuid', nullable: false, generatedId: !input.isChild },
	];
	if (input.inherited) {
		const { kind, tenant } = input.inherited;
		cols.push({
			...plain,
			name: kind.column,
			prop: kind.prop,
			path: [kind.column],
			origin: 'inherited',
			kind: 'enum',
			nullable: false,
			default: { value: kind.as },
			choices: [kind.as],
		});
		if (tenant) {
			cols.push({ ...plain, name: tenant.column, prop: tenant.prop, path: [tenant.column], origin: tenant.emitted ? 'tenant' : 'inherited', kind: 'uuid', nullable: false });
		}
	}
	for (const rel of input.belongsTo) {
		cols.push({ ...plain, name: rel.field, prop: rel.camelField, path: [rel.field], origin: 'belongs_to', kind: 'uuid', nullable: rel.nullable });
	}
	for (const m of input.matched) {
		if (m.kind === 'fk') {
			cols.push({ ...plain, name: m.column, prop: m.prop, path: [m.column], origin: 'match', kind: 'uuid', nullable: m.nullable });
			continue;
		}
		// The target column's own type, none of its constraints (default / unique / index / FK) — as the Postgres
		// template renders it.
		const { type, max_length, min_length, timezone } = (m.field ?? {}) as Parameters<typeof deriveFieldFacts>[0][string];
		const [facts] = deriveFieldFacts(
			{ [m.column]: { type, max_length, min_length, timezone, ...(m.nullable ? {} : { required: true }) } },
			null,
		);
		const col = fieldColumn(facts!, 'match');
		cols.push(m.enumRef ? { ...col, kind: 'enum', choices: m.enumRef.choices } : col);
	}
	for (const f of input.fields) cols.push(fieldColumn(f));
	if (input.version) {
		const { withTimezone } = input.version;
		for (const c of VERSION_COLUMNS) {
			cols.push({
				...plain,
				name: c.name,
				prop: c.prop,
				path: [c.name],
				origin: 'version',
				kind: c.kind,
				nullable: true,
				withTimezone: c.kind === 'instant' ? withTimezone : null,
				time: c.kind === 'instant' ? 'moment' : null,
			});
		}
	}
	if (input.externalIdTracking) {
		const origin = 'behavior:external_id_tracking' as const;
		cols.push(
			{ ...plain, name: 'external_id', prop: 'externalId', path: ['external_id'], origin, kind: 'string', nullable: true },
			{ ...plain, name: 'provider', prop: 'provider', path: ['provider'], origin, kind: 'string', nullable: true },
			{ ...plain, name: 'provider_metadata', prop: 'providerMetadata', path: ['provider_metadata'], origin, kind: 'json', nullable: true },
		);
	}
	if (input.tenant) {
		const t = input.tenant;
		cols.push({ ...plain, name: t.column, prop: t.prop, path: [t.column], origin: 'tenant', kind: 'uuid', nullable: t.nullable });
	}
	if (input.timestamps) {
		const at = (name: string, prop: string): ColumnFact => ({
			...plain,
			name,
			prop,
			path: [name],
			origin: 'behavior:timestamps',
			kind: 'instant',
			nullable: false,
			default: { now: true },
			withTimezone: input.timestamps!.withTimezone,
			time: 'moment',
		});
		cols.push(at('created_at', 'createdAt'), at('updated_at', 'updatedAt'));
	}
	if (input.softDelete) {
		cols.push({
			...plain,
			name: 'deleted_at',
			prop: 'deletedAt',
			path: ['deleted_at'],
			origin: 'behavior:soft_delete',
			kind: 'instant',
			nullable: true,
			withTimezone: input.softDelete.withTimezone,
			time: 'moment',
		});
	}
	if (input.deletedAtSource) {
		cols.push({
			...plain,
			name: 'deleted_at_source',
			prop: 'deletedAtSource',
			path: ['deleted_at_source'],
			origin: 'integration:deleted_at_source',
			kind: 'instant',
			nullable: true,
			withTimezone: input.deletedAtSource.withTimezone,
			time: 'moment',
		});
	}
	return cols;
}

const shown = () => null;
const stays = (why: string) => () => why;

/** `null` where a column leaves the server, else why it stays, by what made it: one row per origin, so a new kind of column doesn't compile until it says. */
const IN_OUTPUT: Readonly<Record<ColumnOrigin, (name: string) => string | null>> = {
	id: shown,
	// A child's kind, and the tenant where its base declares it: its base's own fields, which the flat output takes from the base's.
	inherited: shown,
	// The value tables are not an entity's: no answer and no request is made from their columns.
	custom_fields: shown,
	belongs_to: shown,
	field: shown,
	// A version's number, label and times: what a reader tells versions apart by.
	version: shown,
	// A copy of the parent's column, there for the database to check. It is read on the parent.
	match: stays("it is a copy of a parent's column, there for the database to check"),
	// `external_id` is what other systems join on. Which provider a row came from, and what it sent, stay inside.
	'behavior:external_id_tracking': (name) => (name === 'external_id' ? null : "'external_id_tracking' keeps it on the server"),
	'behavior:timestamps': shown,
	'behavior:soft_delete': shown,
	'integration:deleted_at_source': stays('only the sync writes it, to know who deleted the row'),
	// The tenant column codegen adds, and a child's copy of it. One the YAML declares is a field, and shown.
	tenant: stays('it is the tenant column codegen adds'),
};

/**
 * The columns of a table that leave the server, in its order: what the generated output schema has, and what the entity's
 * live feed carries. Both read this, so a feed never sends a browser a column the schema leaves out.
 */
export function outputColumns(columns: readonly ColumnFact[]): ColumnFact[] {
	return columns.filter((c) => IN_OUTPUT[c.origin](c.name) === null);
}

/**
 * The columns an answer asks the database for, by prop, or `null` where the table keeps none back and is read whole
 * (HTTP-1). A shape's `columns: null` says the same.
 */
export function answerColumns(columns: readonly ColumnFact[]): readonly string[] | null {
	const shown = outputColumns(columns);
	return shown.length === columns.length ? null : shown.map((c) => c.prop);
}

const settable = () => true;
const kept = () => false;

/** Whether a request may set a column, by what made it: a declared one, a reference, a version's label. The rest are the server's. */
const IN_INPUT: Readonly<Record<ColumnOrigin, (name: string) => boolean>> = {
	id: kept,
	inherited: kept,
	custom_fields: kept,
	belongs_to: settable,
	field: settable,
	match: kept,
	'behavior:external_id_tracking': kept,
	'behavior:timestamps': kept,
	'behavior:soft_delete': kept,
	'integration:deleted_at_source': kept,
	// A version's `label` is a person's; its number and its three times are the operations' (VERSION-1).
	version: (name) => VERSION_COLUMNS.some((c) => c.name === name && c.writable),
	tenant: kept,
};

/**
 * The columns a create or an update may set, in the table's order: the keys of the generated create schema (the update is
 * made from it) and of the browser client's input types (HTTP-1). `stamped`: the tenant and the user column, which the
 * repository fills from the requester, declared or not.
 */
export function inputColumns(columns: readonly ColumnFact[], stamped: readonly (string | null | undefined)[]): ColumnFact[] {
	// By name, for the stamped ones, which may be declared. A field no behavior adds is the author's, whatever it is called
	// (`is_active`, `created_at` without `timestamps`).
	const serverOwn = new Set([...stamped, ...columns.filter((c) => !IN_INPUT[c.origin](c.name)).map((c) => c.name)]);
	return columns.filter((c) => !serverOwn.has(c.name));
}

/** The declared fields with the name of a time column a behavior would make, where none does, by prop (`createdAt` without `timestamps`). */
export function declaredTimes(columns: readonly ColumnFact[]): string[] {
	const made = new Set(columns.filter((c) => c.origin.startsWith('behavior:')).map((c) => c.name));
	return columns.filter((c) => c.origin === 'field' && !made.has(c.name) && /^(created|updated|deleted)_at$/.test(c.name)).map((c) => c.prop);
}

/** The columns that stay inside, by prop: what `outputColumns` leaves out. */
export function hiddenColumns(columns: readonly ColumnFact[]): string[] {
	const shown = new Set(outputColumns(columns).map((c) => c.prop));
	return columns.map((c) => c.prop).filter((prop) => !shown.has(prop));
}

/** Why a column `outputColumns` leaves out stays inside. */
export function whyHidden(columns: readonly ColumnFact[], prop: string): string | null {
	const column = columns.find((c) => c.prop === prop);
	return column === undefined ? null : IN_OUTPUT[column.origin](column.name);
}
