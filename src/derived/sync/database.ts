/**
 * What a database is missing for the feeds, and what it has that no feed needs (SYNC-1). Compares facts with facts: the
 * reader that asks a real database is `src/cli/shared/sync-database.ts`.
 */

import { syncIssue } from './issues.js';
import { rowFor } from '../../utils/keyed-row.js';
import { ELECTRIC_PUBLICATION, ELECTRIC_ROLE } from './names.js';
import type { DatabaseTableFacts, ElectricDatabaseFacts, ProjectSync, PublishedBy, ReadBy, SyncIssue, UnreadTableFacts } from './types.js';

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

	/** With no feed there is no electric.sql to apply. */
	const hasFile = sync.feeds.length > 0;

	const issues: SyncIssue[] = [...(sync.feeds.length === 0 ? [] : roleIssues(database)), ...readsMoreIssues(database.otherReadable, hasFile)];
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
		const tenant = feed.tenantColumn;
		if (tenant !== null && !indexStartsWith(t.indexes, tenant)) {
			issues.push(
				syncIssue('tenant_index', feed.table, `no index starts with ${tenant}, and every read of the feed ${feed.id} filters on it. The generated table has one, so this database has drifted: run the migrations.`),
			);
		}
		if (feed.load !== 'on_demand') continue;
		// Every read of the feed filters on the tenant too, so an index over both serves it: `indexes:` and the uniques put the
		// tenant column in front.
		for (const key of unservedKeys(t, tenant)) {
			issues.push(
				syncIssue(
					'foreign_key_index',
					feed.table,
					`no index starts with the foreign key ${key}${tenant === null ? '' : `, or with ${tenant} and then ${key}`}, and the feed ${feed.id} is loaded on demand, often by a key. ` +
						`The generated table has one unless the field says 'index: false', so run the migrations, or, to keep that: ` +
						`Add \`- fields: [${key}]\` under \`indexes:\` on ${feed.entity}, then run entity new and the migrations.`,
				),
			);
		}
	}
	for (const { table, by } of database.otherPublished) {
		issues.push(syncIssue('published_unread', table, rowFor('what publishes a table', PUBLISHED_BY, by)(table, hasFile)));
	}
	return issues;
}

/**
 * The foreign keys no index serves: none starts with the key, or with the tenant column and then the key. An index over
 * every row that has the key serves that key as a whole one does.
 */
export const unservedKeys = ({ foreignKeys, indexes, partialIndexes }: DatabaseTableFacts, tenant: string | null): string[] =>
	foreignKeys.filter((key) => {
		const usable = [...indexes, ...partialIndexes.filter((p) => p.onlyWith === key).map((p) => p.columns)];
		return !indexStartsWith(usable, key) && (tenant === null || !indexStartsWith(usable, tenant, key));
	});

/** Whether some of these indexes starts with these columns, in this order: what serves a read that filters on them all. */
const indexStartsWith = (indexes: DatabaseTableFacts['indexes'], ...columns: string[]): boolean =>
	indexes.some((keys) => columns.every((column, i) => keys[i] === column));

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

/** What ends something on one of the project's own tables: the file, while there is one, and the statement. */
const takenBack = (statement: string, hasFile: boolean) => (hasFile ? `Apply electric.sql, or run ${statement}.` : `Run ${statement}.`);

/** What ends it on any other table: whoever owns the database decides, because another app may need it. */
const NOT_OURS = "electric.sql takes back only the tables of this project's own entities, so it leaves this. If nothing else needs it, run";

const IN_THE_PUBLICATION = `it is in the publication ${ELECTRIC_PUBLICATION}, so its changes leave the database, and no feed of this project reads it.`;
const unpublish = (table: string) => `ALTER PUBLICATION ${ELECTRIC_PUBLICATION} DROP TABLE ${table}`;

/**
 * Why a table no feed reads is published, and what ends it. A publication that takes in more than tables can't leave one out,
 * so it is made again, in one transaction: Electric reads the log from where it was, and fails on a change, or skips it, that
 * was written while there was no publication. Another app's feeds were in it too, and only its own file puts them back.
 */
const PUBLISHED_BY: Readonly<Record<PublishedBy, (table: string, hasFile: boolean) => string>> = {
	entry: (table, hasFile) => `${IN_THE_PUBLICATION} ${takenBack(unpublish(table), hasFile)}`,
	foreign_entry: (table) => `${IN_THE_PUBLICATION} ${NOT_OURS} ${unpublish(table)}.`,
	wider: (_table, hasFile) =>
		`the publication ${ELECTRIC_PUBLICATION} takes in its whole schema or the whole database, so its changes leave the database, and no feed reads it. ` +
		(hasFile
			? 'Make it again in one step, or changes written in between are lost: ' +
				`\`psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -c 'DROP PUBLICATION ${ELECTRIC_PUBLICATION}' -f <generated>/sync/electric.sql\`. ` +
				"If another app's feeds use it, add its file to the same command, with a second `-f`."
			: `If no other app's feeds use it, run DROP PUBLICATION ${ELECTRIC_PUBLICATION}.`),
};

const mayRead = (tables: string) => `it was given the right to read ${tables}, and no feed does.`;
const revoke = (tables: string) => `REVOKE SELECT ON ${tables} FROM ${ELECTRIC_ROLE}`;

/** Why the role may read these tables, and the statement that ends it. */
const READ_BY: Readonly<Record<ReadBy, (tables: string, through: string | null, hasFile: boolean) => string>> = {
	superuser: (tables) => `it is a superuser, so it may read every table, and no feed reads ${tables}. Run ALTER ROLE ${ELECTRIC_ROLE} NOSUPERUSER.`,
	owner: (tables) => `it owns ${tables}, so it may read what no feed reads. Give what it owns to the role that runs the migrations: ALTER TABLE ... OWNER TO that role.`,
	public: (tables) => `every role may read ${tables}, so it may too, and no feed does. Run REVOKE SELECT ON ${tables} FROM PUBLIC.`,
	member: (tables, through) => `it is a member of ${through}, which may read ${tables}, and no feed does. Run REVOKE ${through} FROM ${ELECTRIC_ROLE}.`,
	grant: (tables, _through, hasFile) => `${mayRead(tables)} ${takenBack(revoke(tables), hasFile)}`,
	foreign_grant: (tables) => `${mayRead(tables)} ${NOT_OURS} ${revoke(tables)}.`,
};

/** One issue per thing that gives the role too much, with every table it opens: one statement mends them all. */
function readsMoreIssues(readable: readonly UnreadTableFacts[], hasFile: boolean): SyncIssue[] {
	const causes = new Map(readable.map((t) => [`${t.by} ${t.through}`, t]));
	return [...causes.values()].map(({ by, through }) => {
		const tables = readable.filter((t) => t.by === by && t.through === through).map((t) => t.table);
		return syncIssue('role_reads_more', ELECTRIC_ROLE, rowFor('what lets the role read a table', READ_BY, by)(tables.join(', '), through, hasFile));
	});
}
