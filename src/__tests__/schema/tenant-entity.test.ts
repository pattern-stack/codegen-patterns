/**
 * TEN-2: `tenantEntityOf`, the one derivation of which entity is the tenant itself. Each question in its order, each answer that
 * is "outside the app", each refusal, and the entities that name the tenant and say nothing of whose their rows are.
 */
import { describe, expect, it } from 'bun:test';

import {
	silentAboutTheirTenant,
	tenantEntityName,
	tenantEntityOf,
	type TenantEntitySource,
} from '../../schema/tenant-entity';

const project = { tenancyColumn: 'household_id', tablePrefix: '' };

const entity = (name: string, rest: Omit<TenantEntitySource, 'entity'> = {}, block: object = {}): TenantEntitySource => ({
	entity: { name, plural: `${name}s`, ...block },
	...rest,
});
const toHousehold = (type = 'belongs_to', foreign_key = 'household_id') => ({ household: { type, target: 'household', foreign_key } });
const household = entity('household');

const problemsOf = (definitions: TenantEntitySource[], p = project) => {
	const tenant = tenantEntityOf(definitions, p);
	if (tenant.kind !== 'refused') throw new Error(`expected a refusal, got ${JSON.stringify(tenant)}`);
	return tenant.problems;
};

describe('question 1: a tenant_scoped entity points at it over its tenant column', () => {
	it('through a belongs_to', () => {
		expect(tenantEntityOf([household, entity('task', { tenant_scoped: true, relationships: toHousehold() })], project)).toEqual({
			kind: 'entity',
			name: 'household',
			because: 'task.relationships.household',
		});
	});

	it('through a part_of, and a to-one role', () => {
		expect(tenantEntityName([household, entity('address', { tenant_scoped: true, relationships: toHousehold('part_of') })], project)).toBe('household');
		const role = { home: { target: 'household', cardinality: 'one', column: 'household_id' } } as TenantEntitySource['roles'];
		expect(tenantEntityOf([household, entity('task', { tenant_scoped: true, roles: role })], project)).toMatchObject({ because: 'task.roles.home' });
	});

	it("through a field's foreign_key, which names the SQL table: the project's prefix, the entity's own, and a table of any name", () => {
		const task = (table: string) => entity('task', { tenant_scoped: true, fields: { household_id: { foreign_key: `${table}.id` } } });
		expect(tenantEntityOf([household, task('households')], project)).toMatchObject({ name: 'household', because: 'task.fields.household_id' });
		expect(tenantEntityName([household, task('app_households')], { ...project, tablePrefix: 'app_' })).toBe('household');
		expect(tenantEntityName([entity('household', {}, { table_prefix: 'x_' }), task('x_households')], project)).toBe('household');
		expect(tenantEntityName([entity('household', {}, { table: 'legacy_home' }), task('legacy_home')], project)).toBe('household');
	});

	it('one entity saying so is enough, and the others hold the same id in a plain column', () => {
		const set = [household, entity('note', { tenant_scoped: true }), entity('task', { tenant_scoped: true, relationships: toHousehold() })];
		expect(tenantEntityName(set, project)).toBe('household');
	});

	it("reads an entity's own tenant column, and a kind's from its base", () => {
		const own = entity('task', { tenant_scoped: { column: 'home_id' }, relationships: toHousehold('belongs_to', 'home_id') });
		expect(tenantEntityName([household, own], project)).toBe('household');
		const base = entity('event', { tenant_scoped: true });
		const kind = entity('call', { inherits: 'event', relationships: toHousehold() });
		expect(tenantEntityOf([household, base, kind], project)).toMatchObject({ name: 'household', because: 'call.relationships.household' });
	});

	it('an entity nobody points at over the tenant column is not it: another key onto it says nothing', () => {
		const set = [entity('home'), entity('task', { tenant_scoped: true, relationships: { home: { type: 'belongs_to', target: 'home', foreign_key: 'home_id' } } })];
		expect(tenantEntityName(set, project)).toBeNull();
	});
});

