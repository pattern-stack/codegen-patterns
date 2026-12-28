/**
 * TEN-2: the scope of the tenant's own entity, and of what stands on it: its kinds, its parts, and a hop onto it. The scope is
 * printed as it is by the manifest, the repositories and the feeds' rule, so what holds here holds there.
 */
import { describe, expect, it } from 'bun:test';

import { buildRelationGraph, hopCanDropTarget, scopeOfEntity } from '../../../emitters/relations/build-graph';
import { buildRelationsManifestFromContext } from '../../../emitters/relations/emit-manifest';
import type { RelationsEmitContext } from '../../../emitters/relations/types';
import { EntityDefinitionSchema, type EntityDefinition } from '../../../schema/entity-definition.schema';
import { JunctionDefinitionSchema } from '../../../schema/junction-definition.schema';

const def = (name: string, rest: Record<string, unknown> = {}): EntityDefinition =>
	EntityDefinitionSchema.parse({ entity: { name, plural: `${name}s`, table: `${name}s` }, fields: {}, ...rest });
const to = (target: string, foreign_key: string, rest: object = {}) => ({ type: 'belongs_to', target, foreign_key, ...rest });
const partOf = (target: string, foreign_key: string, inverse: string) => ({ type: 'part_of', target, foreign_key, inverse });

const household = (rest: Record<string, unknown> = {}) => def('household', { fields: { name: { type: 'string' } }, ...rest });
const task = def('task', { tenant_scoped: true, relationships: { household: to('household', 'household_id'), sent_to: to('household', 'sent_to_id') } });

const contextOf = (...defs: EntityDefinition[]): RelationsEmitContext => ({
	entities: defs.map((d) => ({ name: d.entity.name, plural: d.entity.plural, table: d.entity.table }) as unknown as RelationsEmitContext['entities'][number]),
	definitions: new Map(defs.map((d) => [d.entity.name, d])),
	junctions: [],
	tenancyColumn: 'household_id',
	tablePrefix: '',
});
const scopeOf = (name: string, ...defs: EntityDefinition[]) => {
	const byName = new Map(defs.map((d) => [d.entity.name, d]));
	return scopeOfEntity(name, {
		definitions: () => byName.values(),
		definitionOf: (n) => byName.get(n),
		pluralOf: (n) => byName.get(n)?.entity.plural,
		tenancyColumn: 'household_id',
		tablePrefix: '',
	});
};
const optionalOf = (table: string, key: string, ...defs: EntityDefinition[]) =>
	buildRelationGraph(contextOf(...defs)).tables.find((t) => t.table === table)!.edges.find((e) => e.key === key)!.optional;

const ITS_OWN = { tenantScoped: true, tenantColumn: 'id', softDelete: false, userTracking: false };

describe("the tenant's own entity (TEN-2)", () => {
	it('is scoped on its id, and every hop into it carries that', () => {
		expect(scopeOf('household', household(), task)).toEqual(ITS_OWN);
		const edges = buildRelationGraph(contextOf(household(), task)).tables.find((t) => t.table === 'tasks')!.edges;
		expect(edges.map((e) => [e.key, e.targetScope])).toEqual([['household', ITS_OWN], ['sentTo', ITS_OWN]]);
	});

	it('keeps its other axes, and a table nobody points at over the tenant column has no axis', () => {
		expect(scopeOf('household', household({ behaviors: ['soft_delete'] }), task)).toEqual({ ...ITS_OWN, softDelete: true });
		expect(scopeOf('country', household(), task, def('country'))).toBeNull();
	});

	it('is never derived from a set that does not say which it is', () => {
		expect(() => scopeOf('household', household(), def('note', { tenant_scoped: true }))).toThrow(/Is 'household' the tenant\?/);
	});

	it('its kinds share its id, so they get the same axis, and its lifecycle as any kind does', () => {
		const base = household({ discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['farm'], required: true } }, behaviors: ['soft_delete'] });
		const farm = def('farm', { inherits: 'household' });
		expect(scopeOf('farm', base, farm, task)).toEqual({
			...ITS_OWN,
			baseScope: { table: 'households', scope: { tenantScoped: false, softDelete: true, userTracking: false } },
		});
	});
});

