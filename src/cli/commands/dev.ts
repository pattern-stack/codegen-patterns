/**
 * Dev noun — codegen dev / dev up / dev down / dev status / dev logs / dev restart
 *
 * Manages the development environment for a generated NestJS + Drizzle project:
 * Docker services (Postgres + Redis), schema migrations, and the NestJS app.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn, spawnSync } from 'node:child_process';
import { Command, Option } from 'clipanion';
import type { CommandClass } from 'clipanion';

import { DATABASE_URL_ENV } from '../../derived/settings/index.js';
import { loadContext, type Context } from '../shared/context.js';
import { pushDatabase } from '../shared/project-database.js';
import { projectLayout } from '../shared/project-layout.js';
import { drizzleConfigFile } from '../shared/drizzle-config.js';
import { otherDrizzleInstalled } from '../shared/installed-drizzle.js';
import { migrationsCheck, oldMigrationsFolder } from '../shared/migrations-folder.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { renderPane, type PaneOutput } from '../ui/pane.js';
import { renderHints, type Hint } from '../ui/hints.js';
import type { NounModule } from '../noun-module.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_APP_PORT = 3000;
const DEFAULT_PG_PORT = 5433;
const DEFAULT_REDIS_PORT = 6380;
const COMPOSE_FILE = 'docker-compose.dev.yml';
const PID_FILE = '.dev-app.pid';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Push the schema to the database `dev up` started and do the steps after it, or say why not. `null` when the database is as
 * generated.
 */
async function pushDevDatabase(ctx: Context, databaseUrl: string): Promise<string | null> {
	try {
		const { push, applied } = await pushDatabase(ctx, { databaseUrl });
		if (!push.ok) return push.message;
		const left = (applied?.left ?? []).filter((step) => step.severity === 'error');
		return left.length === 0 ? null : left.map((step) => `${step.on}: ${step.missing}`).join('\n');
	} catch (err: unknown) {
		return err instanceof Error ? err.message : String(err);
	}
}

/**
 * Push, then start the app: never on a database that isn't the one it was generated for. `null` for a step there is none of.
 * False when the push failed.
 */
export async function pushThenStart(push: (() => Promise<string | null>) | null, start: (() => void) | null): Promise<boolean> {
	if (push !== null && (await push()) !== null) return false;
	start?.();
	return true;
}

/** What becomes of the app after a push that failed. One that was running already is not stopped, and that is said. */
const appNotStarted = (runningPid: number | null): string =>
	runningPid === null
		? 'the app was not started, because the database is not as generated'
		: `the app that was running already (PID ${runningPid}) goes on, over a database that is not as generated`;

/** Why the project's next `generate` or `migrate` will be refused, or null. A push isn't, so it is only said. */
export function migrationsWarning(configFile: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
	const { stdout, stderr } = runCmd(migrationsCheck(configFile), cwd, { env });
	return oldMigrationsFolder(stdout + stderr);
}

/** How long a command `codegen dev` runs may take before it is stopped. The push has its own, longer one (`pushDatabase`). */
const COMMAND_LIMIT_MS = 30_000;

function runCmd(cmd: string, cwd: string, opts?: { silent?: boolean; env?: NodeJS.ProcessEnv }): {
	ok: boolean;
	stdout: string;
	stderr: string;
	code: number;
} {
	const parts = cmd.split(' ');
	const r = spawnSync(parts[0], parts.slice(1), {
		cwd,
		encoding: 'utf-8',
		timeout: COMMAND_LIMIT_MS,
		...(opts?.env ? { env: opts.env } : {}),
	});
	const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
	return {
		// One that was stopped for time didn't finish, whatever it exits with on the signal.
		ok: r.status === 0 && !timedOut,
		stdout: r.stdout ?? '',
		// A command that never ran wrote nothing: why it didn't is the only reason there is.
		stderr: r.stderr || (timedOut ? '' : (r.error?.message ?? '')),
		code: r.status ?? 1,
	};
}

