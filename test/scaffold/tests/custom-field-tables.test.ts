/**
 * FIELDS-1 — the tables of the typed custom fields, against the database `drizzle-kit push` built from the generated
 * files (test/scaffold/entities/{customer,warehouse,field-definition,field-option}-scaffold.yaml).
 *
 * Postgres itself refuses, not only our code: the first suite writes raw SQL, for two tenants, and reads back each
 * refusal's SQLSTATE and constraint. It imports no generated file, and everything it writes is rolled back.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { resolve } from 'node:path';
import { Global, Module } from '@nestjs/common';
import { Pool, type PoolClient } from 'pg';
import { scaffoldDatabaseUrl, scaffoldEnv } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { accessStep, as, signIn } from './sign-in';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000001';
const USER = '99999999-9999-4999-8999-999999999999';
const CUSTOMER_A = 'c0000000-0000-4000-8000-00000000000a';
const CUSTOMER_B = 'c0000000-0000-4000-8000-00000000000b';
const WAREHOUSE_A = '50000000-0000-4000-8000-00000000000a';
const WAREHOUSE_B = '50000000-0000-4000-8000-00000000000b';
/** A valid guid that names no row. */
const NOBODY = '00000000-0000-4000-8000-0000000000ff';
const field = (n: string) => `f0000000-0000-4000-8000-${n.padStart(12, '0')}`;
const option = (n: string) => `00000000-0000-4000-8000-${n.padStart(12, '0')}`;

/** The two tenants' rows every case starts from. Tenant B's field ids start with `b`. */
const SEED = `
insert into customers (id, tenant_id, name, status) values ('${CUSTOMER_A}', '${A}', 'Apollo', 'open'), ('${CUSTOMER_B}', '${B}', 'Borealis', 'open');
insert into warehouses (id, tenant_id, name) values ('${WAREHOUSE_A}', '${A}', 'SA'), ('${WAREHOUSE_B}', '${B}', 'SB');
insert into field_definitions (id, tenant_id, label, entity_type, key, type) values
 ${(
		[
			['1', A, 'customer', 'budget', 'number'],
			['2', A, 'customer', 'stage', 'option'],
			['3', A, 'customer', 'region', 'option'],
			['4', A, 'customer', 'colours', 'options'],
			['5', A, 'customer', 'main_warehouse', 'warehouse'],
			['6', A, 'customer', 'note', 'text'],
			['7', A, 'warehouse', 'rating', 'number'],
			['8', A, 'customer', 'start', 'date'],
			['9', A, 'customer', 'call', 'moment'],
			['a', A, 'customer', 'vip', 'boolean'],
			['b1', B, 'customer', 'budget', 'number'],
			['b2', B, 'customer', 'stage', 'option'],
			['b4', B, 'customer', 'colours', 'options'],
		] as const
 )
		.map(([id, tenant, entity, key, type]) => `('${field(id)}', '${tenant}', '${key}', '${entity}', '${key}', '${type}')`)
		.join(', ')};
insert into field_options (id, tenant_id, field_id, type, key, label, position) values
 ${(
		[
			['21', A, '2', 'option', 'won', 1],
			['22', A, '2', 'option', 'lost', 2],
			['31', A, '3', 'option', 'north', 1],
			['41', A, '4', 'options', 'red', 1],
			['42', A, '4', 'options', 'blue', 2],
			['b2', B, 'b2', 'option', 'won', 1],
			['b4', B, 'b4', 'options', 'red', 1],
		] as const
 )
		.map(([id, tenant, of, type, key, position]) => `('${option(id)}', '${tenant}', '${field(of)}', '${type}', '${key}', '${key}', ${position})`)
		.join(', ')};
`;

