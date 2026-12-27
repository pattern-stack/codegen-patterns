/**
 * `insert_only` in the repository (VERSION-1, part 2): an update, a delete and an upsert that could update are refused
 * before the database is asked anything. The connection here throws on any use, so a refusal that came later fails.
 */
import { describe, expect, it } from 'bun:test';
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { MetadataEntityRepository } from '../../../../runtime/base-classes/metadata-entity-repository';

const orders = pgTable('orders', { id: uuid('id').primaryKey() });
const changes = pgTable('status_changes', { id: uuid('id').primaryKey(), note: text('note'), orderId: uuid('order_id') });
const untouched = new Proxy({}, { get: (_t, key) => { throw new Error(`the database was used: ${String(key)}`); } });

class StatusChangeRepository extends MetadataEntityRepository<{ id: string; note: string | null; orderId: string | null }, typeof changes> {
	readonly table = changes;
	protected override readonly behaviors = {
		timestamps: false,
		softDelete: false,
		userTracking: false,
		tenantScoped: false as const,
		insertOnly: 'status_change',
		// A part, so an update that names its owner has something to ask about it.
		ownerScope: { table: orders, key: 'orderId', scope: { softDelete: false, userTracking: false, tenantScoped: false as const } },
	};
	/** A write somebody adds by hand, through `changing()` as every write goes. */
	async rewrite(id: string): Promise<string | null> {
		return this.changing({ kind: 'update', id, input: {} }, undefined, async () => 'written');
	}
}
const repo = new StatusChangeRepository(untouched as never);
const refusal = (call: () => Promise<unknown>) => call().then(() => 'accepted', (e: { status?: number; code?: string; message: string }) => [e.status, e.code, e.message]);

describe('a repository whose rows are only ever added', () => {
	it('refuses an update, an empty one, and a delete, by name', async () => {
		const updated = [409, 'insert_only', "A row of status change is only ever added: it can't be updated. Add another one instead."];
		expect(await refusal(() => repo.update('x', { note: 'n' }))).toEqual(updated);
		expect(await refusal(() => repo.update('x', {}))).toEqual(updated);
		expect(await refusal(() => repo.update('x', { orderId: 'o' }))).toEqual(updated);
		expect(await refusal(() => repo.findForWrite('x', { orderId: 'o' }))).toEqual(updated);
		expect(await refusal(() => repo.delete('x'))).toEqual([409, 'insert_only', "A row of status change is only ever added: it can't be deleted. Add another one instead."]);
	});

	it('refuses a write by hand that goes through `changing()`', async () => {
		expect((await refusal(() => repo.rewrite('x')))[1]).toBe('insert_only');
	});

	it('refuses the batch upsert, which returns rows and not which it added', async () => {
		expect(await refusal(() => repo.upsertMany([{ note: 'n' }], ['note']))).toEqual([
			409,
			'insert_only',
			"A row of status change is only ever added: it can't be updated by an upsert on (note). Add another one instead.",
		]);
	});

	it('an upsert sets nothing on a row that is there, `updated_at` included', () => {
		const stamped = pgTable('stamped', { id: uuid('id').primaryKey(), note: text('note'), createdAt: timestamp('created_at'), updatedAt: timestamp('updated_at') });
		const repository = (over: { insertOnly?: string }) =>
			new (class extends MetadataEntityRepository<{ id: string; note: string | null }, typeof stamped> {
				readonly table = stamped;
				protected override readonly behaviors = { timestamps: true, softDelete: false, userTracking: false, tenantScoped: false as const, ...over };
				sets(input: Record<string, unknown>): string[] {
					return Object.keys(this.conflictSet(input, ['id'])).sort();
				}
			})(untouched as never);
		expect(repository({ insertOnly: 'status_change' }).sets({ note: 'x' })).toEqual(['id']);
		// The same table without `insert_only` sets both, so the line above can fail.
		expect(repository({}).sets({ note: 'x' })).toEqual(['note', 'updatedAt']);
	});
});
