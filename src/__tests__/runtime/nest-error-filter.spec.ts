/**
 * Nest answers every error the runtime knows as a command does (ACCESS-2a): over HTTP, the filter's status and body are
 * the ones `refusalOf` carries for the same error, so the two targets can't tell different stories. Anything else is
 * Nest's own.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Controller, Get, HttpException, Module, NotFoundException, Param, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { MissingGrantsError } from '../../../runtime/access';
import {
	CrossTenantDeleteError,
	CrossTenantWriteError,
	enterRequest,
	MissingTenantIdError,
	SYSTEM_ACTOR_ID,
	TenantRequiredError,
	withAllTenants,
	withTenantScope,
	type RequesterContext,
} from '../../../runtime/base-classes/tenant-context';
import { OutOfScopeWriteError } from '../../../runtime/base-classes/inheritance';
import { ownerOfNew } from '../../../runtime/base-classes/scope-filters';
import { refusalOf } from '../../../runtime/commands';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../../runtime/errors';
import { IncludeNotAllowedError } from '../../../runtime/http/includes';
import type { KnownErrorKey } from '../../../runtime/known-errors';
import { getLoggerFactory, setLoggerFactory } from '../../../runtime/logger';
import { KnownErrorsModule } from '../../../runtime/nest-error-filter';

const pg = (code: string, detail: string) => Object.assign(new Error('failed query'), { cause: { code, detail, constraint: 'c' } });
const IN_NO_WORKSPACE: RequesterContext = { userId: 'u', roles: [] };

/** One error per answer, by its key. `Record` over the keys: a known error added without its row here doesn't compile. */
const KNOWN: Record<KnownErrorKey, { error: Error; status: number }> = {
	include_not_allowed: { error: new IncludeNotAllowedError('contacts.secrets'), status: 400 },
	unique_violation: { error: pg('23505', 'Key (name)=(Apollo) already exists.'), status: 409 },
	foreign_key_violation: { error: pg('23503', 'Key (project_id)=(p) is not present in table "projects".'), status: 422 },
	still_referenced: { error: pg('23503', 'Key (id)=(p) is still referenced from table "tasks".'), status: 409 },
	// RETRY-1: by SQLSTATE, so a statement of the app's own is answered too.
	try_again: { error: pg('40P01', 'Process 1 waits.'), status: 409 },
	400: { error: new BadRequestError('no', { code: 'odd', details: { path: 'x' } }), status: 400 },
	401: { error: new UnauthorizedError('nobody is signed in'), status: 401 },
	403: { error: new ForbiddenError('no', { code: 'not_granted', details: { permission: 'task.read' } }), status: 403 },
	404: { error: new NotFoundError('gone'), status: 404 },
	409: { error: new ConflictError('twice'), status: 409 },
};

/** What each route throws: an error, or what makes one there, since a missing tenant keeps who was asking where it was thrown. */
const thrown = new Map<string, Error | (() => Error | Promise<Error>)>([
	...Object.entries(KNOWN).map(([key, { error }]): [string, Error] => [key, error]),
	['missing-tenant', () => new MissingTenantIdError('TaskRepository')],
	// A write across every tenant that named no owner: the code's mistake, whoever is asking.
	['missing-owner', () => withAllTenants(() => new MissingTenantIdError('TaskRepository'))],
	[
		'rows-out-of-reach',
		new CrossTenantDeleteError('FilmStockRepository', "delete() would cascade to 2 'photo_items' row(s) of another tenant", {
			ownTableTenantScoped: false,
		}),
	],
	['cross-tenant-write', new CrossTenantWriteError('TaskRepository', 'create() was given another tenant')],
	['missing-grants', new MissingGrantsError('task.read')],
	['crash', new Error('the pool is gone')],
	['http', new HttpException({ statusCode: 418, note: 'mine' }, 418)],
	['not-found', new NotFoundError('Task 1 not found')],
	['nest-not-found', new NotFoundException('Task 1 not found')],
]);

@Controller()
class ThrowsController {
	@Get('throws/:what')
	async throws(@Param('what') what: string): Promise<never> {
		const it = thrown.get(what)!;
		throw typeof it === 'function' ? await it() : it;
	}
}

@Module({ imports: [KnownErrorsModule], controllers: [ThrowsController] })
class AppModule {}

