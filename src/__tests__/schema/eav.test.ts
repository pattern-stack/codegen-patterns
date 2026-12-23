/**
 * The custom-field value table's own rules (UPSERT-1): `upsertCurrentValues` conflicts on three columns, which the
 * generator makes unique. So each of the three has to be a column of the table, and NOT NULL: an empty one never
 * conflicts, and each save would add a row. And the table is not `user_tracking`: a field belongs to the row it describes.
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { LIBRARY_PATTERN_DEFINITIONS } from '../../patterns/library';
import { _resetRegistryForTests, registerLibraryPattern } from '../../patterns/registry';
import { EAV_VALUE_KEY } from '../../schema/eav';
import { safeValidateEntityDefinition } from '../../schema/entity-definition.schema';

type Raw = Record<string, unknown>;

/** The value table `docs/CONSUMER-SETUP.md` documents. */
const valueTable = (over: Raw = {}): Raw => ({
	entity: { name: 'field_value', plural: 'field_values', pattern: 'Metadata' },
	eav_value_table: true,
	eav_definition_table: 'field_definition',
	fields: {
		entity_type: { type: 'string', required: true },
		entity_id: { type: 'uuid', required: true },
		field_definition_id: { type: 'uuid', required: true },
		user_id: { type: 'uuid', required: true },
		value: { type: 'json', required: true },
	},
	...over,
});

const issues = (def: Raw) =>
	(safeValidateEntityDefinition(def).error?.issues ?? []).map((i) => ({ path: i.path.join('.'), message: i.message }));

describe('the key of an eav_value_table', () => {
	it('accepts the documented table', () => {
		expect(issues(valueTable())).toEqual([]);
	});

	it.each([...EAV_VALUE_KEY])('refuses a table with no %s', (column) => {
		const { [column]: _gone, ...fields } = valueTable().fields as Raw;
		expect(issues(valueTable({ fields }))).toEqual([
			{ path: 'eav_value_table', message: expect.stringContaining(`'field_value' has no '${column}'`) },
		]);
	});

	it.each([...EAV_VALUE_KEY])('refuses a field %s that can be empty', (column) => {
		const fields = { ...(valueTable().fields as Raw), [column]: { type: 'uuid' } };
		expect(issues(valueTable({ fields }))).toEqual([
			{ path: `fields.${column}`, message: expect.stringContaining(`'${column}' of 'field_value' can be empty`) },
		]);
	});

	describe('as a foreign key', () => {
		const withKey = (key: Raw) => {
			const { field_definition_id: _gone, ...fields } = valueTable().fields as Raw;
			const definition = { type: 'belongs_to', target: 'field_definition', foreign_key: 'field_definition_id', ...key };
			return valueTable({ fields, relationships: { definition } });
		};

		it('accepts one that is NOT NULL', () => {
			expect(issues(withKey({}))).toEqual([]);
		});

		it('refuses one that can be empty', () => {
			expect(issues(withKey({ nullable: true }))).toEqual([
				{ path: 'relationships.definition.nullable', message: expect.stringContaining("'field_definition_id' of 'field_value' can be empty") },
			]);
		});
	});

	it('refuses user_tracking: the second user to save a field would be refused, and lose the whole save', () => {
		for (const behaviors of [['user_tracking'], ['timestamps', { name: 'user_tracking' }]]) {
			expect(issues(valueTable({ behaviors }))).toEqual([
				{ path: 'behaviors', message: expect.stringContaining("'field_value': user_tracking is not supported with eav_value_table") },
			]);
		}
		expect(issues(valueTable({ behaviors: ['timestamps', 'soft_delete'] }))).toEqual([]);
	});

	describe('implied by a pattern', () => {
		afterAll(() => {
			_resetRegistryForTests({ includeLibrary: true });
			for (const p of LIBRARY_PATTERN_DEFINITIONS) registerLibraryPattern(p);
		});

		it('is refused like a declared one', () => {
			registerLibraryPattern({ name: 'Owned', columns: [{ name: 'flag', type: 'boolean' }], impliedBehaviors: ['user_tracking'] });
			const entity = { name: 'field_value', plural: 'field_values', pattern: 'Owned' };
			expect(issues(valueTable({ entity }))).toEqual([
				{ path: 'behaviors', message: expect.stringContaining("'field_value': user_tracking is not supported with eav_value_table") },
			]);
		});
	});

	it('asks nothing of a table that is no value table', () => {
		const plain = valueTable({ eav_value_table: false, eav_definition_table: undefined, fields: { value: { type: 'json' } } });
		expect(issues(plain)).toEqual([]);
	});
});
