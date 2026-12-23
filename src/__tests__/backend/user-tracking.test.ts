/**
 * USER-1 (#617, #712) — `user_tracking` adds the column its scope filters, `user_id`, unless the entity declares it, and
 * keeps it out of every request body. The Postgres half is `test/scaffold/tests/user-scope.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from './_entity-lookup';

const REPO = path.resolve(import.meta.dir, '../../..');

const note = {
	entity: { name: 'note', plural: 'notes', pattern: 'Base' },
	fields: { body: { type: 'string', required: true } },
	behaviors: ['user_tracking'],
};

type Named = { name?: string; camelName: string };
const localsOf = (definition: object) => buildBackendLocals(definition, withEntities()) as Record<string, any>;
const camels = (fields: Named[]) => fields.map((f) => f.camelName);
const column = (l: Record<string, any>) => l.tableFacts.columns.find((c: { name: string }) => c.name === 'user_id');
const indexes = (l: Record<string, any>) => l.tableConstraints.map((c: { name: string }) => c.name);

describe('the column', () => {
	it('is added: uuid, NOT NULL, indexed, in the response and in no request body', () => {
		const l = localsOf(note);
		expect(column(l)).toMatchObject({ kind: 'uuid', nullable: false });
		expect(indexes(l)).toContain('notes_user_id_idx');
		expect(camels(l.createDtoFields)).toEqual(['body']);
		expect(camels(l.outputDtoFields)).toEqual(['body', 'userId']);
	});

	it('a declared field keeps its type and nullability, gains the index, and leaves the request bodies', () => {
		const l = localsOf({ ...note, fields: { ...note.fields, user_id: { type: 'string', nullable: true } } });
		expect(column(l)).toMatchObject({ kind: 'string', nullable: true });
		expect(indexes(l)).toEqual(['notes_user_id_idx']);
		expect(camels(l.createDtoFields)).toEqual(['body']);
	});

	it('a declared `unique: true` field needs no second index; per tenant it does', () => {
		const fields = { ...note.fields, user_id: { type: 'uuid', required: true, unique: true } };
		expect(indexes(localsOf({ ...note, fields }))).not.toContain('notes_user_id_idx');
		expect(indexes(localsOf({ ...note, fields, tenant_scoped: true }))).toContain('notes_user_id_idx');
	});

	it('a belongs_to whose key is user_id is the column, and its key leaves the request bodies', () => {
		const l = localsOf({
			...note,
			relationships: { owner: { type: 'belongs_to', target: 'user', foreign_key: 'user_id' } },
		});
		expect(column(l)).toMatchObject({ kind: 'uuid', nullable: false, origin: 'belongs_to' });
		expect(indexes(l)).toContain('notes_user_id_idx');
		expect(l.createFkFields).toEqual([]);
		expect(camels(l.belongsToFkFields)).toEqual(['userId']);
	});

	it('a declared field that cannot hold a user id is refused by name', () => {
		expect(() => localsOf({ ...note, fields: { user_id: { type: 'json' } } })).toThrow(/'note'.*'user_id'.*type: json/);
	});

	it('an entity without the behavior keeps its own user_id as any field', () => {
		const l = localsOf({ ...note, behaviors: [], fields: { ...note.fields, user_id: { type: 'uuid', required: true } } });
		expect(camels(l.createDtoFields)).toEqual(['body', 'userId']);
		expect(indexes(l)).toEqual([]);
	});
});

describe('what reads the column', () => {
	it('a search filter and a finder on it take an id', () => {
		const l = localsOf({ ...note, queries: [{ by: ['user_id'] }, { name: 'search', filters: ['user_id'] }] });
		expect(l.searchQuery.filtersSchemaFields).toEqual(['  userId: z.guid().optional(),']);
		expect(l.queryTypes.findByUserId.params).toMatchObject([{ tsType: 'string' }]);
	});

	it('custom fields: it is enough for `eav: true`, and refused on a value table', () => {
		expect(() => localsOf({ ...note, eav: true })).not.toThrow();
		expect(() => localsOf({ ...note, eav_value_table: true, eav_definition_table: 'field_definition' })).toThrow(
			/user_tracking is not supported with eav_value_table/,
		);
	});

	it('a synced entity: the write may name the owner, the row carries it, and a conflict never rewrites it', () => {
		const s = localsOf({ ...note, entity: { ...note.entity, pattern: 'Integrated' } });
		expect(s.integrationConfig.writeColumns).toEqual(['body']);
		expect(s.integrationConfig.projectionColumns).toEqual(['id', 'externalId', 'body', 'userId']);
		expect(s.integrationWriteFkFields).toEqual([{ name: 'userId', tsType: 'string' }]);
	});

	it('`created_by` / `updated_by` are ordinary fields', () => {
		const l = localsOf({ ...note, fields: { ...note.fields, created_by: { type: 'uuid' } } });
		expect(camels(l.createDtoFields)).toEqual(['body', 'createdBy']);
	});
});

describe('the sign-in starter’s connection', () => {
	it('has no route, no command and no OpenAPI schema', () => {
		const file = path.join(REPO, 'examples/auth-integrations/definitions/entities/connection.yaml');
		const l = localsOf(yaml.parse(fs.readFileSync(file, 'utf8')));
		expect(l.apiSurface.http.routes).toEqual([]);
		expect(l.apiSurface.commands).toEqual([]);
		expect(l.openApiSchemas).toEqual([]);
		expect(l.hasUserTracking).toBe(true);
	});
});
