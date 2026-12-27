/**
 * What Electric needs from the database, as a list of statements (SYNC-1): data, with no file around it. `./index.ts`
 * writes them to `<generated>/sync/electric.sql`; whether a database has what they give it is asked by
 * `codegen project sync --check` (`src/cli/shared/sync-database.ts`), which never reads them.
 */

import { ELECTRIC_PUBLICATION, ELECTRIC_ROLE } from '../../derived/sync/index.js';

export interface ElectricStatement {
	/** The table it is about; `null` for the role, the publication and the schemas, which come first. */
	readonly table: string | null;
	/** One statement, safe to run again, ending in its semicolon. */
	readonly sql: string;
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** A statement that runs only when `exists` finds nothing: Postgres has no `IF NOT EXISTS` for these three. */
const unless = (exists: string, statement: string) => `DO $$ BEGIN\n  IF NOT EXISTS (${exists})\n  THEN ${statement}; END IF;\nEND $$;`;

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
 * The role, the publication and the way into the tables' schemas, then three statements per table a feed reads. Every one
 * can run again: the role and the publication are made only when missing, and setting a replica identity or a grant twice
 * changes nothing.
 *
 * A table is matched by the id its name resolves to (`::regclass`), as `ALTER TABLE` resolves it, so a table of the same
 * name in another schema is never mistaken for it. No other name is looked up: Postgres refuses that for a schema the
 * caller may not use, and the one who runs this is the owner of the database, seldom a superuser.
 */
export function electricStatements(tables: readonly string[]): ElectricStatement[] {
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
	];
}
