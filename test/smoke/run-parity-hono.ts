#!/usr/bin/env bun
/**
 * Hono parity gate (H-1c, `docs/specs/H-1.md`): the same YAML generated as the Nest target and as pattern-stack +
 * Hono answers every request the same way, over HTTP and in its OpenAPI document.
 *
 * Both apps have the same sign-in (ACCESS-2b-2): an API key, looked up in a user-tracked entity; and a public route each,
 * that reads a tenant-scoped and a user-tracked entity.
 *
 * 1. Two fresh tmp projects from `fixtures-hono-parity/` (account, contact, and a price list with versions): the Nest target (`project init`'s
 *    default) and `--wiring pattern-stack --http hono`, each with `openapi.enabled: true` and its own deps.
 * 2. On the Postgres `--postgres <url>` names (the integration job's), a database each, the schema pushed; each app's
 *    own `main.ts` serves on a free port.
 * 3. Somebody signed in who holds nothing asks for every route of each app's `/docs-json` (`fixtures-hono-parity/refusals.ts`,
 *    ACCESS-2c-2): a 403 that names the route's permission, the same bytes on both, and no table changed.
 * 4. The request script (`fixtures-hono-parity/requests.ts`) runs against each; each answer's status, content type and
 *    body (ids and timestamps masked) are compared, and so is `/docs-json`. Both apps have the events subsystem: the
 *    script states what its writes record, each app is held to it, and the event rows are compared as answers are.
 * 5. The differences are held to `fixtures-hono-parity/known-differences.ts`: each entry present, nothing else.
 * 6. The gate fails on its own subject: the Hono app is changed (the create's status, the malformed-id body, an update that
 *    asks for no permission), its database emptied and everything run again, and each change must be reported.
 *
 * Runs in `just test-integration` (it needs Postgres); `just test-parity-hono <url>` runs it alone.
 */

import { execSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { grantEverything } from '../_grant-everything';
import { addTripwire, holdActors, watched } from './_actor-report';
import { composeSubsystemModules } from './_compose-subsystems';
import { describe, diffTranscripts, holdToKnown, type Answer, type Transcript } from './_parity-diff';
import { KNOWN_DIFFERENCES } from './fixtures-hono-parity/known-differences';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { refusals, refusedDifferently, type Refusal } from './fixtures-hono-parity/refusals';
import { requests, type AppDatabase, type Send } from './fixtures-hono-parity/requests';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = `bun ${path.join(REPO_ROOT, 'src', 'cli', 'index.ts')}`;
const FIXTURES_DIR = path.join(import.meta.dirname, 'fixtures-hono-parity');
const POSTGRES_URL = (() => {
	const i = process.argv.indexOf('--postgres');
	return i === -1 ? null : (process.argv[i + 1] ?? null);
})();
const KEEP = process.env.KEEP_SMOKE_DIR === '1';
/** How long one request may take before the step fails. */
const REQUEST_TIMEOUT_MS = 30_000;

type Side = 'nest' | 'hono';

/**
 * What each side's project is: its deps (the smokes' pins), its `project init` flags, and what its author does to put an
 * installed subsystem in the app (Nest: its modules in `app.module.ts`, as the install prints; the composition has
 * them), and its sign-in (ACCESS-2b-2): what the author writes, from `fixtures-hono-parity/usage/`. Without one, a generated
 * route is a 401 on both sides. One row per side.
 */
const SIDES: Record<Side, { deps: string[]; devDeps: string[]; init: string; composeSubsystems: (dir: string) => void; signIn: (dir: string) => void }> = {
	nest: {
		deps: [
			'@nestjs/common@10',
			'@nestjs/core@10',
			'@nestjs/platform-express@10',
			'@nestjs/swagger@7',
			DRIZZLE_ORM,
			'reflect-metadata@0.2',
			'rxjs@7',
			'pg@8',
			'zod@4',
		],
		devDeps: ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'],
		init: '--runtime vendored',
		composeSubsystems: composeSubsystemModules,
		signIn: (dir) => {
			run(`${CLI} subsystem install auth --yes`, dir);
			run(`${CLI} project upgrade-auth`, dir);
			usage(dir, 'nest-sign-in.ts');
			const appModule = path.join(dir, 'src/app.module.ts');
			edit(appModule, "import { GENERATED_MODULES } from './generated/modules';\n", "import { GENERATED_MODULES } from './generated/modules';\nimport { ApiKeySignIn, PublicController } from './nest-sign-in';\nimport { AUTH_USER_CONTEXT } from './shared/constants/tokens';\n");
			edit(appModule, '\n})\nexport class AppModule {}', '\n  controllers: [PublicController],\n  providers: [{ provide: AUTH_USER_CONTEXT, useClass: ApiKeySignIn }],\n})\nexport class AppModule {}');
		},
	},
	hono: {
		deps: [
			DRIZZLE_ORM,
			'pg@8',
			'zod@4',
			'hono@4',
			'@hono/node-server@1',
			`@pattern-stack/wiring@file:${path.join(REPO_ROOT, 'packages', 'wiring')}`,
		],
		devDeps: ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'],
		init: '--runtime vendored --wiring pattern-stack --http hono',
		composeSubsystems: () => {},
		signIn: (dir) => {
			usage(dir, 'hono-sign-in.ts');
			const main = path.join(dir, 'src/main.ts');
			edit(main, "import { createApp } from './generated/http';\n", "import { served } from './hono-sign-in';\n");
			edit(main, 'createApp(app, { listenOn, stopping: stopping.signal }).fetch', 'served(app, { listenOn, stopping: stopping.signal }).fetch');
		},
	},
};

const t0 = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const fail = (msg: string): never => {
	throw new Error(msg);
};

function run(cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}): void {
	log(`$ ${cmd}`);
	execSync(cmd, { cwd, stdio: 'inherit', env: { ...process.env, FORCE_COLOR: '0', ...env } });
}

