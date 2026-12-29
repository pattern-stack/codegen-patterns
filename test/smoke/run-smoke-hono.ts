#!/usr/bin/env bun
/**
 * Hono smoke (H-1b): a project with `target: { wiring: pattern-stack, http: hono }` compiles with no `@nestjs/*`
 * package, serves its routes, and answers as the Nest target does.
 *
 * 1. A fresh tmp project: the pattern-stack runtime deps, plus `hono` and `@hono/node-server` (the layer's row).
 * 2. `codegen project init --runtime vendored --wiring pattern-stack --http hono`: the config's target, a `main.ts`
 *    that serves `createApp`, and `<generated>/http.ts` over no entity yet. The project compiles here.
 * 3. Two fixtures from the pattern-stack smoke (`account`, `contact`), `page` and a synced family through `entity new --all`.
 * 4. Gates:
 *    - no file imports `@nestjs/*` or `reflect-metadata`;
 *    - each entity has `.routes.ts` and `.commands.ts`, and `<generated>/http.ts` mounts them;
 *    - `tsc` over the project, scoped by location only (`_consumer-errors.ts`), like every smoke;
 *    - `bun src/main.ts` serves on the `http.port` setting (an unknown route answers Nest's 404) and stops on SIGTERM (no database).
 * 5. `--postgres <url>` (the integration job): push the schema into a fresh database and run the request script
 *    (`fixtures-hono-usage/http-check.ts`): each status and body as the Nest target sends it. Every script that reaches
 *    an entity on Postgres has the actor tripwire in it: a sign-in's look-up and a request nobody signed included (ACCESS-2b-2).
 *    Then, with or without it, the project adds `swagger-ui-dist` and serves the document's page and its files
 *    (`fixtures-hono-usage/page-check.ts`, HONO-2).
 * 6. A tenant-scoped entity (`fixtures-hono-requester/`) and still no requester port (WAYS-1): `main.ts` refuses to
 *    start, naming it.
 * 7. A second fresh project, with `subsystem install identity`: `createApp` asks its requester system who is asking and
 *    takes no port, and it compiles. On Postgres, the people of two workspaces send requests over a real port
 *    (`fixtures-hono-usage/requester-check.ts`). One of its entities syncs, and `main.ts` stops at once with that feed held
 *    open (HONO-2, `fixtures-hono-usage/stop-check.ts`).
 * 8. The same project with `generate.trpc: true` (TRPC-1): `entity new` says what is still missing, `project update`
 *    vendors the runtime, and it compiles with a client typed by `AppRouter` alone (`fixtures-hono-usage/trpc-check.ts`),
 *    which on Postgres makes every call beside the same one over REST.
 * 9. And with `generate.mcp: true` (MCP-1): the same two things missing and brought, it compiles, and on Postgres MCP's own
 *    client reads and changes the data over HTTP (`fixtures-hono-usage/mcp-check.ts`).
 * 10. On that project, with every way in: `main.ts` answers its own names and pages alone (HONO-2, `fixtures-hono-usage/addresses-check.ts`).
 * 11. A third project, with identity and `generate.frontend: true` (SYNC-3): the browser code compiles, and its `api/` clients
 *     and hooks work against `createApp` on a Postgres in the check's own process (`fixtures-hono-usage/frontend-check.ts`),
 *     and a live collection's request reaches a made-up Electric with the workspace it named,
 *     once for each `identity.workspace_from`. It needs no `--postgres`.
 * 12. A fourth project, with identity, auth and the connections starter (AUTH-2, `fixtures-hono-usage/connect/project.ts`): the
 *     connect routes for a provider a person connects and none for one that says `auth.connect: false`; on Postgres a browser
 *     connects an account at a made-up provider over real ports (`fixtures-hono-usage/connect-check.ts`).
 */

import { execSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { mergeFrontendDeps } from '../../src/cli/shared/init-scaffold';
import { grantEverything } from '../_grant-everything';
import { followIdentityNote } from './_identity-note';
import { addTripwire, holdActors, holdNoWork, runWatched } from './_actor-report';
import { tscGateErrors } from './_consumer-errors';
import { connectProject } from './fixtures-hono-usage/connect/project';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { runCommand } from './_run-command';

// The database is a required setting. Nothing here connects without `--postgres` (the pool connects on first use), so any
// well-formed URL serves the runs that need one.
process.env.DATABASE_URL ??= 'postgresql://stub:stub@127.0.0.1:1/stub';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = `bun ${path.join(REPO_ROOT, 'src', 'cli', 'index.ts')}`;
const FIXTURES = [
	...['account.yaml', 'contact.yaml'].map((f) => path.join(import.meta.dirname, 'fixtures-pattern-stack', f)),
	// The default smoke's own file: an entity whose class is named like the runtime's `Page` compiles on this wiring too.
	path.join(import.meta.dirname, 'fixtures', 'page.yaml'),
];
/**
 * The parity gate's synced family: a child that picks what it answers and has no include allowlist (HTTP-1). In the plain
 * project alone: the one with MCP brings a `letter` of its own.
 */
const SYNCED_FAMILY = ['message.yaml', 'letter.yaml'].map((f) => path.join(import.meta.dirname, 'fixtures-hono-parity', f));
/** HTTP-1: an entity with vendor columns and a person on it, for the routes of the app's own that the usage check mounts. In the plain project alone. */
const OWN_ROUTES_FIXTURES = ['supplier', 'person', 'person_member'].map((f) => path.join(import.meta.dirname, 'fixtures-hono-usage', `${f}.yaml`));
const USAGE_FILE = path.join(import.meta.dirname, 'fixtures-hono-usage', 'http-check.ts');
const PAGE_CHECK = path.join(import.meta.dirname, 'fixtures-hono-usage', 'page-check.ts');
const SCOPED_FIXTURE = path.join(import.meta.dirname, 'fixtures-hono-requester', 'project.yaml');
const PEOPLE_FIXTURE = path.join(import.meta.dirname, 'fixtures-hono-requester', 'purchase.yaml');
const REQUESTER_CHECK = path.join(import.meta.dirname, 'fixtures-hono-usage', 'requester-check.ts');
const TRPC_FIXTURES = ['draft.yaml', 'note.yaml', 'ledger.yaml', 'customer.yaml', 'field_definition.yaml', 'field_option.yaml'].map((f) => path.join(import.meta.dirname, 'fixtures-hono-requester', f));
const TRPC_CHECK = path.join(import.meta.dirname, 'fixtures-hono-usage', 'trpc-check.ts');
const MCP_FIXTURES = ['vault', 'receipt', 'widget', 'document', 'memo', 'letter', 'section', 'footnote', 'appendix'].map((f) => path.join(import.meta.dirname, 'fixtures-hono-requester', `${f}.yaml`));
const MCP_CHECK = path.join(import.meta.dirname, 'fixtures-hono-usage', 'mcp-check.ts');
const ADDRESSES_CHECK = path.join(import.meta.dirname, 'fixtures-hono-usage', 'addresses-check.ts');
const SYNC_ROUTE = path.join(import.meta.dirname, 'fixtures-hono-usage', 'sync-route.ts');
const STOP_CHECK = path.join(import.meta.dirname, 'fixtures-hono-usage', 'stop-check.ts');
const FRONTEND_FIXTURES = path.join(import.meta.dirname, 'fixtures-hono-usage', 'frontend');
const FRONTEND_CHECK = path.join(import.meta.dirname, 'fixtures-hono-usage', 'frontend-check.ts');
/** The check's Postgres, in its own process, in place of the scaffold's pool. */
const PGLITE_DATABASE = path.join(import.meta.dirname, 'fixtures-hono-access', 'database.ts');
const PRINCIPAL_SOURCE = path.join(import.meta.dirname, 'fixtures-pattern-stack-usage', 'principal-source.ts');
const POSTGRES_URL = (() => {
	const i = process.argv.indexOf('--postgres');
	return i === -1 ? null : (process.argv[i + 1] ?? null);
})();
const KEEP = process.env.KEEP_SMOKE_DIR === '1';

const RUNTIME_DEPS = [
	DRIZZLE_ORM,
	'pg@8',
	'zod@4',
	'hono@^4.13.0',
	'@hono/node-server@1',
	`@pattern-stack/wiring@file:${path.join(REPO_ROOT, 'packages', 'wiring')}`,
];
const DEV_DEPS = ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'];
const NEST_IMPORT = /from ['"](@nestjs\/|reflect-metadata)/;

const t0 = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const fail = (msg: string): never => {
	throw new Error(msg);
};

function run(cmd: string, cwd: string): void {
	log(`$ ${cmd}`);
	runCommand(cmd, { cwd, stdio: 'inherit', env: { ...process.env, FORCE_COLOR: '0' } });
}

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
		const p = path.join(dir, e.name);
		if (e.isDirectory()) out.push(...sourceFiles(p));
		else if (p.endsWith('.ts')) out.push(p);
	}
	return out;
}

function typecheck(tmpDir: string, what: string): void {
	const tsc = spawnSync('bunx', ['tsc', '--noEmit', '--skipLibCheck'], { cwd: tmpDir, encoding: 'utf8' });
	const errors = tscGateErrors({ code: tsc.status, output: (tsc.stdout ?? '') + (tsc.stderr ?? '') }, tmpDir);
	if (errors.length > 0) {
		for (const line of errors) console.error(line);
		fail(`${errors.length} typecheck errors in ${what}`);
	}
}

