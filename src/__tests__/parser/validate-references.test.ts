/**
 * What a reference may hold (KEY-1): whether the row it names is in this row's tenant, and whether the columns beside it can
 * be relied on. One case per refusal, each beside the nearest thing that is allowed.
 */
import { describe, expect, it } from 'bun:test';

import { deriveEntityKeys } from '../../derived/constraints/keys';
import { keySetOf } from '../../parser/validate-inheritance';
import { validateReferences } from '../../parser/validate-references';
import { parseRaw, schemaIssues, type RawYaml } from './inheritance-family';

const uuid = { type: 'uuid', required: true };
const optionalUuid = { type: 'uuid', nullable: true };
const ref = (target: string, more: object = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...more });

/** A tenant-scoped entity unless `more` says otherwise. */
const entity = (name: string, more: Partial<RawYaml> = {}): RawYaml => ({
	entity: { name, plural: `${name}s` },
	tenant_scoped: true,
	...more,
	fields: { title: { type: 'string', required: true }, ...(more.fields ?? {}) },
});
const shared = (name: string, more: Partial<RawYaml> = {}) => entity(name, { tenant_scoped: false, ...more });

const issuesOf = (...raws: RawYaml[]) => validateReferences(raws.map((r) => parseRaw(r)), { tenancyColumn: 'tenant_id', tenantEntity: null });
/** The refusals. A warning is asked for by name (`warnings`), so no case passes over one in silence. */
const messages = (...raws: RawYaml[]): string[] => {
	expect(issuesOf(...raws).filter((i) => i.severity !== 'error')).toEqual([]);
	return issuesOf(...raws).map((i) => i.message);
};
const warnings = (...raws: RawYaml[]): string[] => {
	expect(issuesOf(...raws).filter((i) => i.severity !== 'warning')).toEqual([]);
	return issuesOf(...raws).map((i) => i.message);
};
const only = (...raws: RawYaml[]): string => {
	const all = messages(...raws);
	expect(all).toHaveLength(1);
	return all[0]!;
};

const customer = entity('customer');
const order = entity('order', { fields: { customer_id: uuid } });

