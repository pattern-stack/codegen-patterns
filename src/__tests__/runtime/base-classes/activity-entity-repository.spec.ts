/**
 * DATE-1 — `findByDateRange` takes what the recency column holds: days as text over a `date`, `Date`s over a moment.
 */
import { describe, expect, it } from 'bun:test';
import { date, integer, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';

import { ActivityEntityRepository } from '../../../../runtime/base-classes/activity-entity-repository';

/** A repository over one recency column, whose read answers without a database. */
function over(occurredAt: unknown) {
	const table = pgTable('logs', { id: uuid('id'), occurredAt: occurredAt as never });
	class Logs extends ActivityEntityRepository<unknown, typeof table, never> {
		readonly table = table;
		protected readonly behaviors = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false };
		protected override baseQuery(): never {
			return Promise.resolve(['read']) as never;
		}
	}
	return new Logs({} as never);
}

const moment = new Date('2027-03-12T09:30:00Z');

describe('findByDateRange', () => {
	it('over a date column takes days as text, and nothing else', async () => {
		const logs = over(date('occurred_at', { mode: 'string' }));
		expect(await logs.findByDateRange('2027-03-11', '2027-03-12')).toEqual(['read']);
		for (const [start, end] of [
			[moment, moment],
			['2027-03-11', moment],
			['2027-03-11T00:00:00Z', '2027-03-12'],
			['2027-02-30', '2027-03-12'],
		]) {
			await expect(logs.findByDateRange(start!, end!)).rejects.toThrow("findByDateRange: 'occurred_at' takes days, as '2027-03-12'.");
		}
	});

	it('over a moment column takes `Date`s: a day alone would leave out most of its last day', async () => {
		const logs = over(timestamp('occurred_at', { withTimezone: true, mode: 'date' }));
		expect(await logs.findByDateRange(moment, moment)).toEqual(['read']);
		for (const [start, end] of [
			['2027-03-11', '2027-03-12'],
			[moment, '2027-03-12T23:59:59Z'],
			[new Date('no'), moment],
		]) {
			await expect(logs.findByDateRange(start!, end!)).rejects.toThrow("findByDateRange: 'occurred_at' takes moments, as `Date`s.");
		}
	});

	it('over any other column says so', async () => {
		await expect(over(integer('occurred_at')).findByDateRange(moment, moment)).rejects.toThrow(
			"findByDateRange: 'occurred_at' is a PgInteger column, and a range is over days or moments.",
		);
	});
});