describe('question 2: any other entity points at it over a column of that name', () => {
	const membership = entity('membership', { tenant_scoped: false, relationships: { ws: { type: 'belongs_to', target: 'workspace', foreign_key: 'household_id' } } });

	it('finds it where no tenant_scoped entity has the key', () => {
		expect(tenantEntityOf([entity('workspace'), membership, entity('note', { tenant_scoped: true })], project)).toEqual({
			kind: 'entity',
			name: 'workspace',
			because: 'membership.relationships.ws',
		});
	});

	it('is not asked when question 1 has an answer', () => {
		const task = entity('task', { tenant_scoped: true, relationships: toHousehold() });
		expect(tenantEntityName([entity('workspace'), household, membership, task], project)).toBe('household');
	});
});

describe('question 3: an entity is named as the column is, and no key says so', () => {
	it('is refused: it says what to write, and that the other way out is a rename', () => {
		const [problem, ...rest] = problemsOf([household, entity('note', { tenant_scoped: true })]);
		expect(rest).toEqual([]);
		expect(problem).toMatchObject({ entity: 'household', type: 'tenant_entity_unsaid' });
		expect(problem!.message).toContain("Is 'household' the tenant?");
		expect(problem!.message).toContain("'relationships: { household: { type: belongs_to, target: household, foreign_key: household_id } }'");
		expect(problem!.message).toContain('rename');
	});

	it('whatever reads a scope then throws, so nothing is printed unscoped', () => {
		expect(() => tenantEntityName([household, entity('note', { tenant_scoped: true })], project)).toThrow(/Is 'household' the tenant\?/);
	});
});

describe('the tenant is outside the app', () => {
	it("an entity named as one entity's own tenant column is no question when it is itself scoped by another", () => {
		const lead = entity('lead', { tenant_scoped: { column: 'organization_id' } });
		expect(tenantEntityOf([entity('organization', { tenant_scoped: true }), lead], project)).toMatchObject({ kind: 'outside' });
		expect(problemsOf([entity('organization'), lead]).map((p) => p.type)).toEqual(['tenant_entity_unsaid']);
		expect(problemsOf([entity('household', { tenant_scoped: true })]).map((p) => p.type)).toEqual(['tenant_entity_unsaid']);
	});

	it("no entity is tenant_scoped: a rental app's tenant is a person who rents", () => {
		const lease = entity('lease', { relationships: { tenant: { type: 'belongs_to', target: 'tenant', foreign_key: 'tenant_id' } } });
		expect(tenantEntityOf([entity('tenant'), lease], { ...project, tenancyColumn: 'tenant_id' })).toEqual({ kind: 'outside', because: "no entity is 'tenant_scoped'" });
	});

	it('nothing points anywhere, and nothing is named as the column is', () => {
		expect(tenantEntityOf([entity('note', { tenant_scoped: true })], project)).toMatchObject({ kind: 'outside', because: "no key over 'household_id' points at an entity" });
	});

	it('the key is onto a table no entity owns, and question 2 is then not asked', () => {
		const note = entity('note', { tenant_scoped: true, fields: { household_id: { foreign_key: 'hosted.id' } } });
		const member = entity('member', { relationships: toHousehold() });
		expect(tenantEntityOf([household, note, member], project)).toEqual({
			kind: 'outside',
			because: "'note.fields.household_id' points at the table 'hosted', which no entity here owns",
		});
	});
});

describe('each tenant column is asked for by itself', () => {
	const task = entity('task', { tenant_scoped: true, relationships: toHousehold() });

	it('one that has its answer does not say what another points at', () => {
		const note = entity('note', { tenant_scoped: { column: 'org_id' } });
		const [problem] = problemsOf([household, task, entity('org'), note]);
		expect(problem).toMatchObject({ entity: 'org', type: 'tenant_entity_unsaid' });
		expect(problem!.message).toBe(
			"'org_id' is a tenant column too, and no key over it says what it points at. The tenant is 'household', and an app has one. If 'org_id' holds a 'household', write " +
				"'relationships: { household: { type: belongs_to, target: household, foreign_key: org_id } }' on one 'tenant_scoped' entity. If it holds the 'org' a row is of, it is no tenant " +
				"column: take it out of 'tenant_scoped' (or of 'tenancy.column').",
		);
		expect(tenantEntityName([household, task, note], project)).toBe('household');
	});

	it('the one `tenancy.column` names is asked for before any entity is `tenant_scoped`: identity installed, and a part of its workspace', () => {
		const membership = entity('membership', { tenant_scoped: false, relationships: { workspace: { type: 'belongs_to', target: 'workspace', foreign_key: 'workspace_id' } } });
		const room = entity('room', { relationships: { workspace: { type: 'part_of', target: 'workspace', foreign_key: 'workspace_id' } } });
		const set = [entity('workspace'), membership, room];
		expect(tenantEntityName(set, { ...project, tenancyColumn: 'workspace_id' })).toBe('workspace');
		expect(silentAboutTheirTenant(set, { ...project, tenancyColumn: 'workspace_id' })).toEqual([]);
	});
});

