/**
 * What each index method (`indexes[].using`, DDL-1) can do — the ONE table the YAML's enum, the checks of an entry and
 * the tenant prefix read (`rowFor`). Another method is one more row here, plus its call in the pair's constraint
 * renderer (`src/targets/drizzle/<database>/constraints.ts`, a record `tsc` refuses without it).
 *
 * Which of them a database has is the pair's own row (`indexes` in `src/targets/pairs.ts`).
 *
 * Hygen-safe: it imports nothing.
 */

export interface IndexMethodRow {
	/** Keeps its keys in order, so a key may say `order:` / `nulls:`. */
	readonly ordered: boolean;
	/**
	 * A tenant-scoped entity's index gets the tenant column in front. Not on gin: Postgres has no gin operator class for a
	 * uuid without an extension.
	 */
	readonly tenantPrefix: boolean;
}

export const INDEX_METHODS = {
	btree: { ordered: true, tenantPrefix: true },
	gin: { ordered: false, tenantPrefix: false },
} as const satisfies Record<string, IndexMethodRow>;

export type IndexMethod = keyof typeof INDEX_METHODS;

/** The method of an entry with no `using:`. */
export const DEFAULT_INDEX_METHOD: IndexMethod = 'btree';

/** The methods as the YAML's enum lists them. */
export const INDEX_METHOD_NAMES = Object.keys(INDEX_METHODS) as [IndexMethod, ...IndexMethod[]];

export type IndexOrder = 'asc' | 'desc';
export type NullsOrder = 'first' | 'last';

/** What a database's indexes can say; the pair's row (`src/targets/pairs.ts`). */
export interface IndexSupport {
	readonly methods: readonly IndexMethod[];
	/** Where the database puts NULLs in each order when the index doesn't say; `null` when it can't say. */
	readonly nulls: Readonly<Record<IndexOrder, NullsOrder>> | null;
	/** An index key may name an operator class. */
	readonly opclass: boolean;
}
