/**
 * The parent key of an integrated entity's `belongs_to` (docs/specs/integration-local-parent-keys.md): an integrated
 * parent is named by its external id, a family child whose base is integrated by its external id resolved on the base,
 * and any other parent by its local id.
 */
import { describe, expect, it } from 'bun:test';
import { PARENT_KEYS, parentKeyOf, type ParentDefinition } from '../../../derived/integration/parent-keys';

const defs: ParentDefinition[] = [
	{ entity: { name: 'light', pattern: 'Integrated' } },
	{ entity: { name: 'home', pattern: 'Base' } },
	{ entity: { name: 'room' } },
	{ entity: { name: 'account', pattern: 'Integrated' } },
	{ entity: { name: 'tracked' }, behaviors: ['external_id_tracking'] },
	// A family: the base tracks external ids (R5 keeps the behavior there), the children inherit it.
	{ entity: { name: 'communication' }, behaviors: ['timestamps', { name: 'external_id_tracking' }] },
	{ entity: { name: 'meeting' }, inherits: 'communication' },
	{ entity: { name: 'call' }, inherits: { base: 'communication', as: 'phone_call' } },
	// A family whose base does not track them.
	{ entity: { name: 'note' } },
	{ entity: { name: 'memo' }, inherits: 'note' },
];
const byName = new Map(defs.map((d) => [d.entity.name, d]));
const definitionOf = (name: string) => byName.get(name) ?? null;
const light = byName.get('light')!;

describe('parentKeyOf', () => {
	it('names an integrated parent (pattern-implied tracking) by its external id', () => {
		expect(parentKeyOf('account', light, definitionOf)).toEqual({ kind: 'external_id', lookup: 'parent', base: null });
	});

	it('names a parent that declares external_id_tracking by its external id', () => {
		expect(parentKeyOf('tracked', light, definitionOf)).toEqual({ kind: 'external_id', lookup: 'parent', base: null });
	});

	it('names a self-FK by its external id, looked up on its own table', () => {
		// The lookup is never asked: a self-FK reads the child's own definition.
		expect(parentKeyOf('light', light, () => null)).toEqual({ kind: 'self', lookup: 'self', base: null });
	});

	it('names a parent that is not integrated by its local id', () => {
		expect(parentKeyOf('home', light, definitionOf)).toEqual({ kind: 'local_id', lookup: null, base: null });
		expect(parentKeyOf('room', light, definitionOf)).toEqual({ kind: 'local_id', lookup: null, base: null });
	});

	it("names a family child whose base is integrated by its external id, resolved on the base", () => {
		expect(parentKeyOf('meeting', light, definitionOf)).toEqual({
			kind: 'base_external_id',
			lookup: 'base',
			base: 'communication',
		});
		expect(parentKeyOf('call', light, definitionOf).base).toBe('communication');
	});

	it('names a family child whose base is not integrated by its local id', () => {
		expect(parentKeyOf('memo', light, definitionOf)).toEqual({ kind: 'local_id', lookup: null, base: null });
	});

	it('refuses a parent no entity YAML declares, naming both', () => {
		expect(() => parentKeyOf('garage', light, definitionOf)).toThrow(
			"[codegen] light: the integration write cannot name its parent 'garage': no entity YAML declares it",
		);
	});

	it('ends with a row that always holds', () => {
		const last = PARENT_KEYS[PARENT_KEYS.length - 1]!;
		expect(last.kind).toBe('local_id');
		expect(last.applies({ self: false, tracks: false, base: null })).toBe(true);
		expect(last.lookup).toBeUndefined();
	});

	it('is the one owner of which kinds resolve: every row but local_id names a lookup', () => {
		expect(PARENT_KEYS.map((r) => [r.kind, r.lookup ?? null])).toEqual([
			['self', 'self'],
			['external_id', 'parent'],
			['base_external_id', 'base'],
			['local_id', null],
		]);
	});
});