/** One row of `customer_field_values`: whose, of which field, saying which type, holding which columns (SQL text). */
function value(
	of: string,
	type: string,
	columns: Record<string, string>,
	{ tenant = A, customer = CUSTOMER_A, entity = 'customer' }: { tenant?: string; customer?: string; entity?: string } = {},
): string {
	const names = ['customer_id', 'field_id', 'tenant_id', 'entity_type', 'type', ...Object.keys(columns)];
	const values = [`'${customer}'`, `'${field(of)}'`, `'${tenant}'`, `'${entity}'`, `'${type}'`, ...Object.values(columns)];
	return `insert into customer_field_values (${names.join(', ')}) values (${values.join(', ')})`;
}
const choice = (of: string, chosen: string, customer = CUSTOMER_A, tenant = A) =>
	`insert into customer_field_choices (customer_id, field_id, option_id, tenant_id) values ('${customer}', '${field(of)}', '${option(chosen)}', '${tenant}')`;
const anOption = (of: string, type: string, key: string) =>
	`insert into field_options (tenant_id, field_id, type, key, label, position) values ('${A}', '${field(of)}', '${type}', '${key}', 'x', 9)`;
const aDefinition = (entity: string, key: string, type: string) =>
	`insert into field_definitions (tenant_id, label, entity_type, key, type) values ('${A}', 'x', '${entity}', '${key}', '${type}')`;

const OK = 'accepted';
const V = 'customer_field_values';
const C = 'customer_field_choices';
const valueCheck = (column: string) => `23514 ${V}_${column}_check`;
const key = (table: string, column: string) => `23503 ${table}_${column}_tenant_fk`;

/** A field with values, an option in use: what the cases about changing and deleting need in place. */
const IN_USE = [
	value('1', 'number', { number_value: '5' }),
	value('2', 'option', { option_value: `'${option('21')}'` }),
];

type Case = readonly [what: string, want: string, statement: string];

const RIGHT: readonly Case[] = [
	['a number', OK, value('1', 'number', { number_value: '1200.50' })],
	['an option', OK, value('2', 'option', { option_value: `'${option('21')}'` })],
	['a reference', OK, value('5', 'warehouse', { warehouse_value: `'${WAREHOUSE_A}'` })],
	['a text', OK, value('6', 'text', { text_value: "'hi'" })],
	['a long text', OK, value('6', 'text', { text_value: 'repeat(md5(random()::text), 160)' })],
	['a date', OK, value('8', 'date', { date_value: "'2027-03-12'" })],
	['a moment', OK, value('9', 'moment', { moment_value: 'now()' })],
	['a false boolean', OK, value('a', 'boolean', { boolean_value: 'false' })],
	["tenant B's own", OK, value('b1', 'number', { number_value: '3' }, { tenant: B, customer: CUSTOMER_B })],
	['a choice', OK, choice('4', '41')],
];

