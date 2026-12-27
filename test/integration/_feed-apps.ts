/**
 * `test/fixtures/feeds` generated once for each HTTP target and served (SYNC-2): the app a browser would talk to, over the
 * suite's Postgres and Electric. Each app's sign-in is `Authorization`, with a header for the workspace, read the way that target's
 * apps read who is asking.
 */
import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';

import type { PgTable } from 'drizzle-orm/pg-core';

import type { Feeds } from '../../runtime/sync/open-feed';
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

export interface FeedApp {
	readonly url: string;
	stop(): Promise<unknown>;
}
export interface FeedProject {
	/** Serves it over a database. Its other settings are in the environment by then. */
	serve(databaseUrl: string): Promise<FeedApp>;
	/** What its database holds before Electric first connects: its tables, and its generated `electric.sql`. */
	database(): Promise<ElectricDatabase>;
	/** Its feeds, as it lists them (`<generated>/sync/feeds.ts`). */
	feeds(): Promise<Feeds>;
	/** What `tsc` says of its files: nothing. */
	typeErrors(): string[];
	/** Its folder, removed. */
	remove(): void;
}

/** A project of its own, `project init` first: its runtime is vendored, and its tsconfig is what resolves its imports. */
function generate(target: string | null): string {
	mkdirSync(SCRATCH, { recursive: true });
	const dir = mkdtempSync(join(SCRATCH, 'feeds-'));
	cpSync(join(REPO, 'test/fixtures/feeds'), dir, { recursive: true });
	if (target !== null) appendFileSync(join(dir, 'codegen.config.yaml'), `target: ${target}\n`);
	const cli = (...argv: string[]) => {
		const run = spawnSync('bun', [join(REPO, 'src/cli/index.ts'), ...argv, '--cwd', dir], { cwd: REPO, encoding: 'utf-8' });
		if (run.status !== 0) throw new Error(`${argv.join(' ')} failed (${run.status}):\n${run.stdout}${run.stderr}`);
	};
	cli('project', 'init', '--yes', '--with-tsconfig', '--runtime', 'vendored');
	grantEverything(dir);
	cli('entity', 'new', '--all');
	cli('junction', 'new', '--all');
	return dir;
}

const project = (dir: string, serve: FeedProject['serve']): FeedProject => ({
	serve,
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
function nest(): FeedProject {
	const dir = generate(null);
	return project(dir, async (url) => {
		const { NestFactory } = await import('@nestjs/core');
		process.env.DATABASE_URL = url;
		const { AppModule } = (await import(join(dir, 'src/app.module.ts'))) as { AppModule: new () => unknown };
		const { AUTH_USER_CONTEXT } = (await import(join(dir, 'src/shared/constants/tokens.ts'))) as typeof import('../../runtime/constants/tokens');
		const signIn: IUserContext = {
			getCurrentUserId: async (req) => (req as Asked).headers[USER] ?? '',
			resolveRequester: async (req) => {
				const { [USER]: userId, [WORKSPACE]: tenantId } = (req as Asked).headers;
				return { userId, ...(tenantId === undefined ? {} : { tenantId }) };
			},
		};
		class SignedInApp {}
		const app = await NestFactory.create(
			{ module: SignedInApp, imports: [AppModule], providers: [{ provide: AUTH_USER_CONTEXT, useValue: signIn }] },
			{ logger: ['error', 'warn'] },
		);
		await app.listen(0, '127.0.0.1');
		return { url: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`, stop: () => app.close() };
	});
}

/** Hono: the composed app `project init` writes, and `createApp` with the app's own requester port, served as its `main.ts` does. */
function hono(): FeedProject {
	const dir = generate('{ database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }');
	return project(dir, async (url) => {
		const { serve } = await import('@hono/node-server');
		const { composeApp } = (await import(join(dir, 'src/compose.ts'))) as { composeApp: (o: object) => { start(): Promise<void>; stop(): Promise<void> } };
		const { createApp } = (await import(join(dir, 'src/generated/http.ts'))) as { createApp: (app: unknown, o: object) => { fetch: never } };
		const app = composeApp({ databaseUrl: url });
		await app.start();
		const requester = {
			resolve: async (request: { header(name: string): string | undefined }) => {
				const userId = request.header(USER);
				if (userId === undefined) return { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } };
				const tenantId = request.header(WORKSPACE);
				return { requester: { userId, ...(tenantId === undefined ? {} : { tenantId }) } };
			},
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
export const FEED_PROJECTS: Readonly<Record<'nest' | 'hono', () => FeedProject>> = { nest, hono };
