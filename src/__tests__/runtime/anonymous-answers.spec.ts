/**
 * What a request gets when the rows it asks for depend on who is asking, and it doesn't say (ACCESS-2b-2): every cell of the
 * spec's answers table, over HTTP on each target, with one status and one body. The routes are public: nothing before
 * them refuses, so what answers is the error the read or the create itself throws.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Controller, Get, Module, Param } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { defineCommand } from '@pattern-stack/wiring/commands';
import { PgDialect, pgTable, uuid } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { z } from 'zod';

import { createGrantResolver } from '../../../runtime/access';
import { hopScope, ownerOfNew, UNSCOPED, type ScopeConfig } from '../../../runtime/base-classes/scope-filters';
import { MissingTenantIdError, requireRequester, systemActor, tenantOfStart, withAllTenants, withOrgScope, withRequester, type RequesterContext } from '../../../runtime/base-classes/tenant-context';
import { AUTH_USER_CONTEXT } from '../../../runtime/constants/tokens';
import { attempt, type CommandHttp } from '../../../runtime/commands';
import { commandRoutes, mountWayIn, requesterStep, useNestFallbacks, whoIsAsking } from '../../../runtime/http/hono';
import { mcpWayIn, type McpApp } from '../../../runtime/mcp';
import { AccessModule } from '../../../runtime/nest-access.module';
import { KnownErrorsModule } from '../../../runtime/nest-error-filter';
import type { RequesterPort } from '../../../runtime/requester';
import { inputJsonSchema } from '../../../runtime/shared/openapi';
import { query, router, trpcWayIn } from '../../../runtime/trpc';
import type { IUserContext } from '../../../runtime/user-context';

const table = pgTable('drafts', { id: uuid('id').primaryKey(), userId: uuid('user_id'), tenantId: uuid('tenant_id') });
/** A read as a repository does it: its scope first, which throws, and only then a row. */
const read = (on: Partial<ScopeConfig>) => () => (hopScope(table, { ...UNSCOPED, ...on } as ScopeConfig, 'DraftRepository'), ['a row']);
const [byTenant, byUser] = [read({ tenantScoped: true, tenantColumn: 'tenantId' } as Partial<ScopeConfig>), read({ userTracking: true })];
const ROWS = [{ tenantId: 't', title: 'of t' }, { tenantId: 'other', title: 'of another tenant' }];
/** The rows a tenant-scoped read brings back: every one whose tenant the predicate it builds asks for, and all where it asks for none. */
const rowsRead = () => {
	const { params } = new PgDialect().sqlToQuery(hopScope(table, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'tenantId' } as ScopeConfig, 'DraftRepository'));
	return ROWS.filter((row) => params.length === 0 || params.includes(row.tenantId)).map((row) => row.title);
};
const OPERATIONS: Readonly<Record<string, () => unknown>> = {
	tenant: byTenant,
	user: byUser,
	create: () => [ownerOfNew(undefined, 'DraftRepository')],
	open: () => ['a row'],
	rows: rowsRead,
	job: () => ({ tenant: tenantOfStart({ asked: undefined, what: "job 'x'", write: (it) => it, tenants: true }) ?? null }),
	// The app's own mistake, in somebody's request: work it does as itself or in a scope it chose.
	'as the app': () => withRequester(systemActor(undefined), byTenant),
	'in org scope': () => withOrgScope('ada', 'org', ['ada'], byTenant),
	'in a tenant it chose': () => withRequester({ tenantId: 't' }, byUser),
	// A write across every tenant that names no owner.
	'across tenants': () => withAllTenants(() => Promise.reject(new MissingTenantIdError('DraftRepository'))),
};

const access = createGrantResolver({ source: 'config', grants: { reader: {} }, defaultRole: null, tenants: true });
/** Who a header says is asking. */
const PEOPLE: Readonly<Record<string, RequesterContext | (() => Promise<RequesterContext>)>> = {
	ada: { userId: 'ada', roles: [] },
	'ada in t': { userId: 'ada', tenantId: 't', roles: [] },
	key: { roles: ['reader'] },
	'key in t': { roles: ['reader'], tenantId: 't' },
	'a tenant of the host': { tenantId: 't', roles: [] },
	// A sign-in that finds its key across tenants, and builds its answer there from the actor it runs as.
	'ada in t, copied': () => withAllTenants(() => ({ ...requireRequester(), userId: 'ada', tenantId: 't', roles: ['reader'] })),
	'nobody, copied': () => withAllTenants(() => ({ ...requireRequester(), userId: '' })),
};

const who = async (name = '') => (typeof PEOPLE[name] === 'function' ? await PEOPLE[name]() : PEOPLE[name]);

interface Served {
	ask(operation: string, who?: string): Promise<{ status: number; body: unknown }>;
	stop(): Promise<unknown>;
}
@Controller()
class DoController {
	@Get('do/:operation')
	async do(@Param('operation') operation: string): Promise<unknown> {
		return OPERATIONS[operation]!();
	}
}

