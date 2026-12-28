#!/usr/bin/env bun
/**
 * Hono parity gate (H-1c, `docs/specs/H-1.md`): the same YAML generated as the Nest target and as pattern-stack +
 * Hono answers every request the same way, over HTTP and in its OpenAPI document.
 *
 * Both apps have the same sign-in (ACCESS-2b-2): an API key, looked up in a user-tracked entity; a public route each,
 * that reads a tenant-scoped and a user-tracked entity; and they connect the same made-up provider (AUTH-2): one
 * `definitions/providers/` YAML, one entity on its surface, the `auth-integrations` starter and one strategy.
 * The tenant's own table is the app's `household` (TEN-2): a request that says a user (`x-user`) is signed in by the guide's
 * code (`usage/households/`), which makes them a member of the household it names (`x-household`). The household, its rooms and
 * its gifts have live feeds, asked of a made-up Electric.
 *
 * 1. Two fresh tmp projects from `fixtures-hono-parity/` (account, contact, and a price list with versions): the Nest target (`project init`'s
 *    default) and `--wiring pattern-stack --http hono`, each with `openapi.enabled: true` and its own deps. The Hono app has
 *    tRPC and MCP too.
 * 2. On the Postgres `--postgres <url>` names (the integration job's), a database each, the schema pushed; each app's
 *    own `main.ts` serves on a free port.
 * 3. Somebody signed in who holds nothing asks for every route of each app's `/docs-json` (`fixtures-hono-parity/refusals.ts`,
 *    ACCESS-2c-2): a 403 that names the route's permission, the same bytes on both, and no table changed.
 * 4. The two request scripts (`fixtures-hono-parity/households.ts`, then `requests.ts`) run against each; each answer's status,
 *    content type, body, `location` and `set-cookie` lines (no redirect is followed; ids, timestamps and random parts masked) are
 *    compared, and so are `/docs-json` and the rows a finished connect saved. Its connect steps state their own answers,
 *    and each app is held to them. Both apps have the events subsystem: the
 *    script states what its writes record, each app is held to it, and the event rows are compared as answers are.
 *    In `households.ts`, Ann and Bob each try the other's household, and each answer is stated; on Hono by tRPC and MCP too.
 * 5. The differences are held to `fixtures-hono-parity/known-differences.ts`: each entry present, nothing else.
 * 6. The gate fails on its own subject: the Hono app is changed (the create's status, the malformed-id body, an update that
 *    asks for no permission, a callback that takes no cookie, a connect with no requester step), its database emptied and
 *    everything run again, and each change must be reported.
 *
 * Runs in `just test-integration` (it needs Postgres); `just test-parity-hono <url>` runs it alone.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { parse, parseDocument } from 'yaml';
import { grantEverything } from '../_grant-everything';
import { addTripwire, holdActors, watched } from './_actor-report';
import { composeSubsystemModules } from './_compose-subsystems';
import { describe, diffTranscripts, holdToKnown, type Answer, type Transcript } from './_parity-diff';
import { KNOWN_DIFFERENCES } from './fixtures-hono-parity/known-differences';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { namesOnRows } from './fixtures-hono-parity/people';
import { households, otherWaysIn } from './fixtures-hono-parity/households';
import { refusals, refusedDifferently, type Refusal } from './fixtures-hono-parity/refusals';
import { connectRunsBehindItsStep, requests, type AppDatabase, type Resident, type Send, type Who } from './fixtures-hono-parity/requests';
import { runCommand } from './_run-command';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = `bun ${path.join(REPO_ROOT, 'src', 'cli', 'index.ts')}`;
const FIXTURES_DIR = path.join(import.meta.dirname, 'fixtures-hono-parity');
const POSTGRES_URL = (() => {
	const i = process.argv.indexOf('--postgres');
	return i === -1 ? null : (process.argv[i + 1] ?? null);
})();
const KEEP = process.env.KEEP_SMOKE_DIR === '1';
/** The entities with a live feed, which the fixtures leave to the runner: `sync:` goes under each one's `context:`. */
const SYNCED = ['household', 'room', 'gift'];
/** What the app's author adds to the config for households of their own, as the guide has it. */
const HOUSEHOLDS = parse(fs.readFileSync(path.join(FIXTURES_DIR, 'usage', 'households', 'access.yaml'), 'utf8')) as {
	tenancy: { column: string };
	access: { roles: Record<string, unknown> };
};
/** The surface the provider serves has its canonical types in a package of its own. */
const MAIL_SURFACE = `@pattern-stack/codegen-mail@file:${path.join(REPO_ROOT, 'packages', 'codegen-mail')}`;
/** Where a provider sends the browser back (AUTH-2): the same text for both apps, and nothing calls it. */
const REDIRECT_URI_BASE = 'https://app.example.test';
/** How long one request may take before the step fails. */
const REQUEST_TIMEOUT_MS = 30_000;

