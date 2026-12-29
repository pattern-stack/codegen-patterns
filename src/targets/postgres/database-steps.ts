/**
 * Postgres's own text for what Drizzle can't print (DATABASE-1, KEY-1): the project's keys, as steps after the schema.
 *
 * - Every composite key is checked whole: the database's words for it (`pg_get_constraintdef`) equal what was generated,
 *   its columns, its target and its action. No statement: a key that isn't there is a migration nobody ran.
 * - Postgres doesn't check a key with a NULL in it, so a key that is right can still hold nothing: the columns generated
 *   NOT NULL are asked for too, and where one may be NULL, the CHECK that stands in for it.
 * - `on_delete: set_null` over several columns must empty the reference alone, `ON DELETE SET NULL (order_id)`. drizzle-kit
 *   can't print the column list and reads it back as plain SET NULL, so the schema declares the plain form and a step replaces
 *   it; the next diff sees no change. Replaced `NOT VALID` and then validated, so a large table is locked for a moment only.
 *
 * Each step asks about one thing, so one mistake is one line: a key's own step says that it or its table isn't there, and a
 * table with no key of several columns has a step of its own for that.
 *
 * Facts in, SQL out (ADR-047). `ready` finds its table with `to_regclass`, so a missing table is never an error.
 */

import type { DatabaseStep } from '../../../runtime/database-steps.js';
import type { StoredKey, StoredNeed, StoredRequired, StoredTable } from '../../derived/constraints/types.js';

/** What one owner needs of the database: its steps, and what its reader should know, printed above them in the file. */
export interface OwnerSteps {
	readonly notes: readonly string[];
	readonly steps: ReadonlyArray<Omit<DatabaseStep, 'owner'>>;
	/** What the push brings that rows already there can refuse. None when left out. */
	readonly rules?: readonly RowRule[];
}

/**
 * Something the push brings that rows already there can refuse, asked BEFORE it: drizzle-kit drops the old keys, then adds the
 * new ones, and undoes nothing, so a refusal halfway leaves a table with neither.
 */
export interface RowRule {
	/** What it is about: `note.order`, `customer.tenant_id`. */
	readonly on: string;
	readonly table: string;
	readonly column: string;
	/** SQL, true when the database holds its rows to this already, so there is nothing to look for. As a step's `ready`. */
	readonly ready: string;
	/** The tables it reads. */
	readonly tables: readonly string[];
	/** The rows it refuses, given what is there today. `null`: it can refuse none, as in a table that isn't there yet. */
	readonly rows: (today: ExistingColumns) => RefusedRows | null;
}

/** The rows a rule refuses. */
export interface RefusedRows {
	/** What is wrong with them: `tenant_id is empty`. */
	readonly refuses: string;
	/** The query that lists them. */
	readonly query: string;
	/** What to do. Never to delete rows: what they need may only have another name, or not be there yet. */
	readonly cure: string;
}

/** The tables and columns the database has today. */
export interface ExistingColumns {
	readonly has: (table: string) => boolean;
	/** A column's type. `undefined`: there is no such column. */
	readonly type: (table: string, column: string) => string | undefined;
}

const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;
const idents = (names: readonly string[]): string => names.map(ident).join(', ');
/** `to_regclass('"notes"')`: the table its name resolves to, as `ALTER TABLE` resolves it; NULL when there is none. */
const table = (name: string): string => `to_regclass(${literal(ident(name))})`;

/**
 * What `ON UPDATE` and `ON DELETE` print, and what Postgres prints back, in its order: nothing for `NO ACTION`, the
 * default of both.
 */
const actionText = (key: StoredKey, clears: string | null): string =>
	(key.onUpdate === null ? '' : ` ON UPDATE ${key.onUpdate.toUpperCase()}`) +
	(key.onDelete === 'no action' ? '' : ` ON DELETE ${key.onDelete.toUpperCase()}${clears === null ? '' : ` (${clears})`}`);

