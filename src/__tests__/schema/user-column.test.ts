/**
 * `src/schema/user-column.ts` (USER-1) — which column says whose row it is, and the fields with that column among them.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { LIBRARY_PATTERN_DEFINITIONS } from '../../patterns/library/index';
import { _resetRegistryForTests, registerLibraryPattern } from '../../patterns/registry';
import { fieldsWithUserColumn, userColumnOf } from '../../schema/user-column';

const body = { type: 'string' };

describe('userColumnOf', () => {
	it('is user_id for an entity with the behavior, declared either way, and null for any other', () => {
		expect(userColumnOf({ behaviors: ['user_tracking'] })).toEqual({ column: 'user_id', prop: 'userId' });
		expect(userColumnOf({ behaviors: [{ name: 'user_tracking', options: {} }] })?.column).toBe('user_id');
		expect(userColumnOf({ behaviors: ['timestamps'] })).toBeNull();
		expect(userColumnOf({})).toBeNull();
	});
});

describe('a pattern that implies the behavior', () => {
	afterAll(() => {
		_resetRegistryForTests({ includeLibrary: true });
		for (const p of LIBRARY_PATTERN_DEFINITIONS) registerLibraryPattern(p);
	});

	it('adds the column as a declared behavior does', () => {
		registerLibraryPattern({ name: 'Owned', columns: [{ name: 'flag', type: 'boolean' }], impliedBehaviors: ['user_tracking'] });
		const note = { entity: { pattern: 'Owned' }, fields: { body } };
		expect(userColumnOf(note)?.column).toBe('user_id');
		expect(Object.keys(fieldsWithUserColumn('note', note))).toEqual(['body', 'user_id']);
	});
});

describe('fieldsWithUserColumn', () => {
	it('adds the column as if the YAML had declared it', () => {
		expect(fieldsWithUserColumn('note', { behaviors: ['user_tracking'], fields: { body } })).toEqual({
			body,
			user_id: { type: 'uuid', required: true, index: true },
		});
	});

	it('keeps a declared field as it is, in its place, and indexes it', () => {
		const user_id = { type: 'string', nullable: true, max_length: 64 };
		const fields = fieldsWithUserColumn('note', { behaviors: ['user_tracking'], fields: { user_id, body } });
		expect(fields).toEqual({ user_id: { ...user_id, index: true }, body });
		expect(Object.keys(fields)).toEqual(['user_id', 'body']);
	});

	it("leaves a belongs_to key's nullability to the relationship", () => {
		const relationships = { owner: { type: 'belongs_to', target: 'user', foreign_key: 'user_id' } };
		expect(fieldsWithUserColumn('note', { behaviors: ['user_tracking'], relationships })).toEqual({
			user_id: { type: 'uuid', index: true },
		});
	});

	it('returns the fields untouched without the behavior', () => {
		const fields = { user_id: { type: 'json' } };
		expect(fieldsWithUserColumn('note', { behaviors: [], fields })).toBe(fields);
	});
});
