/**
 * Whom `SignedInGuard` takes for somebody: a person, or a key with a role and no person. A tenant alone is nobody. What it
 * does on a running app is in `cli/generated-routes-sign-in.test.ts`.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { withRequester, type RequesterContext } from '../../../runtime/base-classes/tenant-context';
import { Public, SignedInGuard } from '../../../runtime/nest-signed-in.guard';

class Routes {
	guarded(): void {}
}
@Public()
class PublicRoutes {
	open(): void {}
}
const on = (cls: new () => object, handler: () => void) => ({ getHandler: () => handler, getClass: () => cls }) as unknown as ExecutionContext;
const guard = new SignedInGuard();
const guarded = () => guard.canActivate(on(Routes, Routes.prototype.guarded));

describe('SignedInGuard', () => {
	it.each<[string, RequesterContext]>([
		['a person', { userId: 'ann' }],
		['a person with no role', { userId: 'ann', roles: [] }],
		['a key with a role and no person', { roles: ['robot'], tenantId: 't' }],
	])('%s is let through', async (_who, requester) => {
		expect(await withRequester(requester, guarded)).toBe(true);
	});

	it.each<[string, RequesterContext]>([
		['a tenant and nobody in it', { tenantId: 't' }],
		['an empty id', { userId: '', roles: [], tenantId: 't' }],
		['a blank id', { userId: ' ' }],
		['a blank role', { roles: [''], tenantId: 't' }],
		['nothing', {}],
	])('%s is a 401', async (_who, requester) => {
		await expect(withRequester(requester, guarded)).rejects.toThrow(UnauthorizedException);
	});

	it('no requester at all is a 401, except on a controller marked `@Public()`', () => {
		expect(guarded).toThrow(UnauthorizedException);
		expect(guard.canActivate(on(PublicRoutes, PublicRoutes.prototype.open))).toBe(true);
	});
});
