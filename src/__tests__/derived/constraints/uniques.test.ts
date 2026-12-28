/**
 * IDENT-1: what a declared unique becomes — one or two facts, by whether an empty value can sit in its columns. The rule:
 * two empty values never collide, except that rows with no tenant count as one tenant; `nulls_not_distinct: true` makes
 * every empty value equal, `false` none.
 */

import { describe, expect, it } from 'bun:test';
import type { PredicateSegment } from '../../../derived/constraints/predicate';
import { identityNames, liveOfRule, personOfRule, uniqueFactsOf, uniqueNames } from '../../../derived/constraints/uniques';

const column = (name: string, prop: string, nullable: boolean) => ({ name, prop, nullable });
const email = column('email', 'email', true);
const code = column('code', 'code', false);
const optionalTenant = column('tenant_id', 'tenantId', true);
const requiredTenant = column('tenant_id', 'tenantId', false);
const live: PredicateSegment[] = [{ column: 'deleted_at', prop: 'deletedAt' }, { text: ' IS NULL' }];

const facts = (over: Partial<Parameters<typeof uniqueFactsOf>[0]>) =>
	uniqueFactsOf({
		keys: [email],
		tenant: optionalTenant,
		person: null,
		live: null,
		where: null,
		nullsNotDistinct: undefined,
		names: { name: 'one', noTenantName: 'two' },
		...over,
	});
/** What each fact covers, in a line: `<name>: <keys> [NND] [tenant]`. */
const brief = (over: Parameters<typeof facts>[0]) =>
	facts(over).map((f) => `${f.name}: ${f.keys.map((k) => ('prop' in k ? k.prop : '(expr)')).join(', ')}${f.nullsNotDistinct ? ' NND' : ''} [${f.tenant}]`);

describe('uniqueFactsOf: the author wrote no nulls_not_distinct', () => {
	it('a column can be empty, and so can the tenant: one index per tenant, one for the rows with no tenant', () => {
		expect(brief({})).toEqual(['one: tenantId, email [each]', 'two: email [none]']);
		expect(facts({})[1]!.where).toEqual([{ column: 'tenant_id', prop: 'tenantId' }, { text: ' IS NULL' }]);
	});

	it('a composite rule counts as optional when ANY column can be empty', () => {
		expect(brief({ keys: [code, email] })).toEqual(['one: tenantId, code, email [each]', 'two: code, email [none]']);
	});

	it('the tenant column is NOT NULL: no second index', () => {
		expect(brief({ tenant: requiredTenant })).toEqual(['one: tenantId, email [each]']);
	});

	it('every column is NOT NULL: one NULLS NOT DISTINCT constraint, whatever the tenant column', () => {
		expect(brief({ keys: [code] })).toEqual(['one: tenantId, code NND [each]']);
		expect(brief({ keys: [code], tenant: requiredTenant })).toEqual(['one: tenantId, code NND [each]']);
	});

	it('a unique tenant column (no column of its own) is one NULLS NOT DISTINCT constraint', () => {
		expect(brief({ keys: [] })).toEqual(['one: tenantId NND [each]']);
	});

	it('a partial entry is two partial indexes, the second one ANDing the rows with no tenant', () => {
		expect(brief({ keys: [code], where: live })).toEqual(['one: tenantId, code [each]', 'two: code [none]']);
		const [each, none] = facts({ keys: [code], where: live });
		expect(each!.where).toEqual(live);
		expect(none!.where).toEqual([
			{ text: '(' },
			...live,
			{ text: ') AND ' },
			{ column: 'tenant_id', prop: 'tenantId' },
			{ text: ' IS NULL' },
		]);
		expect(brief({ keys: [code], where: live, tenant: requiredTenant })).toEqual(['one: tenantId, code [each]']);
	});

	it('not tenant-scoped: one index, as Postgres compares NULLs', () => {
		expect(brief({ tenant: null })).toEqual(['one: email [null]']);
		expect(brief({ tenant: null, keys: [code], where: live })).toEqual(['one: code [null]']);
	});
});

describe('uniqueFactsOf: an expression, and a global rule (DDL-1)', () => {
	const lower = { expression: [{ text: 'lower(' }, { column: 'code', prop: 'code' }, { text: ')' }] };

	it('an expression counts as a key that can be empty, even over a column that cannot', () => {
		expect(brief({ keys: [lower] })).toEqual(['one: tenantId, (expr) [each]', 'two: (expr) [none]']);
		expect(brief({ keys: [code, lower], tenant: requiredTenant })).toEqual(['one: tenantId, code, (expr) [each]']);
	});

	it('a global rule is the same rule with no tenant, and says it is global', () => {
		expect(brief({ keys: [code], tenant: 'global' })).toEqual(['one: code [global]']);
		expect(brief({ keys: [email], tenant: 'global', where: live })).toEqual(['one: email [global]']);
		expect(brief({ keys: [lower], tenant: 'global' })).toEqual(['one: (expr) [global]']);
		expect(brief({ keys: [email], tenant: 'global', nullsNotDistinct: true })).toEqual(['one: email NND [global]']);
	});
});

