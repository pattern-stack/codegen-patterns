/**
 * What a real Postgres has of what the feeds need (SYNC-1, `codegen project sync --check --database-url`): the catalog
 * read as facts. What is wrong with them is `databaseIssues`'s (`src/derived/sync/database.ts`). It only reads.
 */

import { ELECTRIC_PUBLICATION, ELECTRIC_ROLE, type DatabaseRoleFacts, type ElectricDatabaseFacts, type ProjectSync, type UnreadPublishedFacts, type UnreadTableFacts } from '../../derived/sync/index.js';

/** A superuser may replicate whatever its flag says. */
const ROLE_SQL = `
SELECT rolcanlogin AS "canLogin", rolreplication OR rolsuper AS "canReplicate",
  has_database_privilege(oid, current_database(), 'CONNECT') AS "canConnect"
FROM pg_roles WHERE rolname = $1`;

/** An index's key columns in order (not the included ones), `null` for an expression. */
const KEY_COLUMNS = `ARRAY(
      SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(attnum, n)
      LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE k.n <= i.indnkeyatts ORDER BY k.n
    )`;

/** The valid btree and hash indexes of the table `c`: what an equality on a column can use. */
const USABLE_INDEXES = `pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_am am ON am.oid = ic.relam AND am.amname IN ('btree', 'hash')
    WHERE i.indrelid = c.oid AND i.indisvalid`;

/**
 * One row per name asked about, whether or not the table is there. `to_regclass` resolves it as the statements in
 * electric.sql do; everything else is matched by id, because looking a name up in a schema the caller may not use is an
 * error, and the caller is the database's owner, seldom a superuser.
 */
const TABLES_SQL = `
SELECT t.name AS "table",
  c.oid IS NOT NULL AS "exists",
  coalesce(c.relreplident = 'f', false) AS "fullReplicaIdentity",
  coalesce(has_schema_privilege(r.oid, c.relnamespace, 'USAGE') AND has_table_privilege(r.oid, c.oid, 'SELECT'), false) AS "granted",
  EXISTS (
    SELECT 1 FROM pg_publication p, LATERAL pg_get_publication_tables(p.pubname) t
    WHERE p.pubname = $3 AND t.relid = c.oid
  ) AS "published",
  coalesce((
    SELECT json_agg(${KEY_COLUMNS} ORDER BY i.indexrelid)
    FROM ${USABLE_INDEXES} AND i.indpred IS NULL
  ), '[]') AS "indexes",
  coalesce((
    SELECT json_agg(json_build_object('onlyWith', p.attname, 'columns', ${KEY_COLUMNS}) ORDER BY i.indexrelid)
    FROM pg_attribute p, ${USABLE_INDEXES}
      AND p.attrelid = c.oid AND p.attnum > 0 AND NOT p.attisdropped
      AND pg_get_expr(i.indpred, i.indrelid) = format('(%I IS NOT NULL)', p.attname)
  ), '[]') AS "partialIndexes",
  ARRAY(
    SELECT DISTINCT a.attname::text FROM pg_constraint k
    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
    WHERE k.conrelid = c.oid AND k.contype = 'f' ORDER BY 1
  ) AS "foreignKeys"
FROM unnest($1::text[]) AS t(name)
LEFT JOIN pg_class c ON c.oid = to_regclass(quote_ident(t.name))
LEFT JOIN pg_roles r ON r.rolname = $2
ORDER BY 1`;

/** Whether a table's id is one of the project's own tables that no feed reads ($3): what electric.sql takes back. */
const isOwn = (id: string) => `EXISTS (SELECT 1 FROM unnest($3::text[]) AS own(name) WHERE to_regclass(quote_ident(own.name)) = ${id})`;

