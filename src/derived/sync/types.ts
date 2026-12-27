/**
 * What syncs, and what that needs from the database (SYNC-1, `docs/specs/SYNC-1.md`): the feeds, the tables their rules
 * read, and the problems with either.
 *
 * Types only: zero runtime imports. Facts, never SQL text (ADR-047): `<generated>/sync/electric.sql` is a renderer of
 * these (`src/emitters/sync/`).
 */

import type { SyncLoad, SyncMode } from '../../schema/sync.js';

/** An entity's `sync:`, resolved: its own, or what the project gives an entity that declares none. */
export interface ResolvedSync {
	mode: SyncMode;
	/** How the feed is loaded; `null` with no feed (`mode: api`). */
	load: SyncLoad | null;
	/** Whether the entity's own YAML says it. `false`: the project's default does. */
	declared: boolean;
}

/** One entity's rows as Electric streams them. */
export interface Feed {
	/** The feed's name in a token, a URL and the browser: the entity's `plural`. */
	id: string;
	entity: string;
	/** The SQL table (`sqlTableName`). */
	table: string;
	load: SyncLoad;
	/** SQL column names. */
	primaryKey: string[];
	/** Every column of the table, in the order it declares them (SQL names). */
	columns: string[];
	/** The column the feed's rule filters the tenant on; `null` for an entity that is not tenant-scoped. */
	tenantColumn: string | null;
	/**
	 * Every SQL table the feed's rule reads, sorted: its own, and the row each row follows (a family child's base, a
	 * part's owner) when that row can put it out of sight, to any depth. Electric follows a change only in a table that
	 * is published, so each of these is, whether or not it has a feed of its own.
	 */
	readsTables: string[];
	/** The permission that reads it, from the access catalog (a part's is its owner's). */
	readPermission: string;
}

/** The rules a problem breaks, each a row of `SYNC_RULES` (`./issues.ts`). */
export type SyncRule =
	| 'no_network'
	| 'user_rows'
	| 'database'
	| 'junction_rows'
	| 'on_demand_in_browser'
	| 'role_missing'
	| 'role_login'
	| 'role_connect'
	| 'role_replication'
	| 'role_reads_more'
	| 'table_missing'
	| 'not_published'
	| 'replica_identity'
	| 'not_granted'
	| 'tenant_index'
	| 'published_unread'
	| 'foreign_key_index';

export interface SyncIssue {
	rule: SyncRule;
	/** `error`: it stops generation, or fails `codegen project sync --check`. `warning`: it is printed. */
	severity: 'error' | 'warning';
	/** What it is about: a declaration in the YAML, or something in a database. */
	on: 'entity' | 'junction' | 'table' | 'role';
	name: string;
	message: string;
}

/** The whole derivation: what `codegen project sync --json` prints. */
export interface ProjectSync {
	/** What an entity with no `sync:` of its own resolves to. */
	projectMode: SyncMode;
	/** In entity-name order. */
	feeds: Feed[];
	/** Every table some feed reads, sorted: what `electric.sql` publishes. */
	tables: string[];
	/** What the YAML alone can answer: the entities that cannot have a feed, and what does not work in the browser yet. */
	issues: SyncIssue[];
}

/** What a database says about one table the feeds read. */
export interface DatabaseTableFacts {
	table: string;
	exists: boolean;
	/** `REPLICA IDENTITY FULL`. */
	fullReplicaIdentity: boolean;
	/** The role may read it: `SELECT` on the table, and `USAGE` on its schema. */
	granted: boolean;
	/** It is in the publication. */
	published: boolean;
	/** The first column of each index that covers the whole table. */
	indexedFirst: string[];
	/** The first column of each foreign key the table holds. */
	foreignKeys: string[];
}

/** What a database says about the role Electric connects as. `null`: there is none. */
export type DatabaseRoleFacts = { canLogin: boolean; canConnect: boolean; canReplicate: boolean } | null;

/**
 * What lets the role read a table: its rows are in `READ_BY` (`./database.ts`). `public` is a grant to everyone, `member`
 * a role it is a member of, `grant` a grant to the role itself.
 */
export type ReadBy = 'superuser' | 'owner' | 'public' | 'member' | 'grant';

/** A table or a view that the role may `SELECT` from, any column of it, and that no feed reads. */
export interface UnreadTableFacts {
	/** As a statement names it: quoted, and with its schema, where that is needed. */
	table: string;
	/** The first that holds, in the order {@link ReadBy} lists them: when it is taken away, the next one is the answer. */
	by: ReadBy;
	/** The role it is a member of, quoted; `null` for any other. */
	through: string | null;
}

export interface ElectricDatabaseFacts {
	/** The database's own name, as a statement writes it: quoted where that is needed. */
	name: string;
	role: DatabaseRoleFacts;
	/** One per table the feeds read. */
	tables: DatabaseTableFacts[];
	/** The published tables no feed reads. */
	otherPublished: string[];
	/** What the role may read and no feed does, whether or not it is published. */
	otherReadable: UnreadTableFacts[];
}