function getAppPort(ctx: Context): number {
	return Number(ctx.config?.dev?.port ?? process.env.PORT ?? DEFAULT_APP_PORT);
}

function getPgPort(_ctx: Context): number {
	return Number(process.env.DEV_PG_PORT ?? DEFAULT_PG_PORT);
}

function getRedisPort(_ctx: Context): number {
	return Number(process.env.DEV_REDIS_PORT ?? DEFAULT_REDIS_PORT);
}

/** The environment of everything `codegen dev` runs against its own stack: that stack's database and Redis, by name. */
export function devStackEnv(pgPort: number, redisPort: number): Record<string, string> {
	return {
		[DATABASE_URL_ENV]: `postgres://postgres:postgres@localhost:${pgPort}/codegen_dev`,
		REDIS_URL: `redis://localhost:${redisPort}`,
	};
}

/**
 * The app's environment: the caller's, with the dev stack's own database, Redis and port over it, so it reaches the database
 * the schema was just pushed to and never what the shell or `.env` names (#693).
 */
function devEnv(ctx: Context): NodeJS.ProcessEnv {
	return { ...process.env, ...devStackEnv(getPgPort(ctx), getRedisPort(ctx)), PORT: String(getAppPort(ctx)) };
}

/**
 * Start the app in the background, its output in `.dev-app.log`: the one start `dev up` and `dev restart` share. It runs
 * the layout's `main.ts`, wherever `paths.backend_src` puts it (#527). Returns its pid, once it has had a moment to listen,
 * and whether it answers; or, when there is no `bun` to run it with, that it never started.
 */
function startApp(ctx: Context): { pid: number; healthy: boolean } | { pid: null; error: string } {
	const logFd = fs.openSync(path.join(ctx.cwd, '.dev-app.log'), 'a');
	const child = spawn('bun', [path.relative(ctx.cwd, projectLayout(ctx.cwd, ctx.config).mainTs)], {
		cwd: ctx.cwd,
		detached: true,
		stdio: ['ignore', logFd, logFd],
		env: devEnv(ctx),
	});
	// A process that can't be started says so later, as an event that ends this one when nobody listens. The pid says it now.
	child.on('error', () => {});
	child.unref();
	fs.closeSync(logFd);
	if (child.pid === undefined) return { pid: null, error: "the app was not started: 'bun' could not be run (is it on your PATH?)" };
	writeAppPid(ctx.cwd, child.pid);
	spawnSync('sleep', ['2']);
	return { pid: child.pid, healthy: checkApp(ctx.cwd, getAppPort(ctx)).healthy };
}

function composeFilePath(cwd: string): string {
	// Check for dev compose first, then fall back to root compose
	const devPath = path.join(cwd, COMPOSE_FILE);
	if (fs.existsSync(devPath)) return devPath;
	const rootPath = path.join(cwd, 'docker-compose.yml');
	if (fs.existsSync(rootPath)) return rootPath;
	return devPath; // will be created
}

function pidFilePath(cwd: string): string {
	return path.join(cwd, PID_FILE);
}

function readAppPid(cwd: string): number | null {
	const p = pidFilePath(cwd);
	if (!fs.existsSync(p)) return null;
	const pid = parseInt(fs.readFileSync(p, 'utf-8').trim(), 10);
	if (isNaN(pid)) return null;
	// Check if process is alive
	try {
		process.kill(pid, 0);
		return pid;
	} catch {
		// Process dead — clean up stale PID file
		fs.rmSync(p, { force: true });
		return null;
	}
}

function writeAppPid(cwd: string, pid: number): void {
	fs.writeFileSync(pidFilePath(cwd), String(pid));
}

function clearAppPid(cwd: string): void {
	fs.rmSync(pidFilePath(cwd), { force: true });
}

interface ServiceStatus {
	name: string;
	host: string;
	port: number;
	healthy: boolean;
	pid?: number;
}