describe('two answers, and answers nobody can use', () => {
	const task = entity('task', { tenant_scoped: true, relationships: toHousehold() });

	it('two entities', () => {
		const invoice = entity('invoice', { tenant_scoped: { column: 'account_id' }, relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } } });
		const [problem] = problemsOf([household, entity('account'), task, invoice]);
		expect(problem!.type).toBe('tenant_entity_two_answers');
		expect(problem!.message).toContain("'household' ('task.relationships.household', column 'household_id') and at 'account' ('invoice.relationships.account', column 'account_id')");
	});

	it('an entity and a table no entity owns: the table is not taken for the entity, nor passed over', () => {
		const note = entity('note', { tenant_scoped: true, fields: { household_id: { foreign_key: 'hosted.id' } } });
		expect(problemsOf([household, task, note])[0]!.message).toContain("the table 'hosted', which no entity here owns");
		expect(problemsOf([household, note, task])[0]).toMatchObject({ entity: 'task', type: 'tenant_entity_two_answers' });
	});

	it('a key onto another column than id', () => {
		const note = entity('note', { tenant_scoped: true, fields: { household_id: { foreign_key: 'households.code' } } });
		const [problem] = problemsOf([household, note, task]);
		expect(problem).toMatchObject({ entity: 'note', type: 'tenant_entity_other_column' });
		expect(problem!.message).toContain("points at 'code' of 'household'");
	});

	it("a tenant's entity that is tenant_scoped itself, or a kind", () => {
		expect(problemsOf([entity('household', { tenant_scoped: true }), task])[0]).toMatchObject({ entity: 'household', type: 'tenant_entity_scoped' });
		const kinds = problemsOf([entity('party'), entity('household', { inherits: 'party' }), task]);
		expect(kinds.map((p) => p.type)).toEqual(['tenant_entity_kind']);
		expect(kinds[0]!.message).toContain("'inherits: party'");
	});

	it('a base may be the tenant', () => {
		expect(tenantEntityName([household, entity('farm', { inherits: 'household' }), task], project)).toBe('household');
	});
});

