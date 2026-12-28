/**
 * LINK-1 (#704, #862) — a link is in scope exactly when both its ends are, against real Postgres.
 *
 * A junction table has no tenant column and no `deleted_at`, so what says whose link a row is, is the scope of the two
 * entities it joins. Three junctions, through the repositories, the services and the manifest the CLI just generated:
 *
 *   account × work_site        a global end and a tenant-scoped one: anyone may read the account, so only the work site
 *                              says whose link it is
 *   site × sensor              both ends soft-delete, user-tracked and tenant-scoped
 *   org_lead × smart_light     both ends synced from a provider, one of them tenant-scoped
 *
 *   K-1  a global row's `with` returns only the caller's links
 *   K-2  so do the pairing finders, list and count
 *   K-3  `listAssoc` leaves out a link whose counterparty is soft-deleted, a page stays full, and a restore brings it back
 *   K-4  a hand-written `db.query` root is scoped by the client the app injects (SCOPE-1), and so is the hop into a link
 *        from an end that has no tenant
 *   K-5  an end that is another user's hides its link
 *   K-6  linking another tenant's end is refused with the answer an id that names no row gets, and writes nothing,
 *        neither it nor the batch it is in
 *   K-7  linking a soft-deleted end is refused; a link to one can still be updated and removed
 *   K-8  no link write runs inside `withAllTenants()`; `withTenantScope()` is the way across
 *   K-9  a read with no requester throws
 *   K-10 a sync resolves each end in the caller's own tenant, whoever owns the row
 *   K-11 a link the caller can't read, or can't make, records nothing; the caller's own records its events (LAYER-3)
 *
 * Links are planted with raw Drizzle where the point is what a READ returns, not what a write refuses.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { eq } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { acting } from '../../_acting';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type * as Schema from '../schema';

type TenantContext = typeof import('@shared/base-classes/tenant-context');

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let schema: typeof Schema;
let withRequester: TenantContext['withRequester'];
let withAllTenants: TenantContext['withAllTenants'];
let withTenantScope: TenantContext['withTenantScope'];
let violations: typeof import('../../../runtime/db-constraint-errors');
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in relation-scope.test.ts).
let unscopedClient: typeof import('@shared/base-classes/scoped-client').unscopedClient;
let accounts: any;
let accountSites: any;
let accountSiteLinks: any;
let siteSensorLinks: any;
let siteSensors: any;
let leadLights: any;
let ownedLinks: any;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_OTHER = '44444444-4444-4444-8444-444444444444';
const NO_ROW = '99999999-9999-4999-8999-999999999999';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	schema = await import('../schema');
	({ withRequester, withAllTenants, withTenantScope } = await import('@shared/base-classes/tenant-context'));
	violations = await import('../../../runtime/db-constraint-errors');
	({ unscopedClient } = await import('@shared/base-classes/scoped-client'));
	const { AccountRepository } = await import('@gen/modules/accounts/account.repository');
	const { WorkSiteRepository } = await import('@gen/modules/work-sites/work-site.repository');
	const { SiteRepository } = await import('@gen/modules/sites/site.repository');
	const { SensorRepository } = await import('@gen/modules/sensors/sensor.repository');
	const { AccountWorkSiteRepository } = await import('@gen/modules/account-work-sites/account-work-site.repository');
	const { AccountWorkSiteService } = await import('@gen/modules/account-work-sites/account-work-site.service');
	const { SiteSensorRepository } = await import('@gen/modules/site-sensors/site-sensor.repository');
	const { SiteSensorService } = await import('@gen/modules/site-sensors/site-sensor.service');
	const { OrgLeadSmartLightRepository } = await import('@gen/modules/org-lead-smart-lights/org-lead-smart-light.repository');
	const db = getTestDb() as any;
	accounts = new AccountRepository(db);
	accountSiteLinks = new AccountWorkSiteRepository(db);
	accountSites = acting({ holds: ['account.read', 'account.update'] }, new AccountWorkSiteService(accountSiteLinks, accounts, new WorkSiteRepository(db)));
	siteSensorLinks = new SiteSensorRepository(db);
	siteSensors = acting({ holds: ['site.read', 'site.update'] }, new SiteSensorService(siteSensorLinks, new SiteRepository(db), new SensorRepository(db)));
	leadLights = new OrgLeadSmartLightRepository(db);

	// No generated entity is both synced and a user's, so this link is written by hand, over the family test tables.
	const { JunctionIntegrationRepository } = await import('../../../runtime/base-classes/junction-integration-repository');
	class OwnedLinkRepository extends (JunctionIntegrationRepository as any) {
		readonly table = schema.crmOwnedLinks;
		protected readonly behaviors = {
			timestamps: false,
			softDelete: false,
			userTracking: false,
			tenantScoped: false,
			ends: [
				{
					table: schema.tenantCrmEntities,
					key: 'ownedEntityId',
					scope: { tenantScoped: true, tenantColumn: 'tenantId', softDelete: true, userTracking: true },
				},
			],
		};
		protected readonly integrationConfig = {
			left: { column: 'crmEntityId', refTable: schema.crmEntities },
			right: { column: 'ownedEntityId', refTable: schema.tenantCrmEntities },
			roleColumn: null,
		};
	}
	ownedLinks = new OwnedLinkRepository(db);
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
	withRequester({ userId: USER_A, organizationId: null, tenantId }, fn);

/** One global account, linked to a work site of tenant A and one of tenant B. */
async function seedAccount() {
	const db = getTestDb();
	const [account] = await db.insert(schema.accounts).values({ name: 'Shared supplier' }).returning();
	const [mine, theirs] = await db
		.insert(schema.work_sites)
		.values([
			{ name: 'A yard', tenantId: TENANT_A },
			{ name: 'B yard', tenantId: TENANT_B },
		])
		.returning();
	await db.insert(schema.accountWorkSites).values([
		{ accountId: account!.id, workSiteId: theirs!.id },
		{ accountId: account!.id, workSiteId: mine!.id },
	]);
	return { accountId: account!.id, mine: mine!.id, theirs: theirs!.id };
}