function checkPostgres(cwd: string, port: number): ServiceStatus {
	const r = runCmd(`docker exec codegen-dev-postgres pg_isready -U postgres`, cwd, {
		silent: true,
	});
	return {
		name: 'postgres',
		host: 'localhost',
		port,
		healthy: r.ok,
	};
}

function checkRedis(cwd: string, port: number): ServiceStatus {
	const r = runCmd(`docker exec codegen-dev-redis redis-cli ping`, cwd, { silent: true });
	return {
		name: 'redis',
		host: 'localhost',
		port,
		healthy: r.ok && r.stdout.trim() === 'PONG',
	};
}

function checkApp(cwd: string, port: number): ServiceStatus {
	const pid = readAppPid(cwd);
	if (!pid) return { name: 'app', host: 'localhost', port, healthy: false };

	// Quick HTTP check
	const r = runCmd(
		`curl -s -o /dev/null -w %{http_code} http://localhost:${port}/`,
		cwd,
		{ silent: true },
	);
	const code = parseInt(r.stdout.trim(), 10);
	return {
		name: 'app',
		host: 'localhost',
		port,
		healthy: code >= 200 && code < 500,
		pid,
	};
}

function listEntityNames(ctx: Context): string[] {
	const { entities: entitiesDir, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	return listEntityYamls(entitiesDir, nonEntityDirs).map((f) =>
		path.basename(f).replace(/\.ya?ml$/, ''),
	);
}

function formatServiceLine(svc: ServiceStatus): string {
	const icon = svc.healthy ? theme.success(icons.check) : theme.error(icons.error);
	const status = svc.healthy ? theme.success('healthy') : theme.error('stopped');
	const pidStr = svc.pid ? `    PID ${svc.pid}` : '';
	return `${icon} ${svc.name.padEnd(12)}  ${theme.muted(`${svc.host}:${svc.port}`)}    ${status}${pidStr}`;
}

function ensureComposeFile(cwd: string, pgPort: number, redisPort: number): string {
	const composePath = path.join(cwd, COMPOSE_FILE);
	if (fs.existsSync(composePath)) return composePath;

	const content = `# Auto-generated by codegen dev
# Ports offset from defaults to avoid conflicts with other local services.
services:
  postgres:
    image: postgres:16-alpine
    container_name: codegen-dev-postgres
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: codegen_dev
    ports:
      - "${pgPort}:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d codegen_dev"]
      interval: 2s
      timeout: 2s
      retries: 20
    volumes:
      - codegen-dev-pgdata:/var/lib/postgresql/data

  redis:
    image: redis:7-alpine
    container_name: codegen-dev-redis
    ports:
      - "${redisPort}:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 2s
      timeout: 2s
      retries: 20

volumes:
  codegen-dev-pgdata:
`;
	fs.writeFileSync(composePath, content);
	return composePath;
}

// ---------------------------------------------------------------------------
// DevUpCommand
// ---------------------------------------------------------------------------

export class DevUpCommand extends Command {
	static paths = [['dev', 'up']];
	static usage = Command.Usage({
		description:
			'Start Docker services (Postgres + Redis), run migrations, start the NestJS app',
		examples: [
			['Start everything', 'codegen dev up'],
			['Skip app start (services only)', 'codegen dev up --no-app'],
		],
	});

	noApp = Option.Boolean('--no-app', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		const pgPort = getPgPort(ctx);
		const redisPort = getRedisPort(ctx);
		const appPort = getAppPort(ctx);

		// 1. Ensure docker-compose file exists
		const composePath = ensureComposeFile(ctx.cwd, pgPort, redisPort);

		// 2. Start Docker services
		if (!isJsonMode()) printInfo('starting Docker services...');
		const composeUp = runCmd(
			`docker compose -f ${composePath} up -d --wait`,
			ctx.cwd,
		);
		if (!composeUp.ok) {
			printError(`docker compose failed: ${composeUp.stderr.slice(0, 300)}`);
			return 1;
		}
		if (!isJsonMode()) printSuccess('Docker services running');

		// 3. Wait for health checks
		let pgReady = false;
		let redisReady = false;
		for (let i = 0; i < 15; i++) {
			if (!pgReady) pgReady = checkPostgres(ctx.cwd, pgPort).healthy;
			if (!redisReady) redisReady = checkRedis(ctx.cwd, redisPort).healthy;
			if (pgReady && redisReady) break;
			spawnSync('sleep', ['1']);
		}

		if (!pgReady) printWarning('postgres did not become healthy in time');
		if (!redisReady) printWarning('redis did not become healthy in time');

		// 4. Push the schema and do the steps after it (DATABASE-1), if there is a drizzle config: to the database this
		// command just started, the one the app below gets (#693), never to whatever the shell's DATABASE_URL names.
		let schema: { pushed: boolean; error: string | null } | null = null;
		let appError: string | null = null;
		// Nothing fails on these now; something later does, or answers wrongly.
		const warnings: string[] = [];
		const warn = (warning: string | null) => {
			if (warning === null) return;
			warnings.push(warning);
			printWarning(warning);
		};
		warn(otherDrizzleInstalled(projectLayout(ctx.cwd, ctx.config).backendSrc));
		const configFile = drizzleConfigFile(ctx.cwd);
		const push =
			configFile === null
				? null
				: async () => {
						printInfo('pushing database schema...');
						const error = await pushDevDatabase(ctx, devStackEnv(pgPort, redisPort)[DATABASE_URL_ENV]!);
						schema = { pushed: error === null, error };
						if (error === null) printSuccess('schema pushed');
						else {
							if (!this.noApp) appError = appNotStarted(readAppPid(ctx.cwd));
							printError(`${appError ?? 'the database is not as generated'}:\n${error}`);
						}
						warn(migrationsWarning(configFile, ctx.cwd, devEnv(ctx)));
						return error;
					};

		// 5. Start the app (unless --no-app)
		const start = () => {
			const existingPid = readAppPid(ctx.cwd);
			if (existingPid) {
				if (!isJsonMode()) printInfo(`app already running (PID ${existingPid})`);
				return;
			}
			printInfo('starting the app...');
			const app = startApp(ctx);
			if (app.pid === null) {
				appError = app.error;
				printError(app.error);
			} else if (app.healthy) printSuccess(`app running on port ${appPort} (PID ${app.pid})`);
			else printWarning(`app started (PID ${app.pid}) but not responding yet — check logs with: codegen dev logs`);
		};
		const pushed = await pushThenStart(push, this.noApp ? null : start);

		// 6. Show status
		if (isJsonMode()) {
			printJson({
				command: 'dev up',
				postgres: { port: pgPort, healthy: pgReady },
				redis: { port: redisPort, healthy: redisReady },
				schema,
				warnings,
				app: this.noApp ? null : { port: appPort, pid: readAppPid(ctx.cwd), error: appError },
			});
		} else {
			console.log('');
			renderDevStatus(ctx);
		}

		return pushed && appError === null ? 0 : 1;
	}
}

// ---------------------------------------------------------------------------
// DevDownCommand
// ---------------------------------------------------------------------------

export class DevDownCommand extends Command {
	static paths = [['dev', 'down']];
	static usage = Command.Usage({
		description: 'Stop Docker services and the NestJS app',
	});

	volumes = Option.Boolean('--volumes,-v', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		// Stop app
		const pid = readAppPid(ctx.cwd);
		if (pid) {
			try {
				process.kill(pid, 'SIGTERM');
				if (!isJsonMode()) printSuccess(`stopped app (PID ${pid})`);
			} catch {
				if (!isJsonMode()) printWarning(`app process ${pid} already gone`);
			}
			clearAppPid(ctx.cwd);
		}

		// Stop Docker
		const composePath = composeFilePath(ctx.cwd);
		const volFlag = this.volumes ? '-v' : '';
		const r = runCmd(
			`docker compose -f ${composePath} down ${volFlag}`.trim(),
			ctx.cwd,
		);
		if (r.ok) {
			if (!isJsonMode()) printSuccess('Docker services stopped');
		} else {
			printWarning(`docker compose down: ${r.stderr.slice(0, 200)}`);
		}

		if (isJsonMode()) {
			printJson({ command: 'dev down', ok: true });
		}
		return 0;
	}
}

// ---------------------------------------------------------------------------
// DevStatusCommand
// ---------------------------------------------------------------------------

export class DevStatusCommand extends Command {
	static paths = [['dev', 'status']];
	static usage = Command.Usage({
		description: 'Show status of Docker services and the NestJS app',
	});

	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		if (isJsonMode()) {
			const pgPort = getPgPort(ctx);
			const redisPort = getRedisPort(ctx);
			const appPort = getAppPort(ctx);
			printJson({
				command: 'dev status',
				services: {
					postgres: checkPostgres(ctx.cwd, pgPort),
					redis: checkRedis(ctx.cwd, redisPort),
					app: checkApp(ctx.cwd, appPort),
				},
				entities: listEntityNames(ctx),
			});
			return 0;
		}

		renderDevStatus(ctx);
		return 0;
	}
}

