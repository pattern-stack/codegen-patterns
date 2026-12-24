/**
 * What Electric needs from the database and what it no longer does, as a list of statements (SYNC-1): data, with no file
 * around it. `./index.ts` writes them to `<generated>/sync/electric.sql`; whether a database has what they give it is asked
 * by `codegen project sync --check` (`src/cli/shared/sync-database.ts`), which never reads them.
 */

import { ELECTRIC_PUBLICATION, ELECTRIC_ROLE, type ProjectSync } from '../../derived/sync/index.js';

/** The tables the statements are about: the ones the feeds read, and the project's own that none does. */
export type ElectricTables = Pick<ProjectSync, 'tables' | 'unreadTables'>;

export interface ElectricStatement {
	/** The table it is about; `null` for the role, the publication and the schemas, which come first, and for what is taken back, last. */
	readonly table: string | null;
	/** One statement, safe to run again, ending in its semicolon. */
	readonly sql: string;
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** A statement that runs only when `exists` finds nothing: Postgres has no `IF NOT EXISTS` for these three. */
const unless = (exists: string, statement: string) => `DO $$ BEGIN\n  IF NOT EXISTS (${exists})\n  THEN ${statement}; END IF;\nEND $$;`;

/**
 * `statement` for each of the project's own tables that no feed reads and `where` finds, and a line in the log for it.
 * `%s` in the statement, and `%` in the line, is its name. `own` is a printed list, so nothing else in the database is ever
 * touched; a name that is no table here finds nothing (`to_regclass`), and so does the second run.
 */
const takeBack = (own: readonly string[], where: string, statement: string, says: string) =>
	[
		'DO $$ DECLARE t regclass; BEGIN',
		`  FOR t IN SELECT c.oid FROM unnest(ARRAY[${own.map((name) => literal(ident(name))).join(', ')}]) AS own(name) JOIN pg_class c ON c.oid = to_regclass(own.name)`,
		`    WHERE ${where}`,
		`  LOOP RAISE NOTICE ${literal(says)}, t; EXECUTE format(${literal(statement)}, t); END LOOP;`,
		'END $$;',
	].join('\n');

/**
 * The role's own `SELECT` on those tables, one column of it included. A right by another road (everyone's, a role's, being
 * the owner) is not this file's to end, and on another's table Postgres would refuse and stop the file: the check names both.
 */
const takeBackReads = (own: readonly string[]) => {
	const role = `${literal(ident(ELECTRIC_ROLE))}::regrole`;
	const given = (acl: string) => `aclexplode(${acl}) a WHERE a.grantee = ${role} AND a.privilege_type = 'SELECT'`;
	return takeBack(
		own,
		`c.relowner <> ${role} AND pg_has_role(c.relowner, 'USAGE') AND (
      EXISTS (SELECT 1 FROM ${given('c.relacl')})
      OR EXISTS (SELECT 1 FROM pg_attribute k, ${given('k.attacl')} AND k.attrelid = c.oid))`,
		`REVOKE SELECT ON TABLE %s FROM ${ident(ELECTRIC_ROLE)}`,
		`electric.sql: no feed reads %, so ${ELECTRIC_ROLE} loses the SELECT it was given on it`,
	);
};

/** Those tables' places in the publication, where it is the caller's to change: on another's, Postgres would stop the file. */
const takeBackPublished = (own: readonly string[]) =>
	takeBack(
		own,
		`EXISTS (
      SELECT 1 FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid
      WHERE r.prrelid = c.oid AND p.pubname = ${literal(ELECTRIC_PUBLICATION)} AND pg_has_role(p.pubowner, 'USAGE'))`,
		`ALTER PUBLICATION ${ident(ELECTRIC_PUBLICATION)} DROP TABLE %s`,
		`electric.sql: no feed reads %, so it leaves ${ELECTRIC_PUBLICATION}`,
	);

/**
 * A grant on a table is no use without one on its schema. `public` is open to everyone until somebody closes it, and the
 * tables may be in another, so each schema they resolve to is asked, and granted only where the role has no way in.
 */
const useSchemasOf = (tables: readonly string[]) =>
	[
		'DO $$ DECLARE s regnamespace; BEGIN',
		'  FOR s IN SELECT DISTINCT relnamespace FROM pg_class',
		`    WHERE oid = ANY (ARRAY[${tables.map((t) => literal(ident(t))).join(', ')}]::regclass[]) AND NOT has_schema_privilege(${literal(ELECTRIC_ROLE)}, relnamespace, 'USAGE')`,
		`  LOOP EXECUTE format('GRANT USAGE ON SCHEMA %s TO ${ident(ELECTRIC_ROLE)}', s); END LOOP;`,
		'END $$;',
	].join('\n');

/**
 * The role, the publication and the way into the tables' schemas, then three statements per table a feed reads, then two
 * that take back the project's other tables: an entity that stops being a feed leaves nothing behind. Every one can run
 * again: the role and the publication are made only when missing, and setting a replica identity or a grant twice changes
 * nothing.
 *
 * A table is matched by the id its name resolves to (`::regclass`), as `ALTER TABLE` resolves it, so a table of the same
 * name in another schema is never mistaken for it. No other name is looked up: Postgres refuses that for a schema the
 * caller may not use, and the one who runs this is the owner of the database, seldom a superuser.
 */
export function electricStatements({ tables, unreadTables }: ElectricTables): ElectricStatement[] {
	const role = ident(ELECTRIC_ROLE);
	const publication = ident(ELECTRIC_PUBLICATION);
	return [
		{ table: null, sql: unless(`SELECT 1 FROM pg_roles WHERE rolname = ${literal(ELECTRIC_ROLE)}`, `CREATE ROLE ${role} WITH REPLICATION`) },
		{ table: null, sql: unless(`SELECT 1 FROM pg_publication WHERE pubname = ${literal(ELECTRIC_PUBLICATION)}`, `CREATE PUBLICATION ${publication}`) },
		{ table: null, sql: useSchemasOf(tables) },
		...tables.flatMap((table) => [
			{ table, sql: `ALTER TABLE ${ident(table)} REPLICA IDENTITY FULL;` },
			{ table, sql: `GRANT SELECT ON TABLE ${ident(table)} TO ${role};` },
			{
				table,
				sql: unless(
					`SELECT 1 FROM pg_publication p, LATERAL pg_get_publication_tables(p.pubname) t ` +
						`WHERE p.pubname = ${literal(ELECTRIC_PUBLICATION)} AND t.relid = ${literal(ident(table))}::regclass`,
					`ALTER PUBLICATION ${publication} ADD TABLE ${ident(table)}`,
				),
			},
		]),
		...(unreadTables.length === 0 ? [] : [takeBackReads, takeBackPublished].map((sql) => ({ table: null, sql: sql(unreadTables) }))),
	];
}