const accountLinks = async () => (await getTestDb().select().from(schema.accountWorkSites)).map((l) => l.workSiteId).sort();

/** One site of tenant A, user A, and one sensor linked to it per entry, in that order. */
async function seedSite(sensors: Array<{ label: string; userId?: string; deletedAt?: Date }>) {
	const db = getTestDb();
	const mine = { tenantId: TENANT_A, userId: USER_A };
	const [region] = await db.insert(schema.regions).values({ name: 'North', ...mine }).returning();
	const [site] = await db.insert(schema.sites).values({ name: 'Mill', regionId: region!.id, ...mine }).returning();
	const ids: Record<string, string> = {};
	for (const sensor of sensors) {
		const [row] = await db.insert(schema.sensors).values({ ...mine, ...sensor }).returning();
		ids[sensor.label] = row!.id;
		await db.insert(schema.siteSensors).values({ siteId: site!.id, sensorId: row!.id });
	}
	return { siteId: site!.id, ids };
}

const workSiteIds = (rows: Array<{ workSiteId: string }>) => rows.map((r) => r.workSiteId);
const labels = (rows: Array<{ entity?: { label: string } }>) => rows.map((r) => r.entity?.label ?? 'undefined');

/** The 4xx body a refused write answers with, or what happened instead. */
async function refusal(write: () => Promise<unknown>): Promise<unknown> {
	try {
		await write();
	} catch (err) {
		const violation = violations.constraintViolationOf(err);
		return violation ? violations.constraintViolationBody(violation) : String(err);
	}
	return 'written';
}

/** The same body with the id it names taken out, so two refusals can be compared. */
const withoutId = (body: unknown, id: string) => JSON.parse(JSON.stringify(body).replaceAll(id, '<id>'));