async function query(url: string, sql: string): Promise<Record<string, unknown>[]> {
	const client = new pg.Client({ connectionString: url });
	await client.connect();
	try {
		return (await client.query(sql)).rows;
	} finally {
		await client.end();
	}
}

const admin = (sql: string) => query(POSTGRES_URL!, sql);

const databaseUrl = (name: string): string => {
	const url = new URL(POSTGRES_URL!);
	url.pathname = `/${name}`;
	return url.toString();
};

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address() as net.AddressInfo;
			srv.close(() => resolve(port));
		});
	});
}

/** A side's project, generated from the fixtures. */
function generate(side: Side, dir: string): void {
	const row = SIDES[side];
	run('bun init -y', dir);
	run(`bun add ${row.deps.join(' ')}`, dir);
	run(`bun add -D ${row.devDeps.join(' ')}`, dir);
	fs.rmSync(path.join(dir, 'index.ts'), { force: true });
	run(`${CLI} project init --yes --with-tsconfig ${row.init}`, dir);
	// The document is served only when `openapi.enabled`, on either side.
	fs.appendFileSync(path.join(dir, 'codegen.config.yaml'), 'openapi:\n  enabled: true\n');
	run(`${CLI} subsystem install events --yes`, dir);
	row.composeSubsystems(dir);
	const entitiesDir = path.join(dir, 'entities');
	fs.mkdirSync(entitiesDir, { recursive: true });
	for (const f of fs.readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.yaml'))) {
		fs.copyFileSync(path.join(FIXTURES_DIR, f), path.join(entitiesDir, f));
	}
	row.signIn(dir);
	grantEverything(dir, CLI);
	// After what is granted is decided: a role for the person who holds nothing.
	edit(path.join(dir, 'codegen.config.yaml'), '\n  roles:\n', '\n  roles:\n    visitor:\n      about: Is signed in, and may do nothing.\n      grants: []\n');
	run(`${CLI} entity new --all`, dir);
	addTripwire(dir);
}

/** What the project's author writes for its sign-in: the look-up both targets share, and the target's own half. */
function usage(dir: string, file: string): void {
	for (const f of ['api-keys.ts', file]) fs.copyFileSync(path.join(FIXTURES_DIR, 'usage', f), path.join(dir, 'src', f));
}