/** `bun src/main.ts` on a free port: it answers, then stops cleanly on SIGTERM. */
async function serveAndStop(tmpDir: string): Promise<void> {
	const port = 20000 + (process.pid % 20000);
	const child = spawn('bun', ['src/main.ts'], { cwd: tmpDir, env: { ...process.env, PORT: String(port) } });
	let out = '';
	child.stdout.on('data', (d) => (out += String(d)));
	child.stderr.on('data', (d) => (out += String(d)));
	const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
	try {
		for (let i = 0; i < 100 && !out.includes('listening on'); i++) await new Promise((r) => setTimeout(r, 100));
		if (!out.includes(`listening on http://127.0.0.1:${port}`)) fail(`main.ts should listen on PORT ${port}: ${out}`);
		// No database here, so an unknown route (Nest's 404 body) shows the server answers; the document is off by default.
		const res = await fetch(`http://localhost:${port}/nope`);
		if (res.status !== 404) fail(`GET /nope on the served app is ${res.status}`);
		const body = (await res.json()) as { message?: string };
		if (body.message !== 'Cannot GET /nope') fail(`the served 404 should be Nest's: ${JSON.stringify(body)}`);
		// HONO-2: another site's page is refused before anybody is asked who they are.
		const foreign = await fetch(`http://localhost:${port}/accounts`, { method: 'POST', headers: { origin: 'https://some-site.example' } });
		if (foreign.status !== 403 || !(await foreign.text()).includes('HTTP_ORIGINS')) fail(`another site's page should get a 403 that names HTTP_ORIGINS, not ${foreign.status}`);
		// Sent as it should be: its sign-in finds nobody, so nobody is signed in. Refused before the database that isn't there is asked.
		for (const method of ['GET', 'POST']) {
			const refused = await fetch(`http://localhost:${port}/accounts`, { method });
			const { code } = (await refused.json()) as { code?: string };
			if (refused.status !== 401 || code !== 'unauthenticated') fail(`${method} /accounts with nobody signed in should be a 401 unauthenticated, and is ${refused.status} ${code}`);
		}
	} finally {
		child.kill('SIGTERM');
	}
	const code = await exited;
	if (code !== 0) fail(`main.ts should stop cleanly on SIGTERM (exit ${code}): ${out}`);
	log(`main.ts served on ${port} (Nest's 404 for an unknown route, a 401 for a generated one with nobody signed in) and stopped on SIGTERM`);
}

/**
 * SYNC-LOCK-1: `bun src/main.ts` with a run a request holds open (`fixtures-hono-usage/sync-route.ts`), and SIGTERM: the
 * run ends before its next record, the request is answered, and the app exits 0.
 */
async function stopWithASyncHeld(tmpDir: string, mainTs: string): Promise<void> {
	const main = path.join(tmpDir, 'src/main.ts');
	const served = mainTs
		.replace('fetch: createApp(app, { listenOn, stopping: stopping.signal }).fetch', 'fetch: withSyncNow(app, createApp(app, { requester: { resolve: async () => ({ requester: {} }) }, listenOn, stopping: stopping.signal })).fetch')
		.replace("import { serve, type ServerType } from '@hono/node-server';", "import { serve, type ServerType } from '@hono/node-server';\nimport { withSyncNow } from './sync-route';");
	if (!served.includes('withSyncNow(app,')) fail(`main.ts should serve createApp as the check expects:\n${mainTs}`);
	fs.writeFileSync(main, served);
	const port = 20000 + ((process.pid + 1) % 20000);
	const child = spawn('bun', ['src/main.ts'], { cwd: tmpDir, env: { ...process.env, PORT: String(port) } });
	let out = '';
	child.stdout.on('data', (d) => (out += String(d)));
	child.stderr.on('data', (d) => (out += String(d)));
	const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
	const soon = async (says: string) => {
		for (let i = 0; i < 100 && !out.includes(says); i++) await new Promise((r) => setTimeout(r, 100));
		if (!out.includes(says)) fail(`main.ts should print '${says}': ${out}`);
	};
	try {
		await soon('listening on');
		const answer = fetch(`http://localhost:${port}/sync-now`, { method: 'POST', headers: { connection: 'close' } }).then(
			async (r) => ({ status: r.status, body: (await r.json()) as { code?: string } }),
		);
		await soon('sync: waiting');
		child.kill('SIGTERM');
		const held = await answer;
		if (held.status !== 409 || held.body.code !== 'app_is_stopping') {
			fail(`the held run should end before its second record and be answered 409: ${held.status} ${JSON.stringify(held.body)}\n${out}`);
		}
		const code = await exited;
		if (code !== 0) fail(`main.ts should stop cleanly with a sync held open (exit ${code}): ${out}`);
	} finally {
		child.kill('SIGKILL');
		fs.writeFileSync(main, mainTs);
	}
	log('a stop with a run a request holds open: it ends before its next record, is answered, and main.ts exits 0');
}

