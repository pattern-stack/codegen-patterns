/**
 * A Postgres that replicates and an Electric that reads it, for the suites that must ask a real Electric (SYNC-0):
 * what it accepts in a `where` is not settled by its docs, and a test on Postgres alone proves nothing about it.
 *
 * Electric is set up as an app sets it up (SYNC-1): the tables are made, `electric.sql` is applied, its login gets a
 * password by the statement the file's header gives, and Electric connects as that login and publishes nothing itself. So
 * every case here also holds that the file gives Electric all it needs, and a table it leaves out has no feed.
 *
 * Every run has its own Docker network and its own two containers, named with this checkout's id and the run's, on random host ports,
 * so sibling checkouts (and a second run here) never share one. `stop()` removes all three. A start that fails half way
 * removes what it started. A run that is interrupted or killed leaves the removal to testcontainers' reaper, which
 * deletes everything carrying the run's session label once the process is gone.
 *
 * `stop()` first prints what Electric itself warned of: the gateway's log has only a status, and the container, with the reason in
 * its log, is gone after the run.
 *
 * Docker is required: without it the suites fail rather than skip, because a gate that can't run can't fail.
 */
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Client } from 'pg';
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from 'testcontainers';

import { ELECTRIC_ROLE } from '../../src/derived/sync';
import { checkoutId } from '../scaffold/harness-env';

/**
 * Pinned to a version, never a floating tag. To upgrade, change this line and run `just test-electric`: an answer the new
 * version changed fails `electric-where` by name.
 */
export const ELECTRIC_IMAGE = 'electricsql/electric:1.7.10';
const POSTGRES_IMAGE = 'postgres:16';

const PG = { user: 'postgres', password: 'postgres', database: 'sync' } as const;
/** Who owns the app's database: it may make a login that replicates, and is not a superuser, as on most hosted databases. */
const OWNER = { user: 'app_owner', password: 'owner' } as const;
const PG_ALIAS = 'postgres';
/** Electric refuses a request without it; the gateway (SYNC-2) is what adds it for a browser. */
const SECRET = 'electric-test-secret';
const ROLE_PASSWORD = 'electric-test-password';

/** How Electric ends before it starts again: the milliseconds it has to finish what it is doing. */
export const RESTARTS = {
	/** Asked to stop, as a deploy does. */
	stopped: 10_000,
	/** Killed, as a crash or a full machine does. */
	killed: 0,
} as const;

export interface ElectricStack {
	/** Postgres, as the database's owner, not a superuser: for the seed, and for every change. */
	readonly databaseUrl: string;
	/** Electric's shape endpoint, its secret included. A new URL each call: a restart moves the host port. */
	shapeUrl(): URL;
	/** Ends Electric, starts it again over the disk it had, and waits until it serves. */
	restartElectric(how: keyof typeof RESTARTS): Promise<void>;
	/** Removes both containers and the network. */
	stop(): Promise<void>;
}

/** What the database holds before Electric first connects. */
export interface ElectricDatabase {
	/** The statements that make the tables, and what is in them from the start. Run as the owner. */
	readonly ddl: readonly string[];
	/** `<generated>/sync/electric.sql`, as the generator prints it. */
	readonly electricSql: string;
}

/** What a person runs once: the statement `electric.sql`'s header gives, with a password in it. */
function loginStatement(electricSql: string): string {
	const [, statement] = /^-- +(ALTER ROLE .* PASSWORD '\.\.\.');$/m.exec(electricSql) ?? [];
	if (statement === undefined) throw new Error('the header of electric.sql gives no statement that sets the login');
	return statement.replace('...', ROLE_PASSWORD);
}

/** The most lines of Electric's own log that a run prints. */
const LOG_LINES = 120;

/** Keeps what Electric's log says at `warning` or worse, each entry whole: a stack trace's lines have no head of their own. */
export function electricWarnings(): { read(stream: Readable): void; print(run: string): void } {
	const kept: string[] = [];
	let dropped = 0;
	let keeping = false;
	const line = (coloured: string): void => {
		const text = Bun.stripANSI(coloured);
		const level = /^\d\d:\d\d:\d\d\.\d+ .*?\[(\w+)\]/.exec(text)?.[1];
		if (level !== undefined) keeping = !['debug', 'info', 'notice'].includes(level);
		if (!keeping || text.trim() === '') return;
		kept.push(text);
		if (kept.length > LOG_LINES) {
			kept.shift();
			dropped += 1;
		}
	};
	return {
		read(stream) {
			let rest = '';
			stream.on('data', (chunk: Buffer | string) => {
				const lines = (rest + chunk.toString()).split('\n');
				rest = lines.pop()!;
				for (const text of lines) line(text);
			});
			stream.on('end', () => line(rest));
		},
		print(run) {
			if (kept.length === 0) return;
			console.log(`---- What Electric warned of (${run})${dropped > 0 ? `, the last ${LOG_LINES} lines, ${dropped} before them left out` : ''}\n${kept.join('\n')}\n----`);
		},
	};
}

