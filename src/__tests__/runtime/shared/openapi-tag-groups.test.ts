import { describe, expect, test } from 'bun:test';

import { withTagGroups, type OpenApiGroups } from '../../../../runtime/shared/openapi/tag-groups';

const FACTS: OpenApiGroups = {
	tags: [{ name: 'projects', description: 'Planned work.' }, { name: 'tasks' }, { name: 'customers' }],
	groups: [
		{ name: 'Work', tags: ['projects', 'tasks'] },
		{ name: 'Sales', tags: ['customers'] },
	],
};

const op = (...tags: string[]) => ({ summary: 's', ...(tags.length ? { tags } : {}) });

type Served = { tags: { name: string }[]; paths: Record<string, Record<string, { tags: string[] }>> } & Record<string, unknown>;
const serve = (document: object, facts = FACTS) => withTagGroups(document, facts) as unknown as Served;

describe('withTagGroups', () => {
	test('lists what an operation carries, grouped; a tag or group nothing carries is not listed', () => {
		const out = serve({ paths: { '/projects': { get: op('projects'), parameters: [] } } });
		expect(out.tags).toEqual([{ name: 'projects', description: 'Planned work.' }] as Served['tags']);
		expect(out['x-tagGroups']).toEqual([{ name: 'Work', tags: ['projects'] }]);
		expect(out.paths['/projects']!.parameters).toEqual([] as never);
	});

	test('a hand-written route: its own tag and an untagged operation land in Other, last', () => {
		const out = serve({
			paths: { '/customers': { get: op('customers') }, '/health': { get: op('Zeta'), post: op() }, '/b': { put: op('Alpha') } },
		});
		expect(out['x-tagGroups']).toEqual([
			{ name: 'Sales', tags: ['customers'] },
			{ name: 'Other', tags: ['Alpha', 'Other', 'Zeta'] },
		]);
		expect(out.paths['/health']!.post!.tags).toEqual(['Other']);
		expect(out.tags.map((t) => t.name)).toEqual(['customers', 'Alpha', 'Other', 'Zeta']);
	});

	test('a foreign tag joins the Other group the facts already have', () => {
		const facts: OpenApiGroups = { tags: [{ name: 'memos' }], groups: [{ name: 'Other', tags: ['memos'] }] };
		const out = serve({ paths: { '/m': { get: op('memos') }, '/x': { get: op('Extra') } } }, facts);
		expect(out['x-tagGroups']).toEqual([{ name: 'Other', tags: ['memos', 'Extra'] }]);
	});

	test("a description the document already has is kept, and the caller's document is left as it was", () => {
		const document = { tags: [{ name: 'tasks', description: "The app's own words." }], paths: { '/t': { get: op('tasks'), post: op() } } };
		const before = structuredClone(document);
		const out = withTagGroups(document, FACTS);
		expect(out.tags[0]).toEqual({ name: 'tasks', description: "The app's own words." });
		expect(document).toEqual(before);
	});

	test('an entry of the app\'s own with no description takes the generated one, and keeps what else it says', () => {
		const own = { name: 'projects', externalDocs: { url: 'https://example.com/projects' } };
		const out = serve({ tags: [own], paths: { '/projects': { get: op('projects') } } });
		expect(out.tags).toEqual([{ ...own, description: 'Planned work.' }] as Served['tags']);
	});
});
