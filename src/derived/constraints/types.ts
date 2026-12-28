/**
 * The derived constraint facts — what a declared constraint IS, before any target renders it (TGT-1, ADR-047; the
 * sibling of `src/derived/columns/`).
 *
 * Types only: zero runtime imports (type imports only).
 *
 * Deliberately NOT here: ORM or builder text — no builder call (`index('…').on(…)`, `.references(…)`), no
 * template-literal syntax, no table-callback parameter. A fact names tables, columns and properties; a constraint
 * renderer (`src/targets/<orm>/<database>/constraints.ts`) writes them in its pair's syntax. SQL that every SQL pair
 * shares IS a fact: a referential action's spelling (`'set null'`), and the text of a predicate or CHECK expression
 * (`IS NULL OR …`), carried as segments around the column references a renderer writes in its own syntax. Each fact is added when its
 * constraint's text moves behind the target, never ahead of it.
 */

import type { IndexMethod, IndexOrder, NullsOrder } from './index-methods.js';
import type { ReferentialAction } from './on-delete.js';
import type { PredicateSegment } from './predicate.js';

/**
 * A column's reference to another table's column: a `belongs_to` foreign key, a junction endpoint, or a field's
 * `foreign_key: <table>.<column>` (#354) when codegen owns the target (#636: a host-owned target gets no reference at
 * all, so no fact).
 */
export interface ColumnReferenceFact {
	/** The referencing column of this table (the SQL name). Postgres's renderer prints the suffix on the column and
	 *  does not read it; the SQLite DDL needs it. */
	readonly column: string;
	/** The referenced table's generated export — its `plural`, NOT its SQL name (TABLE-0). */
	readonly targetExport: string;
	/** The referenced table's SQL name (TABLE-0) — what DDL names; a table's facts stand alone (TGT-2b). */
	readonly targetTable: string;
	/** The referenced column's SQL name. */
	readonly targetColumn: string;
	/**
	 * The referenced column's property on the target export. `id` for a `belongs_to` / junction endpoint. For a field
	 * `foreign_key: <table>.<column>` it is the column as the YAML writes it, which is the property only while that
	 * column is a single word (`id`) — the pre-TGT-1 behaviour, kept byte-identical; a snake_case target column is a
	 * known gap, not changed here.
	 */
	readonly targetProp: string;
	/** The referential action, when the relationship declares one (`belongs_to`, junction endpoints). */
	readonly onDelete?: ReferentialAction;
}

/** What one key of an index or a unique covers: a column of this table, or an expression over its columns. */
export type KeyTarget =
	| { readonly column: string; readonly prop: string }
	| { readonly expression: readonly PredicateSegment[] };

/** One key of an index, in its canonical form: a default the author spelled out is the same key as one left out. */
export interface IndexKey {
	readonly on: KeyTarget;
	readonly order: IndexOrder;
	/** Where NULLs go; `null` is the database's own default for `order`, which is what a plain `ORDER BY` asks for. */
	readonly nulls: NullsOrder | null;
	/** The operator class; `null` is the column type's default. */
	readonly opclass: string | null;
}

/** A plain (non-unique) index of this table: an `indexes:` entry, a field's `index: true`, a key's, the tenant column's. */
export interface IndexFact {
	/** The index name, a SQL identifier (`<table>_<columns>_idx`). */
	readonly name: string;
	readonly method: IndexMethod;
	/** The keys, in order (the tenant column first when the entry is per tenant). */
	readonly keys: readonly IndexKey[];
	/** The `where:` predicate of a partial index, tokenized; `null` when it covers every row. */
	readonly where: readonly PredicateSegment[] | null;
}

/**
 * A uniqueness rule over columns of this table: a field's `unique: true`, a `unique_indexes:` entry, or the
 * `unique(id, …)` another table's composite foreign key points at (RFC-0006).
 */
export interface UniqueFact {
	/** The constraint / index name, a SQL identifier. */
	readonly name: string;
	/** What the rule covers, in order (the tenant column first when it is per tenant). */
	readonly keys: readonly KeyTarget[];
	/** The `where:` predicate of a partial unique, tokenized; `null` when the rule covers every row. */
	readonly where: readonly PredicateSegment[] | null;
	/** NULLs compare equal, in every column of the rule (`./uniques.ts` decides when). */
	readonly nullsNotDistinct: boolean;
	/** A UNIQUE constraint other tables' foreign keys reference, rather than a unique index. */
	readonly referenced: boolean;
	/** The last of `keys` is the person's column: each person has their own values (UNIQUE-1). For the comment only. */
	readonly person: boolean;
	/**
	 * On a tenant-scoped entity, the rows the rule compares: `'each'` tenant's own (its column is the first of `keys`), the
	 * ones with no tenant (`'none'`, the second index of a rule `./uniques.ts` splits), or every tenant's (`'global'`,
	 * `tenant: false`). `null`: the entity has no tenant.
	 */
	readonly tenant: 'each' | 'none' | 'global' | null;
}

