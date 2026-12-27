/**
 * `runtime/requester.ts` (WAYS-1): what every way in calls before it runs anything. A refusal is one error by one
 * table, and a request never gets past it without a requester.
 */
import { describe, expect, it } from 'bun:test';
import { createGrantResolver } from '../../../runtime/access';
import { errorBody } from '../../../runtime/errors';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';
import {
	enterRequest,
	getTenantId,
	isTheAppItself,
	namesNobody,
	NO_TENANT,
	NOBODY,
	requireRequester,
	requireRequesterScope,
	systemActor,
	withAllTenants,
	withRequester,
	type RequesterContext,
} from '../../../runtime/base-classes/tenant-context';
import { getLoggerFactory, setLoggerFactory } from '../../../runtime/logger';
import { factsOf, requesterError, resolveRequester, type RequesterOutcome, type RequesterRefusal } from '../../../runtime/requester';

const facts = factsOf(new Request('http://localhost/'));
const access = createGrantResolver({ source: 'config', grants: { member: { 'task.read': ['tenant'] }, system: { 'key.read': ['tenant'] } }, defaultRole: null, tenants: false });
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

	it('refuses everybody where there is no port to ask, and lets a port name nobody: that one holds nothing, and is refused where somebody is needed', async () => {
		await expect(resolveRequester(null, access, facts)).rejects.toMatchObject({ status: 401, code: 'unauthenticated' });
		for (const requester of [{}, { tenantId: 't' }, { userId: '', roles: [] }, { userId: ' ' }, { roles: [''] }, { userId: '\t', roles: ['', ' '] }]) {
			const nobody = await resolveRequester(port({ requester }), access, facts);
			expect([requester, namesNobody(nobody), nobody.grants?.size]).toEqual([requester, true, 0]);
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

describe('the code that finds out who is asking (ACCESS-2b-2)', () => {
	it("runs as the app itself, in no tenant, whoever's context the request started in", async () => {
		const seen: unknown[] = [];
		const asks = {
			resolve: async () => {
				const { userId: _id, ...as } = requireRequester();
				seen.push([isTheAppItself(requireRequester()), 'tenantId' in as, as.scope, [...as.grants!.keys()]]);
				return { requester: { userId: 'ann', roles: ['member'] } };
			},
		};
		await resolveRequester(asks, access, facts);
		await withRequester({ userId: 'somebody', tenantId: 'theirs' }, () => resolveRequester(asks, access, facts));
		expect(seen).toEqual([[true, false, 'superuser', ['key.read']], [true, false, 'superuser', ['key.read']]]);
	});

	/** What a sign-in that builds its answer from the actor it runs as ends up being. */
	const copied = async (over: Partial<RequesterContext>) => resolveRequester({ resolve: async () => ({ requester: { ...requireRequester(), ...over } }) }, access, facts);
	const is = async (requester: RequesterContext) => enterRequest(requester, () => ({ app: isTheAppItself(requireRequester()), scope: requireRequesterScope(), kind: requireRequester().kind, holds: [...requireRequester().grants!.keys()] }));

	it("returns a person, never the app itself: a copy of the app's actor has its mark taken off, and what the mark brought", async () => {
		const ann = await copied({ userId: 'ann', roles: ['system', 'member'] });
		expect(ann.userId).toBe('ann');
		expect(await is(ann)).toEqual({ app: false, scope: 'user', kind: undefined, holds: ['task.read'] });
	});

	it("a copy that names nobody is nobody: the app's own id and role are not somebody's", async () => {
		expect(namesNobody(await copied({}))).toBe(true);
		expect((await copied({ tenantId: 'w' })).tenantId).toBe('w');
		expect(namesNobody(await copied({ tenantId: 'w' }))).toBe(true);
		// A key that says only its role keeps it.
		const key = await copied({ roles: ['member'] });
		expect([key.userId, key.roles, [...key.grants!.keys()]]).toEqual([undefined, ['member'], ['task.read']]);
	});

	it('says only what a sign-in may say: never every tenant, and nothing nobody decided on, marked or not', async () => {
		const everything = { userId: 'ann', organizationId: 'o', scope: 'org', orgUserIds: ['ann'], tenantId: 't', tenantScope: 'all', roles: ['member'], kind: 'agent', actedBy: 'admin', later: 'a field of tomorrow' } as const;
		const { grants, ...said } = await resolveRequester(port({ requester: everything }), access, facts);
		expect(said).toEqual({ userId: 'ann', organizationId: 'o', scope: 'org', orgUserIds: ['ann'], tenantId: 't', roles: ['member'], kind: 'agent', actedBy: 'admin' });
		expect([...grants!.keys()]).toEqual(['task.read']);
		const inEvery = await resolveRequester({ resolve: () => withAllTenants(() => ({ requester: { ...requireRequester(), userId: 'ann', tenantId: 't' } })) }, access, facts);
		expect('tenantScope' in inEvery).toBe(false);
	});

	it('who acts as somebody is said, and is no right: what that person holds, and nobody where there is no person', async () => {
		const acted = async (actedBy: unknown, over: Partial<RequesterContext> = {}) =>
			resolveRequester(port({ requester: { userId: 'ann', roles: ['member'], actedBy, ...over } }), access, facts);
		const ann = await resolveRequester(port({ requester: { userId: 'ann', roles: ['member'] } }), access, facts);
		expect(await acted('admin')).toEqual({ ...ann, actedBy: 'admin' });
		// Kept whoever it names: one left out would let through what refuses somebody who acts as another.
		expect((await acted('system')).actedBy).toBe('system');
		for (const nobody of ['', null, undefined]) expect(await acted(nobody)).toEqual(ann);
		expect(namesNobody(await acted('admin', { userId: undefined, roles: [] }))).toBe(true);
	});

	it('an empty id, a null one and the id of the app name nobody, marked or not', async () => {
		for (const userId of ['', null, undefined, '__system__'] as string[]) {
			expect([userId, namesNobody(await copied({ userId }))]).toEqual([userId, true]);
			expect([userId, namesNobody(await resolveRequester(port({ requester: { userId, roles: ['system'] } }), access, facts))]).toEqual([userId, true]);
		}
	});

	it('a blank id beside a role is a key and no person: the id goes, the role stays', async () => {
		for (const userId of [' ', '\t\n']) {
			const key = await resolveRequester(port({ requester: { userId, roles: ['member'] } }), access, facts);
			expect(['userId' in key, key.roles, [...key.grants!.keys()]]).toEqual([false, ['member'], ['task.read']]);
		}
	});

	it("a copy that went through JSON, which loses the mark, doesn't keep the reach; a port that says `superuser` itself does", async () => {
		const cached = await resolveRequester({ resolve: async () => ({ requester: JSON.parse(JSON.stringify({ ...requireRequester(), userId: 'ann', roles: ['member'] })) }) }, access, facts);
		expect(await is(cached)).toEqual({ app: false, scope: 'user', kind: undefined, holds: ['task.read'] });
	});

	it("a copy that says no role of its own gets the app's default one, never the role `system`", async () => {
		const withDefault = createGrantResolver({ source: 'config', grants: { member: { 'task.read': ['tenant'] } }, defaultRole: 'member', tenants: false });
		const ann = await resolveRequester({ resolve: async () => ({ requester: { ...requireRequester(), userId: 'ann' } }) }, withDefault, facts);
		expect([ann.roles, [...ann.grants!.keys()]]).toEqual([['member'], ['task.read']]);
	});

	describe('an app with a default role', () => {
		const withDefault = createGrantResolver({ source: 'config', grants: { member: { 'task.read': ['tenant'] } }, defaultRole: 'member', tenants: true });
		/** Who somebody is when the sign-in says this of them, and when it copies the actor it runs as and says this. */
		const says = (over: object) => resolveRequester(port({ requester: { userId: 'ann', ...over } }), withDefault, facts);
		const copies = (over: object) => resolveRequester({ resolve: async () => ({ requester: { ...requireRequester(), userId: 'ann', ...over } }) }, withDefault, facts);

		it('gives it to somebody whose roles the sign-in left out, and to nobody it says has none: `[]`, an untyped `null`, on a copy too', async () => {
			for (const roles of [[], null]) {
				for (const who of [await says({ roles }), await copies({ roles })]) expect([roles, who.roles, [...who.grants!.keys()]]).toEqual([roles, [], []]);
			}
			for (const who of [await says({}), await says({ roles: undefined }), await copies({}), await copies({ roles: undefined }), await copies({ roles: ['system'] })]) {
				expect([who.roles, [...who.grants!.keys()]]).toEqual([['member'], ['task.read']]);
			}
			// The word `system` from anybody else is a claim, and leaves none.
			expect((await says({ roles: ['system'] })).roles).toEqual([]);
		});

		it('a blank tenant is one nobody named, whatever else is said, so it opens nothing that naming none does not', async () => {
			for (const tenantId of ['', ' ', '\t\n']) {
				for (const over of [{}, { roles: [] }, { roles: ['member'] }]) {
					expect([tenantId, await says({ ...over, tenantId })]).toEqual([tenantId, await says(over)]);
					expect([tenantId, await copies({ ...over, tenantId })]).toEqual([tenantId, await copies(over)]);
				}
				const ann = await says({ tenantId });
				expect('tenantId' in ann).toBe(false);
				// As with none named: a read of rows that are in a tenant is refused, never answered.
				await expect(enterRequest(ann, () => getTenantId('TaskRepository'))).rejects.toMatchObject({ name: 'MissingTenantIdError' });
				expect((await says({ tenantId, roles: null })).needsWorkspace).toBe(true);
			}
			expect((await says({ tenantId: null })).tenantId).toBeNull();
		});
	});

	it('a sign-in that sets a scope itself keeps it', async () => {
		const org = { scope: 'org', organizationId: 'o', orgUserIds: ['ann'] } as const;
		for (const requester of [await copied({ userId: 'ann', ...org }), await resolveRequester(port({ requester: { userId: 'ann', ...org } }), access, facts)]) {
			expect(requester).toMatchObject(org);
		}
		const admin = await resolveRequester(port({ requester: { userId: 'ann', scope: 'superuser', roles: [] } }), access, facts);
		expect(admin.scope).toBe('superuser');
	});

	it("holds nothing from the role `system`, or the kind, copied from a token; the log says so", async () => {
		const warnings: string[] = [];
		const original = getLoggerFactory();
		const silent = () => {};
		setLoggerFactory(() => ({ debug: silent, log: silent, error: silent, warn: (message) => void warnings.push(String(message)) }));
		try {
			const fresh = createGrantResolver({ source: 'config', grants: { system: { 'key.read': ['tenant'] } }, defaultRole: null, tenants: false });
			const claims = await resolveRequester(port({ requester: { userId: 'mal', roles: ['system'], kind: 'system' } }), fresh, facts);
			expect([...claims.grants!]).toEqual([]);
			expect(isTheAppItself(claims)).toBe(false);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("the role 'system' is the app's own work's");
			// The app's own actor, by the same step, holds it.
			expect([...(await fresh.withGrants(systemActor(null))).grants!.keys()]).toEqual(['key.read']);
		} finally {
			setLoggerFactory(original);
		}
	});

	it("each request has a map of its own to hold what it may do: one that is written to reaches no other", async () => {
		const held = () => requireRequester().grants as Map<string, ReadonlySet<string>>;
		const ann = await resolveRequester(port({ requester: { userId: 'ann', roles: ['member'] } }), access, facts);
		for (const who of [NOBODY, ann]) {
			const before = [...who.grants!.keys()];
			await enterRequest(who, () => void held().set('task.delete', new Set(['tenant'])));
			expect(await enterRequest(who, () => [...held().keys()])).toEqual(before);
		}
	});

	it("a look-up's failed query is thrown on without its parameters: they are somebody's credentials", async () => {
		const driver = new Error('connect ECONNREFUSED');
		const failed = Object.assign(new Error('Failed query: select … params: sk_live_1', { cause: driver }), { query: 'select …', params: ['sk_live_1'] });
		await expect(resolveRequester({ resolve: () => Promise.reject(failed) }, access, facts)).rejects.toBe(driver);
		const other = new Error('no such session');
		await expect(resolveRequester({ resolve: () => Promise.reject(other) }, access, facts)).rejects.toBe(other);
	});
});