d('LINK-1 — reads: a link is in scope exactly when both its ends are', () => {
	test("K-1 — a global row's `with` returns only the caller's links", async () => {
		const { accountId, mine, theirs } = await seedAccount();
		const read = () => accounts.findById(accountId, { with: { accountWorkSites: true } });
		expect(workSiteIds((await as(TENANT_A, read)).accountWorkSites)).toEqual([mine]);
		expect(workSiteIds((await as(TENANT_B, read)).accountWorkSites)).toEqual([theirs]);
	});

	test('K-2 — so do the pairing finder, list and count', async () => {
		const { accountId, mine } = await seedAccount();
		await as(TENANT_A, async () => {
			expect(workSiteIds(await accountSiteLinks.findByAccountId(accountId))).toEqual([mine]);
			expect(workSiteIds(await accountSiteLinks.list())).toEqual([mine]);
			expect(await accountSiteLinks.count()).toBe(1);
			expect((await accountSites.listAssoc('left', accountId)).map((r: any) => r.entity?.name)).toEqual(['A yard']);
		});
	});

	test('K-3 — listAssoc leaves out a link whose counterparty is soft-deleted, a page stays full, a restore brings it back', async () => {
		const { siteId, ids } = await seedSite([
			{ label: 'gone', deletedAt: new Date() },
			{ label: 'first' },
			{ label: 'second' },
		]);
		const page = (limit: number) => as(TENANT_A, () => siteSensors.listAssoc('left', siteId, { limit }));
		expect(labels(await page(2))).toEqual(['first', 'second']);
		expect(labels(await page(1))).toEqual(['first']);

		await getTestDb().update(schema.sensors).set({ deletedAt: null }).where(eq(schema.sensors.id, ids.gone!));
		expect(labels(await page(10)).sort()).toEqual(['first', 'gone', 'second']);
	});

	test('K-4 — a link read by hand returns the caller\'s links, at the root and through a global end', async () => {
		const { accountId, mine, theirs } = await seedAccount();
		const raw = unscopedClient(getTestDb(), "proves the other tenant's link is there");
		const all = await as(TENANT_A, () => raw.query.accountWorkSites.findMany());
		expect(workSiteIds(all).sort()).toEqual([mine, theirs].sort());

		const rows = await as(TENANT_A, () =>
			getTestDb().query.accountWorkSites.findMany({ with: { workSite: true } }),
		);
		expect(workSiteIds(rows)).toEqual([mine]);
		// `accounts` has no scope of its own: the link's is on the hop.
		const account = await as(TENANT_A, () =>
			getTestDb().query.accounts.findFirst({ where: { id: accountId }, with: { accountWorkSites: true } }),
		);
		expect(workSiteIds(account!.accountWorkSites)).toEqual([mine]);
		// The link is in scope only while its ends are, so the hop to one always finds a row.
		expect(rows.map((r) => r.workSite?.name)).toEqual(['A yard']);
	});

	test("K-5 — an end that is another user's hides its link", async () => {
		const { siteId, ids } = await seedSite([{ label: 'theirs', userId: USER_OTHER }, { label: 'mine' }]);
		const found = await as(TENANT_A, () => siteSensorLinks.findBySiteId(siteId));
		expect(found.map((l: { sensorId: string }) => l.sensorId)).toEqual([ids.mine!]);
	});

	test('K-9 — a read with no requester throws', async () => {
		await seedAccount();
		await expect(accountSiteLinks.list()).rejects.toThrow(/No requester context active/);
	});
});

