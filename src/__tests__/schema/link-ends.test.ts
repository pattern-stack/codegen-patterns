/**
 * Which entities are links (PART-3): an entity whose natural key holds exactly two of its key-holding edges, its ends, and
 * nothing else but the tenant column, an enum or a date. Studio crosses a link in one hop by this fact, and
 * `project graph --json` carries it.
 */
import { describe, expect, it } from 'bun:test';

import { buildDomainGraph } from '../../analyzer/graph-builder';
import { serializeDomainGraph } from '../../analyzer/serialize-graph';
import { transformToEntity } from '../../parser/load-entities';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { linkEndsOf } from '../../schema/links';

const TENANT = 'tenant_id';
const parsed = (def: Record<string, unknown>) =>
	transformToEntity({ success: true, definition: EntityDefinitionSchema.parse(def), filePath: 'x.yaml' }, '');
const to = (target: string, foreign_key = `${target}_id`, type = 'belongs_to') => ({ type, target, foreign_key });

const entity = (over: Record<string, unknown>) =>
	parsed({ entity: { name: 'seat', plural: 'seats' }, fields: {}, ...over });
const key = (...fields: string[]) => [{ fields, natural_key: true, name: 'seats_pair_uniq' }];
const ends = (over: Record<string, unknown>, tenant = TENANT) => linkEndsOf(entity(over), tenant);

describe('linkEndsOf', () => {
	it('two belongs_to in the natural key, in declared order', () => {
		expect(ends({ relationships: { crew: to('crew'), person: to('person') }, unique_indexes: key('person_id', 'crew_id') })).toEqual([
			'crew',
			'person',
		]);
	});
	it('an owned link: part_of and belongs_to', () => {
		expect(
			ends({
				relationships: { crew: { ...to('crew', 'crew_id', 'part_of'), inverse: 'seats' }, person: to('person') },
				unique_indexes: key('crew_id', 'person_id'),
			}),
		).toEqual(['crew', 'person']);
	});
	it('a self-link: one entity, twice', () => {
		expect(
			ends({
				relationships: { from_person: to('person', 'from_person_id'), to_person: to('person', 'to_person_id') },
				unique_indexes: key('from_person_id', 'to_person_id'),
			}),
		).toEqual(['person', 'person']);
	});
	it('a key outside the natural key is not an end', () => {
		expect(
			ends({
				relationships: { crew: to('crew'), person: to('person'), approver: to('person', 'approver_id') },
				unique_indexes: key('crew_id', 'person_id'),
			}),
		).toEqual(['crew', 'person']);
	});
	it('the tenant’s own belongs_to is not an end when it is the third', () => {
		// A tenant-scoped entity's index starts with the tenant column, and its YAML may not list it.
		const relationships = { org: to('org'), crew: to('crew'), person: to('person') };
		expect(ends({ tenant_scoped: true, relationships, unique_indexes: key('crew_id', 'person_id') }, 'org_id')).toEqual(['crew', 'person']);
		// Not the tenant's: a key over three edges is an entity in its own right, not a link.
		expect(ends({ relationships, unique_indexes: key('org_id', 'crew_id', 'person_id') }, 'org_id')).toBeNull();
	});
	it('the tenant is an end when there is no third', () => {
		const relationships = { org: to('org'), person: to('person') };
		expect(ends({ tenant_scoped: true, relationships, unique_indexes: key('person_id') }, 'org_id')).toEqual(['org', 'person']);
	});
	it('an enum and a date in the key tell two links of one pair apart', () => {
		expect(
			ends({
				fields: {
					type: { type: 'enum', choices: ['member', 'guest'], required: true },
					valid_from: { type: 'date', required: true },
				},
				relationships: { crew: to('crew'), person: to('person') },
				unique_indexes: key('crew_id', 'person_id', 'type', 'valid_from'),
			}),
		).toEqual(['crew', 'person']);
	});
	it('a field with `choices:` is an enum column whatever its `type:` says, so it tells them apart too; an array of them does not', () => {
		const typed = (type: string) =>
			ends({
				fields: { kind: { type, choices: ['member', 'guest'], required: true } },
				relationships: { crew: to('crew'), person: to('person') },
				unique_indexes: key('crew_id', 'person_id', 'kind'),
			});
		expect(typed('string')).toEqual(['crew', 'person']);
		expect(typed('string_array')).toBeNull();
	});
	it('anything else in the key makes a row a thing of its own: a message, a folder, a numbered line, a moment', () => {
		const relationships = { person: to('person'), mailbox: to('mailbox') };
		for (const type of ['string', 'integer', 'decimal', 'boolean', 'uuid', 'datetime']) {
			const unique_indexes = key('person_id', 'mailbox_id', 'extra');
			expect([type, ends({ fields: { extra: { type, required: true } }, relationships, unique_indexes })]).toEqual([type, null]);
		}
		// A column the entity doesn't declare as a field (one a behavior adds) is no enum or date either.
		expect(ends({ behaviors: ['user_tracking'], relationships, unique_indexes: key('person_id', 'mailbox_id', 'user_id') })).toBeNull();
	});
	it('a custom-field value table is not a link, whatever its key holds', () => {
		const table = (eav: Record<string, unknown>) =>
			ends({
				...eav,
				fields: { entity_type: { type: 'enum', choices: ['crew'], required: true }, since: { type: 'date', required: true } },
				relationships: { crew: to('crew', 'entity_id'), field_definition: to('field_definition') },
				unique_indexes: key('entity_type', 'entity_id', 'field_definition_id', 'since'),
			});
		expect(table({ eav_value_table: true, eav_definition_table: 'field_definition' })).toBeNull();
		expect(table({})).toEqual(['crew', 'field_definition']);
	});
	it('two belongs_to with no natural key, or a key over one of them, is not a link', () => {
		const relationships = { crew: to('crew'), person: to('person') };
		expect(ends({ relationships })).toBeNull();
		expect(ends({ relationships, unique_indexes: [{ fields: ['crew_id', 'person_id'] }] })).toBeNull();
		expect(ends({ fields: { code: { type: 'string', required: true } }, relationships, unique_indexes: key('crew_id', 'code') })).toBeNull();
	});
});

describe('project graph --json', () => {
	it('carries the ends on a link, and nothing on any other entity, a keyed one that holds two others among them', () => {
		const link = entity({ relationships: { crew: to('crew'), person: to('person') }, unique_indexes: key('crew_id', 'person_id') });
		const crew = parsed({ entity: { name: 'crew', plural: 'crews' }, fields: {} });
		const shift = parsed({
			entity: { name: 'shift', plural: 'shifts' },
			fields: { number: { type: 'integer', required: true } },
			relationships: { crew: to('crew'), person: to('person') },
			unique_indexes: [{ fields: ['crew_id', 'person_id', 'number'], natural_key: true }],
		});
		const graph = serializeDomainGraph(buildDomainGraph([link, crew, shift]), { tenancyColumn: TENANT });
		expect(graph.entities.seat!.linkEnds).toEqual(['crew', 'person']);
		expect('linkEnds' in graph.entities.crew!).toBe(false);
		expect('linkEnds' in graph.entities.shift!).toBe(false);
	});
});