let app: INestApplication;
let base: string;
/** Who the next request runs as, as a requester middleware sets it. */
let requester: RequesterContext | undefined;

beforeAll(async () => {
	app = await NestFactory.create(AppModule, { logger: false });
	app.use((_req: unknown, _res: unknown, next: () => void) => {
		if (requester === undefined) next();
		else void enterRequest(requester, async () => next());
	});
	await app.listen(0, '127.0.0.1');
	base = await app.getUrl();
});
afterAll(() => app.close());

const ask = async (what: string, as?: RequesterContext) => {
	requester = as;
	const res = await fetch(`${base}/throws/${what}`);
	return { status: res.status, body: await res.json() };
};

describe('an error the runtime knows', () => {
	for (const [key, { error, status }] of Object.entries(KNOWN)) {
		it(`${key} is ${status}, with the body its command refusal carries`, async () => {
			const refusal = refusalOf(error)!;
			expect(refusal.data!['statusCode']).toBe(status);
			expect(await ask(key)).toEqual({ status, body: refusal.data as Record<string, unknown> });
		});
	}

	it("a NotFoundError is, on the wire, Nest's own 404: status, content type and body, byte for byte", async () => {
		const sent = async (what: string) => {
			const res = await fetch(`${base}/throws/${what}`);
			return [res.status, res.headers.get('content-type'), await res.text()];
		};
		requester = undefined;
		const ours = await sent('not-found');
		expect(ours).toEqual([404, 'application/json; charset=utf-8', '{"message":"Task 1 not found","error":"Not Found","statusCode":404}']);
		expect(ours).toEqual(await sent('nest-not-found'));
	});

	it('an operation in a workspace, for a requester that named none, is 400 workspace_required, as its refusal', async () => {
		const refusal = await enterRequest(IN_NO_WORKSPACE, () => refusalOf(new MissingTenantIdError('TaskRepository')));
		expect(refusal!.data!['code']).toBe('workspace_required');
		expect(await ask('missing-tenant', IN_NO_WORKSPACE)).toEqual({ status: 400, body: refusal!.data as Record<string, unknown> });
	});
});

describe("a delete that another tenant's rows stop (FAM-1)", () => {
	it('is 409 rows_out_of_reach, as its command refusal, and says nothing about whose they are or where', async () => {
		const refusal = refusalOf(thrown.get('rows-out-of-reach'))!;
		expect(refusal.reason).toBe('conflict');
		const answered = await ask('rows-out-of-reach', { userId: 'u', tenantId: 't' });
		expect(answered).toEqual({ status: 409, body: refusal.data as Record<string, unknown> });
		expect(answered.body).toEqual({
			statusCode: 409,
			error: 'Conflict',
			code: 'rows_out_of_reach',
			message: "Rows outside your reach still hang on this one, so it can't be deleted.",
		});
		expect(JSON.stringify(refusal)).not.toMatch(/tenant|photo_items|FilmStock/i);
	});

	it('any other write across tenants is still a crash', async () => {
		expect(refusalOf(thrown.get('cross-tenant-write'))).toBeNull();
		expect((await ask('cross-tenant-write', { userId: 'u', tenantId: 't' })).status).toBe(500);
	});
});