describe('uniqueFactsOf: the author wrote it', () => {
	it('true: every empty value is equal, in one constraint', () => {
		expect(brief({ nullsNotDistinct: true })).toEqual(['one: tenantId, email NND [each]']);
		expect(brief({ nullsNotDistinct: true, tenant: null })).toEqual(['one: email NND [null]']);
	});

	it('false: none is, the tenant`s included', () => {
		expect(brief({ nullsNotDistinct: false })).toEqual(['one: tenantId, email [each]']);
		expect(brief({ nullsNotDistinct: false, keys: [code] })).toEqual(['one: tenantId, code [each]']);
		expect(brief({ nullsNotDistinct: false, keys: [code], where: live })).toEqual(['one: tenantId, code [each]']);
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

describe('uniqueFactsOf: per person (UNIQUE-1)', () => {
	const user = column('user_id', 'userId', false);
	const optionalUser = column('user_id', 'userId', true);

	it('the person goes last, and the rule is never made NULLS NOT DISTINCT by us', () => {
		expect(brief({ keys: [code], person: user })).toEqual(['one: tenantId, code, userId [each]', 'two: code, userId [none]']);
		expect(brief({ keys: [code], person: user, tenant: requiredTenant })).toEqual(['one: tenantId, code, userId [each]']);
		expect(brief({ keys: [code], person: user, tenant: null })).toEqual(['one: code, userId [null]']);
		expect(facts({ keys: [code], person: user }).map((f) => f.person)).toEqual([true, true]);
		expect(facts({ keys: [code] }).map((f) => f.person)).toEqual([false]);
	});

	it('a person that can be empty, under a tenant that can or cannot', () => {
		expect(brief({ keys: [code], person: optionalUser })).toEqual(['one: tenantId, code, userId [each]', 'two: code, userId [none]']);
		expect(brief({ keys: [code], person: optionalUser, tenant: requiredTenant })).toEqual(['one: tenantId, code, userId [each]']);
	});

	it('`unique: true` on the tenant column is one per tenant and person', () => {
		expect(brief({ keys: [], person: user, tenant: requiredTenant })).toEqual(['one: tenantId, userId [each]']);
	});

	it('only the author`s nulls_not_distinct makes it one constraint', () => {
		expect(brief({ keys: [code], person: optionalUser, nullsNotDistinct: true })).toEqual(['one: tenantId, code, userId NND [each]']);
	});

	it('the names are the rule`s without the person', () => {
		expect(uniqueNames('tasks', ['name'], 'tenant_id', undefined)).toEqual({ name: 'tasks_tenant_id_name_uniq', noTenantName: 'tasks_name_uniq' });
		const names = uniqueNames('tasks', ['name'], 'tenant_id', undefined);
		expect(facts({ keys: [code], person: user, names }).map((f) => f.name)).toEqual([names.name, names.noTenantName]);
	});
});

describe('personOfRule (UNIQUE-1)', () => {
	const user = column('user_id', 'userId', false);
	it('is the user column, unless the rule says one value for everybody or lists it already', () => {
		expect(personOfRule({ fields: ['name'] }, user)).toBe(user);
		expect(personOfRule({ fields: ['name'] }, null)).toBeNull();
		expect(personOfRule({ fields: ['name'], user: false }, user)).toBeNull();
		expect(personOfRule({ fields: ['name'], tenant: false }, user)).toBeNull();
		expect(personOfRule({ fields: ['name', 'user_id'] }, user)).toBeNull();
		expect(personOfRule({ fields: [{ field: 'user_id' }] }, user)).toBeNull();
		expect(personOfRule({ fields: [{ expression: 'lower(user_id)' }] }, user)).toBe(user);
	});
});

describe('uniqueFactsOf: a soft-deleted row`s value is free again (UNIQUE-1)', () => {
	const deletedAt = column('deleted_at', 'deletedAt', true);
	const text = (where: readonly PredicateSegment[] | null) => where?.map((s) => ('text' in s ? s.text : s.column)).join('') ?? null;
	const wheres = (over: Parameters<typeof facts>[0]) => facts({ live: deletedAt, ...over }).map((f) => text(f.where));
	const open: PredicateSegment[] = [{ column: 'paid_at', prop: 'paidAt' }, { text: ' IS NULL OR x' }];

	it('the live rows alone, never NULLS NOT DISTINCT, even where every column is NOT NULL', () => {
		expect(brief({ keys: [code], tenant: requiredTenant, live: deletedAt })).toEqual(['one: tenantId, code [each]']);
		expect(wheres({ keys: [code], tenant: requiredTenant })).toEqual(['deleted_at IS NULL']);
		expect(wheres({ tenant: null })).toEqual(['deleted_at IS NULL']);
	});

	it('the author`s where: is parenthesised, and so is the whole before the rows with no tenant', () => {
		expect(wheres({ keys: [code], where: open })).toEqual([
			'(paid_at IS NULL OR x) AND deleted_at IS NULL',
			'((paid_at IS NULL OR x) AND deleted_at IS NULL) AND tenant_id IS NULL',
		]);
		expect(wheres({})).toEqual(['deleted_at IS NULL', '(deleted_at IS NULL) AND tenant_id IS NULL']);
	});
});

describe('liveOfRule', () => {
	const deletedAt = column('deleted_at', 'deletedAt', true);

	it('is the table`s deleted_at, and null where it has none', () => {
		expect(liveOfRule({}, deletedAt)).toBe(deletedAt);
		expect(liveOfRule({ where: 'paid_at IS NULL' }, deletedAt)).toBe(deletedAt);
		expect(liveOfRule({}, null)).toBeNull();
	});

	it('is null when deleted rows keep the value, or the where: names the column', () => {
		expect(liveOfRule({ natural_key: true }, deletedAt)).toBeNull();
		expect(liveOfRule({ after_delete: 'taken' }, deletedAt)).toBeNull();
		expect(liveOfRule({ where: 'DELETED_AT IS NOT NULL' }, deletedAt)).toBeNull();
		// Text, or another table's column, is not this table's.
		expect(liveOfRule({ where: "note = 'deleted_at'" }, deletedAt)).toBe(deletedAt);
	});
});
