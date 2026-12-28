/**
 * The CHECKs and indexes a push leaves as they were (ENUM-1, mend 1; UNIQUE-1, step B). drizzle-kit leaves a changed CHECK out
 * of a push, and an index whose `where:`, order or expression changed under one name. So after a push that worked each one the
 * database holds is compared with what the schema says, and one that differs is replaced.
 *
 * Postgres does the comparing, so nothing here reads SQL: the schema's tables are made as temporary ones, in a transaction
 * that is always rolled back, and Postgres prints both sides. Only tables without a schema in front.
 */

import type { DatabaseQuery } from '../../../runtime/database-steps.js';
import { LOCK_TIMEOUT } from '../../emitters/database/index.js';

/** A CHECK or index that may still hold its old rule. `rule` is null where none of a table's could be compared. */
export interface RuleNotChanged {
	readonly table: string;
	readonly rule: string | null;
	readonly reason: string;
	/**
	 * What refuses the new rule: how many rows, or for an index how many values that several rows hold, and what lists them. `count`
	 * is null where it couldn't be had.
	 */
	readonly refusing?: { readonly what: 'rows' | 'values'; readonly count: number | null; readonly query: string };
}

export interface RuleSwap {
	/** `orders.orders_status_in`: replaced. */
	readonly checks: readonly string[];
	readonly indexes: readonly string[];
	readonly left: readonly RuleNotChanged[];
}

/** One CHECK or index as a database prints it. */
interface Rule {
	readonly table: string;
	readonly name: string;
	/** Table and rule as a statement names them. */
	readonly relation: string;
	readonly quoted: string;
	/** What is compared: all that Postgres prints but the names. */
	readonly definition: string;
}

interface Index extends Rule {
	/** The index with its schema, for a `DROP`. */
	readonly dropped: string;
	readonly keys: readonly string[];
	readonly predicate: string | null;
	readonly nullsEqual: boolean;
	/** Whether Postgres uses it: one whose making failed halfway (`CONCURRENTLY`) stays, and holds nothing. */
	readonly valid: boolean;
	/** Whether the table's replica identity is this index, which a `DROP` would take with it. */
	readonly identity: boolean;
}

const PUBLIC = `'public'::regnamespace`;
const TEMPORARY = 'pg_my_temp_schema()';

const checksOf = async (query: DatabaseQuery, namespace: string): Promise<Rule[]> =>
	(await query(`SELECT r.relname AS "table", c.conname AS name, r.oid::regclass::text AS relation, quote_ident(c.conname) AS quoted,
  pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
WHERE c.contype = 'c' AND c.conislocal AND r.relnamespace = ${namespace}
ORDER BY 1, 2`)) as unknown as Rule[];

/** The indexes that belong to no constraint: a push sees a changed key or unique constraint itself. */
const indexesOf = async (query: DatabaseQuery, namespace: string): Promise<Index[]> =>
	(await query(`SELECT r.relname AS "table", x.relname AS name, r.oid::regclass::text AS relation, quote_ident(x.relname) AS quoted,
  CASE WHEN i.indisunique THEN 'UNIQUE' ELSE '' END || substring(pg_get_indexdef(x.oid) from ' USING .*$') AS definition,
  x.oid::regclass::text AS dropped, coalesce(to_jsonb(i) ->> 'indnullsnotdistinct', 'false') = 'true' AS "nullsEqual",
  to_json(ARRAY(SELECT pg_get_indexdef(x.oid, n, false) FROM generate_series(1, i.indnkeyatts::int) AS n ORDER BY n)) AS keys,
  pg_get_expr(i.indpred, i.indrelid) AS predicate, i.indisvalid AS valid, i.indisreplident AS identity
FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid JOIN pg_class r ON r.oid = i.indrelid
WHERE r.relnamespace = ${namespace} AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.oid AND c.contype IN ('p', 'u', 'x'))
ORDER BY 1, 2`)) as unknown as Index[];

/** What the temporary tables are made of: the schema's types, tables and indexes that stand in no schema of their own. */
const NAME = '"((?:[^"]|"")*)"';
const TYPE = new RegExp(`^CREATE TYPE ${NAME} AS `);
const TABLE = new RegExp(`^CREATE TABLE ${NAME} \\(`);
const INDEX = new RegExp(`^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?${NAME} ON ${NAME} `);