const TARGETS: Readonly<Record<string, () => Promise<Served>>> = {
	nest: async () => {
		@Module({
			imports: [KnownErrorsModule, AccessModule.forRoot({ source: 'config', grants: { reader: {} }, defaultRole: null, tenants: true, routed: [] })],
			controllers: [DoController],
			providers: [
				{
					provide: AUTH_USER_CONTEXT,
					useValue: { getCurrentUserId: async () => '', resolveRequester: async (req: { headers: Record<string, string> }) => who(req.headers['x-who']) } as unknown as IUserContext,
				},
			],
		})
		class AppModule {}
		const app = await NestFactory.create(AppModule, { logger: false });
		await app.listen(0, '127.0.0.1');
		const base = await app.getUrl();
		return {
			ask: async (operation, who) => {
				const res = await fetch(`${base}/do/${encodeURIComponent(operation)}`, { headers: who === undefined ? {} : { 'x-who': who } });
				return { status: res.status, body: await res.json() };
			},
			stop: () => app.close(),
		};
	},
	hono: async () => {
		const port: RequesterPort = {
			resolve: async (request) => {
				const requester = await who(request.header('x-who'));
				return requester ? { requester } : { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } };
			},
		};
		const app = new Hono();
		app.use('*', whoIsAsking(port, access));
		useNestFallbacks(app);
		app.get('/do/:operation', async (c) => c.json((await OPERATIONS[c.req.param('operation')]!()) as object));
		return {
			ask: async (operation, who) => {
				const res = await app.request(`/do/${encodeURIComponent(operation)}`, { headers: who === undefined ? {} : { 'x-who': who } });
				return { status: res.status, body: await res.json() };
			},
			stop: async () => undefined,
		};
	},
};

const UNAUTHENTICATED = { status: 401, body: { statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'nobody is signed in, and this needs somebody who is: sign in, then try again' } };
const WORKSPACE_REQUIRED = { status: 400, body: { statusCode: 400, error: 'Bad Request', code: 'workspace_required', message: 'this needs a workspace: name the workspace this request acts in' } };
const PERSON_REQUIRED = { status: 403, body: { statusCode: 403, error: 'Forbidden', code: 'person_required', message: 'this needs a person: sign in as one' } };
const CRASH = { status: 500, body: { statusCode: 500, message: 'Internal server error' } };

describe.each(Object.keys(TARGETS))('%s', (target) => {
	let app: Served;
	beforeAll(async () => {
		app = await TARGETS[target]!();
	});
	afterAll(() => app.stop());

	it('nobody: signing in is what is missing, whichever way the rows depend on it', async () => {
		for (const operation of ['tenant', 'user', 'create']) expect([operation, await app.ask(operation)]).toEqual([operation, UNAUTHENTICATED]);
	});

	it('somebody who named no workspace: the workspace is', async () => {
		expect(await app.ask('tenant', 'ada')).toEqual(WORKSPACE_REQUIRED);
		expect(await app.ask('tenant', 'key')).toEqual(WORKSPACE_REQUIRED);
	});

	it('a key with a role and no person: a person is, where rows belong to one', async () => {
		for (const operation of ['user', 'create']) expect([operation, await app.ask(operation, 'key in t')]).toEqual([operation, PERSON_REQUIRED]);
	});

	it('whoever names what the rows depend on is answered, and so is everybody where they depend on nothing', async () => {
		expect((await app.ask('tenant', 'ada in t')).status).toBe(200);
		expect((await app.ask('user', 'ada')).status).toBe(200);
		expect((await app.ask('tenant', 'key in t')).status).toBe(200);
		expect((await app.ask('open')).status).toBe(200);
	});

	it("a sign-in that copies the actor it runs as, inside withAllTenants, reaches one tenant's rows; one that names nobody, none", async () => {
		expect(await app.ask('rows', 'ada in t')).toEqual({ status: 200, body: ['of t'] });
		expect(await app.ask('rows', 'ada in t, copied')).toEqual({ status: 200, body: ['of t'] });
		expect(await app.ask('rows', 'nobody, copied')).toEqual(UNAUTHENTICATED);
	});

	it("a job or a sync started by nobody that names no tenant is the app's mistake, a tenant of the host's included; somebody starts it in theirs", async () => {
		for (const nobody of [undefined, 'a tenant of the host']) expect([nobody, await app.ask('job', nobody)]).toEqual([nobody, CRASH]);
		expect((await app.ask('job', 'ada in t')).status).toBe(200);
	});

	it.each(['as the app', 'in org scope', 'across tenants', 'in a tenant it chose'])("work the app does %s, in anybody's request: its mistake, so a crash", async (operation) => {
		for (const who of [undefined, 'ada', 'key']) expect([who, await app.ask(operation, who)]).toEqual([who, CRASH]);
	});
});

/**
 * The same errors through what runs a command on Hono: a generated route, tRPC and MCP. Each enters the requester itself, so
 * each could lose whose request it is. The refusal is the one the mounted route above sends, in the way in's own form.
 */
