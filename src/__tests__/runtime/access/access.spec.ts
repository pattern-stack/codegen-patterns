/**
 * What a requester may do, read from the grants it carries (ACCESS-2a, `docs/specs/ACCESS-2a.md`). Every cell of the
 * spec's "What each requester gets", and every message. Who gets which grants is `grant-resolver.spec.ts`.
 */
import { describe, expect, it } from 'bun:test';

import { Access, grantedLevels, MissingGrantsError } from '../../../../runtime/access';
import { asActor, TEST_ACTOR_ID } from '../../../../runtime/access/testing';
import { requireRequester, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { errorBody, ForbiddenError, UnauthorizedError } from '../../../../runtime/errors';
import { knownErrorAnswer } from '../../../../runtime/known-errors';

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
	it('none at all: nobody is signed in, and nothing is allowed', () => {
		expect(access.allows('invoice.read')).toBe(false);
		const refusal = thrownBy(() => access.require('invoice.read'));
		expect(refusal).toBeInstanceOf(UnauthorizedError);
		expect(errorBody(refusal as UnauthorizedError)).toEqual({
			statusCode: 401,
			error: 'Unauthorized',
			code: 'unauthenticated',
			message: 'nobody is signed in, and this needs the permission invoice.read: sign in, then try again',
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
