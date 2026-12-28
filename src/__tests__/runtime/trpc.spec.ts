/**
 * `runtime/trpc.ts` (TRPC-1): a procedure over a command, through tRPC's own handler: every refusal's code and body, a
 * crash that says nothing, and who is asking.
 */
import { describe, expect, it } from 'bun:test';
import { defineCommand } from '@pattern-stack/wiring/commands';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { createGrantResolver } from '../../../runtime/access/grant-resolver';
import { isTheAppItself, requireRequester, tryGetRequester, withRequester } from '../../../runtime/base-classes/tenant-context';
import { attempt } from '../../../runtime/commands';
import {
	BadRequestError,
	ConflictError,
	errorBody,
	ForbiddenError,
	HTTP_REASONS,
	NotFoundError,
	UnauthorizedError,
	type AppError,
	type AppErrorStatus,
} from '../../../runtime/errors';
import type { RequesterPort } from '../../../runtime/requester';
import { servedWayIn } from './_way-in';
import { mutation, query, router, TRPC_CODES, trpcWayIn, type TrpcRefusal } from '../../../runtime/trpc';

interface App {
	things: { open(name: string): Promise<unknown> };
}
let ran = 0;
const apis = (open: (name: string) => unknown): App => ({
	things: {
		open: async (name) => {
			ran += 1;
			return open(name);
		},
	},
});
const input = z.object({ name: z.string().max(5), tries: z.number().default(1) });
const spec = { summary: 'Open one', input, run: (things: App['things'], { name }: { name: string }) => attempt(() => things.open(name)) };
const appRouter = router({
	things: router({
		open: query('thing open', defineCommand({ ...spec, name: 'thing open', effect: 'read' as const }), (app: App) => app.things),
		create: mutation('thing create', defineCommand({ ...spec, name: 'thing create', effect: 'side-effect' as const }), (app: App) => app.things),
		mine: query(
			'thing mine',
			defineCommand({ name: 'thing mine', summary: 'Mine', effect: 'read', input: z.object({ all: z.boolean().optional() }), run: (things: App['things']) => attempt(() => things.open('mine')) }),
			(app: App) => app.things,
		),
		whoAmI: query(
			'thing who',
			{ ...defineCommand({ name: 'thing who', summary: 'Who', effect: 'read' as const, input: z.object({}), run: (things: App['things']) => attempt(() => things.open('who')) }), needsNoWorkspace: true },
			(app: App) => app.things,
		),
	}),
});

interface Answered {
	result?: { data?: unknown };
	error?: { message: string; data: { code: string; httpStatus: number; stack?: string; refusal?: TrpcRefusal } };
}
const access = createGrantResolver({ source: 'config', grants: { member: { 'thing.read': ['tenant'] } }, defaultRole: 'member' });
const signedIn: RequesterPort = { resolve: async () => ({ requester: { userId: 'ada' } }) };

async function ask(app: App, path: string, { body, sent, port = signedIn }: { body?: unknown; sent?: unknown; port?: RequesterPort | null } = {}) {
	ran = 0;
	const url = `http://app.test/trpc/${path}${sent === undefined ? '' : `${path.includes('?') ? '&' : '?'}input=${encodeURIComponent(JSON.stringify(sent))}`}`;
	const request = body === undefined ? new Request(url) : new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
	const response = await servedWayIn(trpcWayIn(appRouter, app), { path: '/trpc', requester: port, access })(request);
	return { status: response.status, answer: (await response.json()) as Answered, ran };
}
const throwing = (error: Error) => apis(() => Promise.reject(error));