/** A constraint of this table, by name, as a condition over its row in the catalog. */
const constraint = (tableName: string, name: string, condition: string): string =>
	`EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ${table(tableName)} AND conname = ${literal(name)} AND ${condition})`;

/** `format`, whose `%I` quotes a name exactly where `pg_get_constraintdef` does. */
const formatted = (text: string, args: readonly string[]): string => `format(${[literal(text), ...args].join(', ')})`;

/**
 * What `pg_get_constraintdef` prints for the generated key, column for column: `%s` over a `regclass` qualifies the target
 * exactly where it does, so the two texts can be compared. `clears`: the columns an `ON DELETE SET NULL` lists, if it does.
 */
function keyText(key: StoredKey, clears: readonly string[] | null): string {
	const marks = (names: readonly string[]) => names.map(() => '%I').join(', ');
	return formatted(`FOREIGN KEY (${marks(key.columns)}) REFERENCES %s(${marks(key.targetColumns)})${actionText(key, clears === null ? null : marks(clears))}`, [
		...key.columns.map(literal),
		table(key.target),
		...key.targetColumns.map(literal),
		...(clears ?? []).map(literal),
	]);
}

/** The constraint's text, whether or not the rows that were there have been checked against it. */
const TEXT = `replace(pg_get_constraintdef(oid), ' NOT VALID', '')`;

function keySteps(key: StoredKey): OwnerSteps['steps'] {
	const step = { on: key.on, severity: 'error' } as const;
	const absent = { ...step, run: null, missing: `the key ${key.name} is not in the database as it was generated, so it holds nothing: run the migration` };
	if (key.clears === null) return [{ ...absent, ready: constraint(key.table, key.name, `pg_get_constraintdef(oid) = ${keyText(key, null)}`) }];
	const others = key.columns.filter((c) => !key.clears!.includes(c));
	return [
		{ ...absent, ready: constraint(key.table, key.name, `${TEXT} IN (${keyText(key, null)}, ${keyText(key, key.clears)})`) },
		{
			...step,
			ready: `NOT ${constraint(key.table, key.name, `${TEXT} = ${keyText(key, null)}`)}`,
			run:
				`ALTER TABLE ${ident(key.table)} DROP CONSTRAINT ${ident(key.name)}, ADD CONSTRAINT ${ident(key.name)} FOREIGN KEY (${idents(key.columns)}) ` +
				`REFERENCES ${ident(key.target)} (${idents(key.targetColumns)})${actionText(key, idents(key.clears))} NOT VALID`,
			missing: `the key ${key.name} still empties ${others.join(' and ')} too, so deleting the row it points at is refused`,
		},
		{
			...step,
			ready: `NOT ${constraint(key.table, key.name, 'NOT convalidated')}`,
			run: `ALTER TABLE ${ident(key.table)} VALIDATE CONSTRAINT ${ident(key.name)}`,
			missing: `the key ${key.name} was not checked against the rows already there`,
		},
	];
}

/** True when the column is there and NOT NULL. */
const isNotNull = (tableName: string, column: string): string =>
	`EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = ${table(tableName)} AND attname = ${literal(column)} AND attnotnull)`;

/** True when the CHECK that stands in for a NOT NULL is there, or the table isn't. */
const needHeld = (key: StoredKey, { check, reference, column }: StoredNeed): string =>
	`(${table(key.table)} IS NULL OR ` +
	`${constraint(key.table, check, `pg_get_constraintdef(oid) = ${formatted('CHECK (((%I IS NULL) OR (%I IS NOT NULL)))', [literal(reference), literal(column)])}`)})`;

/** One step for each of these tables: it is there. Only a migration makes it, so there is nothing to run. */
export function tableSteps(tables: readonly StoredTable[]): OwnerSteps['steps'] {
	return tables.map(({ on, table: of }) => ({ on, ready: `${table(of)} IS NOT NULL`, run: null, missing: `there is no table ${of} in the database: run the migration`, severity: 'error' as const }));
}