d('LINK-1 — writes: a link is made only between rows the caller can read', () => {
	test("K-6 — attach to another tenant's end answers as for an id that names no row, and writes nothing", async () => {
		const { accountId, mine, theirs } = await seedAccount();
		const before = await accountLinks();
		await as(TENANT_A, async () => {
			const missing = await refusal(() => accountSites.attach(accountId, NO_ROW));
			expect(missing).toMatchObject({ statusCode: 422, code: 'foreign_key_violation', fields: 'workSiteId' });
			// B already has this link: a 409 here would say so.
			const foreign = await refusal(() => accountSites.attach(accountId, theirs));
			expect(withoutId(foreign, theirs)).toEqual(withoutId(missing, NO_ROW));
			const moved = await refusal(() => accountSiteLinks.updateLink(accountId, mine, { workSiteId: theirs }));
			expect(withoutId(moved, theirs)).toEqual(withoutId(missing, NO_ROW));
		});
		expect(await accountLinks()).toEqual(before);

		// And with no link of B's in the way, where the write used to go through.
		const [free] = await getTestDb().insert(schema.accounts).values({ name: 'Unlinked' }).returning();
		expect(await as(TENANT_A, () => refusal(() => accountSites.attach(free!.id, theirs)))).toMatchObject({
			statusCode: 422,
			code: 'foreign_key_violation',
		});
		expect(await accountLinks()).toEqual(before);
	});

	test('K-6b — a refused link in a batch leaves none of the batch behind', async () => {
		const { accountId, theirs } = await seedAccount();
		const db = getTestDb();
		const yards = await db
			.insert(schema.work_sites)
			.values(['East', 'West'].map((name) => ({ name, tenantId: TENANT_A })))
			.returning();
		const before = await accountLinks();
		const batch = [yards[0]!.id, theirs, yards[1]!.id].map((workSiteId) => ({ accountId, workSiteId }));
		const answer = await as(TENANT_A, () =>
			refusal(() =>
				db.transaction(async (tx) => {
					// One after another: a create checks its ends first, and one still waiting when the refusal ends the
					// transaction would commit on its own.
					for (const link of batch) await accountSiteLinks.create(link, tx);
				}),
			),
		);
		expect(answer).toMatchObject({ statusCode: 422, fields: 'workSiteId' });
		expect(await accountLinks()).toEqual(before);
	});

	test('K-7 — attach to a soft-deleted end is refused, and so is moving a link to one', async () => {
		const { siteId, ids } = await seedSite([{ label: 'live' }]);
		const [gone] = await getTestDb()
			.insert(schema.sensors)
			.values({ label: 'gone', tenantId: TENANT_A, userId: USER_A, deletedAt: new Date() })
			.returning();
		await as(TENANT_A, async () => {
			const refused = { statusCode: 422, code: 'foreign_key_violation', fields: 'sensorId' };
			expect(await refusal(() => siteSensors.attach(siteId, gone!.id))).toMatchObject(refused);
			expect(await refusal(() => siteSensorLinks.updateLink(siteId, ids.live, { sensorId: gone!.id }))).toMatchObject(refused);
		});
		const rows = await getTestDb().select().from(schema.siteSensors);
		expect(rows.map((r) => r.sensorId)).toEqual([ids.live!]);
	});

	test('K-7b — a link to a soft-deleted end can still be updated whole, and removed', async () => {
		const { siteId, ids } = await seedSite([{ label: 'gone', deletedAt: new Date() }]);
		const [link] = await getTestDb().select().from(schema.siteSensors);
		await as(TENANT_A, async () => {
			const updated = await siteSensorLinks.updateLink(siteId, ids.gone, { ...link, isPrimary: true });
			expect(updated.map((l: { isPrimary: boolean }) => l.isPrimary)).toEqual([true]);
			await siteSensors.detach(siteId, ids.gone);
		});
		expect(await getTestDb().select().from(schema.siteSensors)).toEqual([]);
	});

	test('K-8 — no link write runs inside withAllTenants(); withTenantScope() is the way across', async () => {
		const { accountId, mine, theirs } = await seedAccount();
		const before = await accountLinks();
		const writes: Record<string, () => Promise<unknown>> = {
			attach: () => accountSites.attach(accountId, NO_ROW),
			detach: () => accountSites.detach(accountId, mine),
			updateLink: () => accountSiteLinks.updateLink(accountId, mine, { isPrimary: true }),
			integrationUpsertOne: () =>
				leadLights.integrationUpsertOne({ orgLeadExternalId: 'x', smartLightExternalId: 'y', userId: USER_A }, 'crm'),
			deleteByExternalId: () => leadLights.deleteByExternalId('x::y', 'crm'),
		};
		for (const [name, write] of Object.entries(writes)) {
			const answer = await as(TENANT_A, () => withAllTenants(() => refusal(write)));
			expect(`${name}: ${answer}`).toContain('a link has no tenant of its own to name');
		}
		expect(await accountLinks()).toEqual(before);

		await as(TENANT_A, () => withTenantScope(TENANT_B, () => accountSites.detach(accountId, theirs)));
		expect(await accountLinks()).toEqual([mine]);
	});
});

