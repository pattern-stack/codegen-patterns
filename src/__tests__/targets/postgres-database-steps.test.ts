/** The keys' steps (DATABASE-1): exact SQL, because `<generated>/database.sql` and the check are these strings. */
import { describe, expect, it } from 'bun:test';

import type { StoredKey } from '../../derived/constraints/types';
import { foreignKeySteps, keyRules, type ExistingColumns } from '../../targets/postgres/database-steps';

const key = (over: Partial<StoredKey> = {}): StoredKey => ({
	on: 'notes.order',
	table: 'notes',
	name: 'notes_order_fk',
	columns: ['order_id', 'customer_id', 'tenant_id'],
	target: 'orders',
	targetColumns: ['id', 'customer_id', 'tenant_id'],
	onDelete: 'set null',
	onUpdate: null,
	clears: ['order_id'],
	needs: [],
	filled: [],
	...over,
});

describe('foreignKeySteps', () => {
	it('set_null: replace the plain key with one that empties the reference alone, then validate it', () => {
		const [there, replace, validate, ...rest] = foreignKeySteps([key()], [], []).steps;
		expect(rest).toEqual([]);
		expect(foreignKeySteps([key()], [], []).notes).toHaveLength(1);
		expect(foreignKeySteps([key({ onDelete: 'restrict', clears: null })], [], []).notes).toEqual([]);
		expect(replace!.run).toBe(
			'ALTER TABLE "notes" DROP CONSTRAINT "notes_order_fk", ADD CONSTRAINT "notes_order_fk" FOREIGN KEY ("order_id", "customer_id", "tenant_id") ' +
				'REFERENCES "orders" ("id", "customer_id", "tenant_id") ON DELETE SET NULL ("order_id") NOT VALID',
		);
		const text = (action: string, clears: string) =>
			`format('FOREIGN KEY (%I, %I, %I) REFERENCES %s(%I, %I, %I) ON DELETE SET NULL${action}', ` +
			`'order_id', 'customer_id', 'tenant_id', to_regclass('"orders"'), 'id', 'customer_id', 'tenant_id'${clears})`;
		const found = `EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('"notes"') AND conname = 'notes_order_fk' AND `;
		const written = `replace(pg_get_constraintdef(oid), ' NOT VALID', '')`;
		// A key that isn't there is the migration's to bring, in either form. The other two only ask about one that is.
		expect(there).toMatchObject({ run: null, ready: `${found}${written} IN (${text('', '')}, ${text(' (%I)', `, 'order_id'`)}))` });
		expect(replace!.ready).toBe(`NOT ${found}${written} = ${text('', '')})`);
		expect(replace!.missing).toBe('the key notes_order_fk still empties customer_id and tenant_id too, so deleting the row it points at is refused');
		expect(validate!.run).toBe('ALTER TABLE "notes" VALIDATE CONSTRAINT "notes_order_fk"');
		expect(validate!.ready).toBe(`NOT ${found}NOT convalidated)`);
	});

	it.each([
		['restrict', ' ON DELETE RESTRICT'],
		['cascade', ' ON DELETE CASCADE'],
		['no action', ''],
	] as const)('%s: checked whole, and no statement can stand in for the migration', (onDelete, text) => {
		const steps = foreignKeySteps([key({ onDelete, clears: null })], [], []).steps;
		expect(steps).toHaveLength(1);
		expect(steps[0]).toMatchObject({ run: null, severity: 'error' });
		expect(steps[0]!.ready).toContain(`REFERENCES %s(%I, %I, %I)${text}'`);
		expect(steps[0]!.missing).toContain('run the migration');
	});

	it('a column that must not be NULL is asked for once, and a CHECK stands in for one that may be', () => {
		const tenant = { on: 'note.tenant_id', table: 'notes', column: 'tenant_id', filled: false, holds: true };
		const plain = { onDelete: 'restrict', clears: null } as const;
		const { steps } = foreignKeySteps(
			[
				key(plain),
				key({ ...plain, on: 'note.author', needs: [{ check: 'notes_author_id_needs_site_id_match_check', reference: 'author_id', column: 'site_id' }] }),
			],
			[tenant],
			[{ on: 'note', table: 'notes' }],
		);
		expect(steps.map((s) => s.on)).toEqual(['notes.order', 'note.author', 'note.tenant_id', 'note.author']);
		expect(steps[2]).toMatchObject({ run: null, severity: 'error' });
		// A table that isn't there is the key's step's to say; a column that isn't, is this one's.
		expect(steps[2]!.ready).toBe(`(to_regclass('"notes"') IS NULL OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('"notes"') AND attname = 'tenant_id' AND attnotnull))`);
		expect(steps[3]!.ready).toContain(`format('CHECK (((%I IS NULL) OR (%I IS NOT NULL)))', 'author_id', 'site_id')`);
	});

	it('a table no key of several columns asks about has a step of its own: a migration nobody ran is never a pass', () => {
		// The tag has nothing on it that any other step asks for.
		const { steps } = foreignKeySteps([key({ onDelete: 'restrict', clears: null })], [], [{ on: 'customer', table: 'customers' }, { on: 'note', table: 'notes' }, { on: 'tag', table: 'tags' }]);
		expect(steps.map((s) => s.on)).toEqual(['notes.order', 'customer', 'tag']);
		expect(steps.slice(1, 2)).toEqual([
			{ on: 'customer', ready: `to_regclass('"customers"') IS NOT NULL`, run: null, missing: 'there is no table customers in the database: run the migration', severity: 'error' },
		]);
	});

	it('a tenant that can be empty is an error; a required reference whose key is that one column only a warning', () => {
		const column = (name: string, holds: boolean) => ({ on: `line.${name}`, table: 'lines', column: name, filled: false, holds });
		const [tenant, product] = foreignKeySteps([], [column('tenant_id', true), column('product_id', false)], []).steps;
		expect(tenant).toMatchObject({ severity: 'error', missing: expect.stringContaining('held to nothing') });
		expect(product).toMatchObject({
			severity: 'warning',
			missing: "the YAML says product_id is required, and in the database it isn't there or can be empty: give those rows a value and run the migration",
		});
		// The look at the rows keeps both: a push sets NOT NULL on either.
		expect(keyRules([], [column('tenant_id', true), column('product_id', false)]).map((rule) => rule.on)).toEqual(['line.tenant_id', 'line.product_id']);
	});

	it('a name with a quote in it stays one name', () => {
		const [, step] = foreignKeySteps([key({ table: `o"dd's` })], [], []).steps;
		expect(step!.ready).toContain(`to_regclass('"o""dd''s"')`);
		expect(step!.run).toContain('ALTER TABLE "o""dd\'s"');
	});
});

