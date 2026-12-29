/**
 * #791 — a configurable tenancy column. `tenant_scoped` scopes on `tenant_id`
 * unless the project's `tenancy.column` or the entity's `tenant_scoped:
 * { column }` names another, and a column the entity already declares (a field,
 * or a `belongs_to` foreign key) is ADOPTED rather than emitted twice.
 *
 * The default (`tenant_id`, emitted) is pinned by `tenant-scoping-templates.test.ts`
 * and the `tenant_note` smoke fixture; no baseline snapshot is tenant_scoped. This
 * file covers the two new shapes: a custom EMITTED column, and an ADOPTED one.
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { buildSinkInput } from '../../cli/shared/adapter-emission-generator';
import { entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';
import { withEntities } from './_entity-lookup';

function template(rel: string): string {
	const source = readFileSync(
		resolve(import.meta.dir, '../../../templates/entity/new/backend', rel),
		'utf8',
	);
	const lines = source.split('\n');
	const end = lines.indexOf('---', 1);
	return lines.slice(end + 1).join('\n');
}

const render = (rel: string) => (locals: Record<string, unknown>) =>
	ejs.render(template(rel), locals, { rmWhitespace: false });
const renderEntity = render('entity.ejs.t');
const renderRepository = render('repository.ejs.t');
const renderCreateDto = render('dto/create.ejs.t');
const renderOutputDto = render('dto/output.ejs.t');

const localsFor = (def: Record<string, unknown>, base: Record<string, unknown> = {}) =>
	buildBackendLocals(def, withEntities(base));

const deal = (extra: Record<string, unknown> = {}) => ({
	entity: { name: 'deal', plural: 'deals', pattern: 'Base' },
	fields: {
		name: { type: 'string', required: true },
		slug: { type: 'string', required: true, unique: true },
	},
	relationships: {},
	behaviors: ['timestamps'],
	tenant_scoped: true,
	...extra,
});

// ============================================================================
// A custom EMITTED column
// ============================================================================

describe('#791 — a custom emitted tenant column', () => {
	const projectDefault = () => localsFor(deal(), { tenancyColumn: 'workspace_id' });

	it('the project default names the column, index and unique prefix', () => {
		const out = renderEntity(projectDefault());
		expect(out).toContain("workspaceId: uuid('workspace_id').notNull(),");
		expect(out).not.toContain('tenant_id');
		expect(out).not.toContain('tenantId');
		expect(out).toContain("index('deals_workspace_id_idx').on(tCols.workspaceId, tCols.createdAt, tCols.id)");
		expect(out).toContain(
			"unique('deals_workspace_id_slug_uniq').on(tCols.workspaceId, tCols.slug).nullsNotDistinct()",
		);
	});

	it('the entity override wins over the project default', () => {
		const out = renderEntity(
			localsFor(deal({ tenant_scoped: { column: 'team_id' } }), { tenancyColumn: 'workspace_id' }),
		);
		expect(out).toContain("teamId: uuid('team_id').notNull(),");
		expect(out).not.toContain('workspace');
	});

	it('the BehaviorConfig always names the column key, default or not', () => {
		const out = renderRepository(projectDefault());
		expect(out).toContain("    tenantScoped: true,\n    tenantColumn: 'workspaceId',\n  };");

		const dflt = renderRepository(localsFor(deal()));
		expect(dflt).toContain("    tenantScoped: true,\n    tenantColumn: 'tenantId',\n  };");
	});

	it('the tenant column is listed once in a unique entry it is prefixed onto — listing it is C2', () => {
		expect(() =>
			localsFor(deal({ unique_indexes: [{ fields: ['workspace_id', 'name'] }] }), {
				tenancyColumn: 'workspace_id',
			}),
		).toThrow(/'workspace_id' must not be listed in fields — it is the tenant column/);
	});

	it('external_id_tracking: both unique indexes and the conflict target use the column', () => {
		const def = deal({
			entity: { name: 'lead', plural: 'leads', pattern: 'Integrated' },
			tenant_scoped: { nullable: true },
			fields: { name: { type: 'string', required: true } },
			behaviors: ['timestamps', 'external_id_tracking'],
		});
		const locals = localsFor(def, { tenancyColumn: 'workspace_id' });
		expect(renderEntity(locals)).toContain(
			"uniqueIndex('uq_leads_tenant_provider_external_id').on(tCols.workspaceId, tCols.provider, tCols.externalId)",
		);
		expect(renderEntity(locals)).toContain(
			"uniqueIndex('uq_leads_provider_external_id').on(tCols.provider, tCols.externalId).where(sql`${tCols.workspaceId} IS NULL`)",
		);
		expect(renderRepository(locals)).toContain(
			"conflictTarget: ['workspaceId', 'provider', 'externalId']",
		);
	});
});

// ============================================================================
// An ADOPTED column — the existing-schema case (a host keyed by organization_id)
// ============================================================================

describe('#791 — adopting a declared field', () => {
	const adopted = (extra: Record<string, unknown> = {}) =>
		deal({
			tenant_scoped: { column: 'organization_id' },
			fields: {
				name: { type: 'string', required: true },
				organization_id: { type: 'uuid', required: true, index: true },
			},
			...extra,
		});

	it('emits the field once, with its own nullability, and indexes it once', () => {
		const out = renderEntity(localsFor(adopted()));
		expect(out.match(/organizationId:/g)).toHaveLength(1);
		expect(out).toContain("organizationId: uuid('organization_id').notNull(),");
		expect(out.match(/deals_organization_id_idx/g)).toHaveLength(1);
		expect(out).toContain("index('deals_organization_id_idx').on(tCols.organizationId, tCols.createdAt, tCols.id)");
		expect(out).not.toContain('tenant_id');
	});

	it('leaves the create (and so update) DTO; the output DTO keeps it', () => {
		const locals = localsFor(adopted());
		expect(renderCreateDto(locals)).not.toContain('organizationId');
		expect(renderCreateDto(locals)).toContain('name:');
		expect(renderOutputDto(locals)).toContain('organizationId:');
	});

	it('the BehaviorConfig names it', () => {
		expect(renderRepository(localsFor(adopted()))).toContain("tenantColumn: 'organizationId',");
	});

	it('#715: a field named tenant_id under the default is adopted, not duplicated (no TS1117)', () => {
		const out = renderEntity(
			localsFor(
				deal({
					fields: {
						name: { type: 'string', required: true },
						tenant_id: { type: 'uuid', required: true },
					},
				}),
			),
		);
		expect(out.match(/tenantId:/g)).toHaveLength(1);
		expect(out).toContain("tenantId: uuid('tenant_id').notNull(),");
		expect(renderRepository(localsFor(deal({ fields: { tenant_id: { type: 'uuid', required: true } } })))).toContain(
			"tenantColumn: 'tenantId',",
		);
	});

	it('an Integrated entity keeps the adopted column off its upsert write surface', () => {
		const def = adopted({
			entity: { name: 'lead', plural: 'leads', pattern: 'Integrated' },
			behaviors: ['timestamps', 'external_id_tracking'],
		});
		const locals = localsFor(def) as {
			integrationConfig: { conflictTarget: string[]; writeColumns: string[]; projectionColumns: string[] };
			integrationWriteFields: Array<{ camelName: string }>;
		};
		expect(locals.integrationConfig.conflictTarget).toEqual(['organizationId', 'provider', 'externalId']);
		expect(locals.integrationConfig.writeColumns).not.toContain('organizationId');
		expect(locals.integrationWriteFields.map((f) => f.camelName)).not.toContain('organizationId');
		expect(locals.integrationConfig.projectionColumns).toContain('organizationId');

		// …and so does the sink, the mirror derivation in the adapter emitter.
		const sink = buildSinkInput(
			def as Parameters<typeof buildSinkInput>[0],
			'crm',
			'hubspot',
			'../repo',
		);
		expect(sink.copyThroughFields.map((f) => f.camelName)).not.toContain('organizationId');
		expect(sink.viewCopyThroughFields.map((f) => f.camelName)).toContain('organizationId');
	});
});

describe('#791 — the project default reaches the sink (buildSinkInput)', () => {
	// `tenant_scoped: true` names no column: the project's `tenancy.column` does,
	// and the sink must keep that column off the upsert write surface. The
	// argument is the entity.ts threading — drop it and the sink resolves
	// `tenant_id`, finds no such field, and copies `workspace_id` through.
	const lead = {
		entity: { name: 'lead', plural: 'leads', pattern: 'Integrated' },
		fields: {
			name: { type: 'string', required: true },
			workspace_id: { type: 'uuid', required: true },
		},
		relationships: {},
		behaviors: ['timestamps', 'external_id_tracking'],
		tenant_scoped: true,
	};
	const sinkFor = (tenancyColumn: string) =>
		buildSinkInput(
			lead as unknown as Parameters<typeof buildSinkInput>[0],
			'crm',
			'hubspot',
			'../repo',
			tenancyColumn,
		);

	it('keeps the project-default adopted column off the write surface', () => {
		const sink = sinkFor('workspace_id');
		expect(sink.copyThroughFields.map((f) => f.camelName)).not.toContain('workspaceId');
		expect(sink.viewCopyThroughFields.map((f) => f.camelName)).toContain('workspaceId');
	});

	it('under the default project column (tenant_id) it copies workspace_id through', () => {
		expect(sinkFor('tenant_id').copyThroughFields.map((f) => f.camelName)).toContain('workspaceId');
	});
});

describe('#791 — adopting a belongs_to foreign key', () => {
	const member = () => ({
		entity: { name: 'contact', plural: 'contacts', pattern: 'Base' },
		fields: { email: { type: 'string', required: true } },
		relationships: {
			account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' },
		},
		behaviors: [],
		tenant_scoped: { column: 'account_id' },
	});

	it('emits the FK column once (with its .references()) and no tenant block column', () => {
		const out = renderEntity(localsFor(member()));
		expect(out.match(/accountId:/g)).toHaveLength(1);
		expect(out).toContain("accountId: uuid('account_id')");
		expect(out).toContain('.references((): AnyPgColumn => accounts.id');
		expect(out).toContain("index('contacts_account_id_idx').on(tCols.accountId)");
	});

	it('drops the FK from the create DTO and keeps it on the output DTO', () => {
		const locals = localsFor(member());
		expect(renderCreateDto(locals)).not.toContain('accountId');
		expect(renderOutputDto(locals)).toContain('accountId:');
		expect(renderRepository(locals)).toContain("tenantColumn: 'accountId',");
	});

	it('folds the belongs_to `index: true` into the tenant index — one index, not two', () => {
		const def = member();
		const out = renderEntity(
			localsFor({
				...def,
				fields: { ...def.fields, account_id: { type: 'uuid', index: true } },
			}),
		);
		expect(out.match(/contacts_account_id_idx/g)).toHaveLength(1);
		expect(out).toContain("index('contacts_account_id_idx').on(tCols.accountId)");
	});

	it('refuses to adopt a non-uuid field', () => {
		expect(() =>
			localsFor(
				deal({
					tenant_scoped: { column: 'org_slug' },
					fields: { org_slug: { type: 'string' } },
				}),
			),
		).toThrow(/tenant_scoped adopts the field 'org_slug', but it is type: string/);
	});
});

// ============================================================================
// `unique: true` on the tenant column (N5)
// ============================================================================

describe('#791 — unique: true on an adopted tenant column', () => {
	const oneRowPerTenant = (indexed = false) =>
		deal({
			tenant_scoped: { column: 'organization_id' },
			fields: {
				name: { type: 'string', required: true },
				organization_id: { type: 'uuid', required: true, unique: true, ...(indexed ? { index: true } : {}) },
			},
		});

	it('lowers to unique(<tenant column>) — one row per tenant', () => {
		const out = renderEntity(localsFor(oneRowPerTenant()));
		expect(out).toContain(
			"unique('deals_organization_id_uniq').on(tCols.organizationId).nullsNotDistinct()",
		);
		expect(out.match(/organizationId:/g)).toHaveLength(1);
	});

	it('with index: true as well, the tenant index is still the only plain index', () => {
		const out = renderEntity(localsFor(oneRowPerTenant(true)));
		expect(out.match(/index\('deals_organization_id_idx'\)/g)).toHaveLength(1);
		expect(out).toContain("unique('deals_organization_id_uniq')");
	});
});

describe('a reference to the tenant itself (TEN-2), beside one to a tenant’s row (KEY-1)', () => {
	const named = (name: string, more: Record<string, unknown> = {}) => ({
		entity: { name, plural: `${name}s`, pattern: 'Base' },
		fields: { name: { type: 'string', required: true } },
		relationships: {},
		behaviors: [],
		...more,
	});
	const to = (target: string, foreign_key = `${target}_id`) => ({ type: 'belongs_to', target, foreign_key });
	const account = named('account', { tenant_scoped: true, relationships: { household: to('household') } });
	const gift = named('gift', {
		tenant_scoped: true,
		relationships: { household: to('household'), to_household: to('household', 'to_household_id'), account: to('account') },
	});

	it('prints a plain key onto the tenant, over the tenant column and over another; only the one onto a tenant’s row carries the tenant', () => {
		const set = [named('household'), account, gift];
		const base = { ...withEntities({ tenancyColumn: 'household_id' }), entityLookup: entityLookupFrom(set.map((d) => d.entity), { definitions: set }) };
		const out = renderEntity(buildBackendLocals(gift, base)).replace(/\s+/g, ' ');
		expect(out).toMatch(/ householdId: uuid\('household_id'\)[^,]*\.references\(\(\): AnyPgColumn => households\.id/);
		expect(out).toMatch(/ toHouseholdId: uuid\('to_household_id'\)[^,]*\.references\(\(\): AnyPgColumn => households\.id/);
		const composite = [...out.matchAll(/foreignKey\(\{.*?foreignColumns: \[(.*?)\]/g)].map((m) => m[1]);
		expect(composite).toEqual(['accounts.id, accounts.householdId']);
	});
});
