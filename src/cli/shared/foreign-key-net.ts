/**
 * The net under a push (DATABASE-1): the foreign keys a database had, and the ones a failed push took, put back.
 *
 * drizzle-kit drops every foreign key that changes, then does the rest, then adds the new ones, each statement on its own. So
 * whatever it is refused for in between (a duplicate under a new unique, an empty value in a field made required, a cause
 * nobody listed) leaves tables with no key at all. The look at the rows (`refusingRows`) stops the refusals it knows; this is
 * for the others. Postgres only, and in Postgres's own words: a key is read and added back as `pg_get_constraintdef` prints it.
 */

import type { DatabaseQuery } from '../../../runtime/database-steps.js';
import { LOCK_TIMEOUT } from '../../emitters/database/index.js';

/** One foreign key as the database has it. */
export interface ForeignKeyThere {
	readonly id: string;
	/** Its table's id, which a rename doesn't change. */
	readonly tableId: string;
	/** `orders.orders_customer_fk`, for a person. */
	readonly on: string;
	readonly name: string;
	/** The statement that makes it again. */
	readonly statement: string;
	/** The unique (or primary key) it points at, by name, and the statement that makes that one again. */
	readonly uniqueName: string;
	readonly uniqueStatement: string;
}

/**
 * Every foreign key of the database, its own schemas only. A partition's copy (`conparentid`) comes back with its parent's.
 * `format` quotes what needs it, and `regclass` names a table as this connection finds it, which is the one that adds it back.
 * What a key points at is an index (`conindid`), most often a constraint's.
 */
const FOREIGN_KEYS = `SELECT c.oid::text AS id, c.conrelid::text AS "tableId", c.conrelid::regclass::text || '.' || c.conname AS "on", c.conname AS name,
  format('ALTER TABLE %s ADD CONSTRAINT %I %s', c.conrelid::regclass, c.conname, pg_get_constraintdef(c.oid)) AS statement,
  i.relname AS "uniqueName",
  CASE WHEN u.oid IS NULL THEN pg_get_indexdef(c.conindid)
    ELSE format('ALTER TABLE %s ADD CONSTRAINT %I %s', u.conrelid::regclass, u.conname, pg_get_constraintdef(u.oid)) END AS "uniqueStatement"
FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace JOIN pg_class i ON i.oid = c.conindid
  LEFT JOIN pg_constraint u ON u.conindid = c.conindid AND u.contype IN ('p', 'u')
WHERE c.contype = 'f' AND c.conparentid = 0 AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
ORDER BY 3`;

export async function readForeignKeys(query: DatabaseQuery): Promise<ForeignKeyThere[]> {
	return (await query(FOREIGN_KEYS)) as unknown as ForeignKeyThere[];
}

/** A key that couldn't be put back. */
export interface KeyGone {
	readonly on: string;
	readonly reason: string;
	/** What makes it again, in order. */
	readonly statements: readonly string[];
}

/** What became of the keys a failed push took. */
export interface KeysPutBack {
	/** Back as they were. */
	readonly back: readonly ForeignKeyThere[];
	/** The uniques that had to come back with them, by name. */
	readonly uniques: readonly string[];
	/** Not back, so nothing holds those rows. */
	readonly gone: readonly KeyGone[];
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;
/** There is no unique over the columns a key points at. */
const NO_UNIQUE = '42830';
/** A column or a table the key needs isn't there: the push dropped it because the schema doesn't have it, and the key with it. */
const DROPPED_ON_PURPOSE: ReadonlySet<unknown> = new Set(['42703', '42P01']);

/**
 * Put back every key that was there `before` and isn't now, with the unique it points at when the push took that too: it holds
 * the primary key, so no row refuses it. Left alone: a key that was only renamed, one whose name a new key of the same table
 * has taken, which is the push's own work, and one whose column or table was dropped because the schema no longer has it. Each
 * is added in a transaction of its own, so one that is refused doesn't keep the others away.
 */
export async function putBackForeignKeys(query: DatabaseQuery, before: readonly ForeignKeyThere[]): Promise<KeysPutBack> {
	const now = await readForeignKeys(query);
	const [ids, names] = [new Set(now.map((key) => key.id)), new Set(now.map((key) => `${key.tableId}.${key.name}`))];
	const missing = before.filter((key) => !ids.has(key.id) && !names.has(`${key.tableId}.${key.name}`));
	const [back, uniques, gone]: [ForeignKeyThere[], string[], KeyGone[]] = [[], [], []];
	if (missing.length === 0) return { back, uniques, gone };

	await query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);
	for (const key of missing) {
		let statements = [key.statement];
		try {
			try {
				await query(key.statement);
			} catch (err: unknown) {
				if (codeOf(err) !== NO_UNIQUE) throw err;
				statements = [key.uniqueStatement, key.statement];
				await query(key.uniqueStatement);
				uniques.push(key.uniqueName);
				statements = [key.statement];
				await query(key.statement);
			}
			back.push(key);
		} catch (err: unknown) {
			if (DROPPED_ON_PURPOSE.has(codeOf(err))) continue;
			gone.push({ on: key.on, reason: err instanceof Error ? err.message : String(err), statements });
		}
	}
	return { back, uniques, gone };
}

const asStatements = (statements: readonly string[], indent: string): string => statements.map((statement) => `\n${indent}${statement};`).join('');

/**
 * What a failed push says about what it took, after drizzle-kit's own words. `drops` is what its plan took away
 * (`PushResult.drops`): only foreign keys are put back, and the check asks about keys, so nothing else would say it of a CHECK.
 */
export function describePutBack({ back, uniques, gone }: KeysPutBack, drops: readonly string[]): string {
	const others = drops.filter((drop) => !drop.startsWith('foreign key ') && !uniques.some((name) => drop.startsWith('unique ') && drop.endsWith(`.${name}`)));
	return (
		(back.length > 0 ? `\nThe foreign keys it had dropped are back as they were: ${back.map((key) => key.on).join(', ')}.` : '') +
		(gone.length > 0
			? `\nThese are not back, so nothing holds their rows. Put right what is said here, then run what stands under it:\n${gone.map((key) => `  - ${key.on}: ${key.reason}${asStatements(key.statements, '      ')}`).join('\n')}`
			: '') +
		(others.length > 0 ? `\nNot put back, where it got as far as dropping them: ${others.join(', ')}.` : '')
	);
}

/** Every key as a statement, and before them what they point at, once each: a push can have taken that too, and no key goes back without it. */
const thereBefore = (before: readonly ForeignKeyThere[]): string =>
	`\n  -- What they point at. If one of these is gone too, it goes back first:${asStatements([...new Set(before.map((key) => key.uniqueStatement))], '  ')}` +
	`\n  -- The foreign keys:${asStatements(before.map((key) => key.statement), '  ')}`;

/** When the database couldn't be asked after the push: what was there, to compare and to add by hand. */
export const describeUnknown = (before: readonly ForeignKeyThere[], reason: string): string =>
	before.length === 0 ? '' : `\nThe foreign keys could not be looked at after it (${reason}). Some may be gone. These were there:${thereBefore(before)}`;

/** When drizzle-kit was stopped and not refused: it may still be at work, and a key put back now could be in its way. */
export const describeStillRunning = (before: readonly ForeignKeyThere[]): string =>
	'\nIt may still be at work on the database (pg_stat_activity shows it), so nothing was put back.' +
	(before.length === 0 ? '' : ` These foreign keys were there before:${thereBefore(before)}`);