const unquoted = (name: string): string => name.replaceAll('""', '"');
const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const keyOf = ({ table, name }: { table: string; name: string }): string => JSON.stringify([table, name]);
/** A CHECK somebody left NOT VALID says the same rule. */
const ruleOf = (rule: Rule): string => rule.definition.replace(/ NOT VALID$/, '');

interface Wanted {
	readonly checks: readonly Rule[];
	readonly indexes: readonly Index[];
	/** The tables and the indexes this database couldn't make, with why. */
	readonly unmadeTables: ReadonlyMap<string, string>;
	readonly unmadeIndexes: readonly { table: string; name: string; reason: string }[];
}

/** The schema's rules as this database would print them. */
async function wantedRules(query: DatabaseQuery, statements: readonly string[]): Promise<Wanted> {
	const made = new Set<string>();
	const unmadeTables = new Map<string, string>();
	const unmadeIndexes: { table: string; name: string; reason: string }[] = [];
	const failure = async (statement: string): Promise<string | null> => {
		await query('SAVEPOINT made');
		try {
			await query(statement);
			return null;
		} catch (err: unknown) {
			await query('ROLLBACK TO SAVEPOINT made');
			return reasonOf(err);
		}
	};
	await query('BEGIN');
	try {
		// `pg_temp` first, so the tables are made there; the rest as it was, so types and functions are found as they are.
		await query(`SELECT set_config('search_path', concat_ws(', ', 'pg_temp', nullif(current_setting('search_path'), '')), true)`);
		for (const statement of statements) {
			const index = INDEX.exec(statement);
			if (index !== null) {
				const [name, table] = [unquoted(index[1]!), unquoted(index[2]!)];
				// Without its temporary table the statement would find the real one.
				if (!made.has(table)) continue;
				// No index is made concurrently in a transaction, and Postgres prints it without the word.
				const reason = await failure(statement.replace(/^(CREATE (?:UNIQUE )?INDEX )CONCURRENTLY /, '$1'));
				if (reason !== null) unmadeIndexes.push({ table, name, reason });
				continue;
			}
			const table = TABLE.exec(statement)?.[1];
			if (table === undefined && !TYPE.test(statement)) continue;
			const reason = await failure(statement);
			if (table === undefined) continue;
			if (reason === null) made.add(unquoted(table));
			else unmadeTables.set(unquoted(table), reason);
		}
		return { checks: await checksOf(query, TEMPORARY), indexes: await indexesOf(query, TEMPORARY), unmadeTables, unmadeIndexes };
	} finally {
		await query('ROLLBACK');
	}
}

/** The rules the database holds that the schema says otherwise under the same table and name, each with the schema's. */
function differing<R extends Rule & { readonly valid?: boolean }>(have: readonly R[], wanted: readonly R[]): { rule: R; want: R }[] {
	const byKey = new Map(wanted.map((rule) => [keyOf(rule), rule]));
	return have.flatMap((rule) => {
		const want = byKey.get(keyOf(rule));
		return want === undefined || (ruleOf(want) === ruleOf(rule) && rule.valid !== false) ? [] : [{ rule, want }];
	});
}

/** What lists the values that several rows hold, where a unique index is to be made over them. */
function repeatedValues(relation: string, { keys, predicate, nullsEqual }: Index): string {
	const where = [...(predicate === null ? [] : [predicate]), ...(nullsEqual ? [] : keys.map((key) => `${key} IS NOT NULL`))];
	const listed = keys.join(', ');
	return `SELECT ${listed}, count(*) AS rows FROM ${relation}${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} GROUP BY ${listed} HAVING count(*) > 1`;
}

/**
 * Replace every CHECK and index of the database whose rule isn't the schema's, under the same table and name. Each on its
 * own, so one that rows refuse keeps its old rule, and the others are still replaced. `statements` gives the schema's `CREATE`
 * statements, and is asked only when the database has a CHECK or an index.
 */