describe('keyRules: what rows already there can refuse, asked before a push', () => {
	/** A database that has these tables, each column's type by name. */
	const today = (tables: Record<string, Record<string, string>>): ExistingColumns => ({ has: (table) => table in tables, type: (table, column) => tables[table]?.[column] });
	const NOTES = { id: 'uuid', order_id: 'uuid', tenant_id: 'uuid' };
	const ORDERS = { id: 'uuid', tenant_id: 'uuid' };
	const required = { on: 'note.tenant_id', table: 'notes', column: 'tenant_id', filled: false, holds: true };
	const held = key({ on: 'note.order', columns: ['order_id', 'tenant_id'], targetColumns: ['id', 'tenant_id'] });
	const found = (tables: Record<string, Record<string, string>>, k = held) => keyRules([k], [required]).map((rule) => rule.rows(today(tables)));

	it('an empty tenant, and a reference that names no row with the same tenant', () => {
		expect(keyRules([held], [required]).map((rule) => rule.on)).toEqual(['note.tenant_id', 'note.order']);
		expect(found({ notes: NOTES, orders: ORDERS })).toEqual([
			{ refuses: 'tenant_id is empty', query: 'SELECT c.* FROM "notes" c WHERE c."tenant_id" IS NULL', cure: 'Give those rows one.' },
			{
				refuses: 'order_id names no row of orders with the same tenant_id',
				query:
					'SELECT c.* FROM "notes" c WHERE c."order_id" IS NOT NULL AND c."tenant_id" IS NOT NULL AND NOT EXISTS ' +
					'(SELECT 1 FROM "orders" p WHERE p."id" = c."order_id" AND p."tenant_id" = c."tenant_id")',
				cure: 'Make the row each one names, or give it a value the key accepts.',
			},
		]);
	});

	it('no cure tells anybody to delete a row, whatever is there and whatever is not', () => {
		const loose = key({ ...held, on: 'note.author', needs: [{ check: 'c', reference: 'order_id', column: 'tenant_id' }] });
		const without = (columns: Record<string, string>) => [columns, ...Object.keys(columns).map((gone) => Object.fromEntries(Object.entries(columns).filter(([name]) => name !== gone)))];
		const cures = without(NOTES)
			.flatMap((notes) => [{ notes }, ...without(ORDERS).map((orders) => ({ notes, orders }))])
			.flatMap((tables) => keyRules([held, loose], [required]).map((rule) => rule.rows(today(tables))?.cure))
			.filter((cure) => cure !== undefined);
		// A column that is empty, or isn't there; a target that is, isn't, or lacks a column; a CHECK over either.
		expect(new Set(cures).size).toBeGreaterThanOrEqual(7);
		for (const cure of cures) expect(cure).not.toMatch(/delete/i);
	});

	it('nothing to look for in a table that is not there yet', () => {
		expect(found({})).toEqual([null, null]);
		expect(found({ orders: ORDERS })).toEqual([null, null]);
	});

	it('a tenant that is not there yet, and has no default, refuses every row; the key says nothing twice', () => {
		const { tenant_id: _, ...before } = NOTES;
		const [tenant, reference] = found({ notes: before, orders: ORDERS });
		expect(tenant!.query).toBe('SELECT c.* FROM "notes" c');
		expect(tenant!.refuses).toBe("tenant_id isn't there yet, and every row needs one");
		expect(tenant!.cure).toBe('If a column was renamed to it, rename it yourself: ALTER TABLE "notes" RENAME COLUMN … TO "tenant_id". If it is new, add it without NOT NULL and fill it.');
		expect(reference).toBeNull();
		expect(keyRules([], [{ ...required, filled: true }])[0]!.rows(today({ notes: before }))).toBeNull();
	});

	it('a target that is not there yet, or has no tenant yet, refuses every set reference: it may only be renamed', () => {
		const query = 'SELECT c.* FROM "notes" c WHERE c."order_id" IS NOT NULL AND c."tenant_id" IS NOT NULL';
		const [, table] = found({ notes: NOTES });
		expect(table).toMatchObject({ refuses: 'order_id names no row of orders with the same tenant_id: there is no table orders yet', query });
		expect(table!.cure).toStartWith('If a table was renamed to it, rename it yourself: ALTER TABLE … RENAME TO "orders".');
		const [, column] = found({ notes: NOTES, orders: { id: 'uuid' } });
		expect(column).toMatchObject({ refuses: 'order_id names no row of orders with the same tenant_id: orders has no tenant_id yet', query });
		expect(column!.cure).toStartWith('If a column was renamed to it, rename it yourself: ALTER TABLE "orders" RENAME COLUMN … TO "tenant_id".');
		expect(table!.cure).toEndWith('If it is new, make the table and its rows first.');
	});

	it('a new column with a default is filled, so only the rest of the key can be compared', () => {
		const { tenant_id: _, ...before } = NOTES;
		expect(found({ notes: before, orders: ORDERS }, key({ ...held, filled: ['tenant_id'] }))[1]!.query).toBe(
			'SELECT c.* FROM "notes" c WHERE c."order_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "orders" p WHERE p."id" = c."order_id")',
		);
	});

	it('two types that are about to become one are compared as text, in lower case when one is a uuid', () => {
		const query = (type: string) => found({ notes: { ...NOTES, tenant_id: type }, orders: ORDERS })[1]!.query;
		expect(query('text')).toContain('p."id" = c."order_id" AND lower(p."tenant_id"::text) = lower(c."tenant_id"::text)');
		const numbers = keyRules([held], [])[0]!.rows(today({ notes: { ...NOTES, tenant_id: 'integer' }, orders: { ...ORDERS, tenant_id: 'bigint' } }))!;
		expect(numbers.query).toContain('p."tenant_id"::text = c."tenant_id"::text');
	});

	it('a set reference beside a column that may be empty: where it is, and everywhere while it is not there yet', () => {
		const loose = key({ ...held, needs: [{ check: 'c', reference: 'order_id', column: 'tenant_id' }] });
		const need = (tables: Record<string, Record<string, string>>) => keyRules([loose], []).at(-1)!.rows(today(tables));
		expect(need({ notes: NOTES, orders: ORDERS })).toEqual({
			refuses: 'order_id is set and tenant_id is empty', query: 'SELECT c.* FROM "notes" c WHERE c."order_id" IS NOT NULL AND c."tenant_id" IS NULL',
			cure: 'Fill tenant_id, or empty order_id.',
		});
		const { tenant_id: _, ...before } = NOTES;
		expect(need({ notes: before })!.query).toBe('SELECT c.* FROM "notes" c WHERE c."order_id" IS NOT NULL');
		expect(need({ notes: { id: 'uuid' } })).toBeNull();
	});
});