const WRONG: readonly Case[] = [
	['text in a number field', valueCheck('number_value'), value('1', 'number', { text_value: "'12'" })],
	['a number in a text field', valueCheck('number_value'), value('6', 'text', { number_value: '12' })],
	['a value saying text for a number field', key(V, 'field_id'), value('1', 'text', { text_value: "'12'" })],
	['two values', valueCheck('text_value'), value('1', 'number', { number_value: '12', text_value: "'12'" })],
	['no value', valueCheck('number_value'), value('1', 'number', {})],
	['NaN', valueCheck('number_value'), value('1', 'number', { number_value: "'NaN'" })],
	['an infinite number', valueCheck('number_value'), value('1', 'number', { number_value: "'Infinity'" })],
	['an infinite date', valueCheck('date_value'), value('8', 'date', { date_value: "'infinity'" })],
	['an infinite moment', valueCheck('moment_value'), value('9', 'moment', { moment_value: "'-infinity'" })],
	['an empty text', valueCheck('text_value'), value('6', 'text', { text_value: "''" })],
	['an unknown type', valueCheck('text_value'), value('1', 'json', { text_value: "'x'" })],
	['type options among the values', valueCheck('option_value'), value('4', 'options', { option_value: `'${option('41')}'` })],
	['an option of another field', key(V, 'option_value'), value('2', 'option', { option_value: `'${option('31')}'` })],
	['an option nobody defined', key(V, 'option_value'), value('2', 'option', { option_value: `'${NOBODY}'` })],
	['an option of another tenant', key(V, 'option_value'), value('2', 'option', { option_value: `'${option('b2')}'` })],
	['a field of another tenant', key(V, 'field_id'), value('b1', 'number', { number_value: '1' })],
	['a field nobody defined', key(V, 'field_id'), value('ff', 'number', { number_value: '1' })],
	['a field of another entity', key(V, 'field_id'), value('7', 'number', { number_value: '1' })],
	['a value saying another entity', `23514 ${V}_entity_type_check`, value('7', 'number', { number_value: '1' }, { entity: 'warehouse' })],
	['a record of another tenant', key(V, 'customer_id'), value('1', 'number', { number_value: '1' }, { customer: CUSTOMER_B })],
	['a record that is not there', key(V, 'customer_id'), value('1', 'number', { number_value: '1' }, { customer: NOBODY })],
	["all of B's under tenant A", key(V, 'customer_id'), value('b1', 'number', { number_value: '1' }, { customer: CUSTOMER_B })],
	['a reference to another tenant', key(V, 'warehouse_value'), value('5', 'warehouse', { warehouse_value: `'${WAREHOUSE_B}'` })],
	['a reference to nothing', key(V, 'warehouse_value'), value('5', 'warehouse', { warehouse_value: `'${NOBODY}'` })],
	['a choice on a one-option field', key(C, 'field_id'), choice('2', '21')],
	['a choice of another field', key(C, 'option_id'), choice('4', '21')],
	['a choice of another tenant', key(C, 'option_id'), choice('4', 'b4')],
	['a choice for a record of another tenant', key(C, 'customer_id'), choice('4', '41', CUSTOMER_B)],
	['an option under a number field', '23514 field_options_type_check', anOption('1', 'number', 'x')],
	['an option under a number field, lying', '23503 field_options_field_type_tenant_id_fk', anOption('1', 'option', 'x')],
	["an option under another tenant's field", '23503 field_options_field_type_tenant_id_fk', anOption('b2', 'option', 'x')],
	['an option key twice', '23505 field_options_key_uniq', anOption('2', 'option', 'won')],
	['a definition key with a dot', '23514 field_definitions_key_check', aDefinition('customer', 'a.b', 'text')],
	['a definition key __proto__', '23514 field_definitions_key_check', aDefinition('customer', '__proto__', 'text')],
	['a definition of type json', '23514 field_definitions_type_check', aDefinition('customer', 'j', 'json')],
	['a definition for an entity without custom fields', '23514 field_definitions_entity_type_check', aDefinition('invoice', 'j', 'text')],
	['a definition of a type its entity cannot hold', '23514 field_definitions_type_check', aDefinition('warehouse', 'w', 'warehouse')],
	['a definition key over 63', '22001 ', aDefinition('customer', 'a'.repeat(64), 'text')],
	['a definition key twice', '23505 field_definitions_key_uniq', aDefinition('customer', 'budget', 'text')],
];

/** After `IN_USE`. */
const CHANGES: readonly Case[] = [
	['a second value of one field', `23505 ${V}_pkey`, value('1', 'number', { number_value: '6' })],
	['a field changes type with values', key(V, 'field_id'), `update field_definitions set type = 'text' where id = '${field('1')}'`],
	['a field changes type with options', '23503 field_options_field_type_tenant_id_fk', `update field_definitions set type = 'text' where id = '${field('3')}'`],
	['a field moves to another entity', key(V, 'field_id'), `update field_definitions set entity_type = 'warehouse' where id = '${field('1')}'`],
	['a field deleted with values', key(V, 'field_id'), `delete from field_definitions where id = '${field('1')}'`],
	['an option deleted in use', key(V, 'option_value'), `delete from field_options where id = '${option('21')}'`],
	['an option moves to another field', key(V, 'option_value'), `update field_options set field_id = '${field('3')}' where id = '${option('21')}'`],
	['a record changes tenant with values', key(V, 'customer_id'), `update customers set tenant_id = '${B}' where id = '${CUSTOMER_A}'`],
	['the same key on another entity', OK, aDefinition('warehouse', 'budget', 'text')],
	['a field without values is deleted, its options with it', OK, `delete from field_definitions where id = '${field('3')}'`],
	['a record is deleted, its values with it', OK, `delete from customers where id = '${CUSTOMER_A}'`],
];

