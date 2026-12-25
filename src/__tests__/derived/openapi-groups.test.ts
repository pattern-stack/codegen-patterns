import { describe, expect, test } from 'bun:test';

import { deriveOpenApiGroups, type GroupedDefinition } from '../../derived/api/openapi-groups';
import type { ProjectApiSurface } from '../../derived/api/types';
import { renderOpenApiGroups } from '../../emitters/openapi-groups';

type Entity = [name: string, context?: string, extra?: { description?: string; api?: false }];

/** A surface and its definitions: each entity's tag is its name with an `s`, and `api: false` gives it none. */
function derive(...entities: Entity[]) {
	const definitions: GroupedDefinition[] = entities.map(([name, context, extra]) => ({
		entity: { name, ...(context ? { context } : {}), ...(extra?.description ? { description: extra.description } : {}) },
	}));
	const surface = {
		entities: Object.fromEntries(
			entities.map(([name, , extra]) => [name, { http: extra?.api === false ? {} : { tag: `${name}s` } }]),
		),
	} as unknown as ProjectApiSurface;
	return deriveOpenApiGroups(surface, definitions);
}

describe('deriveOpenApiGroups', () => {
	test('a group per context, sorted by context, tags by plural; no context is Other, last', () => {
		const { groups, tags } = derive(['task', 'work'], ['memo'], ['project', 'work'], ['customer', 'sales_entities'], ['zone', 'area']);
		expect(groups).toEqual([
			{ name: 'Area', tags: ['zones'] },
			{ name: 'Sales entities', tags: ['customers'] },
			{ name: 'Work', tags: ['projects', 'tasks'] },
			{ name: 'Other', tags: ['memos'] },
		]);
		expect(tags.map((t) => t.name)).toEqual(['zones', 'customers', 'projects', 'tasks', 'memos']);
	});

	test('a tag has its entity description, and no key without one', () => {
		const { tags } = derive(['task', 'work', { description: 'A thing to do.' }], ['project', 'work']);
		expect(tags).toStrictEqual([{ name: 'projects' }, { name: 'tasks', description: 'A thing to do.' }]);
	});

	test('an entity with no routes has no tag, and a context of only such entities no group', () => {
		expect(derive(['task', 'work'], ['secret', 'hidden', { api: false }])).toStrictEqual({
			tags: [{ name: 'tasks' }],
			groups: [{ name: 'Work', tags: ['tasks'] }],
		});
	});

	test('contexts that read the same, and one called other, are one group each', () => {
		const { groups } = derive(['task', 'field_work'], ['project', 'Field work'], ['memo'], ['note', 'other'], ['zone', 'zulu']);
		expect(groups).toEqual([
			{ name: 'Field work', tags: ['projects', 'tasks'] },
			{ name: 'Zulu', tags: ['zones'] },
			{ name: 'Other', tags: ['memos', 'notes'] },
		]);
	});

	test('the file carries the facts as a constant', () => {
		const file = renderOpenApiGroups(derive(['task', 'work']), '@shared/openapi');
		expect(file).toContain("import type { OpenApiGroups } from '@shared/openapi';");
		expect(file).toContain('export const OPENAPI_GROUPS: OpenApiGroups = {');
		expect(file).toContain('"name": "Work"');
	});
});