/** A foreign key over several columns of this table (RFC-0006: `match:`, and a child's kind / tenant keys). */
export interface ForeignKeyFact {
	/** The constraint name, a SQL identifier. */
	readonly name: string;
	/** The TypeScript properties of this table's columns, in order. */
	readonly props: readonly string[];
	/** The same columns' SQL names, in order. */
	readonly columns: readonly string[];
	/** The referenced table's generated export — its `plural` (TABLE-0). */
	readonly targetExport: string;
	/** The referenced table's SQL name. */
	readonly targetTable: string;
	/** The TypeScript properties of the referenced columns, in the same order. */
	readonly targetProps: readonly string[];
	/** The referenced columns' SQL names, in the same order. */
	readonly targetColumns: readonly string[];
	readonly onDelete: ReferentialAction;
	/** `cascade` on a key that carries a kind (ENUM-1), so renaming the kind moves it; `null` is the database's NO ACTION. */
	readonly onUpdate: 'cascade' | null;
	/** What a `set null` empties, when that is the reference alone and not every column of the key; `null` otherwise. */
	readonly clears: readonly string[] | null;
}

/** A CHECK over this table's columns: a boolean SQL expression, tokenized. */
export interface CheckFact {
	/** The constraint name, a SQL identifier. */
	readonly name: string;
	readonly expression: readonly PredicateSegment[];
}

/**
 * What a numeric column is held to (`./range.ts`): a decimal is a number (NUM-1) within its `min:` / `max:` (DDL-1); an
 * integer has at least one bound. Both bounds are inclusive.
 */
export interface RangeFact {
	/** The constraint name (`rangeCheckName`). */
	readonly name: string;
	readonly column: string;
	readonly prop: string;
	readonly type: 'integer' | 'decimal';
	readonly min: number | null;
	readonly max: number | null;
}

/**
 * One constraint of a table, tagged by what it is: the facts a table's renderers each write (TGT-2a). The DDL renders
 * the whole list; the Drizzle templates render each where it sits. A reader's switch ends in `unknownConstraint`
 * (`src/targets/constraints.ts`), so a kind it doesn't know fails to compile instead of vanishing from the table.
 */
export type ConstraintFact =
	| { readonly kind: 'reference'; readonly fact: ColumnReferenceFact }
	| { readonly kind: 'index'; readonly fact: IndexFact }
	| { readonly kind: 'unique'; readonly fact: UniqueFact }
	| { readonly kind: 'foreignKey'; readonly fact: ForeignKeyFact }
	| { readonly kind: 'check'; readonly fact: CheckFact }
	| { readonly kind: 'range'; readonly fact: RangeFact };

/** One composite key as the database stores it (DATABASE-1). SQL names. */
export interface StoredKey {
	/** What it is about: `notes.order`. */
	readonly on: string;
	readonly table: string;
	readonly name: string;
	/** The key's columns, in order, and what each points at. */
	readonly columns: readonly string[];
	readonly target: string;
	readonly targetColumns: readonly string[];
	readonly onDelete: ReferentialAction;
	readonly onUpdate: 'cascade' | null;
	/** The columns an emptied reference clears, when that is fewer than all of them. */
	readonly clears: readonly string[] | null;
	/** The CHECKs that stand in where a column beside a set reference can be NULL. */
	readonly needs: readonly StoredNeed[];
	/** Its columns that have a default: added to a table with rows, they are filled. */
	readonly filled: readonly string[];
}

/**
 * A tenant's, a reference's or a key's column that is generated NOT NULL, whether or not a key of its own table carries it.
 * Postgres doesn't check a key with a NULL in it, so a key holds only while its columns are.
 */
export interface StoredRequired {
	/** What it is about: `note.tenant_id`. */
	readonly on: string;
	readonly table: string;
	readonly column: string;
	/** It has a default, so adding it to a table with rows fills it. */
	readonly filled: boolean;
	/**
	 * It is the tenant, or a column of a key of several, so a row without it is held to nothing. `false`: a reference whose key is
	 * that one column. An empty one names no row, so nothing crosses.
	 */
	readonly holds: boolean;
}

/** An entity's table, or one of its custom fields'. */
export interface StoredTable {
	/** The entity's name; the table's own where no YAML names it. */
	readonly on: string;
	readonly table: string;
}

/** `CHECK (<reference> IS NULL OR <column> IS NOT NULL)`, by name. */
export interface StoredNeed {
	readonly check: string;
	readonly reference: string;
	readonly column: string;
}