/**
 * What keeps a NULL out of the keys: each column that must not be empty, once however many keys carry it, and each key's CHECKs.
 * An empty reference whose key is that one column names no row and lets nothing cross, so that one is a warning.
 */
function nullSteps(keys: readonly StoredKey[], required: readonly StoredRequired[]): OwnerSteps['steps'] {
	return [
		...required.map(({ on, column, table: of, holds }) => ({
			on,
			ready: `(${table(of)} IS NULL OR ${isNotNull(of, column)})`,
			run: null,
			missing: holds
				? `${column} isn't there or can be NULL in the database, and Postgres doesn't check a key with a NULL in it, so a row without one is held to nothing: give those rows a value and run the migration`
				: `the YAML says ${column} is required, and in the database it isn't there or can be empty: give those rows a value and run the migration`,
			severity: holds ? ('error' as const) : ('warning' as const),
		})),
		...keys.flatMap((key) =>
			key.needs.map((need) => ({
				on: key.on,
				ready: needHeld(key, need),
				run: null,
				missing:
					`the check ${need.check} is not in the database as it was generated, so a row with no ${need.column} is held to nothing: run the migration`,
				severity: 'error' as const,
			})),
		),
	];
}

/** The `foreign_keys` owner: every key's steps in the order given, the tables no key asks about, then what keeps a NULL out. */
export function foreignKeySteps(keys: readonly StoredKey[], required: readonly StoredRequired[], tables: readonly StoredTable[]): OwnerSteps {
	return {
		notes: keys.some((key) => key.clears !== null)
			? ["Keys whose 'on_delete: set_null' empties the reference and nothing else in the row: Drizzle prints one that empties the whole key."]
			: [],
		// A key's own step says that its table isn't there; the other tables need one of their own, so that a migration nobody ran is always named.
		steps: [...keys.flatMap(keySteps), ...tableSteps(tables.filter(({ table: of }) => !keys.some((key) => key.table === of))), ...nullSteps(keys, required)],
	};
}

const listing = (tableName: string, conditions: readonly string[]): string =>
	`SELECT c.* FROM ${ident(tableName)} c${conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`}`;

const renamedColumn = (of: string, column: string): string => `If a column was renamed to it, rename it yourself: ALTER TABLE ${ident(of)} RENAME COLUMN … TO ${ident(column)}.`;

/** A column that must not be empty refuses the rows where it is; one that isn't there yet, and has no default, refuses every row. */
function requiredRule({ on, table: of, column, filled }: StoredRequired): RowRule {
	return {
		on,
		table: of,
		column,
		ready: isNotNull(of, column),
		tables: [of],
		rows: (today) => {
			if (today.type(of, column) !== undefined) return { refuses: `${column} is empty`, query: listing(of, [`c.${ident(column)} IS NULL`]), cure: 'Give those rows one.' };
			if (!today.has(of) || filled) return null;
			return {
				refuses: `${column} isn't there yet, and every row needs one`,
				query: listing(of, []),
				cure: `${renamedColumn(of, column)} If it is new, add it without NOT NULL and fill it.`,
			};
		},
	};
}

