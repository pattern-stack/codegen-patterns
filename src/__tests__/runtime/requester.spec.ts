/**
 * `runtime/requester.ts` (WAYS-1): what every way in calls before it runs anything. A refusal is one error by one
 * table, and a request never gets past it without a requester.
 */
import { describe, expect, it } from 'bun:test';
import { createGrantResolver } from '../../../runtime/access';
import { errorBody } from '../../../runtime/errors';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';
import { NO_TENANT } from '../../../runtime/base-classes/tenant-context';
import { factsOf, requesterError, resolveRequester, type RequesterOutcome, type RequesterRefusal } from '../../../runtime/requester';

const facts = factsOf(new Request('http://localhost/'));
const access = createGrantResolver({ source: 'config', grants: { member: { 'task.read': ['tenant'] } }, defaultRole: null, tenants: false });
const port = (outcome: unknown) => ({ resolve: async () => outcome as RequesterOutcome });

describe('requesterError', () => {
	it.each([
		['unauthenticated', 401, 'Unauthorized'],
		['not-a-member', 403, 'Forbidden'],
		['bad-workspace', 400, 'Bad Request'],
	] as const)('%s is %i, its reason the code and what to do in the message', (reason, statusCode, error) => {
		const refusal: RequesterRefusal = { reason, detail: 'what happened', instead: 'what to do' };
		expect(errorBody(requesterError(refusal))).toEqual({ statusCode, error, code: reason, message: 'what happened: what to do' });
	});
});

describe('factsOf', () => {
	it("reads a request's headers by any case, a missing one as undefined, and its path without the query", () => {
		const f = factsOf(new Request('http://localhost/tasks/1?page=2', { headers: { 'X-Workspace': 'w' } }));
		expect(f.header('x-workspace')).toBe('w');
		expect(f.header('X-Other')).toBeUndefined();
		expect(f.path).toBe('/tasks/1');
	});

	it('decodes the path as a router does, so an escaped /w/ still names its workspace; a malformed one is as sent', () => {
		expect(factsOf(new Request('http://localhost/%77/abc/tasks')).path).toBe('/w/abc/tasks');
		expect(factsOf(new Request('http://localhost/x/%FF')).path).toBe('/x/%FF');
	});
});

describe('resolveRequester', () => {
	it.each([SYSTEM_TENANT, NO_TENANT])("refuses a request whose tenant is a job run's word for none, %s: a port that copies a header unchecked", async (tenantId) => {
		const refused = await resolveRequester(port({ requester: { userId: 'u', tenantId, roles: ['member'] } }), access, facts).then(() => null, (err: unknown) => err);
		expect(refused).toMatchObject({ status: 400, code: 'bad-workspace' });
		expect((refused as Error).message).toContain(`'${tenantId}' isn't a workspace id`);
		// The app's own code may say either; and a port may say, with null, that somebody acts among the rows of no tenant.
		expect((await resolveRequester(port({ requester: { userId: 'u', tenantId: null, roles: [] } }), access, facts)).tenantId).toBeNull();
	});

	it('gives the requester as the port gave it, with what its roles hold, whatever grants the port gave (ACCESS-2a)', async () => {
		const requester = { userId: 'u', tenantId: 'w', roles: ['member'] };
		const held = { ...requester, grants: new Map([['task.read', new Set(['tenant'])]]) };
		expect(await resolveRequester(port({ requester }), access, facts)).toEqual(held);
		const grants = new Map([['task.delete', new Set(['tenant'])]]);
		expect(await resolveRequester(port({ requester: { ...requester, grants } }), access, facts)).toEqual(held);
	});

	it('throws a refusal as its error', async () => {
		const refusal = { reason: 'not-a-member', detail: 'no', instead: 'ask' };
		await expect(resolveRequester(port({ refusal }), access, facts)).rejects.toMatchObject({ status: 403, code: 'not-a-member' });
	});

	it('refuses nobody: no port to ask, or a port that names nobody', async () => {
		const none = [null, ...[{}, { tenantId: 't' }, { userId: '', roles: [] }, { userId: ' ' }, { roles: [''] }, { userId: '\t', roles: ['', ' '] }].map((requester) => port({ requester }))];
		for (const from of none) {
			await expect(resolveRequester(from, access, facts)).rejects.toMatchObject({ status: 401, code: 'unauthenticated' });
		}
		// A key with a role and no person is somebody, a blank role beside it or not.
		for (const roles of [['member'], ['', 'member']]) {
			expect((await resolveRequester(port({ requester: { roles } }), access, facts)).roles).toEqual(roles);
		}
	});

	it('throws, never goes on, when the port answers with neither', async () => {
		for (const outcome of [{}, { requester: undefined }, { requester: null }]) {
			await expect(resolveRequester(port(outcome), access, facts)).rejects.toThrow('neither a requester nor a refusal');
		}
	});
});
