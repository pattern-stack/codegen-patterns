/**
 * VERSION-1 — the states of a version, as data (`runtime/base-classes/version-states.ts`), and what of the guard can be
 * decided without a database (`changeNeedsVersion`). The rest is `test/scaffold/tests/versions.test.ts`, on Postgres.
 */
import { describe, expect, it } from 'bun:test';
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { versionState, VERSION_STATES, versionStateConditions } from '../../../../runtime/base-classes/version-states';
import { changeNeedsVersion, type VersionTree } from '../../../../runtime/base-classes/versions';

const at = new Date('2026-03-01T00:00:00Z');

describe('versionState', () => {
	it('is one state for every combination the table’s checks allow', () => {
		const states: string[] = [];
		for (const frozenAt of [null, at]) {
			for (const liveFrom of [null, at]) {
				for (const liveUntil of [null, at]) {
					// The checks: live only if frozen; ended only if begun.
					if ((liveFrom && !frozenAt) || (liveUntil && !liveFrom)) continue;
					const row = { frozenAt, liveFrom, liveUntil };
					states.push(versionState(row));
					const matching = (Object.keys(VERSION_STATES) as Array<keyof typeof VERSION_STATES>).filter((s) =>
						versionStateConditions(s).every(({ column, is }) => (row[column] === null) === (is === 'null')),
					);
					expect(matching).toHaveLength(1);
				}
			}
		}
		expect(states).toEqual(['draft', 'waiting', 'live', 'past']);
	});

	it('refuses a row read without one of its columns, rather than call a live version a draft', () => {
		expect(() => versionState({ liveFrom: at, liveUntil: null } as never)).toThrow("the row has no 'frozenAt'");
	});
});

describe('changeNeedsVersion', () => {
	const owners = pgTable('owners', { id: uuid('id').primaryKey() });
	const versions = pgTable('versions', { id: uuid('id').primaryKey(), label: text('label'), frozenAt: timestamp('frozen_at') });
	const lines = pgTable('lines', { id: uuid('id').primaryKey(), versionId: uuid('version_id'), label: text('label') });
	const tree: VersionTree = {
		entity: 'version',
		table: versions,
		timestamps: false,
		owner: { entity: 'owner', table: owners, key: 'ownerId' },
		parts: [{ entity: 'line', table: lines, key: 'versionId', of: versions, refs: [], timestamps: false }],
	};
	const update = (input: Record<string, unknown>) => ({ kind: 'update', id: 'v', input }) as const;

	it('a label by itself needs nothing read; a new version needs its owner read', () => {
		expect(changeNeedsVersion(tree, versions, { kind: 'create', input: { currency: 'EUR' } })).toBe(true);
		expect(changeNeedsVersion(tree, versions, update({ label: 'Spring' }))).toBe(false);
		expect(changeNeedsVersion(tree, versions, update({ label: null, currency: undefined }))).toBe(false);
	});

	it('everything else on the version does, an empty update included', () => {
		expect(changeNeedsVersion(tree, versions, update({}))).toBe(true);
		expect(changeNeedsVersion(tree, versions, update({ label: 'Spring', currency: 'USD' }))).toBe(true);
		expect(changeNeedsVersion(tree, versions, { kind: 'delete', id: 'v' })).toBe(true);
	});

	it('the label and the four names are the version’s: a part’s own columns of those names are ordinary', () => {
		expect(changeNeedsVersion(tree, lines, update({ label: 'Bolt' }))).toBe(true);
		expect(changeNeedsVersion(tree, lines, update({ number: 7, liveFrom: at }))).toBe(true);
		expect(changeNeedsVersion(tree, lines, { kind: 'create', input: { number: 7 } })).toBe(true);
	});

	it('refuses an input that names a column the operations own, on the version', () => {
		for (const name of ['number', 'frozenAt', 'liveFrom', 'liveUntil']) {
			for (const change of [update({ label: 'x', [name]: null }), { kind: 'create', input: { [name]: at } } as const]) {
				expect(() => changeNeedsVersion(tree, versions, change)).toThrow(`version: ${name} can't be written`);
			}
		}
	});
});