describe('a reference and the tenant', () => {
	it('between two tenant-scoped entities nothing is written, and an optional or crossing one is fine too', () => {
		expect(messages(entity('note', { relationships: { order: ref('order') } }), order)).toEqual([]);
		expect(messages(entity('note', { relationships: { order: ref('order', { nullable: true, on_delete: 'set_null' }) } }), order)).toEqual([]);
		expect(messages(entity('note', { relationships: { order: ref('order', { cross_tenant: true }) } }), order)).toEqual([]);
	});

	it("a shared row can't name one tenant's row, unless it says so", () => {
		expect(only(shared('product', { relationships: { customer: ref('customer') } }), customer)).toBe(
			"'product' relationship 'customer': 'product' is not tenant_scoped and 'customer' is, so a row every tenant reads would name one tenant's customer: " +
				"make 'product' tenant_scoped, or write 'cross_tenant: true'",
		);
		expect(messages(shared('product', { relationships: { customer: ref('customer', { cross_tenant: true }) } }), customer)).toEqual([]);
	});

	it('a tenant row that points at a shared one has nothing to hold, and nothing to cross', () => {
		expect(messages(entity('note', { relationships: { product: ref('product') } }), shared('product'))).toEqual([]);
		expect(only(entity('note', { relationships: { product: ref('product', { cross_tenant: true }) } }), shared('product'))).toBe(
			"'note' relationship 'product': 'product' is not tenant_scoped, so there is no tenant to cross: remove 'cross_tenant'",
		);
	});

	it('a to-one role follows the same rule', () => {
		const call = shared('call', { roles: { host: { target: 'customer', cardinality: 'one' } } });
		expect(only(call, customer)).toContain("'call' relationship 'host': 'call' is not tenant_scoped and 'customer' is");
		const crossing = shared('call', { roles: { host: { target: 'customer', cardinality: 'one', cross_tenant: true } } });
		expect(messages(crossing, customer)).toEqual([]);
	});

	it('rows with no tenant could never have a required held reference', () => {
		const note = (more: object) => entity('note', { tenant_scoped: { nullable: true }, relationships: { order: ref('order', more) } });
		expect(only(note({}), order)).toBe(
			"'note' relationship 'order': some rows of 'note' belong to no tenant (nullable: true), and one of those could never have its 'order', which is required: " +
				"remove 'nullable: true' from the tenant, make 'order' nullable, or write 'cross_tenant: true'",
		);
		expect(messages(note({ nullable: true }), order)).toEqual([]);
		expect(messages(note({ cross_tenant: true }), order)).toEqual([]);
	});

	it("a part lives in its owner's tenant, so its own can't be empty; its owner's may be", () => {
		const line = (tenant: RawYaml['tenant_scoped']) =>
			entity('line', { tenant_scoped: tenant, relationships: { order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' } } });
		expect(only(line({ nullable: true }), order)).toBe(
			"'line' relationship 'order': some rows of 'line' belong to no tenant (nullable: true), but a part lives in its owner's: remove 'nullable: true' from the tenant",
		);
		expect(messages(line(true), entity('order', { tenant_scoped: { nullable: true } }))).toEqual([]);
	});

	it('the key that is the tenant column has nothing beside it; a tenant that is tenant_scoped too is `validateTenancy`’s to refuse', () => {
		const note = entity('note', { tenant_scoped: { column: 'workspace_id' }, relationships: { workspace: ref('workspace') } });
		expect(messages(note, entity('workspace'))).toEqual([]);
		expect(messages(note, shared('workspace'))).toEqual([]);
	});

	it('naming the tenant in match: onto a tenant-scoped target repeats what the key already holds', () => {
		expect(only(entity('note', { relationships: { order: ref('order', { match: ['tenant_id'] }) } }), order)).toBe(
			"'note' relationship 'order': the key is already held to the tenant, because 'order' is tenant_scoped too: remove 'tenant_id' from 'match'",
		);
	});
});

describe('the columns beside a reference: a key with a NULL in it is not checked', () => {
	const byCustomer = (more: object = {}) => ref('order', { match: ['customer_id'], ...more });

	it('a required reference needs each of them required', () => {
		const note = (customer: object) => entity('note', { fields: { customer_id: customer }, relationships: { order: byCustomer() } });
		expect(only(note(optionalUuid), order)).toBe(
			"'note' relationship 'order': 'customer_id' can be NULL, and a key with a NULL in it is not checked, while 'order' is required: write 'required: true' on 'customer_id'",
		);
		expect(messages(note(uuid), order)).toEqual([]);
	});

	it('set_null needs them required too; any other action does not', () => {
		const note = (customer: object, on_delete: string) =>
			entity('note', { fields: { customer_id: customer }, relationships: { order: byCustomer({ nullable: true, on_delete }) } });
		expect(only(note(optionalUuid, 'set_null'), order)).toBe(
			"'note' relationship 'order': 'customer_id' can be NULL, and deleting the order could then leave 'order_id' pointing at nothing: " +
				"make 'customer_id' required, or use 'restrict', 'no_action' or 'cascade' on 'order'",
		);
		expect(messages(note(uuid, 'set_null'), order)).toEqual([]);
		for (const action of ['restrict', 'no_action', 'cascade']) expect(messages(note(optionalUuid, action), order)).toEqual([]);
	});

	it('set_null over the tenant of an entity some of whose rows have none', () => {
		const note = entity('note', { tenant_scoped: { nullable: true }, relationships: { order: ref('order', { nullable: true, on_delete: 'set_null' }) } });
		expect(only(note, order)).toContain("'tenant_id' can be NULL, and deleting the order could then leave 'order_id' pointing at nothing");
	});

	it("one that is itself a reference a delete empties would make that parent impossible to delete", () => {
		const note = (on_delete: string, nullable: boolean) =>
			entity('note', { relationships: { customer: ref('customer', { nullable, on_delete }), order: byCustomer({ nullable: true }) } });
		expect(only(note('set_null', true), order, customer)).toBe(
			"'note' relationship 'order': 'customer' is on_delete: set_null, but 'order' matches on customer_id, so a customer could never be deleted while a note holds one of its orders. " +
				"Write 'on_delete: cascade' on 'customer' (the note goes with it) or 'restrict' (the delete is refused by name), or remove 'match' from 'order'",
		);
		expect(messages(note('cascade', false), order, customer)).toEqual([]);
		expect(messages(note('restrict', true), order, customer)).toEqual([]);
	});

	it('the tenant itself, when a delete of the tenant empties it: the held references would refuse that delete', () => {
		const note = (on_delete: string, order: object = { nullable: true }) =>
			entity('note', {
				tenant_scoped: { column: 'workspace_id' },
				relationships: { workspace: ref('workspace', { nullable: on_delete !== 'cascade', on_delete }), order: ref('order', order) },
			});
		expect(only(note('set_null'), order, shared('workspace'))).toBe(
			"'note' relationship 'order': 'workspace' is on_delete: set_null, but it is this row's tenant and 'order' is held to it, so a workspace could never be deleted while a note names a 'order'. " +
				"Write 'on_delete: cascade' on 'workspace' (the note goes with it) or 'restrict' (the delete is refused by name)",
		);
		expect(messages(note('restrict'), order, shared('workspace'))).toEqual([]);
		expect(messages(note('cascade'), order, shared('workspace'))).toEqual([]);
		// A reference that may cross is not held to it, so nothing stands in the way.
		expect(messages(note('set_null', { nullable: true, cross_tenant: true }), order, shared('workspace'))).toEqual([]);
	});

	it('a derived one is NULL whenever its only reference is, so set_null is refused over it', () => {
		const note = entity('note', { relationships: { order: ref('order', { nullable: true, on_delete: 'set_null', match: { buyer_id: 'customer_id' } }) } });
		expect(only(note, order)).toBe(
			"'note' relationship 'order': on_delete: set_null over 'buyer_id', which is derived from 'order' and is NULL whenever 'order' is: use 'restrict', 'no_action' or 'cascade' on 'order'",
		);
	});
});

describe('a match: that contradicts the tenant', () => {
	it('cross_tenant: true and a match on the tenant say opposite things', () => {
		const note = (match: unknown) => entity('note', { relationships: { order: ref('order', { cross_tenant: true, match }) } });
		expect(only(note(['tenant_id']), order)).toBe(
			"'note' relationship 'order': 'cross_tenant' lets it leave this row's tenant and 'match' on 'tenant_id' holds it there: remove one of the two",
		);
		// Another column may keep a copy of the target's tenant: that holds nothing. What the copy needs is `validateInheritance`'s.
		expect(messages(note({ order_tenant_id: 'tenant_id' }), order)).toEqual([]);
	});

	it("the target's tenant onto a second column, when the key carries it already", () => {
		expect(only(entity('note', { relationships: { order: ref('order', { match: { order_tenant_id: 'tenant_id' } }) } }), order)).toBe(
			"'note' relationship 'order': the key already matches 'order.tenant_id' to this row's 'tenant_id', and names each column of its target once: remove 'order_tenant_id' from 'match'",
		);
	});
});

describe('a key nothing holds', () => {
	it("a field's foreign_key: carries one column, so between two tenants it is refused, until a belongs_to is over it", () => {
		const field = { order_id: { type: 'uuid', foreign_key: 'orders.id' } };
		expect(only(entity('note', { fields: field }), order)).toBe(
			"'note' field 'order_id': a field's foreign_key is not held to the tenant, so it could name another tenant's order: " +
				"declare a belongs_to with 'target: order, foreign_key: order_id'",
		);
		expect(messages(entity('note', { fields: field, relationships: { order: ref('order') } }), order)).toEqual([]);
		expect(only(shared('product', { fields: field }), order)).toEndWith(
			"make 'product' tenant_scoped and declare a belongs_to with 'target: order, foreign_key: order_id', " +
				"or declare a belongs_to with 'target: order, foreign_key: order_id' and 'cross_tenant: true'",
		);
		expect(messages(entity('product', { fields: field, relationships: { order: ref('order') } }), order)).toEqual([]);
		expect(messages(shared('product', { fields: field, relationships: { order: ref('order', { cross_tenant: true }) } }), order)).toEqual([]);
	});

	it('a custom-field value table is offered its tenant alone, by whatever its key is written', () => {
		const values = (over: object) =>
			shared('field_value', {
				eav_value_table: true,
				eav_definition_table: 'field_definition',
				...over,
				fields: { entity_type: { type: 'string', required: true }, entity_id: uuid, field_definition_id: uuid, ...(over as { fields?: object }).fields },
			});
		const definition = entity('field_definition');
		const MAKE = "make 'field_value' tenant_scoped";
		const DECLARE = "'target: field_definition, foreign_key: field_definition_id'";
		expect(only(values({ relationships: { definition: ref('field_definition') } }), definition)).toEndWith(`: ${MAKE}`);
		expect(only(values({ fields: { field_definition_id: { type: 'uuid', required: true, foreign_key: 'field_definitions.id' } } }), definition)).toEndWith(`: ${MAKE} and declare a belongs_to with ${DECLARE}`);
		const listing = entity('field_definition', { relationships: { values: { type: 'has_many', target: 'field_value', foreign_key: 'field_definition_id' } } });
		expect(only(values({}), listing)).toEndWith(`: ${MAKE} and declare the belongs_to on 'field_value', with ${DECLARE}`);
	});

	it('a has_many over a plain column has no key in the database', () => {
		const project = entity('project', { relationships: { orders: { type: 'has_many', target: 'order', foreign_key: 'project_id' } } });
		expect(only(project, entity('order', { fields: { project_id: uuid } }))).toBe(
			"'project' relationship 'orders': 'order.project_id' is a plain column, so nothing holds it to its tenant, or to an existing project: " +
				"declare the belongs_to on 'order', with 'target: project, foreign_key: project_id'",
		);
		expect(messages(project, entity('order', { relationships: { project: ref('project') } }))).toEqual([]);
	});

	it('... nor over a shared entity, whose row every tenant reads', () => {
		const project = entity('project', { relationships: { notes: { type: 'has_many', target: 'note', foreign_key: 'project_id' } } });
		expect(only(project, shared('note', { fields: { project_id: uuid } }))).toBe(
			"'project' relationship 'notes': 'note.project_id' is a plain column, and 'note' is not tenant_scoped and 'project' is, so a row every tenant reads would name one tenant's project: " +
				"make 'note' tenant_scoped and declare the belongs_to on 'note', with 'target: project, foreign_key: project_id', " +
				"or declare the belongs_to on 'note', with 'target: project, foreign_key: project_id' and 'cross_tenant: true'",
		);
		expect(messages(project, shared('note', { relationships: { project: ref('project', { cross_tenant: true }) } }))).toEqual([]);
		// A shared project's notes are nobody's secret.
		expect(messages({ ...project, tenant_scoped: false }, shared('note', { fields: { project_id: uuid } }))).toEqual([]);
	});

	it("a field's own foreign_key: is refused once, where it is declared", () => {
		const project = entity('project', { relationships: { notes: { type: 'has_many', target: 'note', foreign_key: 'project_id' } } });
		expect(only(project, entity('note', { fields: { project_id: { type: 'uuid', foreign_key: 'projects.id' } } }))).toContain("'note' field 'project_id'");
	});
});

describe('a target that holds a tenant without being tenant_scoped', () => {
	const membership = (column: string) => shared('membership', { fields: { [column]: uuid } });
	const note = (more: object = {}, tenant: RawYaml['tenant_scoped'] = true) =>
		entity('note', { tenant_scoped: tenant, relationships: { author: { type: 'belongs_to', target: 'membership', foreign_key: 'author_id', ...more } } });

	it('is a warning with the line to write', () => {
		expect(warnings(note(), membership('tenant_id'))).toEqual([
			"'note' relationship 'author': 'membership' is not tenant_scoped but has a 'tenant_id', and nothing holds it to this row's tenant, so it could name another tenant's membership. " +
				"Write 'match: [tenant_id]' on 'author', or write 'cross_tenant: true' if it may",
		]);
		expect(warnings(note({}, { column: 'org_id' }), membership('tenant_id'))[0]).toContain("Write 'match: { org_id: tenant_id }' on 'author'");
	});

	it('the line keeps what the reference matches already, and names each column of the target once', () => {
		const team = { fields: { tenant_id: uuid, team_id: uuid } };
		const withTeam = (match: unknown) =>
			entity('note', { fields: { team_id: uuid }, relationships: { author: { type: 'belongs_to', target: 'membership', foreign_key: 'author_id', match } } });
		expect(warnings(withTeam(['team_id']), shared('membership', team))[0]).toContain("Write 'match: [team_id, tenant_id]' on 'author'");
		expect(messages(withTeam(['team_id', 'tenant_id']), shared('membership', team))).toEqual([]);
		expect(warnings(withTeam({ home_team_id: 'team_id' }), shared('membership', team))[0]).toContain(
			"Write 'match: { home_team_id: team_id, tenant_id: tenant_id }' on 'author'",
		);
		// A copy of the target's tenant under another name holds nothing. Beside the line it would match one column twice.
		expect(warnings(withTeam({ team_id: 'team_id', author_tenant_id: 'tenant_id' }), shared('membership', team))[0]).toContain(
			"Write 'match: [team_id, tenant_id]' on 'author', in place of 'author_tenant_id', which is matched to 'membership.tenant_id' now, or write",
		);
	});

	it('the reference that is the tenant itself has none to cross', () => {
		const inWorkspace = (more: object) =>
			entity('note', { tenant_scoped: { column: 'workspace_id' }, relationships: { workspace: ref('workspace', more) } });
		const workspace = shared('workspace', { fields: { tenant_id: uuid } });
		expect(messages(inWorkspace({}), workspace)).toEqual([]);
		expect(only(inWorkspace({ cross_tenant: true }), workspace)).toContain('there is no tenant to cross');
	});

	it('for a to-one role, which takes no match:, says to declare a belongs_to', () => {
		const call = (more: object = {}) => entity('call', { roles: { host: { target: 'membership', cardinality: 'one', ...more } } });
		expect(warnings(call(), membership('tenant_id'))[0]).toContain(
			"A role takes no 'match': declare it as a belongs_to with 'match: [tenant_id]', or write 'cross_tenant: true' if it may",
		);
		expect(messages(call({ cross_tenant: true }), membership('tenant_id'))).toEqual([]);
	});

	it('cross_tenant: true says it may, and then there is no warning; it still needs a tenant to cross', () => {
		expect(messages(note({ cross_tenant: true }), membership('tenant_id'))).toEqual([]);
		expect(only(note({ cross_tenant: true }), membership('workspace_id'))).toContain('there is no tenant to cross');
		expect(only(note({ cross_tenant: true, match: ['tenant_id'] }), membership('tenant_id'))).toContain('remove one of the two');
	});

	it('never prints a line that is refused afterwards', () => {
		// Some rows have no tenant, and a required reference beside a column that can be NULL is refused.
		const nullable = { nullable: true } as const;
		expect(warnings(note({}, nullable), membership('tenant_id'))[0]).toContain(
			"Make 'author' nullable and write 'match: [tenant_id]' on it (some rows of 'note' belong to no tenant), or write",
		);
		expect(messages(note({ nullable: true, match: ['tenant_id'] }, nullable), membership('tenant_id'))).toEqual([]);
		// Nor may a delete empty the reference or the tenant and leave the other.
		expect(warnings(note({ nullable: true, on_delete: 'set_null' }, nullable), membership('tenant_id'))[0]).toContain(
			"Write 'match: [tenant_id]' on 'author', with another on_delete than 'set_null' on 'author' (some rows of 'note' belong to no tenant), or write",
		);
		const inWorkspace = (on_delete: string, author: object = {}) =>
			entity('note', {
				tenant_scoped: { column: 'workspace_id' },
				relationships: {
					workspace: ref('workspace', { nullable: true, on_delete }),
					author: { type: 'belongs_to', target: 'membership', foreign_key: 'author_id', nullable: true, ...author },
				},
			});
		const rest = [shared('workspace'), membership('tenant_id')];
		expect(warnings(inWorkspace('set_null'), ...rest)[0]).toContain(
			"Write 'match: { workspace_id: tenant_id }' on 'author', with another on_delete than 'set_null' on 'workspace' (some rows of 'note' belong to no tenant), or write",
		);
		const line = { match: { workspace_id: 'tenant_id' } };
		expect(only(inWorkspace('set_null', line), ...rest)).toContain("'workspace' is on_delete: set_null, but 'author' matches on workspace_id");
		expect(messages(inWorkspace('restrict', line), ...rest)).toEqual([]);
		// A tenant is a uuid, and the two columns of a key have one type.
		const slug = shared('membership', { fields: { tenant_id: { type: 'string', required: true } } });
		expect(warnings(note(), slug)[0]).toContain(
			"A tenant is a uuid and 'membership.tenant_id' is type string, so no key can hold the two together: make it 'type: uuid' and match it, or write",
		);
	});

	it('says nothing once the line is there, nor when the target has no such column or this row no tenant', () => {
		expect(messages(note({ match: ['tenant_id'] }), membership('tenant_id'))).toEqual([]);
		expect(messages(note(), membership('workspace_id'))).toEqual([]);
		expect(messages(note({}, false), membership('tenant_id'))).toEqual([]);
	});
});

describe('cross_tenant: what one file says', () => {
	const issues = (rel: object) => schemaIssues(entity('note', { relationships: { order: rel } })).join('\n');
	it('only on a side that holds a key, never on a part, and never false', () => {
		expect(issues({ type: 'has_many', target: 'order', foreign_key: 'note_id', cross_tenant: true })).toContain(
			"a 'has_many' holds no key, so 'cross_tenant' says nothing here: write it on the belongs_to in 'order'",
		);
		expect(issues({ type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'notes', cross_tenant: true })).toContain(
			"a part lives in its owner's tenant: remove 'cross_tenant'",
		);
		expect(issues(ref('order', { cross_tenant: false }))).toContain("'cross_tenant' is 'true' or left out");
		expect(issues(ref('order', { cross_tenant: true }))).toBe('');
	});

	it('never with a cascade, on either use of it: one tenant`s delete would take rows that are not its own', () => {
		const said = "with 'cross_tenant: true' one tenant's delete would take another tenant's rows with it, or a row every tenant reads";
		// A tenant's row that may point outside its tenant, and a shared row that points into one: the file reads the same.
		const crossing = (over: object) => ({ relationships: { order: ref('order', { cross_tenant: true, ...over }) } });
		for (const of of [entity('note', crossing({ on_delete: 'cascade' })), shared('note', crossing({ on_delete: 'cascade' }))]) {
			expect(schemaIssues(of).join('\n')).toContain(said);
		}
		// What it offers instead is accepted.
		for (const over of [{ on_delete: 'restrict' }, { on_delete: 'set_null', nullable: true }, { on_delete: 'no_action' }]) {
			expect(schemaIssues(entity('note', crossing(over)))).toEqual([]);
			expect(schemaIssues(shared('note', crossing(over)))).toEqual([]);
		}
		const call = (over: object) => entity('call', { roles: { host: { target: 'member', cardinality: 'one', cross_tenant: true, ...over } } });
		expect(schemaIssues(call({ on_delete: 'cascade' })).join('\n')).toContain(`role 'host' derives an invalid belongs_to: ${said}`);
		expect(schemaIssues(call({}))).toEqual([]);
	});

	it('a message that offers cross_tenant to a cascading reference says to drop the cascade too', () => {
		const cascading = { relationships: { customer: ref('customer', { on_delete: 'cascade' }) } };
		expect(only(shared('product', cascading), entity('customer'))).toContain("or write 'cross_tenant: true' and 'on_delete: restrict'");
	});
});

describe('the tenant itself (TEN-2), which is scoped by its id and has no tenant column', () => {
	const plain = (name: string, more: Partial<RawYaml> = {}): RawYaml => {
		const { tenant_scoped: _, ...raw } = entity(name, more);
		return raw;
	};
	const mine = (name: string, more: Partial<RawYaml> = {}) => entity(name, { ...more, relationships: { tenant: ref('tenant'), ...more.relationships } });
	const of = (...raws: RawYaml[]) =>
		validateReferences(raws.map((r) => parseRaw(r)), { tenancyColumn: 'tenant_id', tenantEntity: 'tenant' }).map((i) => [i.severity, i.message]);
	const account = mine('account');
	const says = (crossed: string) =>
		`'tenant' is the tenant itself, and no key can hold its row to its own 'account' rows: say it on 'account' instead ` +
		`(a field there, as 'is_main' would be), or write ${crossed}, and it can name any tenant's account`;

	it('is named by a plain key: over the tenant column, and by a second one beside it', () => {
		const gift = mine('gift', { relationships: { to_tenant: ref('tenant', { foreign_key: 'to_tenant_id' }) } });
		expect(of(plain('tenant'), gift)).toEqual([]);
		const set = keySetOf([plain('tenant'), gift].map((r) => parseRaw(r)), 'tenant_id');
		expect(deriveEntityKeys(set.definition('gift')!, set).map((k) => [k.column, k.beside])).toEqual([
			['tenant_id', []],
			['to_tenant_id', []],
		]);
	});

	it('can’t name a row of its own by a key, and is never told to be tenant_scoped; cross_tenant lets it name any tenant’s', () => {
		const tenant = (more: object = {}) => plain('tenant', { relationships: { main: ref('account', { nullable: true, ...more }) } });
		expect(of(tenant(), account)).toEqual([['error', `'tenant' relationship 'main': ${says("'cross_tenant: true'")}`]]);
		expect(of(tenant({ cross_tenant: true }), account)).toEqual([]);
	});

	it('cross_tenant has a meaning where only the write asks whose the row is (REF-2): a second key onto the tenant, and a part of it', () => {
		const crossing = { cross_tenant: true };
		const gift = mine('gift', { relationships: { to_tenant: ref('tenant', { foreign_key: 'to_tenant_id', ...crossing }) } });
		expect(of(plain('tenant'), gift)).toEqual([]);
		const room = plain('room', { relationships: { tenant: { type: 'part_of', target: 'tenant', foreign_key: 'tenant_id', inverse: 'rooms' } } });
		expect(of(plain('tenant'), room, mine('gift', { relationships: { room: ref('room', crossing) } }))).toEqual([]);
		// The key that is this row's tenant has none to cross.
		const own = entity('tenant_note', { relationships: { tenant: ref('tenant', crossing) } });
		expect(of(plain('tenant'), own).map(([, message]) => message)).toEqual([expect.stringContaining('there is no tenant to cross')]);
	});

	it('…nor by a field, nor by the other side of a reference nobody declared', () => {
		const table = (raw: RawYaml) => parseRaw(raw).table;
		const field = plain('tenant', { fields: { account_id: { type: 'uuid', nullable: true, foreign_key: `${table(account)}.id` } } });
		const declare = (target: string, key: string) => `declare a belongs_to with 'target: ${target}, foreign_key: ${key}' and 'cross_tenant: true'`;
		expect(of(field, account)).toEqual([['error', `'tenant' field 'account_id': ${says(declare('account', 'account_id'))}`]]);
		const bare = plain('tenant', { fields: { account_id: { type: 'uuid', nullable: true } } });
		const [[, message]] = of(bare, mine('account', { relationships: { tenants: { type: 'has_many', target: 'tenant', foreign_key: 'account_id' } } })) as [[string, string]];
		expect(message).toContain("'tenant.account_id' is a plain column, and 'tenant' is the tenant itself");
		expect(message).not.toContain('tenant_scoped');
	});

	it('a kind of it is the same row, and a part of it is told to be tenant_scoped alone', () => {
		const farm = plain('farm', { inherits: 'tenant', relationships: { account: ref('account') } });
		expect(of(plain('tenant'), farm, account)[0]![1]).toContain("'farm' is the tenant itself");
		const room = plain('room', { relationships: { tenant: { ...ref('tenant'), type: 'part_of', inverse: 'rooms' }, account: ref('account') } });
		expect(of(plain('tenant'), room, account)).toEqual([
			[
				'error',
				"'room' relationship 'account': 'room' is not tenant_scoped and 'account' is, so nothing holds the account it names to its own tenant: " +
					"make 'room' tenant_scoped, or write 'cross_tenant: true'",
			],
		]);
	});

	it('a link with no tenant onto a part of it is warned of, though that part has no tenant column; onto the row itself `validateTenancy` asks', () => {
		const address = plain('address', { relationships: { tenant: { ...ref('tenant', { foreign_key: 'home_id' }), type: 'part_of', inverse: 'addresses' } } });
		const topic = shared('topic');
		const link = (end: string) =>
			plain('tagging', {
				relationships: { [end]: ref(end), topic: ref('topic') },
				unique_indexes: [{ fields: [`${end}_id`, 'topic_id'], natural_key: true }],
			});
		expect(of(plain('tenant'), address, topic, link('address'))).toEqual([
			[
				'warning',
				"'tagging' links 'address', whose rows are a tenant's, and its own rows are not: every tenant that can list it sees which rows belong together. " +
					"Write 'tenant_scoped: true' on 'tagging'.",
			],
		]);
		expect(of(plain('tenant'), address, topic, { ...link('address'), tenant_scoped: true })).toEqual([]);
		expect(of(plain('tenant'), topic, link('tenant'))).toEqual([]);
	});
});