// ---------------------------------------------------------------------------
// DevLogsCommand
// ---------------------------------------------------------------------------

export class DevLogsCommand extends Command {
	static paths = [['dev', 'logs']];
	static usage = Command.Usage({
		description: 'Tail application and Docker service logs',
		examples: [
			['Tail app logs', 'codegen dev logs'],
			['Tail Docker logs', 'codegen dev logs --docker'],
			['Show last N lines', 'codegen dev logs --tail 50'],
		],
	});

	docker = Option.Boolean('--docker', false);
	tail = Option.String('--tail', '30');
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		if (this.docker) {
			const composePath = composeFilePath(ctx.cwd);
			try {
				execSync(`docker compose -f ${composePath} logs --tail ${this.tail}`, {
					cwd: ctx.cwd,
					stdio: 'inherit',
				});
			} catch {
				printWarning('no Docker logs available');
			}
			return 0;
		}

		// App logs
		const logFile = path.join(ctx.cwd, '.dev-app.log');
		if (!fs.existsSync(logFile)) {
			printInfo('no app logs found — is the app running?');
			return 0;
		}

		try {
			execSync(`tail -n ${this.tail} ${logFile}`, { stdio: 'inherit' });
		} catch {
			printWarning('could not read app logs');
		}
		return 0;
	}
}

