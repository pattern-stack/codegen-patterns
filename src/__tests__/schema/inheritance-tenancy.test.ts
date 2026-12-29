/**
 * RFC-0006 §2.3 — a child's tenancy is its base's, derived in one place
 * (`src/schema/tenancy.ts`), and R10 / R5 live beside it.
 */

import { describe, expect, it } from 'bun:test';

import {
	baseTenantColumnIssue,
	lifecycleBehaviorsDeclared,
	resolveChildTenancy,
} from '../../schema/tenancy';
import { rawFixture } from '../parser/inheritance-family';

describe('resolveChildTenancy', () => {
	it('derives column and tenantScoped from the base', () => {
		expect(resolveChildTenancy('communication', rawFixture('communication'), 'tenant_id')).toEqual({
			column: 'tenant_id',
			prop: 'tenantId',
			tenantScoped: true,
			base: 'communication',
			emitted: false,
		});
	});

	it("says when codegen adds the base's column, because its YAML doesn't declare it", () => {
		const base = rawFixture('communication', (r) => delete r.fields.tenant_id);
		expect(resolveChildTenancy('communication', base, 'tenant_id')).toMatchObject({ column: 'tenant_id', emitted: true });
	});

	it("uses the base's own column name, not the project's", () => {
		const base = rawFixture('communication', (r) => {
			r.tenant_scoped = { column: 'org_id' };
			r.fields.org_id = { type: 'uuid', required: true };
			delete r.fields.tenant_id;
		});
		const tenancy = resolveChildTenancy('communication', base, 'tenant_id');
		expect(tenancy?.column).toBe('org_id');
		expect(tenancy?.prop).toBe('orgId');
	});

	it('is null when the base is not tenant_scoped', () => {
		const base = rawFixture('communication', (r) => delete r.tenant_scoped);
		expect(resolveChildTenancy('communication', base, 'tenant_id')).toBeNull();
	});
});

describe('baseTenantColumnIssue (R10)', () => {
	it('is null for a declared NOT NULL column', () => {
		expect(baseTenantColumnIssue('communication', rawFixture('communication'), 'tenant_id')).toBeNull();
	});
	it('is null for a base that lets tenant_scoped emit the column: it is NOT NULL (#868)', () => {
		const base = rawFixture('communication', (r) => delete r.fields.tenant_id);
		expect(baseTenantColumnIssue('communication', base, 'tenant_id')).toBeNull();
	});
	it('names the base, the column and where to change it, when some of its rows may belong to no tenant', () => {
		const emitted = rawFixture('communication', (r) => {
			delete r.fields.tenant_id;
			r.tenant_scoped = { nullable: true };
		});
		expect(baseTenantColumnIssue('communication', emitted, 'tenant_id')).toBe(
			"the tenant column 'tenant_id' of 'communication' can be NULL. A child carries its base's tenant, so a family base needs it NOT NULL: remove 'nullable: true' from tenant_scoped.",
		);
		const declared = rawFixture('communication', (r) => (r.fields.tenant_id = { type: 'uuid', nullable: true }));
		expect(baseTenantColumnIssue('communication', declared, 'tenant_id')).toContain("remove 'nullable: true' from the field 'tenant_id'");
	});
	it('is null for a base that is not tenant_scoped', () => {
		expect(baseTenantColumnIssue('x', rawFixture('party'), 'tenant_id')).toBeNull();
	});
});

describe('lifecycleBehaviorsDeclared (R5)', () => {
	it('is empty for a child that declares none', () => {
		expect(lifecycleBehaviorsDeclared(rawFixture('meeting'))).toEqual([]);
	});
	it('lists the base-only behaviors a def declares', () => {
		expect(lifecycleBehaviorsDeclared(rawFixture('communication'))).toEqual(['timestamps']);
		expect(lifecycleBehaviorsDeclared(rawFixture('communication_part'))).toEqual(['soft_delete']);
	});
	it('counts a behavior a pattern implies', () => {
		expect(lifecycleBehaviorsDeclared(rawFixture('meeting', (r) => (r.entity.pattern = 'Integrated')))).toEqual([
			'external_id_tracking',
		]);
	});
});
