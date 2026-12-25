/**
 * The edge step (ACCESS-2a): whose roles become which grants. Every row of the spec's table, over the `config` source and
 * over one that reads per tenant, and the warning for a role nobody declared.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { createGrantResolver } from '../../../../runtime/access';
import { testAccess } from '../../../../runtime/access/testing';
import { ROLE_SOURCE_NAMES } from '../../../../runtime/access/names';
import { ROLE_SOURCES, type RoleGrants } from '../../../../runtime/access/role-sources';
import { requireRequester, systemActor, tryGetRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { getLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';

const GRANTS: RoleGrants = {
	member: { 'task.read': ['own'], 'task.update': ['own'] },
	auditor: { 'task.read': ['tenant'], 'audit.read': ['tenant'] },
	guest: {},
};
const resolver = (defaultRole: string | null = 'member') => createGrantResolver({ source: 'config', grants: GRANTS, defaultRole, tenants: true });

/** The requester's roles, and its grants as `permission: levels`. */
const seen = ({ roles, grants }: RequesterContext) => ({
	roles,
	grants: Object.fromEntries([...grants!].map(([permission, levels]) => [permission, [...levels]])),
});
const MEMBER = { 'task.read': ['own'], 'task.update': ['own'] };
const NOTHING = { roles: [], grants: {} };

const warnings: string[] = [];
const original = getLoggerFactory();
beforeEach(() => {
	warnings.length = 0;
	const silent = () => {};
	setLoggerFactory(() => ({ debug: silent, log: silent, error: silent, warn: (message) => void warnings.push(String(message)) }));
});
afterEach(() => setLoggerFactory(original));

describe('ROLE_SOURCES', () => {
	it('has a row for every name, and no other', () => {
		expect(Object.keys(ROLE_SOURCES).sort()).toEqual([...ROLE_SOURCE_NAMES].sort());
	});
});

describe('withGrants', () => {
	it('a way in that names no role gets the default one, shown in its roles; with none configured, nothing', async () => {
		const requester = { userId: 'u', tenantId: 't' };
		expect(seen(await resolver().withGrants(requester))).toEqual({ roles: ['member'], grants: MEMBER });
		expect(seen(await resolver(null).withGrants(requester))).toEqual(NOTHING);
	});

	it('the three that look alike: no workspace and a stripped last role hold nothing; saying nothing of roles is the default', async () => {
		const { withGrants } = resolver();
		expect(seen(await withGrants({ userId: 'u', roles: [] }))).toEqual(NOTHING);
		expect(seen(await withGrants({ userId: 'u', tenantId: 't', roles: [] }))).toEqual(NOTHING);
		expect(seen(await withGrants({ userId: 'u', tenantId: 't' }))).toEqual({ roles: ['member'], grants: MEMBER });
	});

	it('nobody (a boundary that set only a tenant) never gets the default', async () => {
		for (const requester of [{}, { tenantId: 't' }, { tenantId: null }, { userId: '' }]) {
			expect(seen(await resolver().withGrants(requester))).toEqual(NOTHING);
		}
	});

	it('several roles hold the union, level by level, and the default is not added; one role holds its own', async () => {
		const { withGrants } = resolver();
		expect(seen(await withGrants({ userId: 'u', roles: ['member', 'auditor'] }))).toEqual({
			roles: ['member', 'auditor'],
			grants: { 'task.read': ['own', 'tenant'], 'task.update': ['own'], 'audit.read': ['tenant'] },
		});
		expect(seen(await withGrants({ userId: 'u', roles: ['auditor'] })).grants).toEqual({ 'task.read': ['tenant'], 'audit.read': ['tenant'] });
		expect(seen(await withGrants({ userId: 'u', roles: ['guest'] }))).toEqual({ roles: ['guest'], grants: {} });
		// The union was built beside the roles' own maps, which every other request shares.
		expect(seen(await withGrants({ userId: 'u', roles: ['member'] })).grants).toEqual(MEMBER);
	});

	it('keeps the rest of the requester, replaces the grants it came with, and changes nothing the second time', async () => {
		const { withGrants } = resolver();
		const system = systemActor('t');
		expect(await withGrants({ ...system, roles: ['guest'] })).toEqual({ ...system, roles: ['guest'], grants: new Map() });
		const forged = { userId: 'u', roles: ['guest'], grants: new Map([['task.delete', new Set(['tenant'])]]) };
		expect(seen(await withGrants(forged)).grants).toEqual({});
		for (const requester of [{}, { userId: 'u' }, { userId: 'u', roles: [] }, { userId: 'u', roles: ['member', 'auditor'] }]) {
			const once = await withGrants(requester);
			expect(await withGrants(once)).toEqual(once);
		}
	});

	it('a role nobody declared holds nothing, stays named, and is logged once with the declared ones', async () => {
		const { withGrants } = resolver();
		for (let i = 0; i < 3; i++) {
			expect(seen(await withGrants({ userId: 'u', roles: ['editor', 'member'] }))).toEqual({ roles: ['editor', 'member'], grants: MEMBER });
		}
		expect(warnings).toEqual([
			"the role 'editor' is not declared, so it grants nothing. Declared roles: member, auditor, guest. Declare it, or correct the name where the requester's roles are set.",
		]);
		// Names every object has are no roles either.
		expect(seen(await withGrants({ userId: 'u', roles: ['constructor', 'toString'] })).grants).toEqual({});
		expect(warnings).toHaveLength(3);
		await createGrantResolver({ source: 'config', grants: {}, defaultRole: null, tenants: false }).withGrants({ userId: 'u', roles: ['member'] });
		expect(warnings.at(-1)).toContain('Declared roles: none.');
		// The app itself, in an app that declares no `system`: every sign-in is looked up as it, so the log would say it always.
		expect(seen(await withGrants(systemActor(null))).grants).toEqual({});
		expect(warnings).toHaveLength(4);
	});

	it("asks for the requester's own tenant, each time: two at once, in two tenants, each get theirs", async () => {
		const asked: unknown[] = [];
		const { config } = ROLE_SOURCES;
		const TENANTS: Record<string, RoleGrants> = {
			north: { admin: { 'task.delete': ['tenant'] } },
			south: { admin: { 'task.read': ['tenant'] } },
		};
		// A source that reads per tenant, slower for the first: what a database source is.
		(ROLE_SOURCES as { config: unknown }).config = () => ({
			rolesIn: async (tenantId: string | null | undefined) => {
				asked.push(tenantId);
				await new Promise((r) => setTimeout(r, tenantId === 'north' ? 10 : 1));
				return config(TENANTS[tenantId ?? ''] ?? {}).rolesIn(tenantId);
			},
		});
		try {
			const { withGrants } = resolver(null);
			const admin = (tenantId?: string | null) => withGrants({ userId: 'u', roles: ['admin'], ...(tenantId === undefined ? {} : { tenantId }) });
			const [north, south] = await Promise.all([admin('north'), admin('south')]);
			expect(seen(north!).grants).toEqual({ 'task.delete': ['tenant'] });
			expect(seen(south!).grants).toEqual({ 'task.read': ['tenant'] });
			// Again, the other way round: nothing was kept from the first two.
			expect(seen(await admin('south')).grants).toEqual({ 'task.read': ['tenant'] });
			expect(seen(await admin(null)).grants).toEqual({});
			expect(seen(await admin()).grants).toEqual({});
			expect(asked).toEqual(['north', 'south', 'south', null, undefined]);
		} finally {
			(ROLE_SOURCES as { config: unknown }).config = config;
		}
	});
});