describe('a part of the tenant (TEN-2)', () => {
	const owner = { table: 'households', scope: ITS_OWN };
	it('is read only with it, tenant_scoped or not: nothing pins an owner that has no tenant column', () => {
		const address = (scoped: boolean) =>
			def('address', { ...(scoped ? { tenant_scoped: true } : {}), relationships: { household: partOf('household', 'household_id', 'addresses') } });
		expect(scopeOf('address', household(), task, address(false))).toEqual({ tenantScoped: false, softDelete: false, userTracking: false, ownerScope: { ...owner, key: 'householdId' } });
		expect(scopeOf('address', household(), task, address(true))).toEqual({ ...ITS_OWN, tenantColumn: 'householdId', ownerScope: { ...owner, key: 'householdId' } });
	});

	it('and so is a part of a part', () => {
		const room = def('room', { relationships: { household: partOf('household', 'home_id', 'rooms') } });
		const shelf = def('shelf', { relationships: { room: partOf('room', 'room_id', 'shelves') } });
		expect(scopeOf('shelf', household(), task, room, shelf)?.ownerScope).toEqual({
			table: 'rooms',
			key: 'roomId',
			scope: { tenantScoped: false, softDelete: false, userTracking: false, ownerScope: { ...owner, key: 'homeId' } },
		});
	});
});

describe('a link of the tenant (`pattern: Junction`, TEN-2)', () => {
	const members = JunctionDefinitionSchema.parse({ pattern: 'Junction', between: ['household', 'user'] });
	const manifest = (...defs: EntityDefinition[]) => buildRelationsManifestFromContext({ ...contextOf(...defs), junctions: [members] }).content;
	const lineOf = (content: string, name: string) => content.split('\n').find((line) => line.startsWith(`export const ${name} = `));

	it("is in scope only when its household is, so another household's rows aren't read", () => {
		const printed = manifest(household(), task, def('user'));
		expect(lineOf(printed, 'HOUSEHOLDS_SCOPE')).toBe(
			"export const HOUSEHOLDS_SCOPE = tableScope(schema.households, { tenantScoped: true, tenantColumn: 'id', softDelete: false, userTracking: false });",
		);
		expect(lineOf(printed, 'HOUSEHOLD_USERS_SCOPE')).toBe(
			'export const HOUSEHOLD_USERS_SCOPE = tableScope(schema.householdUsers, { tenantScoped: false, softDelete: false, userTracking: false, ' +
				"ends: [{ table: schema.households, key: 'householdId', scope: HOUSEHOLDS_SCOPE }] });",
		);
	});

	it('and when its user is, once a user can be deleted', () => {
		expect(lineOf(manifest(household(), task, def('user', { behaviors: ['soft_delete'] })), 'HOUSEHOLD_USERS_SCOPE')).toContain(
			"ends: [{ table: schema.households, key: 'householdId', scope: HOUSEHOLDS_SCOPE }, { table: schema.users, key: 'userId', scope: USERS_SCOPE }]",
		);
	});
});

describe('whether a hop onto the tenant can read back null (TEN-2)', () => {
	it('not over the tenant column, and yes over any other key', () => {
		expect(optionalOf('tasks', 'household', household(), task)).toBe(false);
		expect(optionalOf('tasks', 'sentTo', household(), task)).toBe(true);
	});

	it("yes over the household's own key onto another household, and from an entity with no tenant", () => {
		const parented = household({ relationships: { parent: to('household', 'parent_id') } });
		expect(optionalOf('households', 'parent', parented, task)).toBe(true);
		const member = def('member', { tenant_scoped: false, relationships: { household: to('household', 'household_id') } });
		expect(optionalOf('members', 'household', household(), task, member)).toBe(true);
	});

	it('over the tenant column too, once a household can be deleted', () => {
		expect(optionalOf('tasks', 'household', household({ behaviors: ['soft_delete'] }), task)).toBe(true);
	});

	it("a part of it: never from its own tenant's row when it is tenant_scoped, at any depth; yes when it has no tenant column", () => {
		const address = (scoped: boolean) =>
			def('address', { ...(scoped ? { tenant_scoped: true } : {}), relationships: { household: partOf('household', 'household_id', 'addresses') } });
		const line = def('line', { tenant_scoped: true, relationships: { address: partOf('address', 'address_id', 'lines') } });
		const visit = def('visit', { tenant_scoped: true, relationships: { address: to('address', 'address_id'), line: to('line', 'line_id') } });
		expect(optionalOf('visits', 'address', household(), task, address(true), visit, line)).toBe(false);
		expect(optionalOf('visits', 'line', household(), task, address(true), visit, line)).toBe(false);
		expect(optionalOf('visits', 'address', household({ behaviors: ['soft_delete'] }), task, address(true), visit, line)).toBe(true);
		const loose = def('visit', { tenant_scoped: true, relationships: { address: to('address', 'address_id') } });
		expect(optionalOf('visits', 'address', household(), task, address(false), loose)).toBe(true);
	});

	it('`hopCanDropTarget` reads the key against the source’s tenant column', () => {
		const source = { ...ITS_OWN, tenantColumn: 'householdId' };
		expect(hopCanDropTarget(source, ITS_OWN, 'householdId')).toBe(false);
		expect(hopCanDropTarget(source, ITS_OWN, 'toHouseholdId')).toBe(true);
		expect(hopCanDropTarget(null, ITS_OWN, 'householdId')).toBe(true);
	});
});