describe('a write the sign-in, or a key that is taken, leaves no room for', () => {
	const failure = (fn: () => unknown): Error => {
		try {
			fn();
		} catch (err) {
			return err as Error;
		}
		throw new Error('nothing was thrown');
	};
	const answered = async (what: string, make: () => Error | Promise<Error>, as: RequesterContext) => {
		thrown.set(what, make);
		const { status, body } = await ask(what, as);
		// The command's refusal is the same body, so Hono, tRPC and MCP say it too.
		if (status !== 500) expect((await enterRequest(as, async () => refusalOf(await make())))!.data as object).toEqual(body);
		return [status, body.code ?? null];
	};

	it('a row that must be in a workspace, for a sign-in that says "in none", is 400 workspace_required', async () => {
		const make = () => new TenantRequiredError('MemberRepository', 'household_id');
		expect(await answered('null-tenant', make, { userId: 'u', tenantId: null })).toEqual([400, 'workspace_required']);
		expect(await answered('null-tenant', make, { roles: ['member'], tenantId: null })).toEqual([400, 'workspace_required']);
		// The app's own code put it there: one that chose no tenant, and one whose request did name one.
		expect(await answered('null-tenant', () => withTenantScope(null, make), { userId: 'u', tenantId: 't' })).toEqual([500, null]);
		expect(await answered('null-tenant', make, { userId: 'u', tenantId: 't' })).toEqual([500, null]);
	});

	it("a new row of one's own under scope 'org' with no list of people is 403, and the log says what the sign-in forgot", async () => {
		const warnings: string[] = [];
		const original = getLoggerFactory();
		const silent = () => {};
		setLoggerFactory(() => ({ debug: silent, log: silent, error: silent, warn: (message) => void warnings.push(String(message)) }));
		try {
			const make = () => failure(() => ownerOfNew(undefined, 'ReminderRepository'));
			for (const orgUserIds of [undefined, [], ['somebody else']]) {
				expect(await answered('org-of-nobody', make, { userId: 'ann', scope: 'org', orgUserIds })).toEqual([403, 'row_of_somebody_else']);
			}
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain('orgUserIds');
			expect(warnings[0]).not.toContain('ann');
			// Naming somebody else is the same answer, and says nothing of whom; the app's own mark is the app's mistake.
			expect(await answered('for-bob', () => failure(() => ownerOfNew('bob', 'ReminderRepository')), { userId: 'ann' })).toEqual([403, 'row_of_somebody_else']);
			expect((await ask('for-bob', { userId: 'ann' })).body.message).not.toContain('bob');
			expect(await answered('for-the-app', () => failure(() => ownerOfNew(SYSTEM_ACTOR_ID, 'ReminderRepository')), { userId: 'ann' })).toEqual([500, null]);
		} finally {
			setLoggerFactory(original);
		}
	});

	it("an upsert onto a key of a row one can't change is 409 key_out_of_reach, and says nothing of whose it is", async () => {
		expect(await answered('key-taken', () => new OutOfScopeWriteError('household'), { userId: 'u', tenantId: 't' })).toEqual([409, 'key_out_of_reach']);
		const { body } = await ask('key-taken', { userId: 'u', tenantId: 't' });
		expect(JSON.stringify(body)).not.toMatch(/tenant|user|household|scope/i);
	});
});

describe('an app that never sets a tenant (ACCESS-2a review)', () => {
	it('the caller is told to name a workspace, and the log says, once per repository, what the app may have forgotten', async () => {
		const warnings: string[] = [];
		const original = getLoggerFactory();
		const silent = () => {};
		setLoggerFactory(() => ({ debug: silent, log: silent, error: silent, warn: (message) => void warnings.push(String(message)) }));
		try {
			thrown.set('forgotten', () => new MissingTenantIdError('InvoiceRepository'));
			// What the auth middleware sets for an IUserContext that says only who the user is.
			const boundary = { userId: 'u', organizationId: null };
			for (let i = 0; i < 3; i++) expect((await ask('forgotten', boundary)).status).toBe(400);
			thrown.set('forgotten', () => new MissingTenantIdError('PaymentRepository'));
			expect((await ask('forgotten', boundary)).status).toBe(400);
			expect(warnings).toEqual([new MissingTenantIdError('InvoiceRepository').message, new MissingTenantIdError('PaymentRepository').message]);
			expect(warnings[0]).toContain('runAs({ userId, tenantId, … }, fn)');
			// A refused constraint, or a crash, is no such mistake.
			await ask('unique_violation');
			await ask('missing-tenant');
			expect(warnings).toHaveLength(2);
		} finally {
			setLoggerFactory(original);
		}
	});
});

describe("anything else is Nest's", () => {
	const CRASH = { status: 500, body: { statusCode: 500, message: 'Internal server error' } };

	it('a crash, a requester whose grants nobody resolved, a missing tenant with no requester or with a tenant', async () => {
		expect(await ask('crash')).toEqual(CRASH);
		expect(await ask('missing-grants', { userId: 'u' })).toEqual(CRASH);
		expect(await ask('missing-tenant')).toEqual(CRASH);
		expect(await ask('missing-tenant', { userId: 'u', tenantId: 't' })).toEqual(CRASH);
		expect(await ask('missing-owner', IN_NO_WORKSPACE)).toEqual(CRASH);
	});

	it("an HttpException, with the body it was given", async () => {
		expect(await ask('http')).toEqual({ status: 418, body: { statusCode: 418, note: 'mine' } });
	});
});
