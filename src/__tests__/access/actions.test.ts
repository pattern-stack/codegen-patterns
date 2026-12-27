/**
 * `ACTIONS` (ADR-049 §4, ACCESS-1): every generated operation kind has a place, and a command's effect comes from
 * the row that gates it.
 */

import { describe, expect, it } from 'bun:test';

import { ACTIONS, ACTION_NAMES, UNGATED_SERVICE_KINDS, actionGatingUseCase, actionsGatingService, actionsReachingKindRows, isBuiltInAction } from '../../access/actions';
import type { ServiceMethod, UseCase } from '../../derived/api/types';
import { deriveSet } from '../derived/_inputs';
import { RENDER_MATRIX } from '../derived/_render-matrix';
import { baselineSet } from '../derived/_inputs';

describe('ACTIONS', () => {
	it('has the four rows, in the order every table lists them', () => {
		expect(ACTION_NAMES).toEqual(['read', 'create', 'update', 'delete']);
	});

	it('says what each action means, and only read does not write', () => {
		for (const name of ACTION_NAMES) expect(ACTIONS[name].about.length).toBeGreaterThan(0);
		expect(ACTION_NAMES.filter((n) => !ACTIONS[n].writes)).toEqual(['read']);
	});

	it("a part's read checks its owner's read, and every write its owner's update", () => {
		expect(ACTION_NAMES.map((n) => [n, ACTIONS[n].onOwner])).toEqual([
			['read', 'read'],
			['create', 'update'],
			['update', 'update'],
			['delete', 'update'],
		]);
	});

	it('gates no service kind that is also named as ungated', () => {
		const gated = new Set(ACTION_NAMES.flatMap((n) => [...ACTIONS[n].gates.service]));
		expect(Object.keys(UNGATED_SERVICE_KINDS).filter((k) => gated.has(k as ServiceMethod['kind']))).toEqual([]);
		// Present and sole: the one kind that waits for ACCESS-2c-2.
		expect(Object.keys(UNGATED_SERVICE_KINDS)).toEqual(['inherited']);
	});

	it('every service method the baseline and the render matrix derive is gated, or of a named ungated kind', () => {
		const methods = [baselineSet(), ...RENDER_MATRIX].flatMap((set) => [...deriveSet(set).values()].flatMap((surface) => surface.service.methods));
		expect(new Set(methods.map((m) => m.kind)).size).toBeGreaterThan(10);
		const unplaced = methods.filter((m) => actionsGatingService(m).length === 0 && !Object.hasOwn(UNGATED_SERVICE_KINDS, m.kind));
		expect(unplaced).toEqual([]);
	});

	it('an upsert is gated by create and update, and needs both', () => {
		expect(actionsGatingService({ kind: 'upsert_own' })).toEqual(['create', 'update']);
		expect(actionsGatingService({ kind: 'upsert_through_base' })).toEqual(['create', 'update']);
	});

	it("a capability's forwarder is gated by the action its definition names, and by nothing when it names none", () => {
		expect(actionsGatingService({ kind: 'capability_forwarder', action: 'delete' })).toEqual(['delete']);
		expect(actionsGatingService({ kind: 'capability_forwarder' })).toEqual([]);
	});

	it('exactly one row gates each use case kind, and it gives the command its effect', () => {
		const kinds: UseCase['kind'][] = ['find_by_id', 'list', 'find_by_id_with_fields', 'list_with_fields', 'query', 'search', 'create', 'update', 'delete'];
		expect(kinds.map((k) => [k, ACTIONS[actionGatingUseCase(k)].effect])).toEqual([
			['find_by_id', 'read'],
			['list', 'read'],
			['find_by_id_with_fields', 'read'],
			['list_with_fields', 'read'],
			['query', 'read'],
			['search', 'read'],
			['create', 'side-effect'],
			['update', 'idempotent'],
			['delete', 'side-effect'],
		]);
	});

	it('a use case kind no row gates is refused by name', () => {
		expect(() => actionGatingUseCase('archive' as UseCase['kind'])).toThrow("use case kind 'archive' is gated by no row");
	});

	it('knows a built-in action from a declared one', () => {
		expect(isBuiltInAction('delete')).toBe(true);
		expect(isBuiltInAction('reassign')).toBe(false);
		// An object key that is not a row.
		expect(isBuiltInAction('toString')).toBe(false);
	});
});

describe("a base's operations that reach a kind's row", () => {
	it('are each among the operations their row gates', () => {
		for (const [name, row] of Object.entries(ACTIONS)) {
			for (const k of row.onKindRows.useCases) expect([name, (row.gates.useCases as readonly string[]).includes(k)]).toEqual([name, true]);
			for (const k of row.onKindRows.service) expect([name, (row.gates.service as readonly string[]).includes(k)]).toEqual([name, true]);
		}
	});

	it('are the kind-row reads, the update and the delete; a base creates no kind row, and its own upsert reaches none', () => {
		expect(Object.fromEntries(Object.entries(ACTIONS).map(([name, row]) => [name, row.onKindRows]))).toEqual({
			read: { useCases: [], service: ['all_kinds', 'kind_by_id', 'list_kind', 'count_kind'] },
			create: { useCases: [], service: [] },
			update: { useCases: ['update'], service: ['update'] },
			delete: { useCases: ['delete'], service: ['delete'] },
		});
		expect(actionsReachingKindRows({ layer: 'use_case', kind: 'delete' })).toEqual(['delete']);
		expect(actionsReachingKindRows({ layer: 'service', kind: 'upsert_own' })).toEqual([]);
		expect(actionsReachingKindRows({ layer: 'service', kind: 'read' })).toEqual([]);
	});
});