// ---------------------------------------------------------------------------
// DevRestartCommand
// ---------------------------------------------------------------------------

export class DevRestartCommand extends Command {
	static paths = [['dev', 'restart']];
	static usage = Command.Usage({
		description: 'Restart the NestJS app (keep Docker services running)',
	});

	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		const appPort = getAppPort(ctx);

		// Kill existing app
		const pid = readAppPid(ctx.cwd);
		if (pid) {
			try {
				process.kill(pid, 'SIGTERM');
				if (!isJsonMode()) printInfo(`stopped app (PID ${pid})`);
			} catch {
				// already gone
			}
			clearAppPid(ctx.cwd);
		}

		// Brief pause for port release
		spawnSync('sleep', ['1']);

		// Restart
		const app = startApp(ctx);
		if (app.pid === null) {
			printError(app.error);
			return 1;
		}
		if (app.healthy) printSuccess(`app restarted on port ${appPort} (PID ${app.pid})`);
		else printWarning(`app restarted (PID ${app.pid}) but not responding yet`);

		if (isJsonMode()) {
			printJson({ command: 'dev restart', pid: app.pid, port: appPort });
		}

		return 0;
	}
}

// ---------------------------------------------------------------------------
// Shared dashboard renderer
// ---------------------------------------------------------------------------

