/**
 * VERSION-1 on the client: a version's columns are in the field metadata and its times make its collection carry dates,
 * and an owner's `liveVersion` edge, which is a filter over its versions, is left out of a graph whose joins take none.
 */
import { describe, expect, it } from 'bun:test';

import { buildCollectionFile } from '../../../emitters/frontend/emit-collections';
import { buildEntityFieldsFile } from '../../../emitters/frontend/emit-fields';
import { buildClientGraph } from '../../../emitters/frontend/graph-model';
import { EntityDefinitionSchema, type EntityDefinition } from '../../../schema/entity-definition.schema';
import { ctx, entry, parsedEntity, parsedMap, relationship } from './_helpers';

const form = entry('form', 'forms');
const version = entry('form_version', 'form_versions');
const edge = (type: 'version_of' | 'part_of') => relationship('form', { type, target: 'form', foreignKey: 'form_id', inverse: 'versions' });
const parsed = (type: 'version_of' | 'part_of') =>
	parsedMap(parsedEntity(form), parsedEntity(version, { relationships: new Map([['form', edge(type)]]) }));

describe('a version on the client', () => {
	it('has its five columns in the field metadata; a plain part has none', () => {
		const out = buildEntityFieldsFile(version, ctx([form, version], {}, parsed('version_of')));
		for (const [prop, label, type] of [
			['number', 'Number', 'number'],
			['label', 'Label', 'text'],
			['frozenAt', 'Frozen at', 'datetime'],
			['liveFrom', 'Live from', 'datetime'],
			['liveUntil', 'Live until', 'datetime'],
		]) {
			expect(out).toContain(`\t${prop}: {\n\t\tfield: '${prop}',\n\t\tlabel: '${label}',\n\t\ttype: '${type}' as FieldType,`);
		}
		expect(buildEntityFieldsFile(version, ctx([form, version], {}, parsed('part_of')))).not.toContain('liveFrom');
	});

	it('reads its times from the feed, though it has no date field and no timestamps', () => {
		const definitions = new Map<string, EntityDefinition>(
			[
				{ entity: { name: 'form', plural: 'forms' }, fields: { title: { type: 'string' } } },
				{
					entity: { name: 'form_version', plural: 'form_versions' },
					fields: { intro: { type: 'string' } },
					relationships: { form: { type: 'version_of', target: 'form', foreign_key: 'form_id', inverse: 'versions' } },
				},
			].map((raw) => [raw.entity.name, EntityDefinitionSchema.parse(raw)]),
		);
		const versioned = buildCollectionFile(version, { ...ctx([form, version], {}, parsed('version_of')), definitions, junctions: [] });
		expect(versioned).toContain('timestamptz: zonedDate,');
		expect(buildCollectionFile(form, { ...ctx([form, version], {}, parsed('version_of')), definitions, junctions: [] })).not.toContain('parser');
	});

	it('is reached from its owner as a list; the live edge is left out, and the run says so', () => {
		const definitions = new Map<string, EntityDefinition>(
			[
				{ entity: { name: 'form', plural: 'forms' }, fields: { title: { type: 'string' } } },
				{
					entity: { name: 'form_version', plural: 'form_versions' },
					fields: { intro: { type: 'string' } },
					relationships: { form: { type: 'version_of', target: 'form', foreign_key: 'form_id', inverse: 'versions' } },
				},
			].map((raw) => [raw.entity.name, EntityDefinitionSchema.parse(raw)]),
		);
		const graph = buildClientGraph({ ...ctx([form, version], {}, parsed('version_of')), definitions, junctions: [] });
		expect(graph.nodes.find((n) => n.collection === 'forms')!.relations.map((r) => r.key)).toEqual(['versions']);
		expect(graph.warnings.join('\n')).toContain('form.liveVersion: left out of the client graph, whose joins take no filter');
	});
});