describe('silentAboutTheirTenant', () => {
	const task = entity('task', { tenant_scoped: true, relationships: toHousehold() });
	const silent = (...more: TenantEntitySource[]) => silentAboutTheirTenant([household, task, ...more], project).map((s) => s.entity);

	it('names an entity with a key onto the tenant that says nothing, over any column', () => {
		expect(silent(entity('member', { relationships: toHousehold() }))).toEqual(['member']);
		expect(silent(entity('transfer', { fields: { to_id: { foreign_key: 'households.id' } } }))).toEqual(['transfer']);
	});

	it('says what is open, and the two answers', () => {
		const said = (relationships: TenantEntitySource['relationships']) => silentAboutTheirTenant([household, task, entity('member', { relationships })], project)[0]!.message;
		expect(said(toHousehold())).toBe(
			"every tenant reads every 'member': 'member.relationships.household' points at 'household', the tenant, and nothing says whose the rows are. " +
				"Write 'tenant_scoped: true' and each tenant reads its own, or 'tenant_scoped: false' if they are meant for all of them.",
		);
		expect(said(toHousehold('belongs_to', 'home_id'))).toContain("Write 'tenant_scoped: true' (or '{ column: home_id }', when that column says whose the row is) and");
	});

	it('either answer ends it', () => {
		expect(silent(entity('member', { tenant_scoped: false, relationships: toHousehold() }))).toEqual([]);
		expect(silent(entity('member', { tenant_scoped: true, relationships: toHousehold() }))).toEqual([]);
	});

	it("says nothing of the tenant itself, its kinds, or its parts at any depth: they are read only with their tenant's row", () => {
		const parent = entity('household', { relationships: toHousehold('belongs_to', 'parent_id') });
		const farm = entity('farm', { inherits: 'household', relationships: toHousehold('belongs_to', 'sold_to_id') });
		const room = entity('room', { relationships: toHousehold('part_of', 'home_id') });
		const shelf = entity('shelf', { relationships: { ...toHousehold('belongs_to', 'lent_to_id'), room: { type: 'part_of', target: 'room', foreign_key: 'room_id' } } });
		expect(silentAboutTheirTenant([parent, task, farm, room, shelf], project)).toEqual([]);
	});

	it("a kind's answer is its base's, so the base is named, once", () => {
		const base = entity('event');
		const call = entity('call', { inherits: 'event', relationships: toHousehold() });
		const visit = entity('visit', { inherits: 'event', relationships: toHousehold() });
		expect(silent(base, call, visit)).toEqual(['event']);
		expect(silent(entity('event', { tenant_scoped: false }), call, visit)).toEqual([]);
	});

	it('names an entity with no key onto the tenant too: what holds its rows can be said in ways no key shows', () => {
		expect(silent(entity('country'))).toEqual(['country']);
		expect(silent(entity('country', { tenant_scoped: false }))).toEqual([]);
		// Only the household's side says it.
		const wide = entity('household', { relationships: { photos: { type: 'has_many', target: 'photo', foreign_key: 'household_id' } } });
		expect(silentAboutTheirTenant([wide, task, entity('photo', { fields: { household_id: {} } })], project).map((s) => s.entity)).toEqual(['photo']);
		// It points at a part of the household, or at a kind of it.
		const room = entity('room', { relationships: toHousehold('part_of') });
		const farm = entity('farm', { inherits: 'household' });
		const onto = (target: string) => entity('scratch', { relationships: { it: { type: 'belongs_to', target, foreign_key: 'it_id' } } });
		expect(silent(room, onto('room'))).toEqual(['scratch']);
		expect(silent(farm, onto('farm'))).toEqual(['scratch']);
	});

	it('names the tenant itself when no key says which entity it is, and says how to', () => {
		const by = (tenancyColumn: string, ...set: TenantEntitySource[]) => silentAboutTheirTenant(set, { ...project, tenancyColumn });
		// `tenancy.column` was left out, so `task` is scoped by `tenant_id` and its `household_id` says nothing.
		const said = by('tenant_id', household, task);
		expect(said.map((s) => s.entity)).toEqual(['household']);
		expect(said[0]!.message).toBe(
			"every tenant reads every 'household', and nothing says whose the rows are. Write 'tenant_scoped: true' and each tenant reads its own, or 'tenant_scoped: false' if they are meant for all of them. " +
				"If 'household' is the tenant itself, two columns say whose a 'task' is: 'tenant_id', the tenant column, and 'household_id', by which 'task.relationships.household' points at 'household'. " +
				"Write 'tenancy: { column: household_id }' in codegen.config.yaml, and there is one.",
		);
		// No key onto it at all.
		expect(by('tenant_id', household, entity('note', { tenant_scoped: true }))[0]!.message).toEndWith(
			"say so on one 'tenant_scoped' entity: a 'belongs_to' onto 'household' over the tenant column ('tenant_id', which 'tenancy.column' names).",
		);
	});

	it('says nothing of rows that something else holds: a part follows its owner, and `user_tracking` its user', () => {
		const album = entity('album', { behaviors: ['user_tracking'] });
		const page = entity('page', { relationships: { album: { type: 'part_of', target: 'album', foreign_key: 'album_id' } } });
		expect(silent(album, page)).toEqual([]);
		expect(silent(entity('album', { behaviors: ['user_tracking'], relationships: toHousehold() }))).toEqual(['album']);
	});

	it('asks nothing of an app with no tenants', () => {
		expect(silentAboutTheirTenant([entity('tenant'), entity('lease', { relationships: { tenant: { type: 'belongs_to', target: 'tenant', foreign_key: 'tenant_id' } } })], { ...project, tenancyColumn: 'tenant_id' })).toEqual([]);
	});
});