function renderDevStatus(ctx: Context): void {
	const pgPort = getPgPort(ctx);
	const redisPort = getRedisPort(ctx);
	const appPort = getAppPort(ctx);

	const pg = checkPostgres(ctx.cwd, pgPort);
	const redis = checkRedis(ctx.cwd, redisPort);
	const app = checkApp(ctx.cwd, appPort);
	const entities = listEntityNames(ctx);

	const body: string[] = [
		'Services:',
		`  ${formatServiceLine(pg)}`,
		`  ${formatServiceLine(redis)}`,
		`  ${formatServiceLine(app)}`,
		'',
		`Entities: ${entities.length > 0 ? `${entities.length} generated (${entities.join(', ')})` : 'none'}`,
	];

	// Check for endpoints if app is healthy
	if (app.healthy && entities.length > 0) {
		body.push('');
		body.push('Endpoints:');
		for (const name of entities) {
			const plural = name.endsWith('y')
				? name.slice(0, -1) + 'ies'
				: name.endsWith('s')
					? name + 'es'
					: name + 's';
			const r = runCmd(
				`curl -s -o /dev/null -w %{http_code} http://localhost:${appPort}/${plural}`,
				ctx.cwd,
				{ silent: true },
			);
			const code = r.stdout.trim();
			const ok = code.startsWith('2') || code.startsWith('3');
			const icon = ok ? theme.success(icons.check) : theme.error(icons.error);
			body.push(
				`  ${icon} GET  /${plural.padEnd(20)} ${ok ? theme.success(`${code} OK`) : theme.error(code || 'ERR')}`,
			);
		}
	}

	renderPane({ title: 'dev environment', body });
	renderHints([
		{ command: 'codegen dev logs', description: 'Tail application logs' },
		{ command: 'codegen dev logs --docker', description: 'Tail Docker service logs' },
		{ command: 'codegen dev restart', description: 'Restart the NestJS app' },
		{ command: 'codegen dev down', description: 'Stop everything' },
		{ command: '/dev-check', description: 'Run full health check with browser verification' },
		{ command: '/dev-test', description: 'Run test suite + endpoint verification' },
	]);
}

// ---------------------------------------------------------------------------
// summary + hints for NounModule
// ---------------------------------------------------------------------------

async function summary(ctx: Context): Promise<PaneOutput> {
	const pgPort = getPgPort(ctx);
	const redisPort = getRedisPort(ctx);
	const appPort = getAppPort(ctx);

	const pg = checkPostgres(ctx.cwd, pgPort);
	const redis = checkRedis(ctx.cwd, redisPort);
	const app = checkApp(ctx.cwd, appPort);
	const entities = listEntityNames(ctx);

	const running = [pg, redis, app].filter((s) => s.healthy).length;
	const total = 3;

	const body: string[] = [
		'Services:',
		`  ${formatServiceLine(pg)}`,
		`  ${formatServiceLine(redis)}`,
		`  ${formatServiceLine(app)}`,
		'',
		`Entities: ${entities.length > 0 ? `${entities.length} (${entities.join(', ')})` : 'none'}`,
	];

	return {
		title: 'dev environment',
		body,
		footer: `${running}/${total} services healthy`,
	};
}

async function hints(ctx: Context): Promise<Hint[]> {
	const app = checkApp(ctx.cwd, getAppPort(ctx));
	if (!app.healthy) {
		return [
			{ command: 'codegen dev up', description: 'Start dev environment' },
		];
	}
	return [
		{ command: 'codegen dev status', description: 'Show full status dashboard' },
		{ command: 'codegen dev logs', description: 'Tail application logs' },
		{ command: 'codegen dev restart', description: 'Restart the NestJS app' },
		{ command: 'codegen dev down', description: 'Stop everything' },
	];
}

// ---------------------------------------------------------------------------
// NounModule default export
// ---------------------------------------------------------------------------

const devNoun: NounModule = {
	name: 'dev',
	commandClasses: [
		DevUpCommand,
		DevDownCommand,
		DevStatusCommand,
		DevLogsCommand,
		DevRestartCommand,
	] as CommandClass[],
	summary,
	hints,
};

export default devNoun;