type Side = 'nest' | 'hono';

/**
 * What each side's project is: its deps (the smokes' pins), its `project init` flags, and what its author does to put an
 * installed subsystem in the app (Nest: its modules in `app.module.ts`, as the install prints; the composition has
 * them), its sign-in (ACCESS-2b-2) and its households (TEN-2): what the author writes, from `fixtures-hono-parity/usage/`.
 * Without a sign-in, a generated route is a 401 on both sides. `waysIn`: the ways in beside HTTP that this side has (tRPC
 * and MCP are the Hono target's). One row per side.
 */
const SIDES: Record<
	Side,
	{
		deps: string[];
		devDeps: string[];
		init: string;
		composeSubsystems: (dir: string) => void;
		signIn: (dir: string) => void;
		/** The time zone the app runs in. */
		zone: string;
		/** The ways in beside HTTP that this side has. */
		waysIn: (dir: string) => void;
		/** What it takes to connect the provider (AUTH-2): the subsystems, and what the author writes. */
		connect: (dir: string) => void;
		/** What this side alone is asked, outside the comparison: each step not answered as it states. */
		alone: (base: string) => Promise<string[]>;
	}
> = {
	nest: {
		// The two apps run in two zones, so an answer that reads the process's own differs (DATE-1).
		zone: 'America/New_York',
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
			MAIL_SURFACE,
		],
		devDeps: ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'],
		init: '--runtime vendored',
		composeSubsystems: composeSubsystemModules,
		signIn: (dir) => {
			run(`${CLI} subsystem install auth --yes`, dir);
			run(`${CLI} project upgrade-auth`, dir);
			usage(dir, ...signInFiles('nest'));
			const appModule = path.join(dir, 'src/app.module.ts');
			edit(appModule, "import { GENERATED_MODULES } from './generated/modules';\n", "import { GENERATED_MODULES } from './generated/modules';\nimport { MyHouseholdsModule } from './households/nest';\nimport { HouseholdsModule } from './modules/home/households/households.module';\nimport { ApiKeySignIn, PublicController, TriesController } from './nest-sign-in';\nimport { AUTH_USER_CONTEXT } from './shared/constants/tokens';\n");
			edit(appModule, '...GENERATED_MODULES]', '...GENERATED_MODULES, HouseholdsModule, MyHouseholdsModule]');
			edit(appModule, '\n})\nexport class AppModule {}', '\n  controllers: [PublicController, TriesController],\n  providers: [{ provide: AUTH_USER_CONTEXT, useClass: ApiKeySignIn }],\n})\nexport class AppModule {}');
			// The guide's routes are the app's own, and the Hono ones are in no document: these are hidden to match.
			const signIn = path.join(dir, 'src/nest-sign-in.ts');
			edit(signIn, "import { MyHouseholds } from './households/my-households';\nimport { SignIn } from './households/nest';\n", "import { MyHouseholds } from './households/my-households';\nimport { MyHouseholdsController, SignIn } from './households/nest';\n");
			fs.appendFileSync(signIn, '\nApiExcludeController()(MyHouseholdsController);\n');
		},
		waysIn: () => {},
		// The starter's module, the controller on and a strategy registry of the author's.
		connect: (dir) => {
			run(`${CLI} subsystem install auth-integrations --yes`, dir);
			usage(dir, 'nest-connect.ts');
			const appModule = path.join(dir, 'src/app.module.ts');
			edit(appModule, "import { ApiKeySignIn, PublicController, TriesController } from './nest-sign-in';\n", "import { ApiKeySignIn, PublicController, TriesController } from './nest-sign-in';\nimport { ProviderStrategiesModule } from './nest-connect';\nimport { ConnectionsAuthModule } from './modules/connections/connections-auth.module';\n");
			edit(appModule, "AuthModule.forRoot({ encryptionKey: 'env', oauthStateStore: 'memory' })", "AuthModule.forRoot({ encryptionKey: 'env', oauthStateStore: 'drizzle', enableController: true, redirectUriBase: process.env.AUTH_REDIRECT_URI_BASE }), ProviderStrategiesModule, ConnectionsAuthModule");
		},
		alone: async () => [],
	},
	hono: {
		zone: 'Europe/Berlin',
		deps: [
			DRIZZLE_ORM,
			'pg@8',
			'zod@4',
			'hono@^4.13.0',
			'@hono/node-server@1',
			'@trpc/server@11',
			'@modelcontextprotocol/server@2',
			`@pattern-stack/wiring@file:${path.join(REPO_ROOT, 'packages', 'wiring')}`,
			MAIL_SURFACE,
		],
		devDeps: ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'],
		init: '--runtime vendored --wiring pattern-stack --http hono',
		composeSubsystems: () => {},
		signIn: (dir) => {
			usage(dir, ...signInFiles('hono'));
			const main = path.join(dir, 'src/main.ts');
			edit(main, "import { createApp } from './generated/http';\n", "import { served } from './hono-sign-in';\n");
			edit(main, 'createApp(app, { listenOn, stopping: stopping.signal }).fetch', 'served(app, { listenOn, stopping: stopping.signal }).fetch');
		},
		waysIn: (dir) => {
			edit(path.join(dir, 'codegen.config.yaml'), '\ngenerate:\n', '\ngenerate:\n  trpc: true\n  mcp: true\n');
			run(`${CLI} project update --force --skip-skills --skip-subsystems`, dir);
		},
		// No route, registry or module by hand: the generated `http.ts` mounts the two, or the gate fails.
		connect: (dir) => {
			run(`${CLI} subsystem install auth --yes`, dir);
			run(`${CLI} subsystem install auth-integrations --yes`, dir);
		},
		alone: (base) => connectRunsBehindItsStep(base, AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
	},
};