/** A key refuses the rows whose reference names no row with the same columns beside it. */
function keyRule(key: StoredKey): RowRule {
	const [reference, ...besides] = key.columns as [string, ...string[]];
	return {
		on: key.on,
		table: key.table,
		column: reference,
		ready: constraint(key.table, key.name, `convalidated AND ${TEXT} IN (${[keyText(key, null), ...(key.clears === null ? [] : [keyText(key, key.clears)])].join(', ')})`),
		tables: [key.table, key.target],
		rows: (today) => {
			const isNew = (column: string) => today.type(key.table, column) === undefined;
			// A new column is empty, and Postgres doesn't check a key with a NULL in it; one that must not be is `requiredRule`'s to say.
			if (!today.has(key.table) || isNew(reference) || besides.some((column) => isNew(column) && !key.filled.includes(column))) return null;
			const set = key.columns.filter((column) => !isNew(column)).map((column) => `c.${ident(column)} IS NOT NULL`);
			const refuses = `${reference} names no row of ${key.target} with the same ${besides.join(' and ')}`;
			// A target, or a column of it, that isn't there yet has nothing a row could name.
			const absent = key.targetColumns.filter((column) => today.type(key.target, column) === undefined);
			if (absent.length > 0) {
				const query = listing(key.table, set);
				return today.has(key.target)
					? {
							refuses: `${refuses}: ${key.target} has no ${absent.join(' and ')} yet`,
							query,
							cure: `${absent.map((column) => renamedColumn(key.target, column)).join(' ')} If it is new, add it without NOT NULL and fill it.`,
						}
					: {
							refuses: `${refuses}: there is no table ${key.target} yet`,
							query,
							cure: `If a table was renamed to it, rename it yourself: ALTER TABLE … RENAME TO ${ident(key.target)}. If it is new, make the table and its rows first.`,
						};
			}
			const same = key.columns.flatMap((column, i) => {
				// What the default will be, the rows can't say.
				if (isNew(column)) return [];
				const types = [today.type(key.target, key.targetColumns[i]!)!, today.type(key.table, column)!];
				const [theirs, ours] = [`p.${ident(key.targetColumns[i]!)}`, `c.${ident(column)}`];
				if (types[0] === types[1]) return [`${theirs} = ${ours}`];
				// Two types that are about to become one: compared as text, or the question itself fails. A uuid prints in lower case.
				const text = (side: string) => (types.includes('uuid') ? `lower(${side}::text)` : `${side}::text`);
				return [`${text(theirs)} = ${text(ours)}`];
			});
			return {
				refuses,
				query: listing(key.table, [...set, `NOT EXISTS (SELECT 1 FROM ${ident(key.target)} p WHERE ${same.join(' AND ')})`]),
				cure: 'Make the row each one names, or give it a value the key accepts.',
			};
		},
	};
}

/** The CHECK beside a set reference refuses the rows whose other column is empty, as a new one is in every row. */
function needRule(key: StoredKey, need: StoredNeed): RowRule {
	const { reference, column } = need;
	return {
		on: key.on,
		table: key.table,
		column,
		ready: needHeld(key, need),
		tables: [key.table],
		rows: (today) => {
			if (today.type(key.table, reference) === undefined) return null;
			const set = `c.${ident(reference)} IS NOT NULL`;
			if (today.type(key.table, column) !== undefined) {
				return { refuses: `${reference} is set and ${column} is empty`, query: listing(key.table, [set, `c.${ident(column)} IS NULL`]), cure: `Fill ${column}, or empty ${reference}.` };
			}
			if (key.filled.includes(column)) return null;
			return { refuses: `${reference} is set and ${column} isn't there yet`, query: listing(key.table, [set]), cure: `${renamedColumn(key.table, column)} If it is new, add it and fill it.` };
		},
	};
}

/**
 * What rows already there can refuse of the project's keys: a row without a tenant or a reference that every row needs, a
 * reference that names no row with the same tenant (or no row at all: it is the same key), and a set reference beside an empty
 * column. The same facts as the steps', so a key the database already holds is never looked for in its rows.
 */
export function keyRules(keys: readonly StoredKey[], required: readonly StoredRequired[]): RowRule[] {
	return [...required.map(requiredRule), ...keys.map(keyRule), ...keys.flatMap((key) => key.needs.map((need) => needRule(key, need)))];
}

/** Every column of these tables, as `table`, `column` and `type`; a table that isn't there has none. */
export const columnTypesQuery = (tables: readonly string[]): string =>
	'SELECT t.name AS "table", a.attname AS "column", format_type(a.atttypid, NULL) AS "type" ' +
	`FROM (VALUES ${tables.map((name) => `(${literal(name)}, ${table(name)})`).join(', ')}) AS t(name, id) ` +
	'JOIN pg_attribute a ON a.attrelid = t.id AND a.attnum > 0 AND NOT a.attisdropped';