/** Tenant A's value and choice, for tenant B to write over by upsert. */
const HELD = [value('6', 'text', { text_value: "'mine'" }), choice('4', '41')];
const theirText = value('6', 'text', { text_value: "'written by the other'" }, { tenant: B });
const over = 'do update set text_value = excluded.text_value';

const UPSERTS: readonly Case[] = [
	["another tenant's upsert of a value", key(V, 'customer_id'), `${theirText} on conflict (customer_id, field_id, tenant_id) ${over}`],
	["another tenant's upsert of a choice", key(C, 'customer_id'), `${choice('4', '41', CUSTOMER_A, B)} on conflict (customer_id, field_id, option_id, tenant_id) do update set type = excluded.type`],
	['an upsert that leaves the tenant out', '42P10 ', `${theirText} on conflict (customer_id, field_id) ${over}`],
];

let pool: Pool;

/** What Postgres answers to `statement`, leaving no trace of it. */
async function answer(client: PoolClient, statement: string): Promise<string> {
	await client.query('savepoint one');
	try {
		await client.query(statement);
		return OK;
	} catch (err: any) {
		return `${err.code} ${err.constraint ?? ''}`;
	} finally {
		await client.query('rollback to savepoint one');
	}
}

/** As `answer`, but a statement that is taken stays. */
async function attempt(client: PoolClient, statement: string): Promise<string> {
	await client.query('savepoint two');
	try {
		await client.query(statement);
		return OK;
	} catch (err: any) {
		await client.query('rollback to savepoint two');
		return `${err.code} ${err.constraint ?? ''}`;
	}
}

/** `run` in a transaction over the two tenants' rows, rolled back. */
async function seeded(run: (client: PoolClient) => Promise<void>): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query('begin');
		await client.query(SEED);
		await run(client);
	} finally {
		await client.query('rollback');
		client.release();
	}
}

async function answers(client: PoolClient, cases: readonly Case[]): Promise<string[]> {
	const got: string[] = [];
	for (const [what, , statement] of cases) got.push(`${what}: ${await answer(client, statement)}`);
	return got;
}
const wanted = (cases: readonly Case[]) => cases.map(([what, want]) => `${what}: ${want}`);

beforeAll(() => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
});
afterAll(async () => {
	await pool?.end();
});

d('custom field values, as Postgres takes them', () => {
	test('a value or a choice of its own field, type and tenant is taken', () =>
		seeded(async (client) => expect(await answers(client, RIGHT)).toEqual(wanted(RIGHT))));

	test('every other row is refused, by the constraint that holds its rule', () =>
		seeded(async (client) => expect(await answers(client, WRONG)).toEqual(wanted(WRONG))));

	test("another tenant's upsert does not write over a value or a choice", () =>
		seeded(async (client) => {
			for (const statement of HELD) await client.query(statement);
			const got: string[] = [];
			for (const [what, , statement] of UPSERTS) got.push(`${what}: ${await attempt(client, statement)}`);
			expect(got).toEqual(wanted(UPSERTS));
			const kept = await client.query(`select tenant_id, text_value from ${V} where customer_id = '${CUSTOMER_A}' and field_id = '${field('6')}'`);
			expect(kept.rows).toEqual([{ tenant_id: A, text_value: 'mine' }]);
			const chosen = await client.query(`select tenant_id from ${C} where customer_id = '${CUSTOMER_A}'`);
			expect(chosen.rows).toEqual([{ tenant_id: A }]);
		}));

	test('what a value leans on cannot change under it', () =>
		seeded(async (client) => {
			for (const statement of IN_USE) await client.query(statement);
			expect(await answers(client, CHANGES)).toEqual(wanted(CHANGES));
		}));
});