/** The published tables that no feed reads, and what publishes each. */
const OTHER_PUBLISHED_SQL = `
SELECT t.relid::regclass::text AS "table",
  CASE
    WHEN NOT EXISTS (SELECT 1 FROM pg_publication_rel r WHERE r.prpubid = p.oid AND r.prrelid = t.relid) THEN 'wider'
    WHEN ${isOwn('t.relid')} THEN 'entry'
    ELSE 'foreign_entry'
  END AS "by"
FROM pg_publication p, LATERAL pg_get_publication_tables(p.pubname) t
WHERE p.pubname = $2 AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) AS asked(name) WHERE to_regclass(quote_ident(asked.name)) = t.relid)
ORDER BY 1`;

/**
 * The tables and views the role may read that are none of the names asked about, and what lets it. Postgres is asked what
 * the role may do, not which grants were written, so a right it has by any road counts: for one column only, or through a
 * role it would first have to `SET ROLE` to. What it can't reach, in a schema it may not use, is not named.
 *
 * Left out: Postgres's own schemas, and what an extension made (its views are open to everyone by design, and are no
 * table of the app's).
 */
const OTHER_READABLE_SQL = `
SELECT "table", "by", CASE "by" WHEN 'member' THEN member_of END AS "through"
FROM (
  SELECT c.oid::regclass::text AS "table", m.member_of,
    CASE
      WHEN r.rolsuper THEN 'superuser'
      WHEN c.relowner = r.oid THEN 'owner'
      WHEN has_any_column_privilege('public', c.oid, 'SELECT') THEN 'public'
      WHEN m.member_of IS NOT NULL THEN 'member'
      WHEN ${isOwn('c.oid')} THEN 'grant'
      ELSE 'foreign_grant'
    END AS "by"
  FROM pg_roles r
  CROSS JOIN pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN LATERAL (
    SELECT quote_ident(g.rolname) AS member_of FROM pg_roles g
    WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'MEMBER')
      AND has_schema_privilege(g.oid, n.oid, 'USAGE') AND has_any_column_privilege(g.oid, c.oid, 'SELECT')
    ORDER BY g.rolname LIMIT 1
  ) m ON true
  WHERE r.rolname = $2
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) AS t(name) WHERE to_regclass(quote_ident(t.name)) = c.oid)
    AND (m.member_of IS NOT NULL OR (has_schema_privilege(r.oid, n.oid, 'USAGE') AND has_any_column_privilege(r.oid, c.oid, 'SELECT')))
) readable
ORDER BY 1`;

/** The `pg` driver, which a project on Postgres has; codegen asks for it only here. */
async function loadPg(): Promise<typeof import('pg')> {
	try {
		return await import('pg');
	} catch (err: unknown) {
		throw new Error("checking a database needs the 'pg' package: install it in this project (npm install pg)", { cause: err });
	}
}

/** Ask the database at `url` about the tables the feeds read, and what else is open to Electric. Throws with what the driver says when it cannot be reached or read. */
export async function readElectricDatabase(url: string, { tables, unreadTables }: Pick<ProjectSync, 'tables' | 'unreadTables'>): Promise<ElectricDatabaseFacts> {
	const pg = await loadPg();
	const client = new pg.default.Client({ connectionString: url });
	await client.connect();
	try {
		const { rows } = await client.query<{ name: string }>('SELECT quote_ident(current_database()) AS "name"');
		const role = await client.query<NonNullable<DatabaseRoleFacts>>(ROLE_SQL, [ELECTRIC_ROLE]);
		const own = await client.query<ElectricDatabaseFacts['tables'][number]>(TABLES_SQL, [tables, ELECTRIC_ROLE, ELECTRIC_PUBLICATION]);
		const other = await client.query<UnreadPublishedFacts>(OTHER_PUBLISHED_SQL, [tables, ELECTRIC_PUBLICATION, unreadTables]);
		const readable = await client.query<UnreadTableFacts>(OTHER_READABLE_SQL, [tables, ELECTRIC_ROLE, unreadTables]);
		return { name: rows[0]!.name, role: role.rows[0] ?? null, tables: own.rows, otherPublished: other.rows, otherReadable: readable.rows };
	} finally {
		await client.end();
	}
}
