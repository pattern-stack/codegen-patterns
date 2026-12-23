/**
 * What a database is missing for the feeds, and what it has that no feed needs (SYNC-1). Compares facts with facts: the
 * reader that asks a real database is `src/cli/shared/sync-database.ts`.
 */

import { syncIssue } from './issues.js';
import { rowFor } from '../../utils/keyed-row.js';
import { ELECTRIC_PUBLICATION, ELECTRIC_ROLE } from './names.js';
import type { DatabaseTableFacts, ElectricDatabaseFacts, ProjectSync, ReadBy, SyncIssue, UnreadTableFacts } from './types.js';

export function databaseIssues(sync: ProjectSync, database: ElectricDatabaseFacts): SyncIssue[] {
	const facts = new Map(database.tables.map((t) => [t.table, t]));
	/** A table the reader did not answer for is a bug, never a table with nothing wrong. */
	const factsOf = (table: string): DatabaseTableFacts => {
		const found = facts.get(table);
		if (!found) throw new Error(`[codegen] sync: the database was not asked about '${table}'.`);
		return found;
	};
	/** Who needs it, so a table with no feed of its own says why it is asked for. */
	const readers = (table: string) => sync.feeds.filter((f) => f.readsTables.includes(table)).map((f) => f.id).join(', ');

	const issues: SyncIssue[] = [...(sync.feeds.length === 0 ? [] : roleIssues(database)), ...readsMoreIssues(database.otherReadable)];
	for (const table of sync.tables) {
		const t = factsOf(table);
		if (!t.exists) {
			issues.push(syncIssue('table_missing', table, `it is not in this database, and the feeds that read it need it (${readers(table)}). Run the migrations, then electric.sql.`));
			continue;
		}
		if (!t.published) {
			issues.push(syncIssue('not_published', table, `it is not in the publication ${ELECTRIC_PUBLICATION}, so a change to it never reaches the feeds that read it (${readers(table)}). Apply electric.sql.`));
		}
		if (!t.fullReplicaIdentity) {
			issues.push(syncIssue('replica_identity', table, `it has no full replica identity, so Electric cannot tell which feeds a changed row leaves. Apply electric.sql.`));
		}
		// A role that is not there has no grants: said once, above.
		if (!t.granted && database.role !== null) {
			issues.push(syncIssue('not_granted', table, `the role ${ELECTRIC_ROLE} may not read it, or may not use its schema. Apply electric.sql.`));
		}
	}
	for (const feed of sync.feeds) {
		const t = factsOf(feed.table);
		if (!t.exists) continue;
		if (feed.tenantColumn !== null && !t.indexedFirst.includes(feed.tenantColumn)) {
			issues.push(
				syncIssue('tenant_index', feed.table, `no index starts with ${feed.tenantColumn}, and every read of the feed ${feed.id} filters on it. The generated table has one, so this database has drifted: run the migrations.`),
			);
		}
		if (feed.load !== 'on_demand') continue;
		for (const column of t.foreignKeys.filter((c) => !t.indexedFirst.includes(c))) {
			issues.push(
				syncIssue('foreign_key_index', feed.table, `no index starts with the foreign key ${column}, and the feed ${feed.id} is loaded on demand, often by a key. Write 'index: true' on the field ${column}.`),
			);
		}
	}
	for (const table of database.otherPublished) {
		issues.push(syncIssue('published_unread', table, `it is in the publication ${ELECTRIC_PUBLICATION}, and no feed reads it. Drop it from the publication, or give its entity 'sync: electric'.`));
	}
	return issues;
}

/** What stops Electric from connecting as its role. A role that is missing is that one problem. */
function roleIssues({ role, name }: ElectricDatabaseFacts): SyncIssue[] {
	if (role === null) return [syncIssue('role_missing', ELECTRIC_ROLE, 'it is not in this database, and Electric connects as it. Apply electric.sql, then give it a password.')];
	const issues: SyncIssue[] = [];
	if (!role.canReplicate) {
		issues.push(syncIssue('role_replication', ELECTRIC_ROLE, `it may not replicate, so Electric cannot follow the database. Run ALTER ROLE ${ELECTRIC_ROLE} REPLICATION.`));
	}
	if (!role.canLogin) {
		issues.push(
			syncIssue('role_login', ELECTRIC_ROLE, `it cannot log in, so Electric cannot connect. A person sets its password: ALTER ROLE ${ELECTRIC_ROLE} LOGIN PASSWORD '...'.`),
		);
	}
	if (!role.canConnect) {
		issues.push(syncIssue('role_connect', ELECTRIC_ROLE, `it may not connect to this database. Run GRANT CONNECT ON DATABASE ${name} TO ${ELECTRIC_ROLE}.`));
	}
	return issues;
}

/** Why the role may read these tables, and the statement that ends it. */
const READ_BY: Readonly<Record<ReadBy, (tables: string, through: string | null) => string>> = {
	superuser: (tables) => `it is a superuser, so it may read every table, and no feed reads ${tables}. Run ALTER ROLE ${ELECTRIC_ROLE} NOSUPERUSER.`,
	owner: (tables) => `it owns ${tables}, so it may read what no feed reads. Give what it owns to the role that runs the migrations: ALTER TABLE ... OWNER TO that role.`,
	public: (tables) => `every role may read ${tables}, so it may too, and no feed does. Run REVOKE SELECT ON ${tables} FROM PUBLIC.`,
	member: (tables, through) => `it is a member of ${through}, which may read ${tables}, and no feed does. Run REVOKE ${through} FROM ${ELECTRIC_ROLE}.`,
	grant: (tables) => `it was given the right to read ${tables}, and no feed does. Run REVOKE SELECT ON ${tables} FROM ${ELECTRIC_ROLE}.`,
};

/** One issue per thing that gives the role too much, with every table it opens: one statement mends them all. */
function readsMoreIssues(readable: readonly UnreadTableFacts[]): SyncIssue[] {
	const causes = new Map(readable.map((t) => [`${t.by} ${t.through}`, t]));
	return [...causes.values()].map(({ by, through }) => {
		const tables = readable.filter((t) => t.by === by && t.through === through).map((t) => t.table);
		return syncIssue('role_reads_more', ELECTRIC_ROLE, rowFor('what lets the role read a table', READ_BY, by)(tables.join(', '), through));
	});
}