const rows = async (text: string) => (await pool.query(text)).rows as Array<Record<string, string>>;
const definitions = async (table: string) => ({
	constraints: Object.fromEntries(
		(await rows(`select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = '${table}'::regclass and contype <> 'n'`)).map((r) => [r.conname, r.def!.replace(/\s+/g, ' ')]),
	),
	indexes: Object.fromEntries(
		(await rows(`select indexname, indexdef from pg_indexes where tablename = '${table}' and indexname <> '${table}_pkey'`)).map((r) => [
			r.indexname,
			r.indexdef!.replace(/^CREATE INDEX \S+ ON public\.\S+ USING /, ''),
		]),
	),
});

const DEFINITIONS: Record<string, Awaited<ReturnType<typeof definitions>>> = {
	customer_field_values: {
		constraints: {
			customer_field_values_boolean_value_check: "CHECK ( CASE WHEN (type = 'boolean'::text) THEN (boolean_value IS NOT NULL) ELSE (boolean_value IS NULL) END)",
			customer_field_values_catalog_entry_value_check: "CHECK ( CASE WHEN (type = 'catalog_entry'::text) THEN (catalog_entry_value IS NOT NULL) ELSE (catalog_entry_value IS NULL) END)",
			customer_field_values_catalog_entry_value_tenant_fk: 'FOREIGN KEY (catalog_entry_value, tenant_id) REFERENCES catalog_entries(id, tenant_id) ON DELETE CASCADE',
			customer_field_values_customer_id_tenant_fk: 'FOREIGN KEY (customer_id, tenant_id) REFERENCES customers(id, tenant_id) ON DELETE CASCADE',
			customer_field_values_date_value_check: "CHECK ( CASE WHEN (type = 'date'::text) THEN ((date_value IS NOT NULL) AND isfinite(date_value)) ELSE (date_value IS NULL) END)",
			customer_field_values_entity_type_check: "CHECK ((entity_type = 'customer'::text))",
			customer_field_values_field_id_tenant_fk: 'FOREIGN KEY (field_id, entity_type, type, tenant_id) REFERENCES field_definitions(id, entity_type, type, tenant_id)',
			customer_field_values_moment_value_check: "CHECK ( CASE WHEN (type = 'moment'::text) THEN ((moment_value IS NOT NULL) AND isfinite(moment_value)) ELSE (moment_value IS NULL) END)",
			customer_field_values_number_value_check: "CHECK ( CASE WHEN (type = 'number'::text) THEN ((number_value IS NOT NULL) AND (number_value <> ALL (ARRAY['NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric]))) ELSE (number_value IS NULL) END)",
			customer_field_values_option_value_check: "CHECK ( CASE WHEN (type = 'option'::text) THEN (option_value IS NOT NULL) ELSE (option_value IS NULL) END)",
			customer_field_values_option_value_tenant_fk: 'FOREIGN KEY (option_value, field_id, tenant_id) REFERENCES field_options(id, field_id, tenant_id)',
			customer_field_values_pkey: 'PRIMARY KEY (customer_id, field_id, tenant_id)',
			customer_field_values_text_value_check: "CHECK ( CASE WHEN (type = 'text'::text) THEN ((text_value IS NOT NULL) AND (text_value <> ''::text)) ELSE (text_value IS NULL) END)",
			customer_field_values_type_check: "CHECK ((type <> 'options'::text))",
			customer_field_values_warehouse_value_check: "CHECK ( CASE WHEN (type = 'warehouse'::text) THEN (warehouse_value IS NOT NULL) ELSE (warehouse_value IS NULL) END)",
			customer_field_values_warehouse_value_tenant_fk: 'FOREIGN KEY (warehouse_value, tenant_id) REFERENCES warehouses(id, tenant_id) ON DELETE CASCADE',
		},
		indexes: {
			customer_field_values_boolean_value_idx: 'btree (field_id, boolean_value, customer_id) WHERE (boolean_value IS NOT NULL)',
			customer_field_values_catalog_entry_value_idx: 'btree (catalog_entry_value, field_id, customer_id) WHERE (catalog_entry_value IS NOT NULL)',
			customer_field_values_date_value_idx: 'btree (field_id, date_value, customer_id) WHERE (date_value IS NOT NULL)',
			customer_field_values_moment_value_idx: 'btree (field_id, moment_value, customer_id) WHERE (moment_value IS NOT NULL)',
			customer_field_values_number_value_idx: 'btree (field_id, number_value, customer_id) WHERE (number_value IS NOT NULL)',
			customer_field_values_option_value_idx: 'btree (option_value, customer_id) WHERE (option_value IS NOT NULL)',
			customer_field_values_text_value_idx: 'btree (field_id, "left"(text_value, 100), customer_id) WHERE (text_value IS NOT NULL)',
			customer_field_values_warehouse_value_idx: 'btree (warehouse_value, field_id, customer_id) WHERE (warehouse_value IS NOT NULL)',
		},
	},
	customer_field_choices: {
		constraints: {
			customer_field_choices_customer_id_tenant_fk: 'FOREIGN KEY (customer_id, tenant_id) REFERENCES customers(id, tenant_id) ON DELETE CASCADE',
			customer_field_choices_entity_type_check: "CHECK ((entity_type = 'customer'::text))",
			customer_field_choices_field_id_tenant_fk: 'FOREIGN KEY (field_id, entity_type, type, tenant_id) REFERENCES field_definitions(id, entity_type, type, tenant_id)',
			customer_field_choices_option_id_tenant_fk: 'FOREIGN KEY (option_id, field_id, tenant_id) REFERENCES field_options(id, field_id, tenant_id)',
			customer_field_choices_pkey: 'PRIMARY KEY (customer_id, field_id, option_id, tenant_id)',
			customer_field_choices_type_check: "CHECK ((type = 'options'::text))",
		},
		indexes: {
			customer_field_choices_option_id_idx: 'btree (option_id, customer_id)',
		},
	},
};

