/**
 * A fixture, `test/fixtures/feeds` unless a suite names its own, generated once for each HTTP target and served (SYNC-2): the
 * app a browser would talk to, over the suite's Postgres and Electric. Each app's sign-in reads two headers, `Authorization` and one for the workspace, where that target's
 * apps read who is asking.
 */
import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';

import type { PgTable } from 'drizzle-orm/pg-core';

import type { Feeds } from '../../runtime/sync/open-feed';
import type { RequesterOutcome } from '../../runtime/requester';
import type { IUserContext } from '../../runtime/user-context';
import { tscGateErrors } from '../smoke/_consumer-errors';
import type { ElectricDatabase } from './_electric';
import { grantEverything } from '../_grant-everything';

const REPO = resolve(import.meta.dir, '../..');
const SCRATCH = join(REPO, 'test/tmp');

/** Who asks, as both apps read it: `Authorization` holds the user's id, as a real app's would hold what says so. */
export const USER = 'authorization';
export const WORKSPACE = 'x-workspace';

type Asked = { readonly headers: Readonly<Record<string, string | undefined>> };

/** The app's sign-in: who a request is from, by what its two headers say. Asked on every request. */
export type SignIn = (user: string | undefined, workspace: string | undefined) => RequesterOutcome;

export const NOT_SIGNED_IN: RequesterOutcome = { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } };
/** Whoever the headers name, in the workspace they name. */
const asTheySay: SignIn = (userId, tenantId) =>
	userId === undefined ? NOT_SIGNED_IN : { requester: { userId, ...(tenantId === undefined ? {} : { tenantId }) } };

export interface FeedApp {
	readonly url: string;
	stop(): Promise<unknown>;
}
export interface FeedProject {
	/** Where it was generated, for a suite that serves it from a process of its own. */
	readonly dir: string;
	/** Serves it over a database. Its other settings are in the environment by then. */
	serve(databaseUrl: string, signIn?: SignIn): Promise<FeedApp>;
	/** Its generated frontend. */
	readonly frontend: string;
	/** What its database holds before Electric first connects: its tables, and its generated `electric.sql`. */
	database(): Promise<ElectricDatabase>;
	/** Its feeds, as it lists them (`<generated>/sync/feeds.ts`). */
	feeds(): Promise<Feeds>;
	/** What `tsc` says of its files: nothing. */
	typeErrors(): string[];
	/** Its folder, removed. */
	remove(): void;
}

/** The projects of `test/fixtures` that these suites generate. */
export type FeedFixture = 'feeds' | 'feeds-and-rest' | 'feeds-custom-fields' | 'feeds-fields-live';

/** A project of its own, `project init` first: its runtime is vendored, and its tsconfig is what resolves its imports. */
function generate(fixture: FeedFixture, target: string | null): string {
	mkdirSync(SCRATCH, { recursive: true });
	const dir = mkdtempSync(join(SCRATCH, 'feeds-'));
	cpSync(join(REPO, 'test/fixtures', fixture), dir, { recursive: true });
	if (target !== null) appendFileSync(join(dir, 'codegen.config.yaml'), `target: ${target}\n`);
	const cli = (...argv: string[]) => {
		const run = spawnSync('bun', [join(REPO, 'src/cli/index.ts'), ...argv, '--cwd', dir], { cwd: REPO, encoding: 'utf-8' });
		if (run.status !== 0) throw new Error(`${argv.join(' ')} failed (${run.status}):\n${run.stdout}${run.stderr}`);
	};
	cli('project', 'init', '--yes', '--with-tsconfig', '--runtime', 'vendored');
	grantEverything(dir);
	cli('entity', 'new', '--all');
	if (existsSync(join(dir, 'junctions'))) cli('junction', 'new', '--all');
	return dir;
}

