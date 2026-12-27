/**
 * An app must not guess its database: with DATABASE_URL unset, every generated file that connects refuses, in the words
 * of the one settings loader, and nothing tries to connect. Run for real: the files `project init` writes, in a project
 * of their own, in a child process with the variable unset.
 *
 * The pattern-stack app's own refusal is `test/smoke/run-smoke-pattern-stack.ts` (its `main.ts` needs the built wiring
 * package); here its generated setting is held to having no default.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { devStackEnv } from '../../cli/commands/dev.js';
import { loadContext } from '../../cli/shared/context.js';
import { buildInitPlan, writePlan } from '../../cli/shared/init-scaffold.js';
import type { TargetWiring } from '../../targets/apps.js';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const REFUSAL =
	'1 setting could not be loaded:\n' +
	'  - DATABASE_URL (database.url): not set\n' +
	"Set them in the environment, or the project's .env or .env.config (`codegen project settings` lists every one).";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function project(wiring: TargetWiring): Promise<string> {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'database-url-'));
	dirs.push(cwd);
	const ctx = await loadContext({ cwd, skipDetection: true });
	// Vendored, so the project's own copy of the loader is what runs.
	writePlan(await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored', wiring }));
	fs.writeFileSync(path.join(cwd, 'package.json'), '{ "name": "database-url", "type": "module" }\n');
	fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(cwd, 'node_modules'));
	return cwd;
}

/** Run in the project; every connection a socket tries is counted instead of made. */
function run(cwd: string, code: string, env: Record<string, string> = {}): string {
	const { DATABASE_URL: _ambient, ...rest } = process.env;
	const file = path.join(cwd, 'probe.ts');
	fs.writeFileSync(
		file,
		`import net from 'node:net';
let connections = 0;
net.Socket.prototype.connect = function () { connections++; return this; } as never;
let result: string;
try {
${code}
} catch (err) { result = (err as Error).message; }
console.log(JSON.stringify({ result, connections }));
process.exit(0);
`,
	);
	const child = spawnSync('bun', [file], { cwd, encoding: 'utf8', env: { ...rest, ...env } });
	if (child.status !== 0) throw new Error(child.stderr);
	return child.stdout.trim().split('\n').at(-1)!;
}

const NEST_CLIENT = `
	await import('reflect-metadata');
	const { DatabaseModule } = await import('./src/shared/database/database.module');
	const [provider] = Reflect.getMetadata('providers', DatabaseModule);
	const db = provider.useFactory();
	void db.execute('select 1').catch(() => undefined);
	await new Promise((done) => setTimeout(done, 50));
	result = db.$client.options.connectionString;`;

describe('with no DATABASE_URL', () => {
	test('the Nest database module refuses, naming the setting, and connects to nothing', async () => {
		const cwd = await project('nest');
		expect(JSON.parse(run(cwd, NEST_CLIENT))).toEqual({ result: REFUSAL, connections: 0 });
		// The same probe with a URL, by the environment and by .env: it is used, and the client does try to connect.
		const url = 'postgresql://someone@localhost:1/named';
		expect(JSON.parse(run(cwd, NEST_CLIENT, { DATABASE_URL: url }))).toEqual({ result: url, connections: 1 });
		fs.writeFileSync(path.join(cwd, '.env'), `DATABASE_URL=${url}\n`);
		expect(JSON.parse(run(cwd, NEST_CLIENT)).result).toBe(url);
	}, 60_000);

	for (const wiring of ['nest', 'pattern-stack'] as const) {
		test(`drizzle-kit push refuses with the same words (${wiring}); the config itself still loads`, async () => {
			const cwd = await project(wiring);
			const config = `
	const { default: config } = await import('./drizzle.config');
	result = config.dialect;`;
			expect(JSON.parse(run(cwd, config))).toEqual({ result: 'postgresql', connections: 0 });

			const { DATABASE_URL: _ambient, ...env } = process.env;
			const push = spawnSync('node_modules/.bin/drizzle-kit', ['push'], { cwd, encoding: 'utf8', env });
			expect(push.status).not.toBe(0);
			expect(push.stdout + push.stderr).toContain(REFUSAL);
			expect(push.stdout + push.stderr).not.toContain('Pulling schema from database');
		}, 60_000);
	}

	test('the pattern-stack app\'s setting is required: it has no default', async () => {
		const cwd = await project('pattern-stack');
		const settings = fs.readFileSync(path.join(cwd, 'src/generated/settings.ts'), 'utf8');
		expect(settings).toContain("url: { env: 'DATABASE_URL', secret: true, format: 'string' },");
	});
});

test('codegen dev names its own stack\'s database, for the schema push and the app alike', () => {
	expect(devStackEnv(5433, 6380)).toEqual({
		DATABASE_URL: 'postgres://postgres:postgres@localhost:5433/codegen_dev',
		REDIS_URL: 'redis://localhost:6380',
	});
});
