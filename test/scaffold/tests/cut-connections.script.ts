/**
 * The program `cut-connections.test.ts` bundles and runs with `node`: it opens a
 * pool, has the server cut one of its connections, and prints what happened as one
 * JSON line.
 *
 *   node <bundle> <database url> <idle|transaction|early|held> <scoped|plain>
 *
 * `early` is `transaction` on a connection the pool opened before the client was
 * wrapped. `held` is a connection taken with `pool.connect()`, with no Drizzle on it.
 */
import { defineRelations, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { scopedClient } from '../../../runtime/base-classes/scoped-client';

type When = 'idle' | 'transaction' | 'early' | 'held';
const [url, when, how] = process.argv.slice(2) as [string, When, 'scoped' | 'plain'];
const TABLE = 'cut_connections_probe';
const relations = defineRelations({}, () => ({}));
const pause = () => new Promise((done) => setTimeout(done, 500));

const pool = new Pool({ connectionString: url, max: 2 });
const raw = drizzle({ client: pool, relations });

/** The server ends one of this script's own connections, asked over another. */
async function cut(pid: unknown): Promise<void> {
	const other = new Pool({ connectionString: url, max: 1 });
	await other.query('select pg_terminate_backend($1)', [pid]);
	await other.end();
}

const pidOf = async (client: { execute: typeof raw.execute }) =>
	(await client.execute(sql`select pg_backend_pid() as pid`)).rows[0]!.pid;

async function main(): Promise<void> {
	if (when === 'early') await pool.query('select 1');
	const db = how === 'scoped' ? scopedClient(raw, {}) : raw;
	await db.execute(sql.raw(`drop table if exists ${TABLE}`));
	await db.execute(sql.raw(`create table ${TABLE} (id int primary key)`));

	let rejected: boolean | undefined;
	if (when === 'idle') {
		await cut(await pidOf(db));
		await pause();
	} else if (when === 'held') {
		const held = await pool.connect();
		await cut((await held.query('select pg_backend_pid() as pid')).rows[0].pid);
		await pause();
		held.release();
	} else {
		rejected = await db
			.transaction(async (tx) => {
				await tx.execute(sql.raw(`insert into ${TABLE} values (1)`));
				await cut(await pidOf(tx));
				// Between two queries: the connection is held and nothing is running on it.
				await pause();
				await tx.execute(sql.raw(`insert into ${TABLE} values (2)`));
			})
			.then(
				() => false,
				() => true,
			);
	}

	const rows = (await db.execute(sql.raw(`select count(*)::int as n from ${TABLE}`))).rows[0]!.n;
	await db.execute(sql.raw(`drop table ${TABLE}`));
	await pool.end();
	console.log(JSON.stringify({ rejected, rows, answered: true }));
}

void main();