const t0 = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const fail = (msg: string): never => {
	throw new Error(msg);
};

function run(cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}): void {
	log(`$ ${cmd}`);
	runCommand(cmd, { cwd, stdio: 'inherit', env: { ...process.env, FORCE_COLOR: '0', ...env } });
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
	// The generated adapters of the provider's surface import it, and without it the Hono app doesn't start.
	run(`${CLI} subsystem install integration --yes`, dir);
	row.composeSubsystems(dir);
	const entitiesDir = path.join(dir, 'entities');
	fs.mkdirSync(entitiesDir, { recursive: true });
	for (const f of fs.readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.yaml'))) {
		fs.copyFileSync(path.join(FIXTURES_DIR, f), path.join(entitiesDir, f));
	}
	for (const name of SYNCED) edit(path.join(entitiesDir, `${name}.yaml`), '  context: home\n', '  context: home\n  sync: electric\n');
	row.signIn(dir);
	const configPath = path.join(dir, 'codegen.config.yaml');
	configure(configPath, [[['tenancy'], HOUSEHOLDS.tenancy]]);
	const providers = path.join(dir, 'definitions', 'providers');
	fs.mkdirSync(providers, { recursive: true });
	fs.cpSync(path.join(FIXTURES_DIR, 'providers'), providers, { recursive: true });
	// Where the provider YAML's `@shared/acme-mail` points, in both.
	fs.copyFileSync(path.join(FIXTURES_DIR, 'usage', 'acme-mail.ts'), path.join(dir, 'src', 'shared', 'acme-mail.ts'));
	row.connect(dir);
	grantEverything(dir, CLI);
	// After what is granted is decided: a role for the person who holds nothing, and the guide's two. A role that held
	// `household.create` first would leave the owner without it.
	edit(configPath, '\n  roles:\n', '\n  roles:\n    visitor:\n      about: Is signed in, and may do nothing.\n      grants: []\n');
	configure(configPath, Object.entries(HOUSEHOLDS.access.roles).map(([name, role]) => [['access', 'roles', name], role]));
	row.waysIn(dir);
	run(`${CLI} entity new --all`, dir);
	addTripwire(dir);
}