export async function swapChangedRules(query: DatabaseQuery, statements: () => readonly string[]): Promise<RuleSwap> {
	const [checks, indexes, left]: [string[], string[], RuleNotChanged[]] = [[], [], []];
	// `public` first, for the connection: Postgres then prints a type of `public` as it prints the temporary one of that name.
	await query(`SELECT set_config('search_path', concat_ws(', ', 'public', nullif(current_setting('search_path'), '')), false)`);
	const have = { checks: await checksOf(query, PUBLIC), indexes: await indexesOf(query, PUBLIC) };
	if (have.checks.length + have.indexes.length === 0) return { checks, indexes, left };
	const wanted = await wantedRules(query, statements());
	for (const [table, reason] of wanted.unmadeTables) {
		if ([...have.checks, ...have.indexes].some((rule) => rule.table === table)) left.push({ table, rule: null, reason });
	}
	for (const { table, name, reason } of wanted.unmadeIndexes) {
		if (have.indexes.some((index) => keyOf(index) === keyOf({ table, name }))) left.push({ table, rule: name, reason });
	}
	const [otherChecks, otherIndexes] = [differing(have.checks, wanted.checks), differing(have.indexes, wanted.indexes)];
	if (otherChecks.length + otherIndexes.length > 0) await query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);
	/** `refused`: the database's code for "the rows don't allow it", and what lists them. */
	const leave = async (rule: Rule, err: unknown, refused: { code: string; what: 'rows' | 'values'; query: string }) => {
		const { table, name } = rule;
		const { code, detail } = err as { code?: unknown; detail?: unknown };
		let count: number | null = null;
		if (code === refused.code) {
			try {
				count = Number((await query(`SELECT count(*) AS n FROM (${refused.query}) AS r`))[0]!.n);
			} catch {
				// Too long, or the connection is gone: the query is still said, and what was replaced before it.
			}
		}
		// The query finds none where the index tells values apart in another way than the column does (a collation of its own).
		const listed = code === refused.code && count !== 0;
		const reason = `${reasonOf(err)}${typeof detail === 'string' && !listed ? ` (${detail})` : ''}`;
		left.push({ table, rule: name, reason, ...(listed ? { refusing: { what: refused.what, count, query: refused.query } } : {}) });
	};
	for (const { rule, want } of otherChecks) {
		const { table, name, relation, quoted } = rule;
		const definition = ruleOf(want);
		try {
			await query(`ALTER TABLE ${relation} DROP CONSTRAINT ${quoted}, ADD CONSTRAINT ${quoted} ${definition}`);
			checks.push(`${table}.${name}`);
		} catch (err: unknown) {
			// `CHECK (…)`, so what follows the word is the rule in its brackets.
			const listed = `SELECT * FROM ${relation} WHERE NOT ${definition.replace(/^CHECK /, '').replace(/ NO INHERIT$/, '')}`;
			await leave(rule, err, { code: '23514', what: 'rows', query: listed });
		}
	}
	for (const { rule, want } of otherIndexes) {
		const { table, name, relation, quoted, dropped } = rule;
		const [unique, using] = want.definition.startsWith('UNIQUE') ? ['UNIQUE ', want.definition.slice('UNIQUE'.length)] : ['', want.definition];
		await query('BEGIN');
		try {
			await query(`DROP INDEX ${dropped}`);
			await query(`CREATE ${unique}INDEX ${quoted} ON ${relation}${using}`);
			// One the new index can't be (a `where:`, a column that may be empty) fails here, and the old index stays.
			if (rule.identity) await query(`ALTER TABLE ${relation} REPLICA IDENTITY USING INDEX ${quoted}`);
			await query('COMMIT');
			indexes.push(`${table}.${name}`);
		} catch (err: unknown) {
			// A connection that is gone refuses this too, and has undone it.
			await query('ROLLBACK').catch(() => []);
			await leave(rule, err, { code: '23505', what: 'values', query: repeatedValues(relation, want) });
		}
	}
	return { checks, indexes, left };
}

const describeOne = ({ table, rule, reason, refusing }: RuleNotChanged): string => {
	if (rule === null) return `  - ${table}: its checks and indexes couldn't be compared with the schema: ${reason}`;
	if (refusing === undefined) return `  - ${table}.${rule}: ${reason}`;
	const { what, count, query } = refusing;
	const [some, one] = [count ?? 'some', count === 1];
	const why =
		what === 'rows'
			? `${some} ${one ? 'row of' : 'rows of'} ${table} ${one ? 'refuses' : 'refuse'} the new rule`
			: `${some} ${one ? 'value is' : 'values are'} in more than one row of ${table}, which the new rule doesn't allow`;
	return `  - ${table}.${rule}: ${why}\n      ${query};\n      Change them, then push again.`;
};

/** What a push says when a CHECK or an index is left as it was, or `null`. */
export const describeRulesLeft = ({ left }: RuleSwap): string | null =>
	left.length === 0
		? null
		: `Everything else was pushed, but not every check and index, so these may still hold their old rule:\n${left.map(describeOne).join('\n')}`;
