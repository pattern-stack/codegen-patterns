/**
 * An upsert of a row whose columns are derived from a parent (`match:`, KEY-1 and UPSERT-1), against real Postgres.
 *
 * The update half names the parent as `excluded.parent_id`, so only the database knows whether there is one. A parent that
 * isn't there gets a stand-in value, so that the key refuses the row and names the reference. Beside an EMPTY reference no key
 * is checked, and the stand-in would be stored. What holds it back is a CASE, whose type Postgres takes from the lookup in its
 * ELSE: of literals alone it is a text, which no COALESCE takes beside an enum or a number.
 *
 * Two derived columns: an enum declared outside `public`, and a numeric. The tables are this file's own, through
 * `BaseRepository.upsertRows`, the statement every generated upsert is.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { numeric, pgSchema, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

import { scaffoldDatabaseUrl } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const NOWHERE = '00000000-0000-4000-8000-000000000001';

const grade = pgSchema('derived_upsert').enum('grade', ['gold', 'silver']);
const suppliers = pgTable('derived_upsert_suppliers', {
	id: uuid('id').primaryKey().defaultRandom(),
	tenantId: uuid('tenant_id').notNull(),
	grade: grade('grade').notNull(),
	rate: numeric('rate', { precision: 6, scale: 2 }).notNull(),
});
const parcels = pgTable('derived_upsert_parcels', {
	id: uuid('id').primaryKey().defaultRandom(),
	tenantId: uuid('tenant_id').notNull(),
	code: text('code').notNull(),
	note: text('note'),
	supplierId: uuid('supplier_id'),
	supplierGrade: grade('supplier_grade'),
	supplierRate: numeric('supplier_rate', { precision: 6, scale: 2 }),
});

const DROP = 'DROP TABLE IF EXISTS derived_upsert_parcels, derived_upsert_suppliers; DROP SCHEMA IF EXISTS derived_upsert CASCADE';

let pool: Pool;
let db: any;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
let constraintViolationOf: typeof import('@shared/db-constraint-errors').constraintViolationOf;
let repo: any;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	const { BaseRepository } = await import('@shared/base-classes/base-repository');
	const { fillDerivedColumns } = await import('@shared/base-classes/inheritance');
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
	({ constraintViolationOf } = await import('@shared/db-constraint-errors'));
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	db = drizzle({ client: pool });
	// What a run that died half way left.
	await pool.query(DROP);
	await pool.query(`
		CREATE SCHEMA derived_upsert;
		CREATE TYPE derived_upsert.grade AS ENUM ('gold', 'silver');
		CREATE TABLE derived_upsert_suppliers (
			id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, grade derived_upsert.grade NOT NULL, rate numeric(6, 2) NOT NULL,
			UNIQUE (id, grade, rate, tenant_id)
		);
		CREATE TABLE derived_upsert_parcels (
			id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, code text NOT NULL, note text,
			supplier_id uuid, supplier_grade derived_upsert.grade, supplier_rate numeric(6, 2),
			UNIQUE (tenant_id, code),
			CONSTRAINT derived_upsert_parcels_supplier_fk FOREIGN KEY (supplier_id, supplier_grade, supplier_rate, tenant_id)
				REFERENCES derived_upsert_suppliers (id, grade, rate, tenant_id),
			CHECK (supplier_id IS NULL OR (supplier_grade IS NOT NULL AND supplier_rate IS NOT NULL))
		)`);

	// What the generator prints for these two `match:` columns (`repository.ejs.t`).
	const from = (parentValue: (typeof suppliers)['grade'] | (typeof suppliers)['rate']) => ({
		fkKey: 'supplierId',
		fkColumn: parcels.supplierId,
		parentTable: suppliers,
		parentId: suppliers.id,
		parentValue,
		tenant: { key: 'tenantId', column: parcels.tenantId, parentColumn: suppliers.tenantId },
	});
	const derived = [
		{ key: 'supplierGrade', sources: [from(suppliers.grade)] },
		{ key: 'supplierRate', sources: [from(suppliers.rate)] },
	];
	class ParcelRepository extends (BaseRepository as any) {
		readonly table = parcels;
		protected readonly behaviors = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: true, tenantColumn: 'tenantId' };
		protected deriveColumns(data: Record<string, unknown>, mode: 'create' | 'update') {
			return fillDerivedColumns('parcel', data, mode, derived);
		}
	}
	repo = new (ParcelRepository as any)(db);
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await db.execute(sql`TRUNCATE derived_upsert_suppliers CASCADE`);
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await pool.query(DROP);
	await pool.end();
});

const supplier = async (of: { grade: 'gold' | 'silver'; rate: string; tenantId?: string }): Promise<string> =>
	(await db.insert(suppliers).values({ tenantId: TENANT_A, ...of }).returning())[0].id;
const upsert = (...rows: Array<{ code: string; note?: string; supplierId?: string | null }>): Promise<unknown> =>
	withRequester({ userId: null, organizationId: null, tenantId: TENANT_A }, () => repo.upsertRows(rows, { conflictTarget: ['code'] }));
const stored = async () => (await db.execute(sql`SELECT code, supplier_grade AS grade, supplier_rate AS rate FROM derived_upsert_parcels ORDER BY code`)).rows;

d('derived columns in an upsert', () => {
	test('are copied from the parent the row names, on the insert and on the update', async () => {
		await upsert({ code: 'a', supplierId: await supplier({ grade: 'silver', rate: '1.25' }) });
		expect(await stored()).toEqual([{ code: 'a', grade: 'silver', rate: '1.25' }]);
		await upsert({ code: 'a', supplierId: await supplier({ grade: 'gold', rate: '9.50' }) });
		expect(await stored()).toEqual([{ code: 'a', grade: 'gold', rate: '9.50' }]);
	});

	test('are empty again beside a reference an upsert empties, and no stand-in is stored: alone, and beside a row that names one', async () => {
		const silver = await supplier({ grade: 'silver', rate: '1.25' });
		await upsert({ code: 'a', supplierId: silver }, { code: 'b' });
		await upsert({ code: 'a', supplierId: null });
		expect(await stored()).toEqual([{ code: 'a', grade: null, rate: null }, { code: 'b', grade: null, rate: null }]);
		// One statement: both rows name the column, one with a value.
		await upsert({ code: 'a', supplierId: silver }, { code: 'b', supplierId: null });
		await upsert({ code: 'a', supplierId: null }, { code: 'b', supplierId: silver });
		expect(await stored()).toEqual([{ code: 'a', grade: null, rate: null }, { code: 'b', grade: 'silver', rate: '1.25' }]);
	});

	test('stay as they are when the row doesn`t name the reference', async () => {
		await upsert({ code: 'a', supplierId: await supplier({ grade: 'silver', rate: '1.25' }) });
		await upsert({ code: 'a', note: 'fragile' });
		expect(await stored()).toEqual([{ code: 'a', grade: 'silver', rate: '1.25' }]);
	});

	test('a parent that isn`t there, or is another tenant`s, is refused by the key, on the row that is there too', async () => {
		await upsert({ code: 'a', supplierId: await supplier({ grade: 'silver', rate: '1.25' }) });
		const theirs = await supplier({ grade: 'gold', rate: '9.50', tenantId: TENANT_B });
		for (const code of ['a', 'new']) {
			for (const supplierId of [NOWHERE, theirs]) {
				const error = await upsert({ code, supplierId }).then(() => null, (e: unknown) => e);
				expect(constraintViolationOf(error)).toMatchObject({
					code: 'foreign_key_violation',
					fields: ['supplierId'],
					constraint: 'derived_upsert_parcels_supplier_fk',
				});
			}
		}
		expect(await stored()).toEqual([{ code: 'a', grade: 'silver', rate: '1.25' }]);
	});
});