/** `bun src/main.ts` over routed entities with nothing that says who is asking: it exits, naming them. */
function refusesToStart(tmpDir: string): void {
	const port = String(20000 + (process.pid % 20000));
	const started = spawnSync('bun', ['src/main.ts'], { cwd: tmpDir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PORT: port } });
	const out = `${started.stdout}${started.stderr}`;
	if (started.status !== 1) fail(`main.ts should exit 1 over routed entities with no requester port (exit ${started.status}): ${out}`);
	for (const says of ['nobody can sign in to this app, so every route of account', 'codegen subsystem install identity', 'createApp(app, { listenOn, requester })']) {
		if (!out.includes(says)) fail(`the refusal to start should say '${says}': ${out}`);
	}
	if (out.includes('listening on')) fail(`main.ts should not listen: ${out}`);
	log('routed entities and no requester port: main.ts refuses to start, naming them and both ways to fix it');
}

/**
 * Push the project's schema into a fresh database on `--postgres`'s server, run a check on it, and drop it. Who each of the
 * check's statements on an entity ran as is held too (ACCESS-2b-1's tripwire); where every request is refused (`allRefused`), that there was none.
 */
function onPostgres(tmpDir: string, name: string, check: string, allRefused = false): void {
	const dbName = `${name}_${process.pid}`;
	const admin = (sql: string) =>
		run(`bun -e "const { Client } = require('pg'); const c = new Client({ connectionString: process.argv[1] }); await c.connect(); await c.query(process.argv[2]); await c.end();" '${POSTGRES_URL}' '${sql}'`, tmpDir);
	admin(`CREATE DATABASE ${dbName}`);
	const dbUrl = POSTGRES_URL!.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`);
	try {
		execSync(`${CLI} project database --push`, { cwd: tmpDir, stdio: 'inherit', env: { ...process.env, DATABASE_URL: dbUrl } });
		// The identity project has a feed (its scoped entity syncs), so its app doesn't start without Electric's address. No check asks this one.
		const electric = { ELECTRIC_URL: 'http://127.0.0.1:1', ELECTRIC_INSECURE: 'true' };
		runWatched(tmpDir, name, 'resolved', [check, dbUrl], electric, allRefused ? holdNoWork : holdActors);
	} finally {
		admin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
	}
}

/** A fresh project with the Hono layer: its deps, then `project init`. */
function newProject(tmpDir: string): void {
	log(`tmp dir: ${tmpDir}`);
	run('bun init -y', tmpDir);
	run(`bun add ${RUNTIME_DEPS.join(' ')}`, tmpDir);
	run(`bun add -D ${DEV_DEPS.join(' ')}`, tmpDir);
	fs.rmSync(path.join(tmpDir, 'index.ts'), { force: true });
	run(`${CLI} project init --yes --with-tsconfig --runtime vendored --wiring pattern-stack --http hono`, tmpDir);
}

/** The entity YAMLs, copied into the project and generated. */
function withEntities(tmpDir: string, yamls: readonly string[]): void {
	const entitiesDir = path.join(tmpDir, 'entities');
	fs.mkdirSync(entitiesDir, { recursive: true });
	for (const f of yamls) fs.copyFileSync(f, path.join(entitiesDir, path.basename(f)));
	grantEverything(tmpDir, CLI);
	run(`${CLI} entity new --all`, tmpDir);
	addTripwire(tmpDir);
}

/** The first project: nothing says who is asking, and no row depends on it (until the last step). */
async function noRequester(tmpDir: string): Promise<void> {
	newProject(tmpDir);

	// 2. init with the Hono layer.
	const config = fs.readFileSync(path.join(tmpDir, 'codegen.config.yaml'), 'utf8');
	if (!/^[ \t]+http: hono$/m.test(config)) fail(`init should write target.http: hono:\n${config}`);
	const mainTs = fs.readFileSync(path.join(tmpDir, 'src/main.ts'), 'utf8');
	if (!mainTs.includes('createApp(app, { listenOn, stopping: stopping.signal })') || !mainTs.includes("from '@hono/node-server'")) fail(`main.ts should serve createApp:\n${mainTs}`);
	for (const f of ['src/generated/http.ts', 'src/shared/http/hono.ts', 'src/shared/commands.ts']) {
		if (!fs.existsSync(path.join(tmpDir, f))) fail(`init should write ${f}`);
	}
	const envExample = fs.readFileSync(path.join(tmpDir, '.env.example'), 'utf8');
	for (const setting of ['# PORT=3000', '# HTTP_LISTEN_ON=127.0.0.1', '# HTTP_HOSTS=', '# HTTP_ORIGINS=']) {
		if (!envExample.includes(setting)) fail(`.env.example should list ${setting}:\n${envExample}`);
	}
	typecheck(tmpDir, 'the freshly initialized project');
	log('init: target.http hono; main.ts serves createApp; http.ts over no entity; the HTTP settings in .env.example; compiles');

	// 3. Entities.
	run(`${CLI} subsystem install integration --yes`, tmpDir);
	fs.copyFileSync(SYNC_ROUTE, path.join(tmpDir, 'src', 'sync-route.ts'));
	fs.copyFileSync(USAGE_FILE, path.join(tmpDir, 'src', 'http-check.ts'));
	fs.copyFileSync(PAGE_CHECK, path.join(tmpDir, 'src', 'page-check.ts'));
	withEntities(tmpDir, [...FIXTURES, ...SYNCED_FAMILY, ...OWN_ROUTES_FIXTURES]);

	// 4a. Nest-free.
	const leaks = sourceFiles(tmpDir).filter((f) => NEST_IMPORT.test(fs.readFileSync(f, 'utf8')));
	if (leaks.length > 0) fail(`files import @nestjs or reflect-metadata:\n  ${leaks.map((f) => path.relative(tmpDir, f)).join('\n  ')}`);
	// 4b. The routes, and http.ts mounting them.
	const generated = sourceFiles(tmpDir).map((f) => path.relative(tmpDir, f));
	for (const s of ['/account.routes.ts', '/contact.routes.ts', '/account.commands.ts', '/contact.commands.ts']) {
		if (!generated.some((f) => f.endsWith(s))) fail(`expected a generated file ending ${s}`);
	}
	const httpTs = fs.readFileSync(path.join(tmpDir, 'src/generated/http.ts'), 'utf8');
	for (const mount of ["accountRoutes(app.module('crm').account.useCases, step)", "contactRoutes(app.module('crm').contact.useCases, step)"]) {
		if (!httpTs.includes(mount)) fail(`http.ts should mount ${mount}:\n${httpTs}`);
	}
	const accountRoutes = fs.readFileSync(path.join(tmpDir, generated.find((f) => f.endsWith('/account.routes.ts'))!), 'utf8');
	const searchAt = accountRoutes.indexOf("'/accounts/search'");
	const idAt = accountRoutes.indexOf("'/accounts/:id'");
	if (searchAt === -1 || idAt === -1) fail(`account.routes.ts should have both /accounts/search and /accounts/:id:\n${accountRoutes}`);
	if (searchAt > idAt) fail('the search route should be registered before /accounts/:id');
	log('routes and commands per entity; http.ts mounts them; search before /:id');
	// 4c. tsc.
	typecheck(tmpDir, 'the Hono project');
	log('tsc OK: the Hono project compiles with no @nestjs');
	// 4d. Nothing says who is asking: it doesn't start. With a sign-in that knows nobody yet, it serves and stops.
	refusesToStart(tmpDir);
	const main = path.join(tmpDir, 'src/main.ts');
	fs.writeFileSync(main, mainTs.replace('createApp(app, { listenOn, stopping', 'createApp(app, { requester: { resolve: async () => ({ requester: {} }) }, listenOn, stopping'));
	await serveAndStop(tmpDir);
	await stopWithASyncHeld(tmpDir, mainTs);

	// 5. On Postgres.
	if (POSTGRES_URL) {
		onPostgres(tmpDir, 'hono_smoke', 'src/http-check.ts');
		log('HTTP on Postgres: every status and body as the Nest target sends it');
	}

	// The document's page with its package, which the check above ran without (HONO-2).
	run('bun add swagger-ui-dist@5.18.2', tmpDir);
	run('bun src/page-check.ts', tmpDir);
	log('the API page, served: its plugin and policy, its three files and no other');
}

/** The second project: identity installed, before its entities, so the workspace is their tenant (WAYS-1). */
async function withIdentity(tmpDir: string): Promise<void> {
	newProject(tmpDir);
	run(`${CLI} subsystem install identity --yes`, tmpDir);
	fs.copyFileSync(PRINCIPAL_SOURCE, path.join(tmpDir, 'src/identity/principal-source.ts'));
	fs.copyFileSync(REQUESTER_CHECK, path.join(tmpDir, 'src', 'requester-check.ts'));
	fs.copyFileSync(STOP_CHECK, path.join(tmpDir, 'src', 'stop-check.ts'));
	const entitiesDir = path.join(tmpDir, 'entities');
	fs.mkdirSync(entitiesDir, { recursive: true });
	withEntities(tmpDir, FIXTURES);
	// The scoped entity is a feed here, so that a stop has one to end.
	writeScopedFeed(entitiesDir);
	// An entity that points at a person, for the names on its rows (PEOPLE-1).
	fs.copyFileSync(PEOPLE_FIXTURE, path.join(entitiesDir, path.basename(PEOPLE_FIXTURE)));
	grantEverything(tmpDir, CLI);
	// The checks add their people as `system`, which may do that only once identity's note is followed.
	followIdentityNote(path.join(tmpDir, 'codegen.config.yaml'));
	run(`${CLI} entity new --all`, tmpDir);
	const httpTs = fs.readFileSync(path.join(tmpDir, 'src/generated/http.ts'), 'utf8');
	if (!httpTs.includes("requesterStep(app.system('requester'), app.system('access'))")) fail(`http.ts should ask identity's requester system who is asking, and the access system what they hold:\n${httpTs}`);
	typecheck(tmpDir, 'the Hono project with identity');
	log("identity: http.ts asks its requester system; createApp takes no port; compiles");
	if (POSTGRES_URL) {
		onPostgres(tmpDir, 'hono_requester', 'src/requester-check.ts');
		log('who is asking, on Postgres: every refusal, and two workspaces that never see each other');
		memberListRevoked(tmpDir);
		onPostgres(tmpDir, 'hono_stop', 'src/stop-check.ts');
		log('a stop with a live feed open: main.ts exits 0 at once, and the feed is told to ask again');
	}
}