export async function startElectric({ ddl, electricSql }: ElectricDatabase): Promise<ElectricStack> {
	const run = `codegen-electric-${checkoutId()}-${randomBytes(4).toString('hex')}`;
	const started: { stop(): Promise<unknown> }[] = [];
	const warnings = electricWarnings();
	const stop = async (): Promise<void> => {
		warnings.print(run);
		// Last started, first removed: a network can't go while a container is on it. One that fails to go doesn't keep the
		// others.
		const failures: unknown[] = [];
		for (let next = started.pop(); next !== undefined; next = started.pop()) {
			await next.stop().catch((error: unknown) => failures.push(error));
		}
		if (failures.length > 0) throw new AggregateError(failures, `could not remove everything named ${run}`);
	};
	try {
		const network: StartedNetwork = await new Network({ nextUuid: () => run }).start();
		started.push(network);

		const postgres = await new GenericContainer(POSTGRES_IMAGE)
			.withName(`${run}-postgres`)
			.withNetwork(network)
			.withNetworkAliases(PG_ALIAS)
			.withEnvironment({ POSTGRES_USER: PG.user, POSTGRES_PASSWORD: PG.password })
			// Electric reads the write-ahead log. No fsync: the database is thrown away.
			.withCommand(['postgres', '-c', 'wal_level=logical', '-c', 'fsync=off'])
			.withExposedPorts(5432)
			// Twice: the image starts a private server to run its init scripts, stops it, then starts the real one.
			.withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
			.withStartupTimeout(60_000)
			.start();
		started.push(postgres);

		const urlOf = ({ user, password }: { user: string; password: string }, database: string) =>
			`postgresql://${user}:${password}@${postgres.getHost()}:${postgres.getMappedPort(5432)}/${database}`;
		const runAll = async (url: string, statements: readonly string[]) => {
			const client = new Client({ connectionString: url });
			await client.connect();
			try {
				for (const statement of statements) await client.query(statement);
			} finally {
				await client.end();
			}
		};
		await runAll(urlOf(PG, 'postgres'), [
			`CREATE ROLE ${OWNER.user} LOGIN PASSWORD '${OWNER.password}' CREATEROLE REPLICATION`,
			`CREATE DATABASE ${PG.database} OWNER ${OWNER.user}`,
		]);
		const databaseUrl = urlOf(OWNER, PG.database);
		await runAll(databaseUrl, [...ddl, electricSql, loginStatement(electricSql)]);

		const electric: StartedTestContainer = await new GenericContainer(ELECTRIC_IMAGE)
			.withName(`${run}-electric`)
			.withNetwork(network)
			.withEnvironment({
				DATABASE_URL: `postgresql://${ELECTRIC_ROLE}:${ROLE_PASSWORD}@${PG_ALIAS}:5432/${PG.database}?sslmode=disable`,
				ELECTRIC_MANUAL_TABLE_PUBLISHING: 'true',
				ELECTRIC_SECRET: SECRET,
				ELECTRIC_USAGE_REPORTING: 'false',
			})
			.withExposedPorts(3000)
			.withLogConsumer(warnings.read)
			.withWaitStrategy(Wait.forHttp('/v1/health', 3000).forStatusCode(200))
			.withStartupTimeout(60_000)
			.start();
		started.push(electric);

		return {
			databaseUrl,
			shapeUrl() {
				const url = new URL(`http://${electric.getHost()}:${electric.getMappedPort(3000)}/v1/shape`);
				url.searchParams.set('secret', SECRET);
				return url;
			},
			restartElectric: (how) => electric.restart({ timeout: RESTARTS[how] }),
			stop,
		};
	} catch (error) {
		// The failed start is the error to read; what can't be removed here is the reaper's.
		await stop().catch(() => undefined);
		throw error;
	}
}
