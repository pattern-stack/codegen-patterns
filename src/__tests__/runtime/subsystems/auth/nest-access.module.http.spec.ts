/**
 * The boundary `AccessModule` installs (ACCESS-2b-2), over real HTTP on Express and Fastify, with the real guard and filter:
 * every request is entered as whoever signed in, with their grants, or as nobody, before anything of the app's runs. Whatever
 * context a request started in, nothing of it is left (the requester fix), and the code that finds out who is asking runs as
 * the app itself.
 */
import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Catch, Controller, Get, Injectable, Module, Post, RequestMethod, Scope, UnauthorizedException, type ArgumentsHost, type CanActivate, type ExceptionFilter, type INestApplication, type MiddlewareConsumer } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { ExpressAdapter } from '@nestjs/platform-express';
import type { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Access, type GrantResolver } from '../../../../../runtime/access';
import {
	enterRequest,
	getTenantId,
	isTheAppItself,
	namesNobody,
	NO_TENANT,
	NOBODY,
	requireRequester,
	systemActor,
	tryGetRequester,
	withAllTenants,
	withRequester,
	withTenantScope,
	type RequesterContext,
} from '../../../../../runtime/base-classes/tenant-context';
import { ACCESS, AUTH_USER_CONTEXT, REQUESTER_OF } from '../../../../../runtime/constants/tokens';
import { ForbiddenError } from '../../../../../runtime/errors';
import { getLoggerFactory, setLoggerFactory } from '../../../../../runtime/logger';
import { AccessModule, assertSignIn, type RequesterOf } from '../../../../../runtime/nest-access.module';
import { KnownErrorsModule } from '../../../../../runtime/nest-error-filter';
import { AuthModule, Public } from '../../../../../runtime/subsystems/auth';
import type { IUserContext } from '../../../../../runtime/user-context';
import { ADAPTERS, type AdapterName } from './_oauth-app';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOLDS = { member: { 'task.read': ['tenant'] }, system: { 'key.read': ['tenant'] } };
const ROLES = { source: 'config', grants: HOLDS, defaultRole: 'member', tenants: true } as const;

/** Throws with no header (a plain error), and finds nobody for `bad`. */
const byBearer: IUserContext = {
	async getCurrentUserId(req) {
		const auth = (req as IncomingMessage).headers.authorization;
		if (!auth) throw new Error('missing Authorization header');
		const token = auth.replace(/^Bearer\s+/i, '');
		return token === 'bad' ? '' : `user-${token}`;
	},
};
/** A sign-in that answers this, whoever asks. */
const saying = (requester: () => unknown): IUserContext => ({ getCurrentUserId: async () => 'ann', resolveRequester: async () => requester() as RequesterContext });

/** Whoever the request before was: what a runtime or a library that leaks a context would start this one inside. */
const SOMEBODY: RequesterContext = { userId: 'user-somebody', organizationId: null, tenantId: 't-somebody', roles: ['owner'] };

/** What a requester looks like from outside: its grants listed. */
const seen = () => {
	const requester = tryGetRequester();
	if (!requester) return null;
	const { grants, ...rest } = requester;
	return { ...rest, holds: grants ? [...grants.keys()] : 'never resolved' };
};
const NOBODY_SEEN = { roles: [], holds: [] };
const ALICE = { userId: 'user-alice', organizationId: null, roles: ['member'], holds: ['task.read'] };
async function found() {
	const before = seen();
	await delay(1);
	return { before, after: seen() };
}
const twice = (requester: unknown) => ({ before: requester, after: requester });

/** How often the guarded handler ran. */
let reached = 0;
/** What a guard of the app's own saw, before the handler. */
const guardSaw: unknown[] = [];
@Injectable()
class NotingGuard implements CanActivate {
	canActivate() {
		guardSaw.push(seen());
		return true;
	}
}

@Controller()
class WhoController {
	private readonly access = new Access<'task.read'>();
	@Get('guarded') guarded() {
		reached += 1;
		return found();
	}
	@Public() @Get('open') open() {
		return found();
	}
	@Public() @Post('open') sent() {
		return found();
	}
	@Public() @Get('slow') async slow() {
		await delay(15);
		return seen();
	}
	@Public() @Get('needs-read') needsRead() {
		this.access.require('task.read');
		return { ok: true };
	}
	@Public() @Get('tenant') tenant() {
		return { tenant: getTenantId('TaskRepository') };
	}
}