/**
 * The member list's grant taken from \`member\` in the identity project's config, and the app generated again: a member is
 * refused (\`memberListRevokedCheck\`). The config is then put back, for the steps after.
 */
function memberListRevoked(tmpDir: string): void {
	const configPath = path.join(tmpDir, 'codegen.config.yaml');
	const granted = fs.readFileSync(configPath, 'utf8');
	const config = parseDocument(granted);
	const grants = config.getIn(['access', 'roles', 'member', 'grants']) as { toJSON(): string[] } | undefined;
	if (!grants?.toJSON().includes('see_members')) fail(`identity's install should grant the member list to member:\n${granted}`);
	config.setIn(['access', 'roles', 'member', 'grants'], config.createNode(grants.toJSON().filter((g) => g !== 'see_members')));
	fs.writeFileSync(configPath, config.toString());
	run(`${CLI} entity new --all`, tmpDir);
	fs.writeFileSync(path.join(tmpDir, 'src/revoked-check.ts'), "import { memberListRevokedCheck } from './requester-check';\nawait memberListRevokedCheck(process.argv[2]!);\n");
	onPostgres(tmpDir, 'hono_revoked', 'src/revoked-check.ts');
	fs.rmSync(path.join(tmpDir, 'src/revoked-check.ts'));
	fs.writeFileSync(configPath, granted);
	run(`${CLI} entity new --all`, tmpDir);
	log('the member list with its grant taken from a role: that role gets a 403 that names nobody');
}

