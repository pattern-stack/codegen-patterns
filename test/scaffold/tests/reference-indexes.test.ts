/**
 * REF-1: deleting a row makes Postgres look in every table that refers to it, and the look-up reads the reference's index.
 *
 * `EXPLAIN` does not show that look-up, so it is read from the transaction's scan counts: of the referring table (its
 * sequential scans) and of each of its indexes, before and after the delete of a parent nothing refers to. The 5,000 rows
 * matter: a small table is read whole whatever it has. Each delete is in a transaction that is rolled back.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Client } from 'pg';
import { scaffoldDatabaseUrl } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PARENT = '00000000-0000-4000-8000-00000000beef';
/** 500 parents' ids over 5,000 rows, none of them `PARENT`. */
const SOME = `md5((g % 500)::text)::uuid`;

interface Case {
	readonly child: string;
	/** The index the look-up must read: what the generated table has for this key. */
	readonly index: string;
	readonly parent: string;
	readonly children: string;
}

const CASES: readonly (readonly [string, Case])[] = [
	[
		"a belongs_to's own index",
		{
			child: 'notes',
			index: 'notes_author_id_idx',
			parent: `INSERT INTO members (id, tenant_id, name) VALUES ('${PARENT}', '${TENANT}', 'empty')`,
			children: `INSERT INTO notes (tenant_id, body, customer_id, author_id) SELECT '${TENANT}', 'b', md5(g::text)::uuid, ${SOME} FROM generate_series(1, 5000) g`,
		},
	],
	[
		"a belongs_to, served by a unique behind the tenant",
		{
			child: 'album_items',
			index: 'album_items_tenant_id_album_id_caption_uniq',
			parent: `INSERT INTO albums (id, tenant_id, title) VALUES ('${PARENT}', '${TENANT}', 'empty')`,
			children: `INSERT INTO album_items (tenant_id, kind, caption, album_id) SELECT '${TENANT}', 'text', 'c' || g, ${SOME} FROM generate_series(1, 5000) g`,
		},
	],
	[
		"the right end of a junction",
		{
			child: 'account_work_sites',
			index: 'account_work_sites_right_idx',
			parent: `INSERT INTO work_sites (id, tenant_id, name) VALUES ('${PARENT}', '${TENANT}', 'empty')`,
			children: `INSERT INTO account_work_sites (account_id, work_site_id) SELECT md5(g::text)::uuid, ${SOME} FROM generate_series(1, 5000) g`,
		},
	],
	[
		"a part's key, served by its unique behind the tenant",
		{
			child: 'price_rules',
			index: 'price_rules_tenant_id_price_line_id_rank_uniq',
			parent: `INSERT INTO price_lines (id, tenant_id, price_list_version_id, code, price) VALUES ('${PARENT}', '${TENANT}', gen_random_uuid(), 'empty', 1)`,
			children: `INSERT INTO price_rules (tenant_id, kind, rank, price_line_id) SELECT '${TENANT}', 'flat', g, ${SOME} FROM generate_series(1, 5000) g`,
		},
	],
];

const PARENT_TABLE = (insert: string) => /INSERT INTO (\w+)/.exec(insert)![1]!;

let client: Client;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	client = new Client({ connectionString: scaffoldDatabaseUrl() });
	await client.connect();
});

afterAll(async () => {
	if (SHOULD_RUN_SCAFFOLD) await client.end();
});

/** This transaction's scans of the table (its sequential scans) and of each of its indexes, by name. */
async function scans(table: string): Promise<Record<string, number>> {
	const { rows } = await client.query<{ name: string; scans: string }>(
		`SELECT c.relname AS name, pg_stat_get_xact_numscans(c.oid) AS scans FROM pg_class c
		 WHERE c.oid = $1::regclass OR c.oid IN (SELECT indexrelid FROM pg_index WHERE indrelid = $1::regclass)
		 ORDER BY 1`,
		[table],
	);
	return Object.fromEntries(rows.map((r) => [r.name, Number(r.scans)]));
}

/** Delete a parent nothing refers to, and say what of the child was read for it. */
async function readByDelete(c: Case, before?: () => Promise<unknown>): Promise<Record<string, number>> {
	await client.query('BEGIN');
	try {
		await client.query('SET LOCAL session_replication_role = replica');
		await client.query(c.parent);
		await client.query(c.children);
		await client.query('SET LOCAL session_replication_role = origin');
		await client.query(`ANALYZE ${c.child}`);
		await before?.();
		const was = await scans(c.child);
		await client.query(`DELETE FROM ${PARENT_TABLE(c.parent)} WHERE id = $1`, [PARENT]);
		const is = await scans(c.child);
		const read = Object.fromEntries(Object.entries(is).map(([name, n]) => [name, n - (was[name] ?? 0)]));
		return Object.fromEntries(Object.entries(read).filter(([, n]) => n > 0));
	} finally {
		await client.query('ROLLBACK');
	}
}

d('a delete looks its references up by their index (REF-1)', () => {
	test.each(CASES)('%s', async (_name, c) => {
		const read = await readByDelete(c);
		console.log(c.child, 'with the index:', read);
		expect(Object.keys(read)).toEqual([c.index]);

		// The control: without that index the same delete reads something else.
		const without = await readByDelete(c, async () => {
			const { rowCount } = await client.query(`SELECT 1 FROM pg_constraint WHERE conname = $1`, [c.index]);
			await client.query(rowCount ? `ALTER TABLE ${c.child} DROP CONSTRAINT ${c.index}` : `DROP INDEX ${c.index}`);
		});
		console.log(c.child, 'without it:', without);
		expect(Object.keys(without).length).toBeGreaterThan(0);
		expect(without[c.index]).toBeUndefined();
	});
});
