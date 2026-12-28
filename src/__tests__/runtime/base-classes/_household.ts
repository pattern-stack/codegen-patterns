/**
 * TEN-2's tables, repositories and service, written by hand as the generator prints them: an app whose tenant is a
 * `household`, scoped by its own `id`. `tenant-own-table.spec.ts` reads the statements they send, and
 * `test/scaffold/tests/tenant-own-table.test.ts` runs them.
 */
import { integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { TENANT_LEVEL } from '../../../../runtime/access/names';
import { BaseRepository, type BehaviorConfig, type ConflictKey } from '../../../../runtime/base-classes/base-repository';
import { BaseService } from '../../../../runtime/base-classes/base-service';
import { IntegratedEntityRepository } from '../../../../runtime/base-classes/integrated-entity-repository';
import type { IntegrationUpsertConfig } from '../../../../runtime/base-classes/integration-upsert-config';
import { tableScope } from '../../../../runtime/base-classes/scope-filters';
import { withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import type { VersionTree } from '../../../../runtime/base-classes/versions';

export const SCHEMA = 'tenant_own_table';
const app = pgSchema(SCHEMA);
const id = () => uuid('id').primaryKey().defaultRandom();
const householdId = () => uuid('household_id').notNull();

export const households = app.table('households', {
	id: id(),
	slug: text('slug').unique(),
	name: text('name').notNull(),
	motto: text('motto'),
	provider: text('provider'),
	externalId: text('external_id'),
	deletedAt: timestamp('deleted_at'),
	deletedAtSource: timestamp('deleted_at_source'),
	createdAt: timestamp('created_at').notNull().defaultNow(),
	updatedAt: timestamp('updated_at').notNull().defaultNow(),
});
/** A kind of household (`inherits:`): one id over the two tables. */
export const homes = app.table('homes', { id: uuid('id').primaryKey(), floors: integer('floors').notNull() });
/** A part that is `tenant_scoped`: its key IS its tenant column. */
export const rooms = app.table('rooms', { id: id(), householdId: householdId(), name: text('name').notNull() });
/** A part that says nothing about tenants. */
export const notices = app.table('notices', { id: id(), householdId: householdId(), name: text('name').notNull() });
/** A version of the household, and a part under it. */
export const houseRules = app.table('house_rules', {
	id: id(),
	householdId: householdId(),
	number: integer('number'),
	label: text('label'),
	frozenAt: timestamp('frozen_at', { withTimezone: true }),
	liveFrom: timestamp('live_from', { withTimezone: true }),
	liveUntil: timestamp('live_until', { withTimezone: true }),
});
export const rules = app.table('rules', { id: id(), householdId: householdId(), houseRulesId: uuid('house_rules_id').notNull(), name: text('name').notNull() });
/** Synced, tenant-scoped, and names a household by its external id. */
export const invoices = app.table('invoices', {
	id: id(),
	householdId: householdId(),
	payerHouseholdId: uuid('payer_household_id'),
	name: text('name').notNull(),
	provider: text('provider'),
	externalId: text('external_id'),
});

export const DDL = `
create table households (id uuid primary key default gen_random_uuid(), slug text unique, name text not null, motto text, provider text, external_id text,
  deleted_at timestamp, deleted_at_source timestamp, created_at timestamp not null default now(), updated_at timestamp not null default now(), unique (provider, external_id));
create table homes (id uuid primary key references households on delete cascade, floors integer not null);
create table rooms (id uuid primary key default gen_random_uuid(), household_id uuid not null references households on delete cascade, name text not null, unique (household_id, name));
create table notices (id uuid primary key default gen_random_uuid(), household_id uuid not null references households on delete cascade, name text not null);
create table house_rules (id uuid primary key default gen_random_uuid(), household_id uuid not null references households on delete cascade, number integer, label text,
  frozen_at timestamptz, live_from timestamptz, live_until timestamptz);
create unique index one_draft on house_rules (household_id) where frozen_at is null;
create table rules (id uuid primary key default gen_random_uuid(), household_id uuid not null, house_rules_id uuid not null references house_rules on delete cascade, name text not null);
create table invoices (id uuid primary key default gen_random_uuid(), household_id uuid not null references households, payer_household_id uuid references households, name text not null,
  provider text, external_id text, unique (household_id, provider, external_id));
`;

// ── the scopes, as the relations manifest prints them ───────────────────────
export const HOUSEHOLDS_SCOPE = tableScope(households, { tenantScoped: true, tenantColumn: 'id', softDelete: true, userTracking: false });
const IN_ITS_HOUSEHOLD = { table: households, key: 'householdId', scope: HOUSEHOLDS_SCOPE };
export const INVOICES_SCOPE = tableScope(invoices, { tenantScoped: true, tenantColumn: 'householdId', softDelete: false, userTracking: false });
const HOUSE_RULES_SCOPE = { tenantScoped: true, tenantColumn: 'householdId', softDelete: false, userTracking: false, ownerScope: IN_ITS_HOUSEHOLD } as const;
export const RULES_TREE: VersionTree = {
	entity: 'house_rules',
	table: houseRules,
	timestamps: false,
	owner: { entity: 'household', table: households, key: 'householdId' },
	parts: [{ entity: 'rule', table: rules, key: 'houseRulesId', of: houseRules, refs: [], timestamps: false }],
};
const PLAIN = { timestamps: false, softDelete: false, userTracking: false } as const;
const IN_TENANT = { ...PLAIN, tenantScoped: true, tenantColumn: 'householdId' } as const;

// ── the repositories ────────────────────────────────────────────────────────
export type Household = typeof households.$inferSelect;
const BY_SLUG: ConflictKey = { conflictTarget: ['slug'] };
const synced = (over: Partial<IntegrationUpsertConfig>): IntegrationUpsertConfig => ({
	conflictTarget: ['provider', 'externalId'],
	writeColumns: ['name'],
	fkResolvers: [],
	localFks: [],
	projectionColumns: ['id', 'externalId', 'name'],
	eav: false,
	delete: 'soft',
	...over,
});

export class HouseholdRepository extends IntegratedEntityRepository<Household, typeof households, any> {
	readonly table = households;
	protected override readonly entityName = 'household';
	protected override readonly behaviors: BehaviorConfig = { ...HOUSEHOLDS_SCOPE, timestamps: true };
	protected readonly integrationConfig = synced({});
	upsertByNaturalKey(input: Partial<Household>, tx?: any) {
		return this.upsertRow(input, BY_SLUG, tx);
	}
	upsertMany(inputs: Array<Partial<Household>>) {
		return this.upsertRows(inputs, BY_SLUG);
	}
}
export class HomeRepository extends BaseRepository<typeof homes.$inferSelect, typeof homes, any> {
	readonly table = homes;
	protected override readonly behaviors: BehaviorConfig = {
		...PLAIN,
		tenantScoped: true,
		tenantColumn: 'id',
		baseScope: { table: households, scope: { tenantScoped: false, softDelete: true, userTracking: false } },
	};
}
export class RoomRepository extends BaseRepository<typeof rooms.$inferSelect, typeof rooms, any> {
	readonly table = rooms;
	protected override readonly behaviors: BehaviorConfig = { ...IN_TENANT, ownerScope: IN_ITS_HOUSEHOLD };
	upsertByName(input: Partial<typeof rooms.$inferSelect>) {
		return this.upsertRow(input, { conflictTarget: ['name'] });
	}
}
export class NoticeRepository extends BaseRepository<typeof notices.$inferSelect, typeof notices, any> {
	readonly table = notices;
	protected override readonly behaviors: BehaviorConfig = { ...PLAIN, tenantScoped: false, ownerScope: IN_ITS_HOUSEHOLD };
	upsertMany(inputs: Array<Partial<typeof notices.$inferSelect>>) {
		return this.upsertRows(inputs, { conflictTarget: ['name'] });
	}
}
export class HouseRulesRepository extends BaseRepository<typeof houseRules.$inferSelect, typeof houseRules, any> {
	readonly table = houseRules;
	protected override readonly behaviors: BehaviorConfig = { ...PLAIN, ...HOUSE_RULES_SCOPE, version: RULES_TREE };
	publish(rulesId: string) {
		return this.versionOperations('publish').publish(rulesId);
	}
	draftFrom(rulesId: string) {
		return this.versionOperations('draftFrom').draftFrom(rulesId);
	}
}
/** The same version, on an entity that says nothing about tenants. */
export class OpenHouseRulesRepository extends HouseRulesRepository {
	protected override readonly behaviors: BehaviorConfig = { ...PLAIN, tenantScoped: false, ownerScope: IN_ITS_HOUSEHOLD, version: RULES_TREE };
}
export class RuleRepository extends BaseRepository<typeof rules.$inferSelect, typeof rules, any> {
	readonly table = rules;
	protected override readonly behaviors: BehaviorConfig = {
		...IN_TENANT,
		ownerScope: { table: houseRules, key: 'houseRulesId', scope: { ...PLAIN, tenantScoped: false, ownerScope: IN_ITS_HOUSEHOLD } },
		version: RULES_TREE,
	};
}
/** The same part of the version, with no word about tenants either: two rows below the household. */
export class OpenRuleRepository extends RuleRepository {
	protected override readonly behaviors: BehaviorConfig = {
		...PLAIN,
		tenantScoped: false,
		ownerScope: { table: houseRules, key: 'houseRulesId', scope: { ...PLAIN, tenantScoped: false, ownerScope: IN_ITS_HOUSEHOLD } },
		version: RULES_TREE,
	};
}
export class InvoiceRepository extends IntegratedEntityRepository<typeof invoices.$inferSelect, typeof invoices, any, Record<string, unknown>> {
	readonly table = invoices;
	// A household can be soft-deleted, so both keys onto it are checked (REF-2), the tenant column among them.
	protected override readonly behaviors: BehaviorConfig = {
		...IN_TENANT,
		references: [IN_ITS_HOUSEHOLD, { table: households, key: 'payerHouseholdId', scope: HOUSEHOLDS_SCOPE }],
	};
	protected readonly integrationConfig = synced({
		localFks: [{ column: 'householdId' }],
		fkResolvers: [{ column: 'payerHouseholdId', writeKey: 'payerExternalId', lookup: 'parent', ref: HOUSEHOLDS_SCOPE }],
	});
}

export class HouseholdService extends BaseService<HouseholdRepository, Household> {
	protected override readonly entityName = 'household';
	protected override readonly entityLabel = 'Household';
	protected override requireRead(): void {
		this.access.require('household.read');
	}
	create(input: Partial<Household>, tx?: unknown) {
		this.access.require('household.create');
		return this.createRow(input, tx);
	}
	update(rowId: string, input: Partial<Household>) {
		this.access.require('household.update');
		return this.updateRow(rowId, input);
	}
	delete(rowId: string) {
		this.access.require('household.delete');
		return this.deleteRow(rowId);
	}
	async upsertByNaturalKey(input: Partial<Household>) {
		this.access.require('household.create');
		this.access.require('household.update');
		return this.writing(undefined, async (tx) => {
			const result = await this.repository.upsertByNaturalKey(input, tx);
			await this.emitUpserted(result, tx);
			return result;
		}, ['created', 'updated']);
	}
}

/** Holds every permission on a household, so that only the scope can stand in the way. */
export const EVERY_GRANT: NonNullable<RequesterContext['grants']> = new Map(
	['household.read', 'household.create', 'household.update', 'household.delete'].map((permission) => [permission, new Set([TENANT_LEVEL])]),
);
/** As a signed-in person. `tenantId` left out: they named no household. */
export const as = <T>(tenantId: string | null | undefined, fn: () => Promise<T>): Promise<T> =>
	withRequester({ userId: 'someone', grants: EVERY_GRANT, ...(tenantId === undefined ? {} : { tenantId }) }, fn);
