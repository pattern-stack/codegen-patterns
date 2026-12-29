/**
 * What a requester may do, read from the grants it carries (ACCESS-2a, `docs/specs/ACCESS-2a.md`). Every cell of the
 * spec's "What each requester gets", and every message. Who gets which grants is `grant-resolver.spec.ts`.
 */
import { describe, expect, it } from 'bun:test';

import { Access, createGrantResolver, grantedLevels, MissingGrantsError } from '../../../../runtime/access';
import { asActor, TEST_ACTOR_ID } from '../../../../runtime/access/testing';
import { requireRequester, withAllTenants, withRequester, withTenantScope, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { errorBody, ForbiddenError, UnauthorizedError, type BadRequestError } from '../../../../runtime/errors';
import { knownErrorAnswer } from '../../../../runtime/known-errors';
import { workspaceRequired } from '../../../../runtime/requester';
import { getLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';

type Permission = 'invoice.read' | 'invoice.delete';
const access = new Access<Permission>();

/** What `fn` throws, synchronously: `require` is the first line of methods that aren't async. */
function thrownBy(fn: () => void): unknown {
	try {
		fn();
	} catch (err: unknown) {
		return err;
	}
	return undefined;
}
const asking = (requester: RequesterContext, permission: Permission) =>
	withRequester(requester, () => ({ allows: access.allows(permission), refusal: thrownBy(() => access.require(permission)) }));

const HOLDS_READ = new Map([['invoice.read', new Set(['tenant'])]]);

describe('what each requester gets', () => {
	it('none at all: code nobody gave an actor. Nothing is allowed, and it says how to give one, the handler first', () => {
		expect(access.allows('invoice.read')).toBe(false);
		const refusal = thrownBy(() => access.require('invoice.read'));
		expect(refusal).toBeInstanceOf(UnauthorizedError);
		expect(errorBody(refusal as UnauthorizedError)).toEqual({
			statusCode: 401,
			error: 'Unauthorized',
			code: 'unauthenticated',
			message:
				'nobody has said who is asking, and this needs the permission invoice.read. In a socket or message handler: ' +
				'access.runAs(await requesterOf(handshake), fn). In a script or a cron, where nobody is behind it: ' +
				'access.runAs(systemActor(tenantId), fn). In a test: asActor(…).',
		});
	});

	it('one that carries no grants: a missing step, whatever is asked; never an answer', async () => {
		for (const requester of [{ userId: 'u', roles: ['owner'] }, { tenantId: 't' }, {}]) {
			expect(() => grantedLevels(requester, 'invoice.read')).toThrow(MissingGrantsError);
			await withRequester(requester, () => {
				expect(() => access.require('invoice.read')).toThrow(MissingGrantsError);
				expect(() => access.allows('invoice.read')).toThrow(MissingGrantsError);
			});
		}
		const missing = new MissingGrantsError('invoice.read');
		// It names the permission and the step to add; and it is the app's mistake, so no HTTP layer answers it as a refusal.
		expect(missing.message).toContain("grantedLevels('invoice.read')");
		expect(missing.message).toContain('call runAs(requester, fn) instead of withRequester(requester, fn)');
		expect(knownErrorAnswer(missing)).toBeNull();
	});

	it('one that names nobody, without the permission: 401. A user, or a role with no user, is somebody: 403', async () => {
		const none = new Map();
		for (const requester of [{ grants: none }, { tenantId: 't', grants: none }, { tenantId: 't', roles: [], grants: none }]) {
			const { allows, refusal } = await asking(requester, 'invoice.read');
			expect(allows).toBe(false);
			expect(refusal).toBeInstanceOf(UnauthorizedError);
			expect((refusal as Error).message).toBe('nobody is signed in, and this needs the permission invoice.read: sign in, then try again');
		}
		for (const requester of [{ userId: 'u', grants: none }, { roles: ['auditor'], grants: none }]) {
			const { allows, refusal } = await asking(requester, 'invoice.read');
			expect(allows).toBe(false);
			expect(refusal).toBeInstanceOf(ForbiddenError);
		}
	});

	it('one with the permission: its levels, and it passes, on that permission alone', async () => {
		const requester = { userId: 'u', grants: HOLDS_READ };
		expect(grantedLevels(requester, 'invoice.read')).toEqual(new Set(['tenant']));
		expect(grantedLevels(requester, 'invoice.delete')).toEqual(new Set());
		// A name every object has is no permission.
		expect(grantedLevels(requester, 'constructor')).toEqual(new Set());
		expect(await asking(requester, 'invoice.read')).toEqual({ allows: true, refusal: undefined });
		expect((await asking(requester, 'invoice.delete')).refusal).toBeInstanceOf(ForbiddenError);
		// Held with no rows is not held.
		expect((await asking({ userId: 'u', grants: new Map([['invoice.read', new Set<string>()]]) }, 'invoice.read')).allows).toBe(false);
	});
});

describe('what a refusal says', () => {
	const ASK = 'ask whoever manages access for';
	it.each([
		[['member'], `which the role member doesn't have: ${ASK} a role that does`],
		[['member', 'bookkeeper'], `which none of the roles member, bookkeeper has: ${ASK} a role that does`],
		[[], `and whoever is asking has no role: ${ASK} one that has it`],
	])('for roles %p', async (roles, why) => {
		const { refusal } = await asking({ userId: 'u', roles, grants: HOLDS_READ }, 'invoice.delete');
		expect(errorBody(refusal as ForbiddenError)).toEqual({
			statusCode: 403,
			error: 'Forbidden',
			code: 'not_granted',
			permission: 'invoice.delete',
			message: `this needs the permission invoice.delete, ${why}`,
		});
	});
});

describe('requireAny: a link asks for either end\'s permission', () => {
	const either = () => thrownBy(() => access.requireAny(['invoice.read', 'invoice.delete']));

	it('passes on one of them, whichever it is', async () => {
		for (const holds of [['invoice.read'], ['invoice.delete']]) {
			await asActor({ holds }, () => expect(either()).toBeUndefined());
		}
	});

	it('refuses naming them all, and one alone is refused as `require` does', async () => {
		await asActor({ holds: ['other.read'], roles: ['member'] }, () => {
			expect(errorBody(either() as ForbiddenError)).toEqual({
				statusCode: 403,
				error: 'Forbidden',
				code: 'not_granted',
				permissions: ['invoice.read', 'invoice.delete'],
				message:
					"this needs one of the permissions invoice.read, invoice.delete, which the role member doesn't have: ask whoever manages access for a role that does",
			});
			expect(errorBody(thrownBy(() => access.requireAny(['invoice.read'])) as ForbiddenError)).toEqual(
				errorBody(thrownBy(() => access.require('invoice.read')) as ForbiddenError),
			);
		});
	});

	it('an end that needs several is a list, passed by all of them together and by no one alone', async () => {
		const wide = new Access<string>();
		const ask = () => thrownBy(() => wide.requireAny(['album.read', ['folder.read', 'memo.read']]));
		for (const holds of [['album.read'], ['folder.read', 'memo.read']]) await asActor({ holds }, () => expect(ask()).toBeUndefined());
		for (const holds of [['folder.read'], ['memo.read'], []]) {
			await asActor({ holds, roles: ['member'] }, () => {
				expect((ask() as Error).message).toStartWith('this needs one of the permissions album.read, folder.read and memo.read, which');
			});
		}
	});

	it('nobody, and a requester that skipped the step, are what they are for `require`', async () => {
		expect(either()).toBeInstanceOf(UnauthorizedError);
		await withRequester({ userId: 'u' }, () => expect(either()).toBeInstanceOf(MissingGrantsError));
	});
});

describe('somebody who named no workspace, in an app that has them (ACCESS-2c-2)', () => {
	const refusedIn = async (tenants: boolean, requester: RequesterContext, inside: (fn: () => unknown) => unknown = (fn) => fn()) => {
		const step = createGrantResolver({ source: 'config', grants: { member: {} }, defaultRole: null, tenants });
		return step.runAs(requester, () => inside(() => thrownBy(() => access.require('invoice.read')))) as Promise<BadRequestError | ForbiddenError>;
	};
	const NO_ROLE = { userId: 'u', roles: [] };

	it('is told to name one: 400, not a role they may already have', async () => {
		const refusal = await refusedIn(true, NO_ROLE);
		expect(errorBody(refusal)).toEqual(errorBody(workspaceRequired()));
		expect(refusal.status).toBe(400);
	});

	it('and the log says, once, where a request\'s workspace is read from: the answer says nothing of the app', async () => {
		const before = getLoggerFactory();
		const warned: string[] = [];
		const silent = () => {};
		setLoggerFactory(() => ({ debug: silent, log: silent, error: silent, warn: (message) => void warned.push(String(message)) }));
		try {
			const refusal = await refusedIn(true, NO_ROLE);
			await refusedIn(true, NO_ROLE);
			expect(warned).toHaveLength(1);
			expect(warned[0]).toContain('return the workspace the request acts in as `tenantId`');
			expect(refusal.message).not.toContain('tenantId');
		} finally {
			setLoggerFactory(before);
		}
	});

	it.each<[string, boolean, RequesterContext]>([
		['the app has no tenants', false, NO_ROLE],
		['`null` is a tenant somebody named', true, { ...NO_ROLE, tenantId: null }],
		['they named one, and have no role there', true, { ...NO_ROLE, tenantId: 't' }],
		['they have a role, and it grants nothing', true, { userId: 'u', roles: ['member'] }],
		['the mark came with the requester', false, { ...NO_ROLE, needsWorkspace: true }],
	])('403 when %s', async (_why, tenants, requester) => {
		expect((await refusedIn(tenants, requester)).status).toBe(403);
	});

	it('403 once a tenant was entered, and across all of them: naming one wouldn\'t help there', async () => {
		expect((await refusedIn(true, NO_ROLE, (fn) => withTenantScope('t', fn))).status).toBe(403);
		expect((await refusedIn(true, NO_ROLE, (fn) => withTenantScope(null, fn))).status).toBe(403);
		expect((await refusedIn(true, NO_ROLE, (fn) => withAllTenants(fn))).status).toBe(403);
	});

	it('nobody signed in is still 401', async () => {
		expect((await refusedIn(true, { roles: [] })).status as number).toBe(401);
	});
});

describe('asActor', () => {
	it('acts as somebody who holds exactly what the test says, and is that requester otherwise', async () => {
		await asActor({ holds: ['invoice.read'], tenantId: 't' }, () => {
			expect(access.allows('invoice.read')).toBe(true);
			expect(access.allows('invoice.delete')).toBe(false);
			expect(requireRequester()).toEqual({ userId: TEST_ACTOR_ID, tenantId: 't', grants: HOLDS_READ });
		});
		await asActor({ holds: [] }, () => expect(() => access.require('invoice.read')).toThrow(ForbiddenError));
	});
});