/** The same project with tRPC on (TRPC-1): what turning it on takes, that it compiles, and every call on Postgres. */
function withTrpc(tmpDir: string): void {
	if (fs.existsSync(path.join(tmpDir, 'src/generated/trpc.ts'))) fail('no tRPC router before generate.trpc says so');
	const configPath = path.join(tmpDir, 'codegen.config.yaml');
	const config = fs.readFileSync(configPath, 'utf8');
	if (!/^generate:$/m.test(config)) fail(`init should write a generate: block:\n${config}`);
	// `ledger` says `expose: [rest]`, so an app where every way in is REST is the same app with or without it.
	fs.writeFileSync(configPath, config.replace(/^generate:$/m, 'generate:\n  trpc: true'));
	for (const f of TRPC_FIXTURES) fs.copyFileSync(f, path.join(tmpDir, 'entities', path.basename(f)));
	fs.copyFileSync(TRPC_CHECK, path.join(tmpDir, 'src', 'trpc-check.ts'));
	grantEverything(tmpDir, CLI);
	const generated = spawnSync('sh', ['-c', `${CLI} entity new --all 2>&1`], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' } });
	const said = generated.stdout;
	if (generated.status !== 0) fail(`entity new --all with tRPC on failed:\n${said}`);
	if (said.includes('before their YAML changed')) fail(`entity new --all leaves no entity's files behind:\n${said}`);
	for (const says of ["bun add '@trpc/server@^11.15.0'", 'codegen project update']) {
		if (!said.includes(says)) fail(`entity new should say '${says}' while tRPC is on and not there:\n${said}`);
	}
	run(`${CLI} project update --force --skip-skills --skip-subsystems`, tmpDir);
	run('bun add @trpc/server@11 @trpc/client@11', tmpDir);
	for (const f of ['src/generated/trpc.ts', 'src/shared/trpc.ts']) {
		if (!fs.existsSync(path.join(tmpDir, f))) fail(`generate.trpc should bring ${f}`);
	}
	typecheck(tmpDir, 'the Hono project with tRPC');
	log('tRPC: the router compiles, and so does a client typed by it alone, each wrong call refused by tsc');
	if (POSTGRES_URL) {
		onPostgres(tmpDir, 'hono_trpc', 'src/trpc-check.ts');
		log('tRPC on Postgres: every call and every refusal beside REST');
	}
}

/** The same project with MCP on too (MCP-1). */
function withMcp(tmpDir: string): void {
	const configPath = path.join(tmpDir, 'codegen.config.yaml');
	const http = path.join(tmpDir, 'src/generated/http.ts');
	if (fs.readFileSync(http, 'utf8').includes('/mcp')) fail('nothing is mounted at /mcp before generate.mcp says so');
	fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace(/^generate:$/m, 'generate:\n  mcp: true'));
	for (const f of MCP_FIXTURES) fs.copyFileSync(f, path.join(tmpDir, 'entities', path.basename(f)));
	fs.copyFileSync(MCP_CHECK, path.join(tmpDir, 'src', 'mcp-check.ts'));
	fs.copyFileSync(ADDRESSES_CHECK, path.join(tmpDir, 'src', 'addresses-check.ts'));
	grantEverything(tmpDir, CLI);
	const generated = spawnSync('sh', ['-c', `${CLI} entity new --all 2>&1`], { cwd: tmpDir, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' } });
	const said = generated.stdout;
	if (generated.status !== 0) fail(`entity new --all with MCP on failed:\n${said}`);
	for (const says of ['bun add @modelcontextprotocol/server@2', 'codegen project update']) {
		if (!said.includes(says)) fail(`entity new should say '${says}' while MCP is on and not there:\n${said}`);
	}
	// `draft` and `widget` say what they are, so they are not asked for; MCP does not have the hidden ones, so neither are they.
	if (!said.includes("these don't say: account, contact, document, memo, note, page, project.")) fail(`entity new should name the entities MCP can't describe:\n${said}`);
	run(`${CLI} project update --force --skip-skills --skip-subsystems`, tmpDir);
	run('bun add @modelcontextprotocol/server@2 @modelcontextprotocol/client@2', tmpDir);
	for (const f of ['src/generated/mcp.ts', 'src/shared/mcp.ts']) if (!fs.existsSync(path.join(tmpDir, f))) fail(`generate.mcp should bring ${f}`);
	if (!fs.readFileSync(http, 'utf8').includes("path: '/mcp'")) fail('http.ts should mount the MCP server at /mcp');
	typecheck(tmpDir, 'the Hono project with MCP');
	log('MCP: the server compiles');
	if (POSTGRES_URL) {
		onPostgres(tmpDir, 'hono_mcp', 'src/mcp-check.ts');
		log("MCP on Postgres: its own client reads and changes the data, and two workspaces never see each other's");
		onPostgres(tmpDir, 'hono_addresses', 'src/addresses-check.ts', true);
		log("which addresses it answers at: its own names and pages alone, on every way in, as main.ts serves it and under Bun.serve");
	}
}

/** The scoped entity, as a live feed. */
function writeScopedFeed(entitiesDir: string): void {
	const scoped = fs.readFileSync(SCOPED_FIXTURE, 'utf8').replace(/^  context: work$/m, '  context: work\n  sync: electric');
	if (!scoped.includes('sync: electric')) fail('the scoped fixture should become a feed');
	fs.writeFileSync(path.join(entitiesDir, path.basename(SCOPED_FIXTURE)), scoped);
}

/** The third project: the generated browser code (SYNC-3), over both ways a request names its workspace. */
function withFrontend(tmpDir: string): void {
	newProject(tmpDir);
	run(`${CLI} subsystem install identity --yes`, tmpDir);
	const packageJson = path.join(tmpDir, 'package.json');
	fs.writeFileSync(packageJson, mergeFrontendDeps(fs.readFileSync(packageJson, 'utf8')).content);
	run('bun install', tmpDir);
	run('bun add react@^19 react-dom@^19 @electric-sql/pglite', tmpDir);
	run('bun add -D @types/react@^19 @types/react-dom@^19 happy-dom@^20', tmpDir);

	const configPath = path.join(tmpDir, 'codegen.config.yaml');
	const config = parseDocument(fs.readFileSync(configPath, 'utf8'));
	config.setIn(['generate', 'frontend'], true);
	// The Postgres cache listens on a connection of its own, which the in-process database has none of.
	config.setIn(['identity', 'requester', 'cache'], 'memory');
	fs.writeFileSync(configPath, String(config));

	fs.mkdirSync(path.join(tmpDir, 'consumer'), { recursive: true });
	fs.copyFileSync(path.join(FRONTEND_FIXTURES, 'auth.ts'), path.join(tmpDir, 'consumer', 'auth.ts'));
	fs.copyFileSync(path.join(FRONTEND_FIXTURES, 'principal-source.ts'), path.join(tmpDir, 'src/identity/principal-source.ts'));
	fs.copyFileSync(PGLITE_DATABASE, path.join(tmpDir, 'src/database.ts'));
	fs.mkdirSync(path.join(tmpDir, 'check'), { recursive: true });
	fs.copyFileSync(FRONTEND_CHECK, path.join(tmpDir, 'check', 'frontend-check.ts'));
	const tsconfigPath = path.join(tmpDir, 'tsconfig.json');
	const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8')) as { compilerOptions: { paths?: Record<string, string[]> } };
	// The app says where its auth module is, to `tsc` and to the runtime that runs the check.
	tsconfig.compilerOptions.paths = { ...tsconfig.compilerOptions.paths, '@/lib/collections/auth': ['./consumer/auth'] };
	fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2));
	fs.writeFileSync(
		path.join(tmpDir, 'tsconfig.frontend.json'),
		JSON.stringify({ extends: './tsconfig.json', compilerOptions: { lib: ['ES2022', 'DOM', 'DOM.Iterable'], module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx', strict: true, noUncheckedIndexedAccess: true, noEmit: true }, include: ['apps/frontend/src/generated/**/*', 'consumer/**/*', 'check/**/*'] }, null, 2),
	);

	fs.mkdirSync(path.join(tmpDir, 'entities'), { recursive: true });
	writeScopedFeed(path.join(tmpDir, 'entities'));
	withEntities(tmpDir, [path.join(FRONTEND_FIXTURES, 'task.yaml'), path.join(import.meta.dirname, 'fixtures', 'page.yaml')]);
	followIdentityNote(configPath);

	for (const from of ['header', 'path']) {
		const next = parseDocument(fs.readFileSync(configPath, 'utf8'));
		next.setIn(['identity', 'workspace_from'], from);
		fs.writeFileSync(configPath, String(next));
		run(`${CLI} entity new --all`, tmpDir);
		for (const f of ['index.ts', 'workspace.ts', 'api/page.ts']) {
			if (!fs.existsSync(path.join(tmpDir, 'apps/frontend/src/generated', f))) fail(`the frontend should have ${f}`);
		}
		typecheck(tmpDir, `the Hono project with a frontend (${from})`);
		const tsc = spawnSync('bunx', ['tsc', '--skipLibCheck', '-p', 'tsconfig.frontend.json'], { cwd: tmpDir, encoding: 'utf8' });
		const errors = tscGateErrors({ code: tsc.status, output: (tsc.stdout ?? '') + (tsc.stderr ?? '') }, tmpDir);
		if (errors.length > 0) fail(`${errors.length} typecheck errors in the emitted frontend (${from}):\n${errors.join('\n')}`);
		fs.rmSync(path.join(tmpDir, 'drizzle'), { recursive: true, force: true });
		run('bunx drizzle-kit generate', tmpDir);
		run(`bun check/frontend-check.ts ${from}`, tmpDir);
		log(`the generated frontend compiles and works against createApp (workspace from the ${from})`);
	}
}

async function main(): Promise<number> {
	const made: string[] = [];
	const tmp = (name: string): string => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `codegen-smoke-hono-${name}-`));
		made.push(dir);
		return dir;
	};
	try {
		run('bun run build', path.join(REPO_ROOT, 'packages', 'wiring'));
		await noRequester(tmp('open'));
		const identity = tmp('identity');
		await withIdentity(identity);
		withTrpc(identity);
		withMcp(identity);
		withFrontend(tmp('frontend'));
		const onDatabase = POSTGRES_URL ? (dir: string, name: string, check: string) => onPostgres(dir, name, check) : null;
		connectProject(tmp('connect'), { cli: CLI, repoRoot: REPO_ROOT, newProject, run, typecheck, onPostgres: onDatabase, log });
		console.log(`\nPASS — Hono smoke${POSTGRES_URL ? ', its Postgres parts too' : '. Its Postgres parts did not run: they need --postgres <url>'}`);
		return 0;
	} catch (err) {
		console.error(`\nFAIL — ${(err as Error).message}`);
		return 1;
	} finally {
		if (KEEP) log(`kept ${made.join(', ')}`);
		else for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
	}
}

process.exit(await main());
