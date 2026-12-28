/**
 * What syncs, and what that needs from the database (SYNC-1, `docs/specs/SYNC-1.md`): the feeds, the tables their rules
 * read, and the problems with either.
 *
 * Types only: zero runtime imports. Facts, never SQL text (ADR-047): `<generated>/sync/electric.sql` is a renderer of
 * these (`src/emitters/sync/`).
 */

import type { LinkAsk } from '../access/requirements.js';
import type { SyncLoad, SyncMode } from '../../schema/sync.js';

/** An entity's `sync:`, resolved: its own, or what the project gives an entity that declares none. */
export interface ResolvedSync {
	mode: SyncMode;
	/** How the feed is loaded; `null` with no feed (`mode: api`). */
	load: SyncLoad | null;
	/** Whether the entity's own YAML says it. `false`: the project's default does. */
	declared: boolean;
}

/** One entity's rows, or one junction's, as Electric streams them. */
export interface Feed {
	/** The feed's name in a URL and the browser: the entity's `plural`, or the junction's. */
	id: string;
	/** The entity, or the junction, by its name. */
	entity: string;
	/** The table's name in the generated schema, and its key in the manifest's `SCOPES`. A junction's is not its `id`. */
	schemaExport: string;
	/** The SQL table (`sqlTableName`). */
	table: string;
	load: SyncLoad;
	/** Whether its own YAML asks for the feed; a junction's, whether both the entities it joins do. `false`: the project's default does. */
	declared: boolean;
	/** SQL column names. A junction has no `id`: its key is both its ends', and its identity role when it has one. */
	primaryKey: string[];
	/**
	 * The columns it streams, in the order the table declares them (SQL names): what the entity's output schema has
	 * (`outputColumns`), so nothing reaches a browser this way that the schema leaves out. A junction has no output
	 * schema, and streams its whole table.
	 */
	columns: string[];
	/** There when the entity has custom fields: no column of the table, so Electric doesn't send them. The server puts them in each row (FIELDS-2). */
	customFields?: true;
	/** The table's own column the rule filters the tenant on, streamed or not; `null` when it has none (a junction's ends have theirs). */
	tenantColumn: string | null;
	/**
	 * Every SQL table the feed's rule reads, sorted: its own, and the rows each row follows (a family child's base, a
	 * part's owner, both ends of a link) when they can put it out of sight, to any depth. Electric follows a change only in
	 * a table that is published, so each of these is, whether or not it has a feed of its own.
	 */
	readsTables: string[];
	/**
	 * What reads it, one of these: `requirementsFor`'s, as the services ask it. An entity's is one way (a part's is its owner's
	 * `read`, a base's may be its own and its kinds' together). A link's is either end's, as its own service's list is.
	 */
	readPermissions: [LinkAsk, ...LinkAsk[]];
}

/** The rules a problem breaks, each a row of `SYNC_RULES` (`./issues.ts`). */
export type SyncRule =
	| 'no_network'
	| 'user_rows'
	| 'database'
	| 'custom_fields_silent'
	| 'junction_rows'
	| 'feed_name'
	| 'on_demand_in_browser'
	| 'on_demand_follows'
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
	/** Whether any entity says `sync:` itself, whichever way. */
	anyDeclared: boolean;
	/** In name order: the entities', then the junctions'. */
	feeds: Feed[];
	/** Every table some feed reads, sorted: what `electric.sql` publishes. */
	tables: string[];
	/**
	 * The project's other tables, sorted: its entities' and junctions' that no feed reads. What
	 * `electric.sql` takes back, and all it may: any other table in the database is somebody else's.
	 */
	unreadTables: string[];
	/** What the YAML alone can answer: the entities and junctions that cannot have a feed, and what does not work in the browser yet. */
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
	/** The keys of each btree or hash index that covers the whole table, in order: a column's name, or `null` for an expression. */
	indexes: (string | null)[][];
	/** The first column of each foreign key the table holds. */
	foreignKeys: string[];
	/** The same for each such index over only the rows that have one column: `WHERE <column> IS NOT NULL`. */
	partialIndexes: { onlyWith: string; columns: (string | null)[] }[];
}

/** What a database says about the role Electric connects as. `null`: there is none. */
export type DatabaseRoleFacts = { canLogin: boolean; canConnect: boolean; canReplicate: boolean } | null;

/**
 * What lets the role read a table: its rows are in `READ_BY` (`./database.ts`). `public` is a grant to everyone, `member`
 * a role it is a member of, `grant` a grant to the role itself on one of the project's own tables, and `foreign_grant` one
 * on any other.
 */
export type ReadBy = 'superuser' | 'owner' | 'public' | 'member' | 'grant' | 'foreign_grant';

/** A table or a view that the role may `SELECT` from, any column of it, and that no feed reads. */
export interface UnreadTableFacts {
	/** As a statement names it: quoted, and with its schema, where that is needed. */
	table: string;
	/** The first that holds, in the order {@link ReadBy} lists them: when it is taken away, the next one is the answer. */
	by: ReadBy;
	/** The role it is a member of, quoted; `null` for any other. */
	through: string | null;
}

/**
 * What puts a table in the publication: its rows are in `PUBLISHED_BY` (`./database.ts`). `entry` is an entry of its own,
 * for one of the project's own tables, `foreign_entry` one for any other, and `wider` a publication that takes in its whole
 * schema or the whole database.
 */
export type PublishedBy = 'entry' | 'foreign_entry' | 'wider';

/** A published table that no feed reads. */
export interface UnreadPublishedFacts {
	/** As a statement names it: quoted, and with its schema, where that is needed. */
	table: string;
	by: PublishedBy;
}

export interface ElectricDatabaseFacts {
	/** The database's own name, as a statement writes it: quoted where that is needed. */
	name: string;
	role: DatabaseRoleFacts;
	/** One per table the feeds read. */
	tables: DatabaseTableFacts[];
	/** The published tables no feed reads. */
	otherPublished: UnreadPublishedFacts[];
	/** What the role may read and no feed does, whether or not it is published. */
	otherReadable: UnreadTableFacts[];
}