describe('the role system is only the app\'s own work\'s (ACCESS-2b-1)', () => {
	// A fresh one for each, because a warning is logged once.
	const fresh = () =>
		createGrantResolver({ source: 'config', grants: { system: { 'task.delete': ['tenant'] }, member: { 'task.read': ['tenant'] } }, defaultRole: 'system', tenants: false });
	const LOGGED = [
		"the role 'system' is the app's own work's, so it grants nothing to anybody who signs in. Take it out of the requester's roles; " +
			"the app's own work runs as systemActor(tenantId).",
	];

	it.each([
		['a person whose roles name it', { userId: 'u', roles: ['system', 'member'] }],
		['an agent whose roles name it', { userId: 'u', kind: 'agent', roles: ['system', 'member'] }],
		['a token with roles and no user', { roles: ['system', 'member'] }],
		["a sign-in that says kind: 'system'", { userId: 'u', kind: 'system', roles: ['system', 'member'] }],
		['a copy of the actor, sent somewhere and read back', { ...JSON.parse(JSON.stringify(systemActor('t'))), roles: ['system', 'member'] }],
	] as Array<[string, RequesterContext]>)('%s: nothing from it, the rest of what they hold, and a line in the log', async (_who, requester) => {
		expect(seen(await fresh().withGrants(requester)).grants).toEqual({ 'task.read': ['tenant'] });
		expect(warnings).toEqual(LOGGED);
	});

	it('nor through the default role', async () => {
		expect(seen(await fresh().withGrants({ userId: 'u' })).grants).toEqual({});
		expect(warnings).toEqual(LOGGED);
	});

	it('the app holds it, in whatever tenant it then works', async () => {
		const actor = systemActor('t');
		for (const requester of [actor, { ...actor, tenantId: 'other' }]) {
			expect(seen(await fresh().withGrants(requester)).grants).toEqual({ 'task.delete': ['tenant'] });
		}
		expect(warnings).toEqual([]);
	});
});

describe('runAs (ACCESS-2b-1)', () => {
	it('runs the work as the requester, with their grants, and gives back what it returns', async () => {
		const got = await resolver().runAs({ userId: 'u', tenantId: 't', roles: ['auditor'] }, async () => {
			await new Promise((r) => setTimeout(r, 1));
			return seen(requireRequester());
		});
		expect(got).toEqual({ roles: ['auditor'], grants: { 'task.read': ['tenant'], 'audit.read': ['tenant'] } });
		expect(tryGetRequester()).toBeUndefined();
	});

	it('awaits a lazy result inside, passes an error on, and leaves the outer requester as it was', async () => {
		const access = resolver();
		await access.runAs({ userId: 'outer' }, async () => {
			const lazy = { then: (done: (who: unknown) => void) => done(tryGetRequester()?.userId) } as PromiseLike<unknown>;
			expect(await access.runAs({ userId: 'inner' }, () => lazy)).toBe('inner');
			// Awaited by hand: `expect(…).rejects` turns Bun's event loop itself, and the context doesn't survive that.
			const failure = await access.runAs({ userId: 'inner' }, () => Promise.reject(new Error('its own'))).then(() => null, (err: Error) => err);
			expect(requireRequester().userId).toBe('outer');
			expect(failure?.message).toBe('its own');
		});
	});

	it('says whether the app has tenants, as it was told', () => {
		expect([testAccess().tenants, testAccess({ tenants: true }).tenants]).toEqual([false, true]);
	});
});