describe('a procedure', () => {
	it('runs its command and answers its result; a date is a string', async () => {
		const { status, answer } = await ask(apis((name) => ({ name, at: new Date(0) })), 'things.open', { sent: { name: 'ada' } });
		expect(status).toBe(200);
		expect(answer.result!.data).toEqual({ name: 'ada', at: '1970-01-01T00:00:00.000Z' });
		expect((await ask(apis((name) => name), 'things.create', { body: { name: 'ben' } })).answer.result!.data).toBe('ben');
	});

	it('takes no input at all where every field is optional', async () => {
		expect((await ask(apis((name) => name), 'things.mine')).answer.result!.data).toBe('mine');
	});

	it('built over another command than the one it means stops the app from starting', () => {
		const command = defineCommand({ ...spec, name: 'thing delete', effect: 'side-effect' as const });
		const things = (app: App) => app.things;
		expect(() => mutation('thing create', command, things)).toThrow(/the command 'thing create' is expected where 'thing delete' is\. Run `codegen entity new --all`/);
		expect(() => query('thing create', command, things)).toThrow(/expected where 'thing delete' is/);
		// An older list may be shorter than the view expects.
		expect(() => query('thing search', undefined as unknown as typeof command, things)).toThrow(/expected where there is none/);
	});

	it("an input the schema refuses is the command's own refusal, and nothing runs", async () => {
		const { status, answer, ran: runs } = await ask(apis(() => 1), 'things.create', { body: { name: 'too long' } });
		expect([status, answer.error!.data.code, runs]).toEqual([400, 'BAD_REQUEST', 0]);
		expect(answer.error!.data.refusal).toMatchObject({
			reason: 'invalid-input',
			instead: 'fix the fields the issues name and try again',
			body: { statusCode: 400, message: 'Validation failed', issues: [{ path: 'name' }] },
		});
	});
});

describe('a refusal', () => {
	const ERRORS: readonly [AppError, AppErrorStatus][] = [
		[new BadRequestError('no'), 400],
		[new UnauthorizedError('no'), 401],
		[new ForbiddenError('no'), 403],
		[new NotFoundError('no'), 404],
		[new ConflictError('no'), 409],
	];

	it.each(ERRORS)('%s: its code follows its status, and it carries the body REST sends', async (error, status) => {
		const { status: sent, answer } = await ask(throwing(error), 'things.open', { sent: { name: 'a' } });
		expect(sent).toBe(status);
		expect(answer.error!.data).toMatchObject({ code: TRPC_CODES[status], httpStatus: status });
		expect(answer.error!.data.refusal!.body).toEqual(errorBody(error) as never);
		expect(answer.error!.data.refusal!.instead).not.toBe('');
		expect(answer.error!.data.stack).toBeUndefined();
	});

	it("a write the database refuses is REST's 422, and every status a body can carry has a code", async () => {
		const refused = Object.assign(new Error('insert'), { cause: { code: '23503', detail: 'Key (owner_id)=(x) is not present in table "owners".', constraint: 'things_owner_id_fk', table: 'things' } });
		const { status, answer } = await ask(throwing(refused), 'things.create', { body: { name: 'a' } });
		expect([status, answer.error!.data.code, answer.error!.data.refusal!.reason]).toEqual([422, 'UNPROCESSABLE_CONTENT', 'foreign-key-violation']);
		// Every status of an error's own table is a refusal's or the feed gateway's, which answers for itself.
		const gateway = ['405', '413', '415', '429', '502', '503'];
		expect(Object.keys(TRPC_CODES)).toEqual(Object.keys(HTTP_REASONS).filter((status) => !gateway.includes(status)));
	});

	it('a write the database gave up is CONFLICT `try_again`, with the body REST sends (RETRY-1)', async () => {
		const given = new Error('Failed query', { cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }) });
		const { status, answer } = await ask(throwing(given), 'things.create', { body: { name: 'a' } });
		expect([status, answer.error!.data.code]).toEqual([409, 'CONFLICT']);
		expect(answer.error!.data.refusal).toMatchObject({
			reason: 'try-again',
			instead: 'send the same request again, as it is',
			body: {
				statusCode: 409,
				error: 'Conflict',
				code: 'try_again',
				message: "This request and another got in each other's way, and the database undid this one. Send it again.",
			},
		});
	});

	it('a crash answers with nothing from inside', async () => {
		const { status, answer } = await ask(throwing(new Error('password=hunter2')), 'things.open', { sent: { name: 'a' } });
		expect([status, answer.error!.data.code, answer.error!.message]).toEqual([500, 'INTERNAL_SERVER_ERROR', 'Internal server error']);
		expect(JSON.stringify(answer)).not.toContain('hunter2');
		expect(answer.error!.data.refusal).toBeUndefined();
	});

	it("an error of tRPC's own, thrown by an operation or by the port, is a crash like any other", async () => {
		const thrown = new TRPCError({ code: 'BAD_REQUEST', message: 'secret host=db1' });
		const port: RequesterPort = { resolve: async () => Promise.reject(thrown) };
		for (const { status, answer } of [
			await ask(throwing(thrown), 'things.open', { sent: { name: 'a' } }),
			await ask(throwing(thrown), 'things.create', { body: { name: 'a' } }),
			await ask(apis(() => 1), 'things.open', { sent: { name: 'a' }, port }),
		]) {
			expect([status, answer.error!.data.code, answer.error!.message]).toEqual([500, 'INTERNAL_SERVER_ERROR', 'Internal server error']);
			expect(JSON.stringify(answer)).not.toContain('db1');
		}
	});

	it("tRPC's own keep their words: no such procedure", async () => {
		const { status, answer } = await ask(apis(() => 1), 'things.nope');
		expect([status, answer.error!.data.code]).toEqual([404, 'NOT_FOUND']);
		expect(answer.error!.message).toContain('things.nope');
	});
});