d("LINK-1 — integration: each end resolves in the caller's own tenant", () => {
	/** A lead `lead-1` in each tenant, a lead only B has, and one light everyone reads. */
	async function seedLeads() {
		const db = getTestDb();
		const [household] = await db.insert(schema.households).values({ name: 'H' }).returning();
		const [light] = await db
			.insert(schema.smart_lights)
			.values({ name: 'Lamp', householdId: household!.id, provider: 'crm', externalId: 'light-1' })
			.returning();
		const lead = async (organizationId: string, externalId: string) => {
			const [row] = await db
				.insert(schema.org_leads)
				.values({ name: externalId, organizationId, provider: 'crm', externalId })
				.returning();
			return row!.id;
		};
		return {
			lightId: light!.id,
			a: await lead(TENANT_A, 'lead-1'),
			b: await lead(TENANT_B, 'lead-1'),
			onlyB: await lead(TENANT_B, 'lead-2'),
		};
	}
	const link = (orgLeadExternalId: string) => ({ orgLeadExternalId, smartLightExternalId: 'light-1', userId: USER_A });

	test('K-10 — two tenants share an external id: each upsert links its own row', async () => {
		const { a, b } = await seedLeads();
		const upsert = () => leadLights.integrationUpsertOne(link('lead-1'), 'crm');
		expect((await as(TENANT_A, upsert)).orgLeadId).toBe(a);
		expect((await as(TENANT_B, upsert)).orgLeadId).toBe(b);
		const projected = () => leadLights.findByExternalIdProjected('lead-1::light-1', 'crm');
		expect((await as(TENANT_A, projected))?.record.orgLeadId).toBe(a);
		expect((await as(TENANT_B, projected))?.record.orgLeadId).toBe(b);
	});

	test('K-10b — an id only the other tenant has is unresolved, and its link is not deleted', async () => {
		const { onlyB, lightId } = await seedLeads();
		await getTestDb().insert(schema.orgLeadSmartLights).values({ orgLeadId: onlyB, smartLightId: lightId });
		await as(TENANT_A, async () => {
			await expect(leadLights.integrationUpsertOne(link('lead-2'), 'crm')).rejects.toThrow(/unresolved parent 'lead-2'/);
			expect(await leadLights.deleteByExternalId('lead-2::light-1', 'crm')).toBeNull();
		});
		expect(await getTestDb().select().from(schema.orgLeadSmartLights)).toHaveLength(1);
	});

	// An external id is unique in a tenant, whoever owns the row it names, and a job runs for a tenant, not a user.
	test('K-10c — a sync with a tenant and no user links a row somebody owns; the link then reads as its ends do', async () => {
		const db = getTestDb();
		const synced = (externalId: string) => ({ name: externalId, provider: 'crm', externalId });
		await db.insert(schema.crmEntities).values(synced('shop-1'));
		const [owned] = await db
			.insert(schema.tenantCrmEntities)
			.values({ ...synced('order-1'), tenantId: TENANT_A, userId: USER_OTHER })
			.returning();
		const asJob = <T>(fn: () => Promise<T>): Promise<T> => withRequester({ tenantId: TENANT_A }, fn);
		const write = { crmEntityExternalId: 'shop-1', ownedEntityExternalId: 'order-1' };
		const id = 'shop-1::order-1';

		expect((await asJob(() => ownedLinks.integrationUpsertOne(write, 'crm'))).ownedEntityId).toBe(owned!.id);
		expect(await asJob(() => ownedLinks.findByExternalIdProjected(id, 'crm'))).toMatchObject({ record: { id } });

		const seenBy = (userId: string) => withRequester({ userId, tenantId: TENANT_A }, () => ownedLinks.count());
		expect([await seenBy(USER_OTHER), await seenBy(USER_A)]).toEqual([1, 0]);

		expect(await asJob(() => ownedLinks.deleteByExternalId(id, 'crm'))).toEqual({ id });
		expect(await db.select().from(schema.crmOwnedLinks)).toEqual([]);
	});

	test('K-11 — a link out of scope is neither removed nor recorded, and a refused one leaves no event', async () => {
		const { accountId, mine, theirs } = await seedAccount();
		const published: { type: string; aggregateId: string }[] = [];
		accountSites.eventBus = { publishMany: async (events: any[]) => void published.push(...events) };
		try {
			await as(TENANT_A, async () => {
				await accountSites.detach(accountId, theirs);
				await expect(accountSites.attach(accountId, theirs)).rejects.toThrow(/is not present/);
				expect(published).toEqual([]);
				expect(await accountLinks()).toEqual([mine, theirs].sort());

				await accountSites.detach(accountId, mine);
				await accountSites.attach(accountId, mine);
				const key = `${accountId}:${mine}`;
				expect(published.map((e) => [e.type, e.aggregateId])).toEqual([
					['account_work_site.deleted', key],
					['account_work_site.created', key],
				]);
			});
			// A link has no tenant column of its own to be recorded under, so none is written where the caller's isn't the row's.
			expect(accountSiteLinks.tenantOf({ accountId, workSiteId: mine })).toBeUndefined();
			await as(TENANT_A, () =>
				withAllTenants(() => expect(accountSites.attach(accountId, theirs)).rejects.toThrow(/withTenantScope/)),
			);
			expect(published).toHaveLength(2);
		} finally {
			accountSites.eventBus = undefined;
		}
	});
});
