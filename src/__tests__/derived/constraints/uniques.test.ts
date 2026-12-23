/**
 * IDENT-1: what a declared unique becomes — one or two facts, by whether an empty value can sit in its columns. The rule:
 * two empty values never collide, except that rows with no tenant count as one tenant; `nulls_not_distinct: true` makes
 * every empty value equal, `false` none.
 */

import { describe, expect, it } from 'bun:test';
import type { PredicateSegment } from '../../../derived/constraints/predicate';
import { identityNames, uniqueFactsOf, uniqueNames } from '../../../derived/constraints/uniques';

const column = (name: string, prop: string, nullable: boolean) => ({ name, prop, nullable });
const email = column('email', 'email', true);
const code = column('code', 'code', false);
const optionalTenant = column('tenant_id', 'tenantId', true);
const requiredTenant = column('tenant_id', 'tenantId', false);
const live: PredicateSegment[] = [{ column: 'deleted_at', prop: 'deletedAt' }, { text: ' IS NULL' }];

const facts = (over: Partial<Parameters<typeof uniqueFactsOf>[0]>) =>
	uniqueFactsOf({
		columns: [email],
		tenant: optionalTenant,
		where: null,
		nullsNotDistinct: undefined,
		names: { name: 'one', noTenantName: 'two' },
		...over,
	});
/** What each fact covers, in a line: `<name>: <props> [NND] [tenant]`. */
const brief = (over: Parameters<typeof facts>[0]) =>
	facts(over).map((f) => `${f.name}: ${f.props.join(', ')}${f.nullsNotDistinct ? ' NND' : ''} [${f.tenant}]`);

describe('uniqueFactsOf: the author wrote no nulls_not_distinct', () => {
	it('a column can be empty, and so can the tenant: one index per tenant, one for the rows with no tenant', () => {
		expect(brief({})).toEqual(['one: tenantId, email [each]', 'two: email [none]']);
		expect(facts({})[1]!.where).toEqual([{ column: 'tenant_id', prop: 'tenantId' }, { text: ' IS NULL' }]);
	});

	it('a composite rule counts as optional when ANY column can be empty', () => {
		expect(brief({ columns: [code, email] })).toEqual(['one: tenantId, code, email [each]', 'two: code, email [none]']);
	});

	it('the tenant column is NOT NULL: no second index', () => {
		expect(brief({ tenant: requiredTenant })).toEqual(['one: tenantId, email [each]']);
	});

	it('every column is NOT NULL: one NULLS NOT DISTINCT constraint, whatever the tenant column', () => {
		expect(brief({ columns: [code] })).toEqual(['one: tenantId, code NND [each]']);
		expect(brief({ columns: [code], tenant: requiredTenant })).toEqual(['one: tenantId, code NND [each]']);
	});

	it('a unique tenant column (no column of its own) is one NULLS NOT DISTINCT constraint', () => {
		expect(brief({ columns: [] })).toEqual(['one: tenantId NND [each]']);
	});

	it('a partial entry is two partial indexes, the second one ANDing the rows with no tenant', () => {
		expect(brief({ columns: [code], where: live })).toEqual(['one: tenantId, code [each]', 'two: code [none]']);
		const [each, none] = facts({ columns: [code], where: live });
		expect(each!.where).toEqual(live);
		expect(none!.where).toEqual([
			{ text: '(' },
			...live,
			{ text: ') AND ' },
			{ column: 'tenant_id', prop: 'tenantId' },
			{ text: ' IS NULL' },
		]);
		expect(brief({ columns: [code], where: live, tenant: requiredTenant })).toEqual(['one: tenantId, code [each]']);
	});

	it('not tenant-scoped: one index, as Postgres compares NULLs', () => {
		expect(brief({ tenant: null })).toEqual(['one: email [null]']);
		expect(brief({ tenant: null, columns: [code], where: live })).toEqual(['one: code [null]']);
	});
});

describe('uniqueFactsOf: the author wrote it', () => {
	it('true: every empty value is equal, in one constraint', () => {
		expect(brief({ nullsNotDistinct: true })).toEqual(['one: tenantId, email NND [each]']);
		expect(brief({ nullsNotDistinct: true, tenant: null })).toEqual(['one: email NND [null]']);
	});

	it('false: none is, the tenant`s included', () => {
		expect(brief({ nullsNotDistinct: false })).toEqual(['one: tenantId, email [each]']);
		expect(brief({ nullsNotDistinct: false, columns: [code] })).toEqual(['one: tenantId, code [each]']);
		expect(brief({ nullsNotDistinct: false, columns: [code], where: live })).toEqual(['one: tenantId, code [each]']);
	});
});

describe('the names', () => {
	it('the second index is named as the rule would be on an unscoped entity', () => {
		expect(uniqueNames('suppliers', ['email'], 'tenant_id', undefined)).toEqual({
			name: 'suppliers_tenant_id_email_uniq',
			noTenantName: 'suppliers_email_uniq',
		});
		expect(uniqueNames('suppliers', ['email'], null, undefined).name).toBe('suppliers_email_uniq');
	});

	it('an author`s name is kept, and the second index adds to it', () => {
		expect(uniqueNames('suppliers', ['email'], 'tenant_id', 'one_email')).toEqual({
			name: 'one_email',
			noTenantName: 'one_email_no_tenant',
		});
	});

	it('the identity`s', () => {
		expect(identityNames('suppliers', true)).toEqual({
			name: 'uq_suppliers_tenant_provider_external_id',
			noTenantName: 'uq_suppliers_provider_external_id',
		});
		expect(identityNames('suppliers', false).name).toBe('uq_suppliers_provider_external_id');
	});
});