describe('a batch', () => {
	const batch = (calls: number, way: 'things.open' | 'things.create') => {
		const each = Object.fromEntries(Array.from({ length: calls }, (_, i) => [i, { name: 'a' }]));
		return ask(apis((name) => name), `${Array(calls).fill(way).join(',')}?batch=1`, way === 'things.open' ? { sent: each } : { body: each });
	};

	it('of 20 runs whole; of 21 runs nothing, and says what to set', async () => {
		for (const way of ['things.open', 'things.create'] as const) {
			const whole = await batch(20, way);
			expect([whole.status, (whole.answer as unknown as Answered[]).length, whole.ran]).toEqual([200, 20, 20]);
			const over = await batch(21, way);
			expect([over.status, over.ran]).toEqual([400, 0]);
			const [error] = [over.answer].flat();
			expect(error!.error).toMatchObject({ message: "A batch holds at most 20 calls. Set maxItems: 20 on the client's httpBatchLink, and it sends more in several requests.", data: { code: 'BAD_REQUEST' } });
		}
	});

	it("can't hide its size: a comma that is written as %2C counts too", async () => {
		const over = await ask(apis((name) => name), `${Array(21).fill('things.mine').join('%2C')}?batch=1`);
		expect([over.status >= 400, over.ran]).toEqual([true, 0]);
	});
});