d('the two tables in the database', () => {
	test('are the ones the YAML asks for, and a second push leaves them alone', async () => {
		for (const [table, expected] of Object.entries(DEFINITIONS)) expect(await definitions(table)).toEqual(expected);
		const push = Bun.spawnSync(['bun', 'run', 'drizzle-kit', 'push', '--config', 'drizzle.config.ts'], {
			cwd: resolve(import.meta.dirname, '..'),
			env: { ...process.env, ...scaffoldEnv() },
		});
		expect(push.stdout.toString() + push.stderr.toString()).toContain('No changes detected');
		for (const [table, expected] of Object.entries(DEFINITIONS)) expect(await definitions(table)).toEqual(expected);
	}, 60_000);
});

let app: any;
let request: any;

d("an option under another tenant's definition", () => {
	beforeAll(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		const { Test } = await import('@nestjs/testing');
		const supertest = (await import('supertest')).default;
		const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
		const { DatabaseModule } = await import('../shared/database/database.module');
		const { FieldOptionsModule } = await import('@gen/modules/field-options/field-options.module');

		@Global()
		@Module({
			providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
			exports: [OPENAPI_REGISTRY],
		})
		class OpenApiModule {}

		const moduleRef = await Test.createTestingModule({ imports: [...(await accessStep()), await signIn(), DatabaseModule, OpenApiModule, FieldOptionsModule] }).compile();
		app = moduleRef.createNestApplication();
		await app.init();
		request = as(supertest, app, { userId: USER, tenantId: A });
		await pool.query(SEED);
	});

	afterAll(async () => {
		await app?.close();
		if (SHOULD_RUN_SCAFFOLD) await pool.query('truncate customers, warehouses, field_definitions, field_options cascade');
	});

	test.each([
		['a number field', 'b1'],
		['an option field', 'b2'],
	])('%s: answers as an id that names nothing does', async (_what, id) => {
		const post = async (fieldId: string) => {
			const res = await request.post('/field_options').send({ fieldId, key: 'x', label: 'x', position: 9 });
			return { status: res.status, body: JSON.stringify(res.body).replaceAll(fieldId, '<id>') };
		};
		const theirs = await post(field(id));
		expect(theirs).toEqual(await post(NOBODY));
		expect(theirs.status).toBe(422);
		expect((await rows(`select id from field_options where field_id = '${field(id)}' and key = 'x'`)).length).toBe(0);
	});
});