/** Values set in the project's `codegen.config.yaml`, at their paths. */
function configure(file: string, values: ReadonlyArray<readonly [string[], unknown]>): void {
	const document = parseDocument(fs.readFileSync(file, 'utf8'));
	for (const [at, value] of values) document.setIn(at, document.createNode(value));
	fs.writeFileSync(file, document.toString({ lineWidth: 0 }));
}

/** What the project's author writes, by its path under `usage/` and under `src/`. */
function usage(dir: string, ...files: string[]): void {
	for (const f of files) {
		const to = path.join(dir, 'src', f);
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.copyFileSync(path.join(FIXTURES_DIR, 'usage', f), to);
	}
}

/**
 * For its sign-in, the key look-up both targets share and the target's own half; for its households, the guide's two files, the
 * session they read, and the two routes of `/tries`.
 */
const signInFiles = (side: Side): string[] =>
	['api-keys.ts', `${side}-sign-in.ts`, 'session.ts', 'household-tries.ts', 'households/my-households.ts', `households/${side}.ts`];

/**
 * A made-up Electric: it answers with what it was asked, so a script sees whose rows a feed asks for. The feed's own mark in
 * the `where` is a digest over this run's ids and the time, so it is named and not compared.
 */
const madeUpElectric = () =>
	Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(request) {
			const asked = new URL(request.url).searchParams;
			const params = [...asked].filter(([name]) => /^params\[\d+\]$/.test(name)).map(([, value]) => value);
			const where = asked.get('where')?.replace(/'([\w-]{22})' = '\1'/, "'<mark>' = '<mark>'") ?? null;
			return Response.json({ table: asked.get('table'), where, params }, { headers: { 'electric-handle': 'made-up', 'electric-offset': '0_0' } });
		},
	});