const project = (dir: string, serve: FeedProject['serve']): FeedProject => ({
	dir,
	serve,
	frontend: join(dir, 'apps/frontend/src/generated'),
	async database() {
		const schema = (await import(join(dir, 'src/generated/schema.ts'))) as Record<string, PgTable>;
		const { generateDrizzleJson, generateMigration } = await import('drizzle-kit/api-postgres');
		return {
			ddl: await generateMigration(await generateDrizzleJson({}), await generateDrizzleJson({ ...schema })),
			electricSql: readFileSync(join(dir, 'src/generated/sync/electric.sql'), 'utf-8'),
		};
	},
	feeds: async () => ((await import(join(dir, 'src/generated/sync/feeds.ts'))) as { FEEDS: Feeds }).FEEDS,
	typeErrors() {
		const tsc = spawnSync('bunx', ['tsc', '--noEmit', '--skipLibCheck', '-p', dir], { cwd: dir, encoding: 'utf-8' });
		return tscGateErrors({ code: tsc.status, output: tsc.stdout + tsc.stderr }, dir);
	},
	remove: () => rmSync(dir, { recursive: true, force: true }),
});

/** Nest: the `AppModule` that `project init` writes, and the app's own sign-in beside it. */
function nest(fixture: FeedFixture = 'feeds'): FeedProject {
	const dir = generate(fixture, null);
	return project(dir, async (url, signIn = asTheySay) => {
		const { NestFactory } = await import('@nestjs/core');
		process.env.DATABASE_URL = url;
		const { AppModule } = (await import(join(dir, 'src/app.module.ts'))) as { AppModule: new () => unknown };
		const { AUTH_USER_CONTEXT } = (await import(join(dir, 'src/shared/constants/tokens.ts'))) as typeof import('../../runtime/constants/tokens');
		// Nest's port has no word for a refusal: whoever is refused is nobody.
		const users: IUserContext = {
			getCurrentUserId: async (req) => (req as Asked).headers[USER] ?? '',
			resolveRequester: async ({ headers }: Asked) => {
				const outcome = signIn(headers[USER], headers[WORKSPACE]);
				return 'requester' in outcome ? outcome.requester : {};
			},
		};
		class SignedInApp {}
		const app = await NestFactory.create(
			{ module: SignedInApp, imports: [AppModule], providers: [{ provide: AUTH_USER_CONTEXT, useValue: users }] },
			{ logger: ['error', 'warn'] },
		);
		await app.listen(0, '127.0.0.1');
		return { url: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`, stop: () => app.close() };
	});
}

/** Hono: the composed app `project init` writes, and `createApp` with the app's own requester port, served as its `main.ts` does. */
function hono(fixture: FeedFixture = 'feeds'): FeedProject {
	const dir = generate(fixture, '{ database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }');
	return project(dir, async (url, signIn = asTheySay) => {
		const { serve } = await import('@hono/node-server');
		const { composeApp } = (await import(join(dir, 'src/compose.ts'))) as { composeApp: (o: object) => { start(): Promise<void>; stop(): Promise<void> } };
		const { createApp } = (await import(join(dir, 'src/generated/http.ts'))) as { createApp: (app: unknown, o: object) => { fetch: never } };
		const app = composeApp({ databaseUrl: url });
		await app.start();
		const requester = {
			resolve: async (request: { header(name: string): string | undefined }) => signIn(request.header(USER), request.header(WORKSPACE)),
		};
		const server = await new Promise<ReturnType<typeof serve>>((ready) => {
			const s: ReturnType<typeof serve> = serve({ fetch: createApp(app, { listenOn: '127.0.0.1', requester }).fetch, port: 0, hostname: '127.0.0.1' }, () => ready(s));
		});
		return {
			url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			async stop() {
				(server as { closeAllConnections?: () => void }).closeAllConnections?.();
				await new Promise((closed) => server.close(closed));
				await app.stop();
			},
		};
	});
}

/** One per HTTP target that serves feeds. */
export const FEED_PROJECTS: Readonly<Record<'nest' | 'hono', (fixture?: FeedFixture) => FeedProject>> = { nest, hono };