describe('through each way in that runs a command (Hono)', () => {
	const command = defineCommand({
		name: 'thing do',
		summary: 'Do it',
		effect: 'read' as const,
		input: z.object({ operation: z.string() }),
		run: (_apis: unknown, { operation }: { operation: string }) => attempt(async () => (await OPERATIONS[operation]!()) as string[]),
	});
	const http: CommandHttp = { tag: 'things', verb: 'GET', path: '/do/:operation', binding: { path: ['operation'], query: [], body: false }, success: 200 };
	const port: RequesterPort = {
		resolve: async (request) => {
			const requester = await who(request.header('x-who'));
			return requester ? { requester } : { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } };
		},
	};
	const mcp: McpApp<unknown> = {
		entities: {},
		handWritten: [{ tool: 'do_it', command: command as never, apis: () => ({}) }],
		days: {},
		pageSize: { default: 10, max: 100 },
		server: { name: 'Things', version: '1' },
		jsonSchema: (schema) => inputJsonSchema(schema, 'draft-2020-12'),
	};
	/** With a port, or without one: an app where nobody can sign in. */
	const served = (requester: RequesterPort | null) => {
		const app = new Hono();
		app.use('*', whoIsAsking(requester, access));
		app.route('/', commandRoutes([{ ...command, http }] as never, {}, requesterStep(requester ?? null, access)));
		mountWayIn(app, { path: '/trpc', prefix: '', handler: trpcWayIn(router({ do: query('thing do', command, () => ({})) }), {}) });
		mountWayIn(app, { path: '/mcp', prefix: '', handler: mcpWayIn(mcp, {}) });
		useNestFallbacks(app);
		return app;
	};
	const headers = (as?: string): Record<string, string> => (as === undefined ? {} : { 'x-who': as });

	/** The status and the body REST sends for it, as each way in says them. A crash has no body of ours. */
	const WAYS: Readonly<Record<string, (app: Hono, operation: string, as?: string) => Promise<{ status: number; body: unknown }>>> = {
		REST: async (app, operation, as) => {
			const res = await app.request(`/do/${encodeURIComponent(operation)}`, { headers: headers(as) });
			return { status: res.status, body: await res.json() };
		},
		tRPC: async (app, operation, as) => {
			const res = await app.request(`/trpc/do?input=${encodeURIComponent(JSON.stringify({ operation }))}`, { headers: headers(as) });
			const said = (await res.json()) as { error?: { message: string; data: { refusal?: { body: unknown } } } };
			return { status: res.status, body: said.error?.data.refusal?.body ?? { statusCode: res.status, message: said.error?.message } };
		},
		MCP: async (app, operation, as) => {
			// Nobody is refused before MCP begins, so its client only says that it couldn't connect.
			let refused: { status: number; body: unknown } | undefined;
			const fetch = async (url: string | URL, init?: RequestInit) => {
				const res = await app.fetch(new Request(url, init));
				if (res.status === 401) refused = { status: 401, body: await res.clone().json() };
				return res;
			};
			const client = new Client({ name: 'test', version: '0' });
			const connected = await client.connect(new StreamableHTTPClientTransport(new URL('http://app.test/mcp'), { fetch, requestInit: { headers: headers(as) } })).then(() => true, () => false);
			if (!connected) return refused ?? { status: 0, body: 'not connected' };
			const said = (await client.callTool({ name: 'do_it', arguments: { operation } })).structuredContent as { reason: string; detail: string };
			if (said.reason === 'failed') return CRASH;
			// Its tools answer in words, with no status: the refusal's, which are the body's message. Any others come back as they are, under 0.
			const [known] = [UNAUTHENTICATED, PERSON_REQUIRED].filter(({ body }) => body.message === said.detail);
			return known ?? { status: 0, body: said };
		},
	};

	/** A request can name its workspace, a tool can't: over MCP it is said where the connection is set up, so its words are its own. */
	const NO_WORKSPACE: Readonly<Record<string, { status: number; body: unknown }>> = {
		REST: WORKSPACE_REQUIRED,
		tRPC: WORKSPACE_REQUIRED,
		MCP: {
			status: 0,
			body: {
				reason: 'bad-request',
				detail: 'this needs a workspace, and this connection names none',
				instead: 'no tool names it, and one connection works in one workspace: where this connection is set up, name the workspace, then connect again',
			},
		},
	};

	describe.each(Object.keys(WAYS))('%s', (way) => {
		const ask = (operation: string, as?: string, app = served(port)) => WAYS[way]!(app, operation, as);

		it('says what is missing: the workspace, or a person', async () => {
			expect(await ask('tenant', 'ada')).toEqual(NO_WORKSPACE[way]!);
			expect(await ask('user', 'key in t')).toEqual(PERSON_REQUIRED);
			expect(await ask('create', 'key in t')).toEqual(PERSON_REQUIRED);
		});

		it("the app's own mistake is a crash there too", async () => {
			for (const operation of ['as the app', 'in org scope', 'across tenants', 'in a tenant it chose']) {
				expect([operation, await ask(operation, 'ada')]).toEqual([operation, CRASH]);
			}
		});

		it('in an app with no port, whoever asks is nobody: signing in is what is missing', async () => {
			for (const operation of ['tenant', 'user', 'open']) expect([operation, await ask(operation, undefined, served(null))]).toEqual([operation, UNAUTHENTICATED]);
		});
	});
});
