/**
 * `insert_only: true` (VERSION-1, part 2): what it can't be combined with, and that nothing generated changes or deletes
 * a row. The repository against Postgres is `test/scaffold/tests/insert-only.test.ts`.
 */
import { describe, expect, it } from 'bun:test';

import { changesDisabledBy } from '../../derived/api/entity';
import { buildEntityApiFile } from '../../emitters/frontend/emit-api';
import { buildEntityHooksFile } from '../../emitters/frontend/emit-entities';
import { entityRoutes } from '../../emitters/frontend/emit-utils';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { partsOf } from '../../schema/parts';
import { baselineSet, deriveSet } from '../derived/_inputs';
import { ctx as frontendCtx, entry, parsedEntity, parsedMap } from '../emitters/frontend/_helpers';

const log = (over: Record<string, unknown> = {}) => ({
	entity: { name: 'status_change', plural: 'status_changes', ...(over['entity'] as object | undefined) },
	insert_only: true,
	fields: { note: { type: 'string', required: true }, kind: { type: 'enum', choices: ['a', 'b'], required: true } },
	...Object.fromEntries(Object.entries(over).filter(([key]) => key !== 'entity')),
});
const issuesOf = (over: Record<string, unknown>): string[] => {
	const parsed = EntityDefinitionSchema.safeParse(log(over));
	return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
};

describe('what insert_only refuses', () => {
	const cases: Array<[string, Record<string, unknown>, string]> = [
		['soft_delete', { behaviors: ['soft_delete'] }, 'Remove soft_delete'],
		['external ids', { behaviors: ['external_id_tracking'] }, 'a sync updates the row it finds'],
		['a synced pattern, which brings external ids', { entity: { pattern: 'Integrated' } }, 'a sync updates the row it finds'],
		[
			'a version',
			{ relationships: { form: { type: 'version_of', target: 'form', foreign_key: 'form_id', inverse: 'versions' } } },
			'a version_of changes when it is published',
		],
		['the base of a family', { discriminator: 'kind' }, 'a family is not built'],
		['a child of one', { inherits: 'event' }, 'a family is not built'],
		['custom fields', { eav: true }, 'custom fields are refused'],
		['an event for an update', { emits: ['status_change_created', 'status_change_updated'] }, "nothing updates a row, so nothing would publish 'status_change_updated'"],
		['an event for a delete', { emits: ['status_change_deleted'] }, "nothing deletes a row, so nothing would publish 'status_change_deleted'"],
		['a table of custom field values', { eav_value_table: true, eav_definition_table: 'field_definition' }, 'custom fields are refused'],
	];
	for (const [what, over, says] of cases) {
		it(what, () => {
			const found = issuesOf(over).find((m) => m.includes(says));
			expect(found, issuesOf(over).join('\n') || 'it was accepted').toBeDefined();
			expect(found).toStartWith("'status_change' is insert_only: ");
		});
	}

	it('accepts a part, timestamps, user tracking, a natural key, and an entity that says false', () => {
		expect(
			issuesOf({
				behaviors: ['timestamps', 'user_tracking'],
				emits: ['status_change_created'],
				relationships: { task: { type: 'part_of', target: 'task', foreign_key: 'task_id', inverse: 'changes' } },
				unique_indexes: [{ fields: ['task_id', 'note'], natural_key: true }],
			}),
		).toEqual([]);
		expect(issuesOf({ insert_only: false, behaviors: ['soft_delete'] })).toEqual([]);
	});
});

describe('nothing generated changes or deletes a row', () => {
	const surface = deriveSet(baselineSet()).get('price_change')!;

	it('has a create, and no update or delete, in use cases, routes, commands and on the service', () => {
		expect(changesDisabledBy({ insert_only: true })).toEqual(['insert_only']);
		expect(changesDisabledBy({ insert_only: undefined })).toBeNull();
		expect(surface.useCases.map((u) => u.kind)).toEqual(['find_by_id', 'list', 'create']);
		expect(surface.http.routes.map((r) => r.verb)).toEqual(['GET', 'GET', 'POST']);
		expect(surface.commands.map((c) => c.name.split(' ').at(-1))).toEqual(['find', 'list', 'create']);
		expect(surface.service.methods.map((m) => m.name).filter((name) => ['create', 'update', 'delete'].includes(name))).toEqual(['create']);
		expect(surface.changesDisabledBy).toMatchObject({ doc: { name: 'price_change' }, path: ['insert_only'] });
		expect(surface.writesDisabledBy).toBeUndefined();
	});

	it('is left out of its owner’s whole read, where any other part is in it', () => {
		const set = baselineSet().entities;
		const readWithOwner = (defs: typeof set) => partsOf('price_list', defs).find((p) => p.name === 'price_change')!.readWithOwner;
		expect(readWithOwner(set)).toBe(false);
		expect(readWithOwner(set.map((def) => (def.entity.name === 'price_change' ? { ...def, insert_only: false } : def)))).toBe(true);
	});

	it('gives the client a create and no update or delete, and says why', () => {
		const change = entry('status_change', 'status_changes');
		const definition = EntityDefinitionSchema.parse(log());
		const ctx = { ...frontendCtx([change], {}, parsedMap(parsedEntity(change))), definitions: new Map([[change.name, definition]]) };
		expect(entityRoutes(change, ctx)).toEqual({
			list: true,
			get: true,
			create: true,
			update: false,
			delete: false,
			why: { update: 'status_change.insert_only', delete: 'status_change.insert_only' },
		});
		const api = buildEntityApiFile(change, ctx);
		expect(api).toContain("'POST'");
		expect(api).not.toMatch(/'(PATCH|DELETE)'/);
		expect(api).toContain('update: (_id: string, _data: never)');
		const hooks = buildEntityHooksFile(change, ctx);
		expect(hooks).toContain('useCreate: useCreateStatusChange');
		expect(hooks).not.toMatch(/useUpdate|useDelete:/);
	});
});
