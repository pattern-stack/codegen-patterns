/**
 * The supported data-layer pairs — the ONE table every reader of `target:` derives from (TGT-0, ADR-047):
 *
 * - the config schema (`TargetConfigSchema`, `src/schema/codegen-config.schema.ts`) is a union of these pairs, so
 *   validation and editor completion offer exactly them;
 * - the renderer binding (`TARGET_RENDERERS`, `src/targets/renderers.ts`) must have an entry for every row, and `tsc`
 *   refuses one missing (TGT-1: the rows carry no renderer, so the config schema imports none);
 * - the refusal of an unsupported pair names them.
 *
 * A pair is `(orm, database)` because the column text is the pair's (Drizzle's `pg-core` vs `sqlite-core`). Add a
 * row when a pair's renderer exists and passes the same gates — never a second list anywhere else.
 *
 * Hygen-safe: reached from the config schema and `entity-locals.js`; it imports nothing.
 */

export const TARGET_PAIRS = [
	{
		orm: 'drizzle',
		database: 'postgres',
		/** The database's name as a message to an author spells it. */
		databaseName: 'Postgres',
		ormDescription: 'Drizzle ORM: tables, columns and repositories written against drizzle-orm',
		databaseDescription: 'PostgreSQL: pg-core column builders, node-postgres driver on Node',
		/** Postgres keeps 63 bytes of an identifier and truncates the rest without a word (C5). */
		identifierMaxBytes: 63,
		/**
		 * Whether a unique where empty values are equal is still an index on its columns, which a look-up can use (REF-1).
		 */
		uniqueWithEqualEmptiesKeepsColumns: true,
		/** Whether codegen prints this database's lists, whose default order the tenant's index carries (LIST-1). */
		printsLists: true,
		/** What `indexes:` can say here (DDL-1, `IndexSupport`): its methods, where NULLs go in each order, operator classes. */
		indexes: { methods: ['btree', 'gin'], nulls: { asc: 'last', desc: 'first' }, opclass: true },
		/** Whether a project needs things of this database that its ORM's schema can't say (DATABASE-1). */
		stepsAfterSchema: true,
		/** What `entity new` emits: the whole Nest app (`nest`), or the storage layer only (`storage`). */
		layers: 'nest',
		/** Whether Electric can stream its rows (`sync: electric`, SYNC-1): it follows Postgres's write-ahead log. */
		electric: true,
	},
	{
		orm: 'drizzle',
		database: 'sqlite',
		databaseName: 'SQLite',
		ormDescription: 'Drizzle ORM: sqlite-core tables, plus SQLite DDL (.sql) from the same facts',
		databaseDescription:
			'SQLite: sqlite-core column builders, ISO TEXT instants, TEXT + CHECK enums; storage layer only until wiring: pattern-stack',
		/** SQLite has no identifier length limit. */
		identifierMaxBytes: null,
		/** No NULLS NOT DISTINCT: such a unique is written over `ifnull(<column>, …)`, which no look-up on the column uses. */
		uniqueWithEqualEmptiesKeepsColumns: false,
		printsLists: false,
		/** One kind of index; its CREATE INDEX refuses NULLS FIRST / LAST and has no operator classes. */
		indexes: { methods: ['btree'], nulls: null, opclass: false },
		/** The generated DDL already says everything, and the database is a file: there is no server to ask. */
		stepsAfterSchema: false,
		/**
		 * The storage layer only: `sqliteTable` modules, `<entity>.sql`, the schema barrel. The Nest layers are
		 * `node-postgres`-typed through runtime/base-classes; a SQLite project's stores come from `wiring: pattern-stack` (G7).
		 */
		layers: 'storage',
		electric: false,
	},
] as const;

/** The default pair, when `target:` is absent — the first row. */
export const DEFAULT_TARGET_PAIR = TARGET_PAIRS[0];

export type TargetOrm = (typeof TARGET_PAIRS)[number]['orm'];
export type TargetDatabase = (typeof TARGET_PAIRS)[number]['database'];

/** A pair's key, `<orm>/<database>` — also its renderer's folder under `src/targets/`. One per row, never the product. */
export type TargetPair = (typeof TARGET_PAIRS)[number] extends infer R
	? R extends { orm: infer O extends string; database: infer D extends string }
		? `${O}/${D}`
		: never
	: never;

/** The supported pairs as `target:` spells them, for messages and docs: `{ database: postgres, orm: drizzle }`. */
export function supportedTargetPairs(
	pairs: ReadonlyArray<{ readonly database: string; readonly orm: string }> = TARGET_PAIRS,
): string[] {
	return pairs.map((p) => `{ database: ${p.database}, orm: ${p.orm} }`);
}

/** The row for a resolved `target:` (the schema has already refused an unsupported pair). */
export function targetPairRow(target: { database: string; orm: string }): (typeof TARGET_PAIRS)[number] {
	const row = TARGET_PAIRS.find((p) => p.database === target.database && p.orm === target.orm);
	if (!row) throw new Error(`target { database: ${target.database}, orm: ${target.orm} } is not a supported pair.`);
	return row;
}
