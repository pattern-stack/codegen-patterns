/**
 * A connection Postgres cuts (a restart, a failover, an admin ending a session) does
 * not end the app. `pg` emits `error` for it, and Node ends a process where nobody
 * listens. Bun does not show the fault as Node does, so each case bundles
 * `cut-connections.script.ts` and runs it with `node`.
 *
 * Needs real Postgres and `node` on the PATH; no generated code.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { Pool } from 'pg';

import { scaffoldDatabaseUrl } from '../harness-env';
import { d, SHOULD_RUN_SCAFFOLD } from './_skip-guard';

let dir: string;
let script: string;

interface Run {
	code: number | null;
	out: string;
	err: string;
}

function run(when: 'idle' | 'transaction' | 'early' | 'held', how: 'scoped' | 'plain'): Promise<Run> {
	const env = { ...process.env };
	delete env.LOG_LEVEL;
	return new Promise((done, fail) => {
		const child = spawn('node', [script, scaffoldDatabaseUrl(), when, how], { env, timeout: 20_000 });
		let out = '';
		let err = '';
		child.stdout.on('data', (chunk) => (out += chunk));
		child.stderr.on('data', (chunk) => (err += chunk));
		child.on('error', (cause) => fail(new Error(`this test runs \`node\`, and could not: ${cause.message}`)));
		child.on('close', (code) => done({ code, out, err }));
	});
}

/** Everything the process wrote to stderr, by line: the logger's line and nothing else. */
const logged = ({ err }: Run) => err.trimEnd().split('\n');
const ONE_LINE = [
	expect.stringMatching(
		/^\[Database\] A database connection was cut \(57P01: terminating connection due to administrator command\); the pool opens another when it needs one\.$/,
	),
];

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	dir = mkdtempSync(join(tmpdir(), 'cut-connections-'));
	script = join(dir, 'cut.mjs');
	// In a process of its own: inside the whole suite's, `Bun.build` failed to resolve a file that is there.
	const built = Bun.spawnSync([
		process.execPath,
		'build',
		join(import.meta.dir, 'cut-connections.script.ts'),
		`--outfile=${script}`,
		'--target=node',
		'--external=pg-native',
	]);
	if (!built.success) throw new Error(`bundling the script failed: ${built.stderr}`);
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	rmSync(dir, { recursive: true, force: true });
	// A control run dies before it can drop its table.
	const pool = new Pool({ connectionString: scaffoldDatabaseUrl(), max: 1 });
	await pool.query('drop table if exists cut_connections_probe');
	await pool.end();
});

d('a cut database connection', () => {
	it('while idle: the process lives, the next query answers, one line is logged', async () => {
		const got = await run('idle', 'scoped');
		expect({ code: got.code, err: got.code === 0 ? '' : got.err }).toEqual({ code: 0, err: '' });
		expect(JSON.parse(got.out)).toEqual({ rows: 0, answered: true });
		expect(logged(got)).toEqual(ONE_LINE);
		console.log(logged(got)[0]);
	}, 30_000);

	it('inside a transaction: it rejects and writes nothing, the process lives, one line is logged', async () => {
		const got = await run('transaction', 'scoped');
		expect({ code: got.code, err: got.code === 0 ? '' : got.err }).toEqual({ code: 0, err: '' });
		expect(JSON.parse(got.out)).toEqual({ rejected: true, rows: 0, answered: true });
		expect(logged(got)).toEqual(ONE_LINE);
		console.log(logged(got)[0]);
	}, 30_000);

	it('inside a transaction, on a connection the pool opened before the wrap: the same', async () => {
		const got = await run('early', 'scoped');
		expect({ code: got.code, err: got.code === 0 ? '' : got.err }).toEqual({ code: 0, err: '' });
		expect(JSON.parse(got.out)).toEqual({ rejected: true, rows: 0, answered: true });
		expect(logged(got)).toEqual(ONE_LINE);
	}, 30_000);

	it('while held by `pool.connect()`: the process lives, the next query answers, one line is logged', async () => {
		const got = await run('held', 'scoped');
		expect({ code: got.code, err: got.code === 0 ? '' : got.err }).toEqual({ code: 0, err: '' });
		expect(JSON.parse(got.out)).toEqual({ rows: 0, answered: true });
		expect(logged(got)).toEqual(ONE_LINE);
	}, 30_000);

	// The control: if Node or `pg` stopped ending the process, the cases above would prove nothing.
	// Neither goes through Drizzle's transaction, which from 1.0.0-rc.5 listens to its own connection.
	it.each(['idle', 'held'] as const)(
		'control, %s: without scopedClient the same cut ends the process',
		async (when) => {
			const got = await run(when, 'plain');
			expect(got.code).toBeGreaterThan(0);
			expect(got.out).toBe('');
			expect(got.err).toContain("Unhandled 'error' event");
		},
		30_000,
	);
});