/** `bun src/main.ts` on a free port, once it says it listens. */
async function serve(side: Side, dir: string, dbUrl: string, electricUrl: string): Promise<{ base: string; child: ChildProcess; report: string }> {
	const port = await freePort();
	// Every statement on an entity runs as somebody whose grants were resolved, the sign-in's own look-up included (ACCESS-2b-2).
	const { flag, env, report } = watched(dir, side, 'resolved');
	const child = spawn('bun', [...flag, 'src/main.ts'], {
		cwd: dir,
		env: { ...env, TZ: SIDES[side].zone, PORT: String(port), DATABASE_URL: dbUrl, INTEGRATION_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), AUTH_REDIRECT_URI_BASE: REDIRECT_URI_BASE, ELECTRIC_URL: electricUrl, ELECTRIC_INSECURE: 'true' },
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

/** The headers that say who sends a request: an API key, or a user and the household they name. */
const signedInAs = (as: Who | Resident): Record<string, string> => {
	if (as === null) return {};
	if (typeof as === 'string') return { 'x-api-key': as };
	return { 'x-user': as.user, ...(as.household === undefined ? {} : { 'x-household': as.household }) };
};

/** A step's rows in the transcript, compared like an answer. */
const rowsAnswer = (rows: Record<string, unknown>[]): Answer => ({
	status: rows.length,
	contentType: null,
	cacheControl: null,
	// As JSON writes them: a date the driver made is its own text.
	body: JSON.parse(JSON.stringify(rows)),
	location: null,
	setCookie: [],
});

/**
 * The scripts against one app: each step's answer as a client reads it, the rows its writes left, and where a connect
 * step was not answered as it states.
 */
async function transcriptOf(side: Side, base: string, dbUrl: string): Promise<{ answers: Transcript; problems: string[] }> {
	const out: Array<{ step: string; answer: Answer }> = [];
	const problems: string[] = [];
	const add = (step: string, answer: Answer) => {
		if (out.some((s) => s.step === step)) fail(`requests: two steps are named '${step}'`);
		out.push({ step, answer });
	};
	const send: Send = async (step, method, urlPath, body, as = 'ann', cookie) => {
		// A redirect is the answer, not a place to go.
		const init: RequestInit = { method, redirect: 'manual' };
		if (body && 'json' in body) init.body = JSON.stringify(body.json);
		if (body && 'raw' in body) init.body = body.raw;
		// `type: null` sends no header of its own, so `fetch` picks one from the body (text is text/plain).
		const type = body && 'raw' in body && body.type !== undefined ? body.type : 'application/json';
		init.headers = {
			...signedInAs(as),
			...(body && type !== null ? { 'content-type': type } : {}),
			...(cookie === undefined ? {} : { cookie }),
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
		const answer: Answer = {
			status: res.status,
			contentType: res.headers.get('content-type'),
			cacheControl: res.headers.get('cache-control'),
			body: parsed,
			location: res.headers.get('location'),
			setCookie: res.headers.getSetCookie(),
		};
		add(step, answer);
		// By value, on each side: the comparison alone would stay green if both lost it.
		if (answer.cacheControl !== 'no-store') problems.push(`${side}: '${step}' (${res.status}) may be kept: cache-control is ${answer.cacheControl}`);
		return answer;
	};
	const seen = new Set<unknown>();
	const database: AppDatabase = {
		recorded: async (step, types) => {
			// In the order the queue hands them over, so the two sides are held to one order of publishing (EVENT-ORDER-1).
			const all = await query(dbUrl, 'SELECT id, type, aggregate_id, aggregate_type, tenant_id, payload, metadata FROM domain_events ORDER BY occurred_at, seq');
			const rows = all.filter((r) => !seen.has(r.id));
			for (const r of rows) seen.add(r.id);
			const got = rows.map((r) => String(r.type));
			if ([...got].sort().join() !== [...types].sort().join()) fail(`${side}: '${step}' expected [${types.join(', ')}], and the app recorded [${got.join(', ')}]`);
			add(step, { status: rows.length, contentType: null, cacheControl: null, body: rows, location: null, setCookie: [] });
			return rows;
		},
		saved: async (step) => {
			const rows = await query(dbUrl, 'SELECT * FROM connections ORDER BY created_at, provider');
			// A new initialisation vector for every write, so a ciphertext is compared by its presence.
			add(step, rowsAnswer(rows.map((r) => ({ ...r, access_token_encrypted: r.access_token_encrypted && '<ciphertext>', refresh_token_encrypted: r.refresh_token_encrypted && '<ciphertext>' }))));
			return rows;
		},
		sql: (statement) => query(dbUrl, statement),
		wrong: (problem) => problems.push(`${side}: ${problem}`),
	};
	const sides = await households(send, database, base);
	if (side === 'hono') {
		const ask = async (urlPath: string, as: Resident, json?: unknown) => {
			const res = await fetch(`${base}${urlPath}`, {
				method: json === undefined ? 'GET' : 'POST',
				headers: { ...signedInAs(as), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
				body: json === undefined ? undefined : JSON.stringify(json),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			return { status: res.status, text: await res.text() };
		};
		log(`${side}: ${await otherWaysIn(ask, database, sides)} tries at another's household by tRPC and MCP`);
	}
	await namesOnRows(send, database, sides[0].me, sides[1].me);
	await requests(send, database);
	return { answers: out, problems };
}

/** Each side's database, emptied and given the schema. */
async function freshDatabase(dir: string, name: string): Promise<string> {
	await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
	await admin(`CREATE DATABASE ${name}`);
	const url = databaseUrl(name);
	run(`${CLI} project database --push`, dir, { DATABASE_URL: url });
	return url;
}

/** Both apps on fresh databases: the script's answers from each, and what is wrong with the refusals and the connects. */
async function transcripts(dirs: Record<Side, string>, dbNames: Record<Side, string>): Promise<{ answers: Record<Side, Transcript>; unrefused: string[]; misconnected: string[] }> {
	const out = {} as Record<Side, Transcript>;
	const unrefused: string[] = [];
	const misconnected: string[] = [];
	const refused = {} as Record<Side, Refusal[]>;
	const electric = madeUpElectric();
	for (const side of ['nest', 'hono'] as const) {
		const url = await freshDatabase(dirs[side], dbNames[side]);
		const app = await serve(side, dirs[side], url, `http://127.0.0.1:${electric.port}`);
		try {
			const { answers, problems } = await refusalsOf(app.base, url);
			refused[side] = answers;
			unrefused.push(...problems.map((p) => `${side}: ${p}`));
			const script = await transcriptOf(side, app.base, url);
			out[side] = script.answers;
			misconnected.push(...script.problems, ...(await SIDES[side].alone(app.base)).map((p) => `${side}: ${p}`));
		} finally {
			await stop(app.child);
		}
		holdActors(side, app.report);
		log(`${side}: ${refused[side].length} requests of somebody who holds nothing, then ${out[side].length} answers; each statement on an entity run as somebody`);
	}
	electric.stop(true);
	unrefused.push(...refusedDifferently(refused.nest, refused.hono));
	return { answers: out, unrefused, misconnected };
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
		const { answers: runs, unrefused, misconnected } = await transcripts(dirs, dbNames);
		if (unrefused.length > 0) fail(`somebody who holds nothing was not refused as they should be:\n  ${unrefused.join('\n  ')}`);
		if (misconnected.length > 0) fail(`not answered as it should be:\n  ${misconnected.join('\n  ')}`);
		log('refusals: every route of the document is a 403 that names its permission, the same bytes on both, and nothing was saved');
		const result = holdToKnown(diffTranscripts(runs.nest, runs.hono), KNOWN_DIFFERENCES);
		if (result.unexpected.length > 0 || result.absent.length > 0) {
			fail(`the Hono app answers differently from the Nest target:\n${describe(result)}`);
		}
		log(`parity: ${runs.nest.length} answers compared; they differ in the ${KNOWN_DIFFERENCES.length} known differences and nowhere else`);

		// 6. The gate fails on its own subject: a changed status, a changed body and a check left out of the Hono app are each reported.
		// A callback that takes no cookie: whoever arrives with the state finishes the connect.
		const oauthConnect = path.join(dirs.hono, 'src', 'shared', 'subsystems', 'auth', 'runtime', 'oauth-connect.ts');
		const source = fs.readFileSync(oauthConnect, 'utf8');
		const [from, to] = [source.indexOf('  const browserKey = cookieValue('), source.indexOf('  return { userId: record.userId,')];
		if (from === -1 || to < from) fail(`self-test: no cookie check in ${oauthConnect}`);
		edit(oauthConnect, source.slice(from, to), '');
		// A connect that runs with no step before it.
		edit(path.join(dirs.hono, 'src', 'shared', 'http', 'connect.ts'), '/auth/${provider}/connect`, step, async', '/auth/${provider}/connect`, async');
		const routes = path.join(dirs.hono, 'src', 'modules', 'crm', 'accounts', 'account.routes.ts');
		const createRoute = fs.readFileSync(routes, 'utf8').split("app.post('/accounts'")[1]?.split('\n  });')[0] ?? fail(`self-test: no create route in ${routes}`);
		edit(routes, createRoute, createRoute.replace(/, 201\);$/m, ', 200);'));
		edit(path.join(dirs.hono, 'src', 'shared', 'http', 'hono.ts'), "'Validation failed (uuid is expected)'", "'Validation failed (uuid expected)'");
		edit(path.join(dirs.hono, 'src', 'shared', 'http', 'hono.ts'), '    keepNoAnswer(c);\n', '');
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
		// The callback's cookie and the step before `connect` are each named by the steps that show it, as stated and as compared.
		const misanswered = ['callback: no cookie is a 403', "callback: another connect's key under this cookie's name is a 403"];
		for (const step of [...misanswered, 'connect: a sign-in that fails is a 500']) {
			if (!changed.misconnected.some((p) => p.startsWith(`hono: '${step}'`))) fail(`self-test: expected the step '${step}' to be named; reported:\n  ${changed.misconnected.join('\n  ')}`);
		}
		for (const step of misanswered) {
			if (!reported.some((r) => r.at === `${step} › status`)) fail(`self-test: expected '${step} › status' to differ; reported:\n${describe({ unexpected: reported, absent: [] })}`);
		}
		if (changed.misconnected.some((p) => p.startsWith('nest: '))) fail(`self-test: only the Hono app was changed; reported:\n  ${changed.misconnected.join('\n  ')}`);
		const kept = "hono: 'create an account' (200) may be kept: cache-control is null";
		if (!changed.misconnected.includes(kept)) fail(`self-test: expected "${kept}"; reported:\n  ${changed.misconnected.join('\n  ')}`);
		log(`self-test: a callback that takes no cookie and a connect with no step are named, and an answer that may be kept (${changed.misconnected.length} problems)`);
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