type Step = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

/** A session middleware, as an app adds one: the cookie's session is on the request from here on. */
const session: Step = (req, _res, next) => {
	const id = /sid=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
	Object.assign(req, { session: id ? { user: { id } } : {} });
	setTimeout(next, 1);
};
type WithSession = { session: { user?: { id: string } } };
/** Reads the session as `IUserContext`'s own guide does: it throws where there is no session yet. Ann is of tenant `a`, nobody else is of any. */
const bySession: IUserContext = {
	getCurrentUserId: async (req) => (req as WithSession).session.user?.id ?? '',
	resolveRequester: async (req) => {
		const id = (req as WithSession).session.user?.id;
		return { ...(id ? { userId: id } : {}), ...(id === 'ann' ? { tenantId: 'a' } : {}) };
	},
};

for (const adapter of Object.keys(ADAPTERS) as AdapterName[]) {
	describe(`every request is somebody or nobody (Nest on ${adapter})`, () => {
		let app: INestApplication | undefined;
		const logged: { level: string; line: string }[] = [];
		const boundBefore = getLoggerFactory();
		beforeEach(() => {
			logged.length = 0;
			guardSaw.length = 0;
			const none = () => {};
			const note = (level: string) => (...said: unknown[]) => void logged.push({ level, line: said.map(String).join(' ') });
			setLoggerFactory(() => ({ debug: none, log: none, error: note('error'), warn: note('warn') }));
		});
		afterEach(async () => {
			setLoggerFactory(boundBefore);
			await app?.close();
			app = undefined;
		});

		/** What the sign-in ran as, for each time it was asked. */
		let askedAs: { app: boolean; tenant: unknown; holds: string[] }[] = [];
		const noted = (users: IUserContext): IUserContext => {
			const note = () => askedAs.push({ app: isTheAppItself(requireRequester()), tenant: requireRequester().tenantId, holds: [...requireRequester().grants!.keys()] });
			return {
				getCurrentUserId: async (req) => (note(), users.getCurrentUserId(req)),
				...(users.resolveRequester ? { resolveRequester: async (req: unknown) => (note(), users.resolveRequester!(req)) } : {}),
			};
		};

		interface Options {
			users?: IUserContext | null;
			/** The context every request starts in: a server that listens inside one. */
			inside?: RequesterContext;
			/** Handlers and steps of the app's own, mounted in `main.ts` after `NestFactory.create`. */
			main?: Step[];
			testing?: boolean;
			signIn?: boolean;
			/** Middleware the app's own AppModule configures. */
			configured?: Step[];
			/** A module of its own that sets the session up: imported after `AccessModule`, or by another module before it. */
			sessionModule?: 'after' | 'nested';
			prefix?: string;
			on?: ExpressAdapter;
			filter?: ExceptionFilter;
		}
		async function start({ users = byBearer, inside, main = [], testing = false, signIn = true, configured = [], sessionModule, prefix, filter, on = ADAPTERS[adapter]() as ExpressAdapter }: Options = {}): Promise<INestApplication> {
			askedAs = [];
			@Module({})
			class SessionModule {
				configure(consumer: MiddlewareConsumer) {
					consumer.apply(session).forRoutes('*');
				}
			}
			@Module({ imports: [SessionModule] })
			class NestingModule {}
			@Module({
				imports: [
					...(sessionModule === 'nested' ? [NestingModule] : []),
					KnownErrorsModule,
					AccessModule.forRoot(ROLES),
					...(signIn ? [AuthModule.forRoot({ encryptionKey: { useValue: {} } as never })] : []),
					...(sessionModule === 'after' ? [SessionModule] : []),
				],
				controllers: [WhoController],
				providers: [{ provide: APP_GUARD, useClass: NotingGuard }, ...(users ? [{ provide: AUTH_USER_CONTEXT, useValue: noted(users) }] : [])],
			})
			class AppModule {
				configure(consumer: MiddlewareConsumer) {
					for (const step of configured) consumer.apply(step).forRoutes('*');
				}
			}
			const nest = testing
				? (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication(on, { logger: false })
				: await NestFactory.create(AppModule, on, { logger: false, abortOnError: false });
			if (prefix) nest.setGlobalPrefix(prefix, { exclude: [{ path: 'open', method: RequestMethod.GET }] });
			app = nest;
			if (filter) nest.useGlobalFilters(filter);
			for (const step of main) nest.use(step);
			const listen = () => nest.listen(0, '127.0.0.1');
			await (inside ? withRequester(inside, listen) : listen());
			return nest;
		}
		async function ask(path: string, { token, sid, method = 'GET' }: { token?: string; sid?: string; method?: string } = {}) {
			const { port } = app!.getHttpServer().address() as AddressInfo;
			const res = await fetch(`http://127.0.0.1:${port}/${path}`, {
				method,
				headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(sid ? { cookie: `sid=${sid}` } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
				...(method === 'POST' ? { body: '{"a":1}' } : {}),
			});
			return { status: res.status, body: await res.json() };
		}
		const UNAUTHENTICATED = {
			status: 401,
			body: { statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'nobody is signed in, and this needs somebody who is: sign in, then try again' },
		};

		for (const testing of [false, true]) {
			const where = testing ? ' (a testing module)' : '';
			it(`the guard, the handler and the filter see whoever signed in, with their grants${where}`, async () => {
				await start({ testing });
				expect(await ask('guarded', { token: 'alice' })).toEqual({ status: 200, body: twice(ALICE) });
				expect(guardSaw).toEqual([ALICE]);
				expect((await ask('needs-read', { token: 'alice' })).status).toBe(200);
				// The filter's answer goes by who was asking: signed in, and in no workspace.
				expect(await ask('tenant', { token: 'alice' })).toMatchObject({ status: 400, body: { code: 'workspace_required' } });
			});

			it(`with nobody signed in: 401 on a guarded route, nobody on a public one, and what needs somebody is a 401 there${where}`, async () => {
				await start({ testing });
				for (const token of [undefined, 'bad']) {
					expect(await ask('guarded', { token })).toEqual(UNAUTHENTICATED);
					expect(await ask('open', { token })).toEqual({ status: 200, body: twice(NOBODY_SEEN) });
					expect(await ask('open', { token, method: 'POST' })).toEqual({ status: 201, body: twice(NOBODY_SEEN) });
					expect(await ask('tenant', { token })).toEqual(UNAUTHENTICATED);
					expect(await ask('needs-read', { token })).toMatchObject({ status: 401, body: { code: 'unauthenticated' } });
				}
			});

			it(`a request enters once: the sign-in is asked once${where}`, async () => {
				await start({ testing });
				await ask('open', { token: 'alice' });
				expect(askedAs).toHaveLength(1);
			});
		}

		it('a handler mounted in main.ts, after NestFactory.create, has the requester too', async () => {
			const mounted: Step = (req, res, next) => {
				if (req.url !== '/mounted') return next();
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify(seen()));
			};
			await start({ main: [mounted] });
			expect((await ask('mounted', { token: 'alice' })).body).toEqual(ALICE);
			expect((await ask('mounted')).body).toEqual(NOBODY_SEEN);
		});

		it('requests at once each keep their own', async () => {
			await start();
			const tokens = Array.from({ length: 30 }, (_, i) => ['alice', 'bob', undefined][i % 3]);
			const answers = await Promise.all(tokens.map((token) => ask('slow', { token })));
			expect(answers.map((a) => (a.body as { userId?: string }).userId)).toEqual(tokens.map((token) => token && `user-${token}`) as string[]);
		});

		it('the sign-in runs as the app itself, in no tenant, with what `system` holds', async () => {
			await start({ inside: SOMEBODY });
			await ask('guarded', { token: 'alice' });
			expect(askedAs).toEqual([{ app: true, tenant: undefined, holds: ['key.read'] }]);
		});

		it("a server that listens inside a requester: no request is that requester, the app's own included", async () => {
			for (const inside of [{ ...SOMEBODY, actedBy: 'an-admin' }, systemActor(null)]) {
				await start({ inside });
				expect(await ask('open')).toEqual({ status: 200, body: twice(NOBODY_SEEN) });
				expect(await ask('guarded')).toEqual(UNAUTHENTICATED);
				expect(await ask('open', { token: 'bad' })).toEqual({ status: 200, body: twice(NOBODY_SEEN) });
				expect(await ask('guarded', { token: 'alice' })).toEqual({ status: 200, body: twice(ALICE) });
				await app!.close();
			}
		});

		it('says so once, not for each request, and names nobody; and never where every request starts with none', async () => {
			await start({ inside: SOMEBODY });
			for (const token of ['bad', 'alice', 'bad']) await ask('open', { token });
			expect(logged).toHaveLength(1);
			expect(logged[0]!.line).toContain('a request arrived with a requester already set, and it was dropped');
			expect(logged[0]!.line).toContain('was called inside one');
			for (const personal of ['somebody', 'alice', 'owner', 'Bearer']) expect(logged[0]!.line).not.toContain(personal);
			await app!.close();
			logged.length = 0;
			await start({ main: [hostTenant] });
			for (const token of ['bad', 'alice', 'bad']) await ask('open', { token });
			expect(logged).toEqual([]);
		});

		it('a sign-in that throws means nobody: logged, unless it is a 401', async () => {
			for (const [thrown, lines] of [[new Error('the database is down'), 1], [new UnauthorizedException(), 0], [new ForbiddenError('no'), 1]] as const) {
				logged.length = 0;
				await start({ users: saying(() => { throw thrown; }) });
				expect(await ask('open')).toEqual({ status: 200, body: twice(NOBODY_SEEN) });
				expect([thrown.message, logged.length]).toEqual([thrown.message, lines]);
				await app!.close();
			}
		});

		it("a sign-in's failed query is logged without its parameters: they are somebody's credentials", async () => {
			const failed = Object.assign(new Error('Failed query: select … params: sk_live_1', { cause: new Error('connect ECONNREFUSED') }), { params: ['sk_live_1'] });
			await start({ users: saying(() => { throw failed; }) });
			await ask('open');
			expect(logged).toHaveLength(1);
			expect(logged[0]!.line).toContain('ECONNREFUSED');
			expect(logged[0]!.line).not.toContain('sk_live_1');
		});

		it('one that names nobody is nobody, with nothing of what it did say; a key with a role and no person is somebody', async () => {
			for (const said of [undefined, null, {}, { tenantId: 't' }, { userId: '', roles: [] }, { userId: ' ', roles: ['', '\t'] }]) {
				await start({ users: saying(() => said) });
				expect([said, await ask('open')]).toEqual([said, { status: 200, body: twice(NOBODY_SEEN) }]);
				await app!.close();
			}
			// The same rule for a sign-in that says an id and nothing else.
			for (const id of ['', ' ']) {
				await start({ users: { getCurrentUserId: async () => id } });
				expect([id, await ask('guarded'), (await ask('open')).body.after.holds]).toEqual([id, UNAUTHENTICATED, []]);
				await app!.close();
			}
			await start({ users: saying(() => ({ roles: ['member'], tenantId: 't' })) });
			expect(await ask('guarded')).toEqual({ status: 200, body: twice({ roles: ['member'], tenantId: 't', holds: ['task.read'] }) });
		});

		it('one that returns the role `system`, or the kind, holds nothing from either; a copy of the actor it runs as is a person', async () => {
			await start({ users: saying(() => ({ userId: 'mal', roles: ['system'], kind: 'system' })) });
			expect((await ask('guarded')).body.after.holds).toEqual([]);
			expect(logged.map((l) => l.line).join()).toContain("the role 'system' is the app's own work's");
			await app!.close();
			await start({ users: saying(() => ({ ...requireRequester(), userId: 'ann', roles: ['system', 'member'] })) });
			expect((await ask('guarded')).body.after).toEqual({ organizationId: null, userId: 'ann', roles: ['member'], holds: ['task.read'] });
			await app!.close();
			await start({ users: saying(() => requireRequester()) });
			expect(await ask('guarded')).toEqual(UNAUTHENTICATED);
		});

		it("one that says somebody has no roles gives them none, never the app's default role: `[]` on a copy, and an untyped `null`", async () => {
			const answers: (() => object)[] = [() => ({ ...requireRequester(), userId: 'ann', roles: [] }), () => ({ ...requireRequester(), userId: 'ann', roles: null }), () => ({ userId: 'ann', roles: null })];
			for (const [i, answer] of answers.entries()) {
				await start({ users: saying(answer) });
				expect([i, (await ask('guarded')).body.after]).toMatchObject([i, { userId: 'ann', roles: [], holds: [] }]);
				await app!.close();
			}
		});

		it('a blank tenant is none: what is in one asks for a workspace, a 400', async () => {
			await start({ users: saying(() => ({ userId: 'ann', tenantId: ' ' })) });
			expect((await ask('guarded')).body.after).toEqual({ userId: 'ann', roles: ['member'], holds: ['task.read'] });
			expect(await ask('tenant')).toMatchObject({ status: 400, body: { code: 'workspace_required' } });
		});

		it("a tenant that is a run's word for none is a 400, before any route", async () => {
			await start({ users: saying(() => ({ userId: 'ann', tenantId: NO_TENANT })) });
			for (const path of ['open', 'guarded']) expect([path, await ask(path)]).toMatchObject([path, { status: 400, body: { code: 'bad-workspace' } }]);
		});

		it('and what answers that 400 runs as nobody, never as whoever the server was started by', async () => {
			const filterSaw: unknown[] = [];
			@Catch()
			class NotingFilter implements ExceptionFilter {
				catch(_err: unknown, host: ArgumentsHost) {
					filterSaw.push(seen());
					const res = host.switchToHttp().getResponse<{ raw?: ServerResponse } & ServerResponse>();
					(res.raw ?? res).end('{}');
				}
			}
			await start({ users: saying(() => ({ userId: 'ann', tenantId: NO_TENANT })), inside: SOMEBODY, filter: new NotingFilter() });
			await ask('open');
			expect(filterSaw).toEqual([NOBODY_SEEN]);
		});

		/** The app's own tenant step, as the changelog and `docs/consumer/auth.md` print it: the tenant is the host's. */
		const hostTenant = (_req: unknown, _res: unknown, next: () => void) => {
			const requester = requireRequester();
			if (namesNobody(requester)) void enterRequest({ ...requester, tenantId: 'host-b' }, next);
			else next();
		};
		const membersOfA: IUserContext = { ...byBearer, resolveRequester: async (req) => ({ userId: await byBearer.getCurrentUserId(req), tenantId: 'a' }) };

		it("an app's own tenant step: a stranger on a public route gets the host's tenant and nothing else, and still can't sign in by it", async () => {
			await start({ users: membersOfA, main: [hostTenant] });
			expect(await ask('open')).toEqual({ status: 200, body: twice({ ...NOBODY_SEEN, tenantId: 'host-b' }) });
			expect(await ask('tenant')).toEqual({ status: 200, body: { tenant: 'host-b' } });
			expect(await ask('guarded')).toEqual(UNAUTHENTICATED);
			expect((await ask('needs-read')).status).toBe(401);
		});

		it("an app's own tenant step: a member of one tenant on another's host stays in their own", async () => {
			await start({ users: membersOfA, main: [hostTenant] });
			for (const path of ['open', 'guarded']) {
				expect(await ask(path, { token: 'alice' })).toEqual({ status: 200, body: twice({ userId: 'user-alice', tenantId: 'a', roles: ['member'], holds: ['task.read'] }) });
			}
		});

		it('a sign-in that reads a tenant-scoped table enters its tenant itself; without it, it finds nobody', async () => {
			const readUser = async (req: unknown) => `${await byBearer.getCurrentUserId(req)} of ${getTenantId('UserRepository')}`;
			await start({ users: { getCurrentUserId: (req) => withTenantScope('host-b', () => readUser(req)) } });
			expect((await ask('guarded', { token: 'alice' })).body.after.userId).toBe('user-alice of host-b');
			await app!.close();
			await start({ users: { getCurrentUserId: readUser } });
			expect((await ask('guarded', { token: 'alice' })).status).toBe(401);
		});

		const BOB = { userId: 'bob', roles: ['member'], holds: ['task.read'] };
		const ANN_OF_A = { userId: 'ann', tenantId: 'a', roles: ['member'], holds: ['task.read'] };
		const SESSIONS: [string, Options][] = [
			['app.use in main.ts', { main: [session] }],
			["AppModule's own configure()", { configured: [session] }],
			// On Fastify, Nest itself refuses `app.use` on a testing module's app before `init()`.
			...(adapter === 'Express' ? [['app.use in main.ts, a testing module', { main: [session], testing: true }] as [string, Options]] : []),
			["AppModule's own configure(), a testing module", { configured: [session], testing: true }],
		];
		for (const [where, options] of SESSIONS) {
			it(`a sign-in that reads a session finds its person: ${where}`, async () => {
				await start({ users: bySession, ...options });
				expect(await ask('guarded', { sid: 'bob' })).toEqual({ status: 200, body: twice(BOB) });
				expect(guardSaw).toEqual([BOB]);
				expect(await ask('open', { sid: 'bob', method: 'POST' })).toEqual({ status: 201, body: twice(BOB) });
				expect((await ask('needs-read', { sid: 'bob' })).status).toBe(200);
				expect(await ask('guarded')).toEqual(UNAUTHENTICATED);
				expect(await ask('open')).toEqual({ status: 200, body: twice(NOBODY_SEEN) });
				// It threw at the first ask of each of them, before there was a session.
				expect(logged).toEqual([]);
			});
		}

		// Not what an app wants: what Nest's order gives it. A release of Nest that changes the order turns this red, and then the
		// guide ("A session or parsed cookies on Nest") can say more.
		for (const [where, sessionModule] of [['a module imported after AccessModule', 'after'], ['a module inside another one, before it', 'nested']] as const) {
			it(`a session set up in ${where} comes too late: its person is a 401`, async () => {
				await start({ users: bySession, sessionModule });
				expect(await ask('guarded', { sid: 'bob' })).toEqual(UNAUTHENTICATED);
				expect(askedAs).toHaveLength(2);
			});
		}

		/** Knows the admin by a header, and reads from the session whom they act as. */
		const actingBySession: IUserContext = {
			getCurrentUserId: byBearer.getCurrentUserId,
			resolveRequester: async (req) => {
				const admin = await byBearer.getCurrentUserId(req);
				const { session } = req as Partial<WithSession>;
				if (session === undefined) throw new Error('no session yet: ask again');
				return session.user ? { userId: session.user.id, roles: ['member'], actedBy: admin } : { userId: admin, roles: ['admin'] };
			},
		};
		it('a sign-in that names an admin by a header and reads whom they act as from a session: it throws while there is none, and the request is that person', async () => {
			await start({ users: actingBySession, main: [session] });
			const ben = { userId: 'ben', roles: ['member'], actedBy: 'user-admin', holds: ['task.read'] };
			for (const path of ['guarded', 'open']) expect(await ask(path, { token: 'admin', sid: 'ben' })).toEqual({ status: 200, body: twice(ben) });
			expect(guardSaw).toEqual([ben, ben]);
			expect(logged).toEqual([]);
		});

		it('with a global prefix too, on a route under it and on one it excludes', async () => {
			await start({ users: bySession, main: [session], prefix: 'api' });
			expect(await ask('api/guarded', { sid: 'bob' })).toEqual({ status: 200, body: twice(BOB) });
			expect(await ask('open', { sid: 'bob' })).toEqual({ status: 200, body: twice(BOB) });
			expect(await ask('api/guarded')).toEqual(UNAUTHENTICATED);
		});

		it('the sign-in is asked twice at most, as the app itself each time, and once for somebody it knows at once', async () => {
			await start({ users: bySession, main: [session], inside: SOMEBODY });
			for (const sid of ['bob', undefined]) {
				askedAs = [];
				await ask('open', { sid });
				expect(askedAs).toEqual([1, 2].map(() => ({ app: true, tenant: undefined, holds: ['key.read'] })));
			}
			await app!.close();
			await start({ main: [session] });
			await ask('open', { token: 'alice' });
			expect(askedAs).toHaveLength(1);
		});

		it("a session's person on another tenant's host: never a member of it", async () => {
			await start({ users: bySession, main: [session, hostTenant] });
			for (const path of ['open', 'guarded']) {
				expect(await ask(path, { sid: 'bob' })).toEqual({ status: 200, body: twice(BOB) });
				expect(await ask(path, { sid: 'ann' })).toEqual({ status: 200, body: twice(ANN_OF_A) });
			}
			expect(await ask('tenant', { sid: 'bob' })).toMatchObject({ status: 400, body: { code: 'workspace_required' } });
			expect(await ask('tenant', { sid: 'ann' })).toEqual({ status: 200, body: { tenant: 'a' } });
			// And nobody keeps what the host gave them, on a public route.
			expect(await ask('tenant')).toEqual({ status: 200, body: { tenant: 'host-b' } });
			expect(await ask('open')).toEqual({ status: 200, body: twice({ ...NOBODY_SEEN, tenantId: 'host-b' }) });
			expect(await ask('guarded')).toEqual(UNAUTHENTICATED);
		});

		it("somebody a step of the app's own entered stays: the sign-in isn't asked again", async () => {
			const robot: Step = (_req, _res, next) => void enterRequest({ roles: ['robot'], tenantId: 'r' }, next);
			await start({ users: bySession, main: [session, robot] });
			expect((await ask('guarded', { sid: 'ann' })).body.after).toEqual({ roles: ['robot'], tenantId: 'r', holds: 'never resolved' });
			expect(askedAs).toHaveLength(1);
			expect(logged).toEqual([]);
		});

		it('who is really there, once said, stays: through a step built from parts, and when the person is found after it', async () => {
			const says: Step = (_req, _res, next) => void enterRequest({ ...requireRequester(), actedBy: 'an-admin' }, next);
			const fromParts: Step = (_req, _res, next) => {
				const { userId, roles, grants } = requireRequester();
				void enterRequest({ userId, roles, grants, tenantId: 'of-the-step' }, next);
			};
			await start({ main: [says, fromParts] });
			const { organizationId: _none, ...alice } = ALICE;
			expect((await ask('guarded', { token: 'alice' })).body).toEqual(twice({ ...alice, tenantId: 'of-the-step', actedBy: 'an-admin' }));
			await app!.close();
			// Said while the request is still nobody's: the session's person is found by the second ask, after the step.
			await start({ users: bySession, main: [session, says] });
			expect((await ask('guarded', { sid: 'bob' })).body).toEqual(twice({ ...BOB, actedBy: 'an-admin' }));
		});

		it('what the sign-in throws is said once for each request nobody signed, and never for one somebody did', async () => {
			const down: IUserContext = { getCurrentUserId: async (req) => { if (req && (req as WithSession).session?.user) return 'bob'; throw new Error('the database is down'); } };
			await start({ users: down, main: [session] });
			for (let i = 0; i < 3; i++) await ask('open', { sid: 'bob' });
			expect(logged).toEqual([]);
			await ask('open');
			await ask('guarded');
			await delay(20);
			expect(logged.map((l) => l.line.includes('the database is down'))).toEqual([true, true]);
			// The last answer's own error is what is said.
			await app!.close();
			logged.length = 0;
			await start({ users: { getCurrentUserId: async () => { throw new Error(`ask ${askedAs.length}`); } } });
			await ask('open');
			await delay(20);
			expect(logged.map((l) => /ask \d/.exec(l.line)?.[0])).toEqual(['ask 2']);
		});

		it('a handler mounted in main.ts comes before the second ask: a session names nobody there, and a sign-in that fails is said once', async () => {
			const mounted: Step = (req, res, next) => (req.url === '/mounted' ? void res.end(JSON.stringify(seen())) : next());
			await start({ users: bySession, main: [session, mounted] });
			expect((await ask('mounted', { sid: 'bob' })).body).toEqual(NOBODY_SEEN);
			for (let i = 0; i < 50 && logged.length === 0; i++) await delay(5);
			expect(logged).toHaveLength(1);
			expect((await ask('open', { sid: 'bob' })).body).toEqual(twice(BOB));
			await delay(20);
			expect(logged).toHaveLength(1);
		});

		it('unless the session is on the adapter before NestFactory.create, as the guide prints it', async () => {
			const on = ADAPTERS[adapter]() as ExpressAdapter;
			if (adapter === 'Express') on.use(session);
			else {
				// What a Fastify session plugin does, and the hook that hands its session to the raw request.
				const plugin = async (fastify: { addHook(name: string, hook: (request: { raw: IncomingMessage; session?: unknown }) => Promise<void>): void }) => {
					fastify.addHook('onRequest', async (request) => void (request.session = { user: { id: 'bob' } }));
				};
				await (on as unknown as FastifyAdapter).register(Object.assign(plugin, { [Symbol.for('skip-override')]: true }) as never);
				(on as unknown as FastifyAdapter).getInstance().addHook('onRequest', async (request) => {
					Object.assign(request.raw, { session: (request as unknown as WithSession).session });
				});
			}
			const mounted: Step = (req, res, next) => (req.url === '/mounted' ? void res.end(JSON.stringify(seen())) : next());
			await start({ users: bySession, on, main: [mounted] });
			expect((await ask('mounted', { sid: 'bob' })).body).toEqual(BOB);
			expect(await ask('guarded', { sid: 'bob' })).toEqual({ status: 200, body: twice(BOB) });
			expect(askedAs).toHaveLength(2);
		});

		it("a session's tenant that is a run's word for none is a 400 at the second ask too", async () => {
			const users: IUserContext = { ...bySession, resolveRequester: async (req) => ({ userId: (req as WithSession).session.user!.id, tenantId: NO_TENANT }) };
			await start({ users, main: [session] });
			for (const path of ['open', 'guarded']) expect([path, await ask(path, { sid: 'bob' })]).toMatchObject([path, { status: 400, body: { code: 'bad-workspace' } }]);
		});

		/** A sign-in that starts from the actor it runs as, in each way the review found, for a stranger. */
		const COPIES: Record<string, () => unknown> = {
			'a copy': () => ({ ...requireRequester() }),
			'a copy with an empty id': () => ({ ...requireRequester(), userId: '' }),
			'a copy with a null id': () => ({ ...requireRequester(), userId: null }),
			"a copy with the app's own id": () => ({ ...requireRequester(), userId: requireRequester().userId }),
			'a copy through JSON': () => JSON.parse(JSON.stringify(requireRequester())),
			'a copy through JSON with a null id': () => ({ ...JSON.parse(JSON.stringify(requireRequester())), userId: null }),
			'a copy made inside withAllTenants': () => withAllTenants(() => ({ ...requireRequester() })),
		};
		for (const [copy, said] of Object.entries(COPIES)) {
			it(`${copy} of the actor a sign-in runs as is nobody: a 401 on a guarded route before the handler, and nothing of the app's on a public one`, async () => {
				await start({ users: { getCurrentUserId: async () => '', resolveRequester: async () => (await said()) as RequesterContext } });
				reached = 0;
				expect(await ask('guarded')).toEqual(UNAUTHENTICATED);
				expect(reached).toBe(0);
				expect(await ask('open')).toEqual({ status: 200, body: twice(NOBODY_SEEN) });
				expect(await ask('tenant')).toEqual(UNAUTHENTICATED);
				expect((await ask('needs-read')).status).toBe(401);
			});
		}

		it('an app with no sign-in: every request is nobody, also in a server that listens inside a requester; assertSignIn refuses to serve it, and lets one with a sign-in through', async () => {
			const open = await start({ users: null, signIn: false, inside: SOMEBODY });
			expect(await ask('guarded')).toEqual({ status: 200, body: twice(NOBODY_SEEN) });
			expect(() => assertSignIn(open)).toThrow('nobody can sign in to this app, so its generated routes would answer 401 and its own would answer strangers. Bind an IUserContext under AUTH_USER_CONTEXT');
			await open.close();
			assertSignIn(await start());
		});
	});
}

describe('REQUESTER_OF, for a request the boundary never saw', () => {
	const made = async (users: IUserContext | null) => {
		@Module({ imports: [AccessModule.forRoot(ROLES)], providers: users ? [{ provide: AUTH_USER_CONTEXT, useValue: users }] : [] })
		class AppModule {}
		const context = await NestFactory.createApplicationContext(AppModule, { logger: false });
		return { context, requesterOf: context.get<RequesterOf>(REQUESTER_OF, { strict: false }), access: context.get<GrantResolver>(ACCESS, { strict: false }) };
	};
	const handshake = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} });

	it('says who it is from with their grants, or NOBODY, whatever context it is asked in; in an app with no server too', async () => {
		const { context, requesterOf, access } = await made(byBearer);
		const ann = await withRequester(SOMEBODY, () => requesterOf(handshake('ann')));
		expect([ann.userId, ann.tenantId, [...ann.grants!.keys()]]).toEqual(['user-ann', undefined, ['task.read']]);
		expect(await access.runAs(ann, () => requireRequester().userId)).toBe('user-ann');
		for (const token of [undefined, 'bad']) expect(await requesterOf(handshake(token))).toBe(NOBODY);
		await context.close();
		const alone = await made(null);
		expect(await alone.requesterOf(handshake('ann'))).toBe(NOBODY);
		await alone.context.close();
	});
});

it("a request-scoped sign-in, which Nest can't hand over, stops the app with Nest's own message: never as one that isn't bound", async () => {
	@Injectable()
	class PerRequest implements IUserContext {
		getCurrentUserId = async () => 'ann';
	}
	@Module({ imports: [AccessModule.forRoot(ROLES)], providers: [{ provide: AUTH_USER_CONTEXT, useClass: PerRequest, scope: Scope.REQUEST }] })
	class AppModule {}
	const context = await NestFactory.createApplicationContext(AppModule, { logger: false });
	expect(() => assertSignIn(context)).toThrow(/scoped provider/);
	await context.close();
});
