/**
 * A Postgres that replicates and an Electric that reads it, for the suites that must ask a real Electric (SYNC-0):
 * what it accepts in a `where` is not settled by its docs, and a test on Postgres alone proves nothing about it.
 *
 * Every run has its own Docker network and its own two containers, named with this checkout's id and the run's, on random host ports,
 * so sibling checkouts (and a second run here) never share one. `stop()` removes all three. A start that fails half way
 * removes what it started. A run that is interrupted or killed leaves the removal to testcontainers' reaper, which
 * deletes everything carrying the run's session label once the process is gone.
 *
 * Docker is required: without it the suites fail rather than skip, because a gate that can't run can't fail.
 */
import { randomBytes } from 'node:crypto';
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from 'testcontainers';

import { checkoutId } from '../scaffold/harness-env';

/**
 * Pinned to a version, never a floating tag. To upgrade, change this line and run `just test-electric`: an answer the new
 * version changed fails `electric-where` by name.
 */
export const ELECTRIC_IMAGE = 'electricsql/electric:1.7.10';
const POSTGRES_IMAGE = 'postgres:16';

const PG = { user: 'postgres', password: 'postgres', database: 'sync' } as const;
const PG_ALIAS = 'postgres';
/** Electric refuses a request without it; the gateway (SYNC-2) is what adds it for a browser. */
const SECRET = 'electric-test-secret';

/** How Electric ends before it starts again: the milliseconds it has to finish what it is doing. */
export const RESTARTS = {
	/** Asked to stop, as a deploy does. */
	stopped: 10_000,
	/** Killed, as a crash or a full machine does. */
	killed: 0,
} as const;

export interface ElectricStack {
	/** Postgres, as its owner: for the DDL and the seed. */
	readonly databaseUrl: string;
	/** Electric's shape endpoint, its secret included. A new URL each call: a restart moves the host port. */
	shapeUrl(): URL;
	/** Ends Electric, starts it again over the disk it had, and waits until it serves. */
	restartElectric(how: keyof typeof RESTARTS): Promise<void>;
	/** Removes both containers and the network. */
	stop(): Promise<void>;
}

export async function startElectric(): Promise<ElectricStack> {
	const run = `codegen-electric-${checkoutId()}-${randomBytes(4).toString('hex')}`;
	const started: { stop(): Promise<unknown> }[] = [];
	const stop = async (): Promise<void> => {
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
			.withEnvironment({ POSTGRES_USER: PG.user, POSTGRES_PASSWORD: PG.password, POSTGRES_DB: PG.database })
			// Electric reads the write-ahead log. No fsync: the database is thrown away.
			.withCommand(['postgres', '-c', 'wal_level=logical', '-c', 'fsync=off'])
			.withExposedPorts(5432)
			// Twice: the image starts a private server to run its init scripts, stops it, then starts the real one.
			.withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
			.withStartupTimeout(60_000)
			.start();
		started.push(postgres);

		const electric: StartedTestContainer = await new GenericContainer(ELECTRIC_IMAGE)
			.withName(`${run}-electric`)
			.withNetwork(network)
			.withEnvironment({
				DATABASE_URL: `postgresql://${PG.user}:${PG.password}@${PG_ALIAS}:5432/${PG.database}?sslmode=disable`,
				ELECTRIC_SECRET: SECRET,
				ELECTRIC_USAGE_REPORTING: 'false',
			})
			.withExposedPorts(3000)
			.withWaitStrategy(Wait.forHttp('/v1/health', 3000).forStatusCode(200))
			.withStartupTimeout(60_000)
			.start();
		started.push(electric);

		return {
			databaseUrl: `postgresql://${PG.user}:${PG.password}@${postgres.getHost()}:${postgres.getMappedPort(5432)}/${PG.database}`,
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