describe('who is asking', () => {
	it('is there while the command runs; with no port, or one that names nobody, every call is a 401 and none runs', async () => {
		const who = apis(() => tryGetRequester()?.userId ?? 'nobody');
		expect((await ask(who, 'things.open', { sent: { name: 'a' } })).answer.result!.data).toBe('ada');
		const namesNobody: RequesterPort = { resolve: async () => ({ requester: { tenantId: 't' } }) };
		for (const port of [null, namesNobody]) {
			for (const sent of [{ sent: { name: 'a' } }, { body: { name: 'a' } }]) {
				const { status, answer, ran: runs } = await ask(who, 'body' in sent ? 'things.create' : 'things.open', { ...sent, port });
				expect([status, answer.error!.data.code, answer.error!.data.refusal!.reason, runs]).toEqual([401, 'UNAUTHORIZED', 'unauthenticated', 0]);
			}
		}
	});

	it("is looked up as the app itself, whoever's context the request started in", async () => {
		const as: unknown[] = [];
		const port: RequesterPort = { resolve: async () => (as.push(isTheAppItself(requireRequester())), { requester: { userId: 'ada' } }) };
		const { status } = await withRequester({ userId: 'somebody' }, () => ask(apis(() => 1), 'things.open', { sent: { name: 'a' }, port }));
		expect([status, as]).toEqual([200, [true]]);
	});

	it("is never whoever's context the request started in: its own requester, or a refusal", async () => {
		const who = apis(() => tryGetRequester()?.userId ?? 'nobody');
		const inside = (port: RequesterPort | null) =>
			withRequester({ userId: 'somebody' }, () => ask(who, 'things.open', { sent: { name: 'a' }, port }));
		expect((await inside(signedIn)).answer.result!.data).toBe('ada');
		const refuses: RequesterPort = { resolve: async () => ({ refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } }) };
		for (const port of [refuses, null]) {
			const { status, ran: runs } = await inside(port);
			expect([status, runs]).toEqual([401, 0]);
		}
	});

	it('has what their roles grant them, resolved by the step every way in shares', async () => {
		const holds = apis(() => [...(tryGetRequester()?.grants?.keys() ?? ['nothing'])]);
		expect((await ask(holds, 'things.open', { sent: { name: 'a' } })).answer.result!.data).toEqual(['thing.read']);
	});

	it('refused: every call of a batch is that refusal, and none runs', async () => {
		const port: RequesterPort = { resolve: async () => ({ refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in' } }) };
		const { answer, ran: runs } = await ask(apis(() => 1), 'things.open,things.mine?batch=1', { sent: { 0: { name: 'a' }, 1: {} }, port });
		const answers = answer as unknown as Answered[];
		expect(answers).toHaveLength(2);
		for (const one of answers) {
			expect(one.error!.data).toMatchObject({ code: 'UNAUTHORIZED', httpStatus: 401, refusal: { reason: 'unauthenticated', body: { statusCode: 401, code: 'unauthenticated' } } });
		}
		expect(runs).toBe(0);
	});

	it('refused only for the workspace they named: what needs none runs as them, in none and with no role; the rest is refused', async () => {
		const refusal = { reason: 'not-a-member', detail: 'you are not in it', instead: 'choose another' } as const;
		const asked = apis(() => ({ who: tryGetRequester(), holds: [...(tryGetRequester()?.grants?.keys() ?? [])] }));
		const batch = 'things.open,things.whoAmI,things.mine?batch=1';
		const both = await ask(asked, batch, { sent: { 0: { name: 'a' }, 1: {}, 2: {} }, port: { resolve: async () => ({ refusal, signedInAs: 'ada' }) } });
		const [open, me, mine] = both.answer as unknown as Answered[];
		expect(both.ran).toBe(1);
		expect(me!.result!.data).toMatchObject({ who: { userId: 'ada', roles: [] }, holds: [] });
		expect((me!.result!.data as { who: object }).who).not.toHaveProperty('tenantId');
		for (const one of [open, mine]) expect(one!.error!.data).toMatchObject({ code: 'FORBIDDEN', refusal: { body: { code: 'not-a-member' } } });
		// Nobody said who they are: every call is refused, this one too.
		const none = await ask(asked, 'things.whoAmI', { port: { resolve: async () => ({ refusal }) } });
		expect([none.status, none.ran]).toEqual([403, 0]);
	});

	it('a crash in the port is a 500 that says nothing, and nothing runs', async () => {
		const port: RequesterPort = { resolve: async () => Promise.reject(new Error('password=hunter2')) };
		const { status, answer, ran: runs } = await ask(apis(() => 1), 'things.open', { sent: { name: 'a' }, port });
		expect([status, answer.error!.message, runs]).toEqual([500, 'Internal server error', 0]);
		expect(JSON.stringify(answer)).not.toContain('hunter2');
	});
});