/** `bun src/main.ts` on a free port, once it says it listens. */
async function serve(side: Side, dir: string, dbUrl: string): Promise<{ base: string; child: ChildProcess; report: string }> {
	const port = await freePort();
	// Every statement on an entity runs as somebody whose grants were resolved, the sign-in's own look-up included (ACCESS-2b-2).
	const { flag, env, report } = watched(dir, side, 'resolved');
	const child = spawn('bun', [...flag, 'src/main.ts'], {
		cwd: dir,
		env: { ...env, PORT: String(port), DATABASE_URL: dbUrl, INTEGRATION_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') },
	});
	let out = '';
	let spawnError: Error | null = null;
	child.on('error', (err) => (spawnError = err));
	child.stdout!.on('data', (d) => (out += String(d)));
	child.stderr!.on('data', (d) => (out += String(d)));
	const deadline = Date.now() + 60_000;
	// Nest's says `localhost`, Hono's the address it listens on.
	while (!['localhost', '127.0.0.1'].some((host) => out.includes(`listening on http://${host}:${port}`))) {
		if (spawnError) fail(`the ${side} app could not start: ${(spawnError as Error).message}`);
		if (child.exitCode !== null || child.signalCode !== null) {
			fail(`the ${side} app exited (${child.exitCode ?? child.signalCode}) before serving:\n${out}`);
		}
		if (Date.now() > deadline) {
			await stop(child);
			fail(`the ${side} app did not listen on ${port} within 60s:\n${out}`);
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	log(`${side}: serving on ${port}`);
	return { base: `http://localhost:${port}`, child, report };
}

/** SIGTERM, and SIGKILL if the app is still up after 10 s, so a stuck shutdown can't hang the job. */
async function stop(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once('exit', resolve));
	child.kill('SIGTERM');
	const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
	await exited;
	clearTimeout(timer);
}

/** Every route of one app, asked for by somebody who holds nothing (`refusals.ts`). */
const refusalsOf = (base: string, dbUrl: string) =>
	refusals({
		query: (statement) => query(dbUrl, statement),
		fetch: async (method, urlPath, as, json) => {
			const res = await fetch(`${base}${urlPath}`, {
				method,
				headers: { ...(as === null ? {} : { 'x-api-key': as }), ...(json ? { 'content-type': 'application/json' } : {}) },
				body: json && JSON.stringify(json),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			return { status: res.status, contentType: res.headers.get('content-type'), text: await res.text() };
		},
	});

/** The script against one app: each step's answer as a client reads it, and the event rows its writes left. */
async function transcriptOf(side: Side, base: string, dbUrl: string): Promise<Transcript> {
	const out: Array<{ step: string; answer: Answer }> = [];
	const send: Send = async (step, method, urlPath, body, as = 'ann') => {
		if (out.some((s) => s.step === step)) fail(`requests: two steps are named '${step}'`);
		const init: RequestInit = { method };
		if (body && 'json' in body) init.body = JSON.stringify(body.json);
		if (body && 'raw' in body) init.body = body.raw;
		// `type: null` sends no header of its own, so `fetch` picks one from the body (text is text/plain).
		const type = body && 'raw' in body && body.type !== undefined ? body.type : 'application/json';
		init.headers = {
			...(as === null ? {} : { 'x-api-key': as }),
			...(body && type !== null ? { 'content-type': type } : {}),
		};
		// A route that never answers fails the step instead of hanging the job.
		init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const res = await fetch(`${base}${urlPath}`, init).catch((err: unknown) =>
			fail(`'${step}' (${method} ${urlPath}) got no answer: ${(err as Error).message}`),
		);
		const text = await res.text();
		let parsed: unknown = text === '' ? null : text;
		try {
			if (text !== '') parsed = JSON.parse(text);
		} catch {
			// not JSON: compared as text
		}
		const answer: Answer = { status: res.status, contentType: res.headers.get('content-type'), body: parsed };
		out.push({ step, answer });
		return answer;
	};
	const seen = new Set<unknown>();
	const database: AppDatabase = {
		recorded: async (step, types) => {
			const all = await query(dbUrl, 'SELECT id, type, aggregate_id, aggregate_type, payload, metadata FROM domain_events ORDER BY type, payload->>\'fieldName\', occurred_at');
			const rows = all.filter((r) => !seen.has(r.id));
			for (const r of rows) seen.add(r.id);
			const got = rows.map((r) => String(r.type));
			if (got.join() !== [...types].sort().join()) fail(`${side}: '${step}' expected [${types.join(', ')}], and the app recorded [${got.join(', ')}]`);
			out.push({ step, answer: { status: rows.length, contentType: null, body: rows } });
			return rows;
		},
		sql: async (statement) => void (await query(dbUrl, statement)),
	};
	await requests(send, database);
	return out;
}

/** Each side's database, emptied and given the schema. */
async function freshDatabase(dir: string, name: string): Promise<string> {
	await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
	await admin(`CREATE DATABASE ${name}`);
	const url = databaseUrl(name);
	run(`${CLI} project database --push`, dir, { DATABASE_URL: url });
	return url;
}

/** Both apps on fresh databases: the script's answers from each, and what is wrong with the refusals. */
async function transcripts(dirs: Record<Side, string>, dbNames: Record<Side, string>): Promise<{ answers: Record<Side, Transcript>; unrefused: string[] }> {
	const out = {} as Record<Side, Transcript>;
	const unrefused: string[] = [];
	const refused = {} as Record<Side, Refusal[]>;
	for (const side of ['nest', 'hono'] as const) {
		const url = await freshDatabase(dirs[side], dbNames[side]);
		const app = await serve(side, dirs[side], url);
		try {
			const { answers, problems } = await refusalsOf(app.base, url);
			refused[side] = answers;
			unrefused.push(...problems.map((p) => `${side}: ${p}`));
			out[side] = await transcriptOf(side, app.base, url);
		} finally {
			await stop(app.child);
		}
		holdActors(side, app.report);
		log(`${side}: ${refused[side].length} requests of somebody who holds nothing, then ${out[side].length} answers; each statement on an entity run as somebody`);
	}
	unrefused.push(...refusedDifferently(refused.nest, refused.hono));
	return { answers: out, unrefused };
}

/** A source edit the self-test makes, asserted to apply exactly once. */
function edit(file: string, from: string, to: string): void {
	const text = fs.readFileSync(file, 'utf8');
	if (text.split(from).length !== 2) fail(`self-test: expected '${from}' once in ${file}`);
	fs.writeFileSync(file, text.replace(from, to));
}

async function main(): Promise<number> {
	if (!POSTGRES_URL) {
		console.error('usage: run-parity-hono.ts --postgres <url> (the gate needs a Postgres; `just test-integration` passes one)');
		return 2;
	}
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-parity-hono-'));
	const dirs: Record<Side, string> = { nest: path.join(root, 'nest'), hono: path.join(root, 'hono') };
	const dbNames: Record<Side, string> = { nest: `parity_nest_${process.pid}`, hono: `parity_hono_${process.pid}` };
	log(`tmp dir: ${root}`);
	try {
		run('bun run build', path.join(REPO_ROOT, 'packages', 'wiring'));
		for (const side of ['nest', 'hono'] as const) {
			fs.mkdirSync(dirs[side]);
			generate(side, dirs[side]);
		}

		// 3–5. The refusals, then the comparison, held to the known list.
		const { answers: runs, unrefused } = await transcripts(dirs, dbNames);
		if (unrefused.length > 0) fail(`somebody who holds nothing was not refused as they should be:\n  ${unrefused.join('\n  ')}`);
		log('refusals: every route of the document is a 403 that names its permission, the same bytes on both, and nothing was saved');
		const result = holdToKnown(diffTranscripts(runs.nest, runs.hono), KNOWN_DIFFERENCES);
		if (result.unexpected.length > 0 || result.absent.length > 0) {
			fail(`the Hono app answers differently from the Nest target:\n${describe(result)}`);
		}
		log(`parity: ${runs.nest.length} answers compared; they differ in the ${KNOWN_DIFFERENCES.length} known differences and nowhere else`);

		// 6. The gate fails on its own subject: a changed status, a changed body and a check left out of the Hono app are each reported.
		const routes = path.join(dirs.hono, 'src', 'modules', 'crm', 'accounts', 'account.routes.ts');
		const createRoute = fs.readFileSync(routes, 'utf8').split("app.post('/accounts'")[1]?.split('\n  });')[0] ?? fail(`self-test: no create route in ${routes}`);
		edit(routes, createRoute, createRoute.replace(/, 201\);$/m, ', 200);'));
		edit(path.join(dirs.hono, 'src', 'shared', 'http', 'hono.ts'), "'Validation failed (uuid is expected)'", "'Validation failed (uuid expected)'");
		edit(path.join(dirs.hono, 'src', 'modules', 'crm', 'accounts', 'account.service.ts'), "    this.access.require('account.update');\n", '');
		const changed = await transcripts(dirs, dbNames);
		const reported = holdToKnown(diffTranscripts(changed.answers.nest, changed.answers.hono), KNOWN_DIFFERENCES).unexpected;
		// Each change reported where it was made, with both sides' values: Nest's as before, Hono's the edited one.
		for (const expected of [
			{ at: 'create an account › status', nest: 201, hono: 200 },
			{ at: 'find: a malformed id is 400 › body.message', nest: 'Validation failed (uuid is expected)', hono: 'Validation failed (uuid expected)' },
		]) {
			const d = reported.find((r) => r.at === expected.at);
			if (!d || d.nest !== expected.nest || d.hono !== expected.hono) {
				fail(`self-test: expected ${JSON.stringify(expected)}; reported:\n${describe({ unexpected: reported, absent: [] })}`);
			}
		}
		// The update that no longer asks is named as answered and as saved, for each of the two, and no other route is.
		const unasked = 'PATCH /accounts/{id}';
		for (const named of [`hono: ${unasked}, for no role at all: should be a 403 not_granted that names account.update, and was 200`, `hono: ${unasked}, for a role that grants nothing: was answered 200, and changed accounts`]) {
			if (!changed.unrefused.some((p) => p.startsWith(named))) fail(`self-test: expected '${named}'; reported:\n  ${changed.unrefused.join('\n  ')}`);
		}
		if (!changed.unrefused.every((p) => p.includes(unasked))) fail(`self-test: only ${unasked} was changed; reported:\n  ${changed.unrefused.join('\n  ')}`);
		log('self-test: an update that asks for no permission is named, and what it changed');
		log(`self-test: a changed Hono status and body are reported, with their values (${reported.length} differences)`);

		console.log('\nPASS — Hono parity');
		return 0;
	} catch (err) {
		console.error(`\nFAIL — ${(err as Error).message}`);
		return 1;
	} finally {
		for (const name of Object.values(dbNames)) await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
		if (KEEP) log(`kept ${root}`);
		else fs.rmSync(root, { recursive: true, force: true });
	}
}

process.exit(await main());
