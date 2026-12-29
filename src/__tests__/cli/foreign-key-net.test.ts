/** What a failed push says about the foreign keys it took (DATABASE-1). Reading them and putting them back need a Postgres: `project-database.test.ts`. */
import { describe, expect, it } from 'bun:test';

import { describePutBack, describeStillRunning, describeUnknown, putBackForeignKeys, type ForeignKeyThere } from '../../cli/shared/foreign-key-net';

const statement = (table: string) => `ALTER TABLE ${table} ADD CONSTRAINT ${table}_order_fk FOREIGN KEY (order_id) REFERENCES orders(id)`;
const key = (table: string): ForeignKeyThere => ({
	id: '1', tableId: '2', on: `${table}.${table}_order_fk`, name: `${table}_order_fk`, statement: statement(table),
	uniqueName: 'orders_pkey', uniqueStatement: 'ALTER TABLE orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id)',
});

describe('putBackForeignKeys', () => {
	it('two keys that point at one unique the push took: it comes back once, before the first of them', async () => {
		const ran: string[] = [];
		const query = async (sql: string) => {
			if (sql.startsWith('SELECT')) return [];
			ran.push(sql);
			// Postgres: there is no unique constraint matching given keys for referenced table "orders".
			if (sql.includes('FOREIGN KEY') && !ran.some((done) => done.includes('PRIMARY KEY'))) throw Object.assign(new Error('no unique'), { code: '42830' });
			return [];
		};
		const { back, uniques, gone } = await putBackForeignKeys(query, [key('notes'), key('lines')]);
		expect([back.map((k) => k.on), uniques, gone]).toEqual([['notes.notes_order_fk', 'lines.lines_order_fk'], ['orders_pkey'], []]);
		expect(ran.slice(1)).toEqual([statement('notes'), key('notes').uniqueStatement, statement('notes'), statement('lines')]);
	});
});

describe('describePutBack', () => {
	it('a push that took nothing says nothing', () => {
		expect(describePutBack({ back: [], uniques: [], gone: [] }, [])).toBe('');
	});

	it('the ones that are back, by name; the ones that are not, with the reason and what to run, in order', () => {
		const gone = [{ on: 'tasks.tasks_order_fk', reason: 'it is refused', statements: ['ALTER TABLE orders ADD UNIQUE (id)', statement('tasks')] }];
		expect(describePutBack({ back: [key('notes'), key('lines')], uniques: [], gone }, [])).toBe(
			'\nThe foreign keys it had dropped are back as they were: notes.notes_order_fk, lines.lines_order_fk.' +
				'\nThese are not back, so nothing holds their rows. Put right what is said here, then run what stands under it:' +
				'\n  - tasks.tasks_order_fk: it is refused' +
				'\n      ALTER TABLE orders ADD UNIQUE (id);' +
				`\n      ${statement('tasks')};`,
		);
	});

	it('what else the plan dropped is not put back, and no check asks about it: said, but for a unique that came back with its key', () => {
		const drops = ['check notes.notes_body_check', 'foreign key notes.notes_order_fk', 'unique orders.orders_id_tenant_id_uniq', 'unique orders.orders_code_uniq', 'index notes.notes_body_idx'];
		expect(describePutBack({ back: [], uniques: ['orders_id_tenant_id_uniq'], gone: [] }, drops)).toBe(
			'\nNot put back, where it got as far as dropping them: check notes.notes_body_check, unique orders.orders_code_uniq, index notes.notes_body_idx.',
		);
	});
});

describe('a push nobody can answer for', () => {
	/** What the keys point at once, whichever and however many point at it, and then the keys. */
	const were =
		'\n  -- What they point at. If one of these is gone too, it goes back first:\n  ALTER TABLE orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id);' +
		`\n  -- The foreign keys:\n  ${statement('notes')};\n  ${statement('lines')};`;

	it('a database that can not be asked any more: what was there, as statements', () => {
		expect(describeUnknown([key('notes'), key('lines')], 'could not connect')).toEndWith(`(could not connect). Some may be gone. These were there:${were}`);
		expect(describeUnknown([], 'could not connect')).toBe('');
	});

	it('a drizzle-kit that was stopped: it may still be at work, so nothing was put back, and what was there', () => {
		expect(describeStillRunning([key('notes'), key('lines')])).toEndWith(`so nothing was put back. These foreign keys were there before:${were}`);
	});
});
