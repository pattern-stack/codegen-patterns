/**
 * The CHECKs a push leaves as they were (ENUM-1, mend 1). drizzle-kit leaves a changed CHECK out of a push, so after one
 * that worked each CHECK the database holds is compared with what the schema says, and one that differs is replaced.
 *
 * Postgres does the comparing, so nothing here reads SQL: the schema's tables are made as temporary ones, in a transaction
 * that is always rolled back, and `pg_get_constraintdef` prints both sides. Only tables without a schema in front.
 */

import type { DatabaseQuery } from '../../../runtime/database-steps.js';
import { LOCK_TIMEOUT } from '../../emitters/database/index.js';

/** A CHECK that may still hold its old rule. `check` is null where none of a table's could be compared. */
export interface CheckNotChanged {
	readonly table: string;
	readonly check: string | null;
	readonly reason: string;
	/** How many rows refuse the new rule, and what lists them. */
	readonly rows?: { readonly count: number; readonly query: string };
}

export interface CheckSwap {
	/** `orders.orders_status_in`: replaced. */
	readonly changed: readonly string[];
	readonly left: readonly CheckNotChanged[];
}

/** One CHECK as a database prints it. */
interface Check {
	readonly table: string;
	readonly name: string;
	/** Table and constraint as a statement names them. */
	readonly relation: string;
	readonly quoted: string;
	readonly definition: string;
}

const checksOf = async (query: DatabaseQuery, namespace: string): Promise<Check[]> =>
	(await query(`SELECT r.relname AS "table", c.conname AS name, r.oid::regclass::text AS relation, quote_ident(c.conname) AS quoted,
  pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
WHERE c.contype = 'c' AND c.conislocal AND r.relnamespace = ${namespace}
ORDER BY 1, 2`)) as unknown as Check[];

/** What the temporary tables are made of: the schema's types and tables that stand in no schema of their own. */
const NAME = '"((?:[^"]|"")*)"';
const TYPE = new RegExp(`^CREATE TYPE ${NAME} AS `);
const TABLE = new RegExp(`^CREATE TABLE ${NAME} \\(`);

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const keyOf = ({ table, name }: Check): string => JSON.stringify([table, name]);
/** A CHECK somebody left NOT VALID says the same rule. */
const ruleOf = (check: Check): string => check.definition.replace(/ NOT VALID$/, '');

/** The schema's CHECKs as this database would print them, and the tables it couldn't make, with why. */
async function wantedChecks(query: DatabaseQuery, statements: readonly string[]): Promise<{ checks: Check[]; unmade: Map<string, string> }> {
	const unmade = new Map<string, string>();
	await query('BEGIN');
	try {
		// `pg_temp` first, so the tables are made there; the rest as it was, so types and functions are found as they are.
		await query(`SELECT set_config('search_path', concat_ws(', ', 'pg_temp', nullif(current_setting('search_path'), '')), true)`);
		for (const statement of statements) {
			const table = TABLE.exec(statement)?.[1]?.replaceAll('""', '"');
			if (table === undefined && !TYPE.test(statement)) continue;
			await query('SAVEPOINT made');
			try {
				await query(statement);
			} catch (err: unknown) {
				await query('ROLLBACK TO SAVEPOINT made');
				if (table !== undefined) unmade.set(table, reasonOf(err));
			}
		}
		return { checks: await checksOf(query, 'pg_my_temp_schema()'), unmade };
	} finally {
		await query('ROLLBACK');
	}
}

/**
 * Replace every CHECK of the database whose rule isn't the schema's, under the same table and name. One statement each, so a
 * row that refuses the new rule leaves the old one standing, and the others are still replaced. `statements` gives the
 * schema's `CREATE` statements, and is asked only when the database has a CHECK.
 */
export async function swapChangedChecks(query: DatabaseQuery, statements: () => readonly string[]): Promise<CheckSwap> {
	const [changed, left]: [string[], CheckNotChanged[]] = [[], []];
	const have = await checksOf(query, `'public'::regnamespace`);
	if (have.length === 0) return { changed, left };
	const { checks, unmade } = await wantedChecks(query, statements());
	for (const [table, reason] of unmade) {
		if (have.some((check) => check.table === table)) left.push({ table, check: null, reason });
	}
	const wanted = new Map(checks.map((check) => [keyOf(check), ruleOf(check)]));
	const differing = have.filter((check) => (wanted.get(keyOf(check)) ?? ruleOf(check)) !== ruleOf(check));
	if (differing.length > 0) await query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);
	for (const check of differing) {
		const { table, name, relation, quoted } = check;
		const rule = wanted.get(keyOf(check))!;
		try {
			await query(`ALTER TABLE ${relation} DROP CONSTRAINT ${quoted}, ADD CONSTRAINT ${quoted} ${rule}`);
			changed.push(`${table}.${name}`);
		} catch (err: unknown) {
			const refused = (err as { code?: unknown }).code === '23514';
			// `CHECK (…)`, so what follows the word is the rule in its brackets.
			const listed = `SELECT * FROM ${relation} WHERE NOT ${rule.replace(/^CHECK /, '').replace(/ NO INHERIT$/, '')}`;
			const rows = refused ? { count: Number((await query(`SELECT count(*) AS n FROM (${listed}) AS r`))[0]!.n), query: listed } : undefined;
			left.push({ table, check: name, reason: reasonOf(err), ...(rows === undefined ? {} : { rows }) });
		}
	}
	return { changed, left };
}

const describeOne = ({ table, check, reason, rows }: CheckNotChanged): string => {
	if (check === null) return `  - ${table}: its checks couldn't be compared with the schema: ${reason}`;
	if (rows === undefined) return `  - ${table}.${check}: ${reason}`;
	return `  - ${table}.${check}: ${rows.count} ${rows.count === 1 ? 'row of' : 'rows of'} ${table} ${rows.count === 1 ? 'refuses' : 'refuse'} the new rule\n      ${rows.query};\n      Change them, then push again.`;
};

/** What a push says when a CHECK is left as it was, or `null`. */
export const describeChecksLeft = ({ left }: CheckSwap): string | null =>
	left.length === 0
		? null
		: `Everything else was pushed, but not every check, so these may still hold their old rule:\n${left.map(describeOne).join('\n')}`;
