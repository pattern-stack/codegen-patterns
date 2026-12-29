/**
 * FIELDS-2 — custom field values over the generated Nest routes, on real Postgres: two tenants with a signed-in caller,
 * and roles that hold only what the record asks for (test/scaffold/entities/{customer,warehouse,catalog-entry,
 * field-definition,field-option}-scaffold.yaml).
 *
 * The store is held by test/integration/custom-field-store.integration.test.ts. Here: what reaches it over HTTP from
 * another tenant's caller, and who may do what; and a search by range (RANGE-1), of a column and of a custom field.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Global, Module } from '@nestjs/common';
import { Pool } from 'pg';
import { scaffoldDatabaseUrl } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const A = 'aaaaaaaa-0000-4000-8000-000000000002';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const USER = '99999999-9999-4999-8999-999999999999';
/** Somebody else of the same tenant. */
const COLLEAGUE = '99999999-9999-4999-8999-99999999999a';
/** A valid guid that names no row. */
const NOBODY = '00000000-0000-4000-8000-0000000000ff';

/** What each role holds. `member` is the harness's own, which holds everything. */
const ROLES: Record<string, readonly string[]> = {
	records: ['customer.read', 'customer.create', 'customer.update'],
	writes: ['customer.create', 'customer.update'],
	reads: ['customer.read'],
	warehouses: ['warehouse.read', 'warehouse.create', 'warehouse.update'],
};

let app: any;
let pool: Pool;
let supertest: any;

/** The routes, as somebody of `tenant` with `role`; with no role named, a member. */
function as(tenant: string, role?: string, user = USER) {
	const headers = { 'x-user': user, 'x-tenant-id': tenant, ...(role === undefined ? {} : { 'x-role': role }) };
	const server = () => supertest(app.getHttpServer());
	return {
		get: (path: string) => server().get(path).set(headers),
		post: (path: string, body: object) => server().post(path).set(headers).send(body),
		patch: (path: string, body: object) => server().patch(path).set(headers).send(body),
		delete: (path: string) => server().delete(path).set(headers),
	};
}

const made = async (tenant: string, path: string, body: object): Promise<string> => (await as(tenant).post(path, body).expect(201)).body.id;

/** A tenant's fields, a warehouse and a record, all made through the routes. */
async function seed(tenant: string, option: string) {
	const field = async (key: string, type: string) => made(tenant, '/field_definitions', { entityType: 'customer', key, type, label: key });
	const stage = await field('stage', 'option');
	const tags = await field('tags', 'options');
	await field('main_warehouse', 'warehouse');
	await field('note', 'text');
	await made(tenant, '/field_options', { fieldId: stage, key: option, position: 1, label: option });
	await made(tenant, '/field_options', { fieldId: tags, key: option, position: 1, label: option });
	const warehouse = await made(tenant, '/warehouses', { name: `of ${option}` });
	const fields = { stage: option, tags: [option], main_warehouse: warehouse, note: `note of ${option}` };
	const record = await made(tenant, '/customers', { name: `record of ${option}`, status: 'open', fields });
	return { stage, tags, warehouse, record, fields };
}

let a: Awaited<ReturnType<typeof seed>>;
let b: Awaited<ReturnType<typeof seed>>;

/** Every row of a tenant's records and their values, as the database has them. */
async function rowsOf(tenant: string): Promise<unknown[]> {
	const rows: unknown[] = [];
	for (const table of ['customers', 'customer_field_values', 'customer_field_choices', 'field_definitions', 'field_options', 'warehouses']) {
		const found = await pool.query(`select to_jsonb(t)::text as row from ${table} t where tenant_id = $1 order by 1`, [tenant]);
		rows.push(table, ...found.rows.map((r) => r.row));
	}
	return rows;
}

const TABLES = 'customers, warehouses, catalog_entries, field_definitions, field_options';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	const { Test } = await import('@nestjs/testing');
	supertest = (await import('supertest')).default;
	const { AccessModule } = await import('@shared/nest-access.module');
	const { AUTH_USER_CONTEXT } = await import('@shared/constants/tokens');
	const { KnownErrorsModule } = await import('@shared/nest-error-filter');
	const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
	const { DEFAULT_ROLE, ROLE_GRANTS } = await import('@gen/generated/permissions');
	const { DatabaseModule } = await import('../shared/database/database.module');
	const { CustomersModule } = await import('@gen/modules/customers/customers.module');
	const { WarehousesModule } = await import('@gen/modules/warehouses/warehouses.module');
	const { CatalogEntriesModule } = await import('@gen/modules/catalog-entries/catalog-entries.module');
	const { FieldDefinitionsModule } = await import('@gen/modules/field-definitions/field-definitions.module');
	const { FieldOptionsModule } = await import('@gen/modules/field-options/field-options.module');

	@Global()
	@Module({
		providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
		exports: [OPENAPI_REGISTRY],
	})
	class OpenApiModule {}

	type Asked = { headers: Record<string, string | undefined> };
	@Module({
		providers: [
			{
				provide: AUTH_USER_CONTEXT,
				useValue: {
					getCurrentUserId: async (req: Asked) => req.headers['x-user'] ?? '',
					resolveRequester: async (req: Asked) => ({
						userId: req.headers['x-user'],
						organizationId: null,
						tenantId: req.headers['x-tenant-id'],
						...(req.headers['x-role'] === undefined ? {} : { roles: [req.headers['x-role']] }),
					}),
				},
			},
		],
	})
	class SignInModule {}

	const narrow = Object.fromEntries(Object.entries(ROLES).map(([role, held]) => [role, Object.fromEntries(held.map((permission) => [permission, ['tenant']]))]));
	const moduleRef = await Test.createTestingModule({
		imports: [
			KnownErrorsModule,
			AccessModule.forRoot({ source: 'config', grants: { ...ROLE_GRANTS, ...narrow } as never, defaultRole: DEFAULT_ROLE, tenants: true, routed: ['probe'] }),
			DatabaseModule,
			OpenApiModule,
			SignInModule,
			CustomersModule,
			WarehousesModule,
			CatalogEntriesModule,
			FieldDefinitionsModule,
			FieldOptionsModule,
		],
	}).compile();
	app = moduleRef.createNestApplication();
	await app.init();
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	await pool.query(`truncate ${TABLES} cascade`);
	a = await seed(A, 'ours');
	b = await seed(B, 'theirs');
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await pool?.query(`truncate ${TABLES} cascade`);
	await pool?.end();
	await app?.close();
});

/** A status and a body, with what was asked for taken out of it, so two answers can be held to each other. */
const answered = (res: { status: number; body: unknown }, ...asked: string[]) => ({
	status: res.status,
	body: asked.reduce((text, one) => text.replaceAll(one, '<asked>'), JSON.stringify(res.body)),
});

d('custom fields, another tenant asking', () => {
	test('each tenant reads its own values under the same keys', async () => {
		for (const [tenant, mine] of [
			[A, () => a],
			[B, () => b],
		] as const) {
			expect((await as(tenant).get(`/customers/${mine().record}`).expect(200)).body.fields).toEqual(mine().fields);
			const list = (await as(tenant).get('/customers').expect(200)).body.items;
			expect(list.map((row: any) => [row.id, row.fields])).toEqual([[mine().record, mine().fields]]);
		}
	});

	test("the other's record is a record that is not there, by id, in the list and to a write", async () => {
		const before = await rowsOf(A);
		for (const [verb, send] of [
			['GET', (id: string) => as(B).get(`/customers/${id}`)],
			['PATCH', (id: string) => as(B).patch(`/customers/${id}`, { fields: { note: 'written over' } })],
			['PATCH clearing', (id: string) => as(B).patch(`/customers/${id}`, { fields: { note: null, tags: [] } })],
		] as const) {
			const theirs = answered(await send(a.record), a.record);
			expect([verb, theirs]).toEqual([verb, answered(await send(NOBODY), NOBODY)]);
			expect([verb, theirs.status]).toEqual([verb, 404]);
		}
		expect((await as(B).get('/customers').expect(200)).body.items.map((row: any) => row.id)).toEqual([b.record]);
		expect(await rowsOf(A)).toEqual(before);
	});

	/** The same request with a thing of A's in it and with a thing nobody has, over a create and over an update of B's own. */
	const likeOneThatIsNotThere = async (fields: (value: string) => Record<string, unknown>, theirs: () => string, nobodys: string, at: string) => {
		const [before, mine] = [await rowsOf(A), await rowsOf(B)];
		for (const send of [
			(value: string) => as(B).post('/customers', { name: 'x', status: 'open', fields: fields(value) }),
			(value: string) => as(B).patch(`/customers/${b.record}`, { name: 'changed', fields: fields(value) }),
		]) {
			const got = answered(await send(theirs()), theirs());
			expect(got).toEqual(answered(await send(nobodys), nobodys));
			expect(got.status).toBe(400);
			expect(JSON.parse(got.body).issues.map((i: any) => i.path)).toEqual([at]);
		}
		expect(await rowsOf(A)).toEqual(before);
		expect(await rowsOf(B)).toEqual(mine);
	};

	test("a key only the other has defined is a key nobody defined", async () => {
		await made(A, '/field_definitions', { entityType: 'customer', key: 'only_ours', type: 'text', label: 'x' });
		const [before, mine] = [await rowsOf(A), await rowsOf(B)];
		for (const send of [
			(key: string) => as(B).post('/customers', { name: 'x', status: 'open', fields: { [key]: 'v' } }),
			(key: string) => as(B).patch(`/customers/${b.record}`, { fields: { [key]: 'v' } }),
		]) {
			const got = answered(await send('only_ours'), 'only_ours');
			expect(got).toEqual(answered(await send('no_ones'), 'no_ones'));
			expect(got.status).toBe(400);
		}
		expect(await rowsOf(A)).toEqual(before);
		expect(await rowsOf(B)).toEqual(mine);
	});

	test.each([['one option', (key: string) => ({ stage: key }), 'fields.stage'], ['several', (key: string) => ({ tags: [key] }), 'fields.tags']] as const)(
		"the other's option key is a key that is not there: %s",
		async (_what, fields, at) => {
			await likeOneThatIsNotThere(fields, () => 'ours', 'nobodys', at);
		},
	);

	test("the other's row is a row that is not there, to point at", async () => {
		await likeOneThatIsNotThere((id) => ({ main_warehouse: id }), () => a.warehouse, NOBODY, 'fields.main_warehouse');
	});

	test("the other's field is a field that is not there, to add an option to", async () => {
		const before = await rowsOf(A);
		const send = (fieldId: string) => as(B).post('/field_options', { fieldId, key: 'x', position: 9, label: 'x' });
		const theirs = answered(await send(a.stage), a.stage);
		expect(theirs).toEqual(answered(await send(NOBODY), NOBODY));
		expect(theirs.status).toBe(422);
		expect(await rowsOf(A)).toEqual(before);
	});

	test('each tenant is told of its own fields', async () => {
		const keys = async (tenant: string) => (await as(tenant).get('/customers/custom-fields').expect(200)).body.map((f: any) => [f.key, f.options?.map((o: any) => o.key)]);
		expect(await keys(B)).toEqual([
			['main_warehouse', undefined],
			['note', undefined],
			['stage', ['theirs']],
			['tags', ['theirs']],
		]);
		expect((await keys(A)).filter(([key]: [string]) => key === 'stage')).toEqual([['stage', ['ours']]]);
	});
});

d("custom fields, a colleague's private row", () => {
	const [mine, colleague] = [() => as(A), () => as(A, undefined, COLLEAGUE)];
	const told = async (send: (id: string) => any, id: string) => answered(await send(id), id);

	test('it is a row that is not there, to point at; so is a deleted one; the one it has already may be sent back', async () => {
		await made(A, '/field_definitions', { entityType: 'customer', key: 'entry', type: 'catalog_entry', label: 'entry' });
		const entry = async (of: ReturnType<typeof as>, sku: string) => (await of.post('/catalog_entries', { sku, title: sku }).expect(201)).body.id as string;
		const [theirs, second, deleted] = [await entry(colleague(), 'c-1'), await entry(colleague(), 'c-2'), await entry(mine(), 'm-1')];
		await mine().delete(`/catalog_entries/${deleted}`).expect(204);
		await mine().get(`/catalog_entries/${theirs}`).expect(404);

		const record = (await mine().post('/customers', { name: 'shared', status: 'open' }).expect(201)).body.id;
		const before = await rowsOf(A);
		for (const send of [
			(id: string) => mine().post('/customers', { name: 'x', status: 'open', fields: { entry: id } }),
			(id: string) => mine().patch(`/customers/${record}`, { name: 'x', fields: { entry: id } }),
		]) {
			const nobodys = await told(send, NOBODY);
			expect(nobodys.status).toBe(400);
			for (const id of [theirs, deleted]) expect(await told(send, id)).toEqual(nobodys);
		}
		expect(await rowsOf(A)).toEqual(before);

		// The colleague names it on the shared record; a form that sends the whole record back still saves, and names no other.
		await colleague().patch(`/customers/${record}`, { fields: { entry: theirs } }).expect(200);
		const saved = (await mine().patch(`/customers/${record}`, { name: 'renamed', fields: { entry: theirs, note: 'x' } }).expect(200)).body;
		expect([saved.name, saved.fields]).toEqual(['renamed', { entry: theirs, note: 'x' }]);
		await mine().patch(`/customers/${record}`, { fields: { entry: second } }).expect(400);
	});
});

d('custom fields, who may', () => {
	test("with the record's permissions alone: write with fields, read them back, list the fields", async () => {
		const caller = as(A, 'records');
		const fields = { ...a.fields, note: 'by a narrow role' };
		const created = (await caller.post('/customers', { name: 'narrow', status: 'open', fields }).expect(201)).body;
		expect(created.fields).toEqual(fields);
		expect((await caller.patch(`/customers/${created.id}`, { fields: { note: 'again', stage: null } }).expect(200)).body.fields).toEqual({
			tags: ['ours'],
			main_warehouse: a.warehouse,
			note: 'again',
		});
		expect((await caller.get(`/customers/${created.id}`).expect(200)).body.fields.note).toBe('again');
		expect((await caller.get('/customers').expect(200)).body.items.find((row: any) => row.id === created.id).fields.note).toBe('again');
		expect((await caller.get('/customers/custom-fields').expect(200)).body.map((f: any) => f.key)).toContain('stage');
		// And nothing else of what the fields are made of.
		for (const path of ['/field_definitions', '/field_options', '/warehouses']) await caller.get(path).expect(403);
		await caller.patch(`/field_definitions/${a.stage}`, { label: 'x' }).expect(403);
		await caller.post('/field_options', { fieldId: a.stage, key: 'new', position: 2, label: 'new' }).expect(403);
	});

	test('without read: it saves fields, and can not list them or read the record', async () => {
		const caller = as(A, 'writes');
		const created = (await caller.post('/customers', { name: 'blind', status: 'open', fields: { note: 'saved' } }).expect(201)).body;
		expect(created.fields).toEqual({ note: 'saved' });
		await caller.patch(`/customers/${created.id}`, { fields: { note: 'changed' } }).expect(200);
		const refused = (await caller.get('/customers/custom-fields').expect(403)).body;
		expect([refused.code, refused.permission]).toEqual(['not_granted', 'customer.read']);
		await caller.get(`/customers/${created.id}`).expect(403);
		expect((await as(A).get(`/customers/${created.id}`).expect(200)).body.fields).toEqual({ note: 'changed' });
	});

	test('with read alone it sees them and changes none; with no permission on the record, neither', async () => {
		const before = await rowsOf(A);
		const reader = as(A, 'reads');
		expect((await reader.get(`/customers/${a.record}`).expect(200)).body.fields).toEqual(a.fields);
		await reader.get('/customers/custom-fields').expect(200);
		await reader.patch(`/customers/${a.record}`, { fields: { note: 'no' } }).expect(403);
		await reader.post('/customers', { name: 'no', status: 'open', fields: { note: 'no' } }).expect(403);
		const other = as(A, 'warehouses');
		await other.get(`/customers/${a.record}`).expect(403);
		await other.get('/customers/custom-fields').expect(403);
		await other.patch(`/customers/${a.record}`, { fields: { note: 'no' } }).expect(403);
		// Refused before the request is looked at.
		await other.patch(`/customers/${NOBODY}`, { fields: { colour: 'no' } }).expect(403);
		expect(await rowsOf(A)).toEqual(before);
	});
});

d('custom fields, filter and sort', () => {
	/** A's records, made in this order, so that newest first is one order. `four` has no field. */
	let id: Record<string, string> = {};
	let entry: string;
	let colleagues: string;

	beforeAll(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		await pool.query('delete from customers where tenant_id = $1', [A]);
		const define = async (key: string, type: string) => made(A, '/field_definitions', { entityType: 'customer', key, type, label: key });
		await define('budget', 'number');
		await define('paid', 'boolean');
		await define('due_day', 'date');
		await define('called', 'moment');
		await define('filed', 'catalog_entry');
		for (const [key, position] of [['rent', 2], ['food', 3]] as const) await made(A, '/field_options', { fieldId: a.tags, key, position, label: key });
		await made(A, '/field_options', { fieldId: a.stage, key: 'theirs_too', position: 0, label: 'x' });
		entry = await made(A, '/catalog_entries', { sku: 'f-1', title: 'mine' });
		colleagues = (await as(A, undefined, COLLEAGUE).post('/catalog_entries', { sku: 'f-2', title: 'theirs' }).expect(201)).body.id;
		id = {};
		for (const [name, status, fields] of [
			['one', 'open', { budget: '10', tags: ['rent', 'food'], note: 'alpha', paid: true, due_day: '2027-01-03', called: '2027-01-01T10:00:00+02:00', stage: 'ours', filed: entry }],
			['two', 'won', { budget: '9', tags: ['food'], note: 'bravo', paid: false, due_day: '2027-01-02', called: '2027-01-01T09:00:00Z', stage: 'theirs_too' }],
			['three', 'open', { budget: '100', tags: ['rent'], note: 'alphabet', due_day: '2027-01-04' }],
			['four', 'open', {}],
		] as const) {
			id[name] = await made(A, '/customers', { name, status, fields });
		}
	});

	const names = async (query: string, path = '/customers/search', tenant = A): Promise<[string[], number]> => {
		const body = (await as(tenant).get(`${path}?${query}`).expect(200)).body;
		return [body.items.map((row: any) => row.name), body.total];
	};
	/** A 400, by the paths it names, and its words. */
	const no = async (query: string, path = '/customers/search', tenant = A): Promise<{ paths: string[]; words: string }> => {
		const body = (await as(tenant).get(`${path}?${query}`).expect(400)).body;
		return { paths: body.issues.map((i: any) => i.path).sort(), words: body.issues.map((i: any) => i.message).join(' ') };
	};

	test.each([
		['fields.note=alpha', ['one']],
		['fields.budget=10.00', ['one']],
		['fields.paid=true', ['one']],
		['fields.paid=false', ['two']],
		['fields.due_day=2027-01-04', ['three']],
		['fields.called=2027-01-01T08%3A00%3A00Z', ['one']],
		['fields.stage=ours', ['one']],
		['fields.tags=food', ['two', 'one']],
		['fields.tags=food&fields.tags=rent', ['one']],
		['fields.tags=food&status=open', ['one']],
		['fields.tags=food&fields.note=bravo', ['two']],
	])('%s', async (query, expected) => {
		// This entity has no `created_at`, so a list without a sort has no order to hold.
		const [got, total] = await names(query);
		expect([[...got].sort(), total]).toEqual([[...expected].sort(), expected.length]);
	});

	test('by a row, and by a row that is one person\'s', async () => {
		expect(await names(`fields.filed=${entry}`)).toEqual([['one'], 1]);
		expect((await names('sort_by=fields.filed&sort_order=asc'))[0][0]).toBe('one');
		expect((await names('sort_by=fields.filed&sort_order=desc'))[0][0]).toBe('one');
	});

	test.each([
		['fields.budget', ['two', 'one', 'three']],
		['fields.note', ['one', 'three', 'two']],
		['fields.due_day', ['two', 'one', 'three']],
		['fields.stage', ['two', 'one']],
	])('sort_by=%s, both ways, the empty ones last', async (by, up) => {
		for (const [order, first] of [['asc', up], ['desc', [...up].reverse()]] as const) {
			const [got, total] = await names(`sort_by=${by}&sort_order=${order}`);
			expect([order, got.slice(0, first.length), total]).toEqual([order, [...first], 4]);
		}
	});

	test('a filter and a sort in pages, which do not overlap; the list sorts too', async () => {
		const sorted = 'sort_by=fields.budget&sort_order=asc';
		expect(await names(`${sorted}&pageSize=2&page=1`)).toEqual([['two', 'one'], 4]);
		expect(await names(`${sorted}&pageSize=2&page=2`)).toEqual([['three', 'four'], 4]);
		expect(await names(`fields.tags=rent&${sorted}&pageSize=1&page=2`)).toEqual([['three'], 2]);
		expect(await names(sorted, '/customers')).toEqual([['two', 'one', 'three', 'four'], 4]);
	});

	test('records alike in the field come by id, so that no page repeats one or leaves one out', async () => {
		// None of them has this field.
		const pages = [1, 2, 3, 4].map(async (page) => (await as(A).get(`/customers/search?sort_by=fields.main_warehouse&sort_order=asc&pageSize=1&page=${page}`).expect(200)).body.items[0].id);
		expect(await Promise.all(pages)).toEqual(Object.values(id).sort().reverse());
	});

	test.each([
		['fields.budget=many', ['fields.budget']],
		['fields.paid=yes', ['fields.paid']],
		['fields.due_day=2027-02-30', ['fields.due_day']],
		['fields.called=2027-01-01T08%3A00%3A00', ['fields.called']],
		['fields.stage=maybe', ['fields.stage']],
		['fields.tags=food&fields.tags=maybe', ['fields.tags']],
		['fields.filed=north', ['fields.filed']],
		['fields.note=', ['fields.note']],
		['fields.colour=red', ['fields.colour']],
		['fields.__proto__=x', ['fields.__proto__']],
		['fields%5Bstage%5D=ours', ['fields']],
		['sort_by=fields.colour', ['sort_by']],
		['sort_by=fields.tags', ['sort_by']],
	])('refused, by name: %s', async (query, paths) => {
		expect((await no(query)).paths).toEqual(paths);
	});

	test('at most 20 values', async () => {
		const tags = (n: number) => Array.from({ length: n }, () => 'fields.tags=food').join('&');
		expect((await no(tags(21))).words).toContain('at most 20');
		expect((await no(tags(20))).paths).toEqual(['fields.tags']);
	});

	test("another tenant's key, option and row, and a colleague's private row, are told like what nobody has", async () => {
		const told = async (key: string, value: string) => (await no(`fields.${key}=${value}`)).words.replaceAll(value, '<asked>');
		for (const [key, theirs, nobodys] of [
			['main_warehouse', b.warehouse, NOBODY],
			['filed', colleagues, NOBODY],
			['tags', 'theirs', 'nobodys'],
		] as const) {
			expect([key, await told(key, theirs)]).toEqual([key, await told(key, nobodys)]);
		}
		// A record names it, and then it is the colleague's: a filter must not find the record.
		await pool.query('update catalog_entries set user_id = $1 where id = $2', [COLLEAGUE, entry]);
		expect(await told('filed', entry)).toEqual(await told('filed', NOBODY));
		await pool.query('update catalog_entries set user_id = $1 where id = $2', [USER, entry]);
		// A key only A has defined.
		expect((await no('fields.budget=1', '/customers/search', B)).words).toEqual((await no('fields.no_ones=1', '/customers/search', B)).words);
		expect((await no('sort_by=fields.budget', '/customers', B)).words).toEqual((await no('sort_by=fields.no_ones', '/customers', B)).words);
	});

	test('each tenant finds and counts its own alone', async () => {
		const ofB = 'record of theirs';
		expect(await names('fields.tags=theirs', '/customers/search', B)).toEqual([[ofB], 1]);
		expect(await names('sort_by=fields.note', '/customers', B)).toEqual([[ofB], 1]);
		expect(await names('', '/customers/search', B)).toEqual([[ofB], 1]);
		expect((await names('fields.tags=food'))[1]).toBe(2);
	});

	test('without read on the record, no search and no sorted list', async () => {
		for (const role of ['writes', 'warehouses']) {
			await as(A, role).get('/customers/search?fields.budget=10').expect(403);
			await as(A, role).get('/customers/search?fields.colour=x').expect(403);
			await as(A, role).get('/customers?sort_by=fields.budget').expect(403);
		}
		await as(A, 'reads').get('/customers/search?fields.budget=10').expect(200);
	});
});

d('search by range', () => {
	const BUDGETS = 'fields.budget';

	beforeAll(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		await pool.query('delete from customers where tenant_id in ($1, $2)', [A, B]);
		// `budget` and `tags` with `food` are there when the block above ran; here alone, they are not.
		const has = async (key: string) => (await as(A).get('/customers/custom-fields').expect(200)).body.some((f: any) => f.key === key);
		if (!(await has('budget'))) await made(A, '/field_definitions', { entityType: 'customer', key: 'budget', type: 'number', label: 'budget' });
		const tags = (await as(A).get('/customers/custom-fields').expect(200)).body.find((f: any) => f.key === 'tags');
		if (!tags.options.some((o: any) => o.key === 'food')) await made(A, '/field_options', { fieldId: a.tags, key: 'food', position: 3, label: 'food' });
		// Another tenant's records with the same values are never found.
		if (!(await as(B).get('/customers/custom-fields').expect(200)).body.some((f: any) => f.key === 'budget')) {
			await made(B, '/field_definitions', { entityType: 'customer', key: 'budget', type: 'number', label: 'budget' });
		}
		const rows = [
			['low', { balance: '99.99', visits: 1, joinedOn: '2027-02-28', seenAt: '2027-03-01T04:59:59.999Z', opensAt: '2027-03-01T08:59:00' }, { budget: '10' }],
			['edge', { balance: '100', visits: 10, joinedOn: '2027-03-01', seenAt: '2027-03-01T05:00:00Z', opensAt: '2027-03-01T09:00:00' }, { budget: '100', tags: ['food'] }],
			['high', { balance: '200', visits: 20, joinedOn: '2027-03-31', seenAt: '2027-04-01T00:00:00Z', opensAt: '2027-03-31T17:00:00' }, { budget: '200', tags: ['food'] }],
			['none', {}, {}],
		] as const;
		for (const [name, columns, fields] of rows) {
			await made(A, '/customers', { name, status: 'open', ...columns, fields });
			await made(B, '/customers', { name: `their ${name}`, status: 'open', ...columns, fields: 'budget' in fields ? { budget: fields.budget } : {} });
		}
	});

	const found = async (query: string, tenant = A): Promise<[string[], number]> => {
		const body = (await as(tenant).get(`/customers/search?${query}`).expect(200)).body;
		return [body.items.map((row: any) => row.name).sort(), body.total];
	};
	const names = async (query: string, expected: readonly string[]) => expect([query, await found(query)]).toEqual([query, [[...expected].sort(), expected.length]]);
	const no = async (query: string): Promise<Array<[string, string]>> => (await as(A).get(`/customers/search?${query}`).expect(400)).body.issues.map((i: any) => [i.path, i.message]);

	/** Each column with a value between two of the records': the value of `edge`. */
	const EDGES = [
		['balance', '100'],
		['visits', '10'],
		['joinedOn', '2027-03-01'],
		['seenAt', '2027-03-01T00:00:00-05:00'],
		['opensAt', '2027-03-01T09:00:00'],
		[BUDGETS, '100'],
	] as const;

	test.each(EDGES)('%s: from and to take the value, over and under leave it out', async (name, edge) => {
		const value = encodeURIComponent(edge);
		await names(`${name}=${value}`, ['edge']);
		await names(`${name}.from=${value}`, ['edge', 'high']);
		await names(`${name}.over=${value}`, ['high']);
		await names(`${name}.to=${value}`, ['edge', 'low']);
		await names(`${name}.under=${value}`, ['low']);
		await names(`${name}.from=${value}&${name}.to=${value}`, ['edge']);
		await names(`${name}.from=${value}&${name}.under=${value}`, []);
	});

	test('both ends, as "in March"; a range that can hold nothing finds nothing', async () => {
		await names('joinedOn.from=2027-03-01&joinedOn.to=2027-03-31', ['edge', 'high']);
		await names('seenAt.from=2027-03-01T00%3A00%3A00-05%3A00&seenAt.under=2027-04-01T00%3A00%3A00-04%3A00', ['edge', 'high']);
		await names('balance.from=200&balance.to=100', []);
	});

	test('a column, a custom field, a tag and a sort together, in pages of what is left', async () => {
		await names('balance.from=100&fields.budget.under=200', ['edge']);
		await names('visits.over=1&fields.budget.from=100&fields.tags=food&status=open', ['edge', 'high']);
		const page = (n: number) => as(A).get(`/customers/search?fields.tags=food&balance.over=1&sort_by=joinedOn&sort_order=asc&pageSize=1&page=${n}`).expect(200);
		for (const [n, name] of [[1, 'edge'], [2, 'high']] as const) {
			const { body } = await page(n);
			expect([body.items.map((row: any) => row.name), body.total]).toEqual([[name], 2]);
		}
	});

	test('a number with more places than its column holds is not rounded before it is compared', async () => {
		await pool.query('alter table customers alter column balance type numeric(10, 2)');
		try {
			await names('balance.over=99.994', ['edge', 'high']);
			await names('balance.from=99.994&balance.to=99.996', []);
			await names('balance.under=100.004', ['edge', 'low']);
			await names('balance.over=100.004', ['high']);
		} finally {
			await pool.query('alter table customers alter column balance type numeric');
		}
	});

	test("a row's own moment, as it is shown, finds it where the database set it", async () => {
		// Microseconds, as `default: now` writes them, past the millisecond an answer shows.
		await pool.query("update customers set noted_at = '2027-05-05T10:00:00.123456Z' where name = 'edge' and tenant_id = $1", [A]);
		await pool.query("update customers set noted_at = '2027-01-01T00:00:00Z' where name <> 'edge' and tenant_id = $1", [A]);
		const { body } = await as(A).get('/customers/search?balance=100').expect(200);
		expect(body.items[0].notedAt).toBe('2027-05-05T10:00:00.123Z');
		const own = encodeURIComponent(body.items[0].notedAt);
		await names(`notedAt=${own}`, ['edge']);
		await names(`notedAt.to=${own}&notedAt.over=2027-01-01T00%3A00%3A00Z`, ['edge']);
		await names(`notedAt.from=${own}&notedAt.to=${own}`, ['edge']);
		await names(`notedAt.from=${own}`, ['edge']);
		await names(`notedAt.over=${own}`, []);
		await names(`notedAt.under=${own}`, ['high', 'low', 'none']);
	});

	test('a moment whose year in UTC is past 9999 or before 100 is refused, by a search, a create and an update', async () => {
		for (const far of ['9999-12-31T23:59:59-05:00', '0100-01-01T00:00:00+05:00']) {
			expect((await no(`seenAt=${encodeURIComponent(far)}`)).map(([path]) => path)).toEqual(['seenAt']);
			expect((await no(`seenAt.to=${encodeURIComponent(far)}`)).map(([path]) => path)).toEqual(['seenAt']);
			await as(A).post('/customers', { name: 'far', status: 'open', seenAt: far }).expect(400);
			const [id] = (await as(A).get('/customers/search?balance=100').expect(200)).body.items.map((row: any) => row.id);
			await as(A).patch(`/customers/${id}`, { seenAt: far }).expect(400);
		}
		await names('seenAt.to=9999-12-31T23%3A59%3A59.999Z', ['edge', 'high', 'low']);
	});

	test('each tenant finds its own', async () => {
		expect(await found('balance.over=0', B)).toEqual([['their edge', 'their high', 'their low'], 3]);
		expect(await found('fields.budget.over=10', B)).toEqual([['their edge', 'their high'], 2]);
	});

	test.each([
		['balance.from=1&balance.over=2', 'balance', "A range takes 'from' or 'over', not both."],
		['visits.to=1&visits.under=2', 'visits', "A range takes 'to' or 'under', not both."],
		['balance.eq=1', 'balance', "A range has no 'eq': it takes from, to, over and under."],
		['balance.over.x=1', 'balance', "A range has no 'over.x': it takes from, to, over and under."],
		['balance.__proto__=1', 'balance', "A range has no '__proto__': it takes from, to, over and under."],
		['balance.over=ten', 'balance', 'expected a number, as 12.50'],
		['balance.over=', 'balance', 'expected a number, as 12.50'],
		['balance.over=1&balance.over=2', 'balance', 'expected a number, as 12.50'],
		['visits.over=1.5', 'visits', 'expected a whole number'],
		['balance[]=5', 'balance', 'expected a number, as 12.50'],
		['balance.over[]=6', 'balance', 'expected a number, as 12.50'],
		['joinedOn.from=March', 'joinedOn', 'expected a day, as 2027-03-12'],
		['seenAt.from=2027-03-01', 'seenAt', 'expected a moment with its zone, as 2027-03-01T00:00:00-05:00, in a year from 100 to 9999'],
		['opensAt.from=2027-03-01T09%3A00%3A00Z%2B1', 'opensAt', 'expected a time with no zone, as 2027-03-12T09:30:00'],
		['balance=1&balance.over=2', 'balance', 'Give this filter a value to match or a range, not both.'],
		['status.over=open', 'status', 'Invalid option: expected one of "open"|"won"|"lost"'],
	])('refused, by the filter: %s', async (query, path, message) => {
		expect(await no(query)).toEqual([[path, message]]);
	});

	/** A dot or a bracket where no range is taken is a 400, never dropped: dropped, the answer would be every record. */
	test.each(['page.from=1', 'sort_by.over=x', 'search.over=x', '__proto__.over=x', 'amounts.over=1', 'balance%5Bover%5D=1', 'balance%5Bfrom%5D=1&balance%5Bto%5D=2', 'filters.balance.over=1'])(
		'refused: %s',
		async (query) => {
			expect((await no(query)).length).toBeGreaterThan(0);
		},
	);

	test('an exact filter answers and refuses as before', async () => {
		await names('balance=200', ['high']);
		await names('visits=10&status=open', ['edge']);
		expect(await no('balance=ten')).toEqual([['balance', 'expected a number, as 12.50']]);
		expect(await no('seenAt=2027-03-01')).toEqual([['seenAt', 'expected a moment with its zone, as 2027-03-12T09:30:00Z']]);
	});

	test('a search the reader may not ask takes no range', async () => {
		for (const role of ['writes', 'warehouses']) {
			await as(A, role).get('/customers/search?balance.over=1').expect(403);
			// What no schema reads is refused before anybody is asked for a permission, a wrong exact value as a wrong range.
			await as(A, role).get('/customers/search?balance=ten').expect(400);
			await as(A, role).get('/customers/search?balance.eq=1').expect(400);
			await as(A, role).get('/customers/search?fields.budget.over=1').expect(403);
		}
		await as(A, 'reads').get('/customers/search?balance.over=1').expect(200);
	});
});

/** A tenant of its own, so that the fields made here are in no other test's lists. */
const C = 'cccccccc-0000-4000-8000-000000000002';

d('custom fields, an option created without a position', () => {
	const field = (key: string, extra: object = {}) =>
		as(C).post('/field_definitions', { entityType: 'customer', key, type: 'option', label: key, ...extra });
	const newField = async (key: string): Promise<string> => (await field(key).expect(201)).body.id;
	const option = async (fieldId: string, key: string, position?: number) =>
		(await as(C).post('/field_options', { fieldId, key, label: key, ...(position === undefined ? {} : { position }) }).expect(201)).body;
	const positions = async (fieldId: string) =>
		(await pool.query('select key, position from field_options where field_id = $1 order by position, key', [fieldId])).rows.map(
			(r) => [r.key, r.position] as const,
		);

	test('it goes after the last one, a given one counting, and each field counts apart', async () => {
		const one = await newField('one');
		const two = await newField('two');
		expect((await option(one, 'a')).position).toBe(1);
		expect((await option(one, 'b')).position).toBe(2);
		expect((await option(two, 'a')).position).toBe(1);
		expect((await option(one, 'c')).position).toBe(3);
		expect((await option(one, 'ten', 10)).position).toBe(10);
		expect((await option(one, 'early', 2)).position).toBe(2);
		expect((await option(one, 'd')).position).toBe(11);
		expect((await option(two, 'b')).position).toBe(2);
	});

	test('one left out after the largest number a column holds stays there', async () => {
		const full = await newField('full');
		await option(full, 'last', 2_147_483_647);
		expect((await option(full, 'more')).position).toBe(2_147_483_647);
	});

	test('a definition created with its options numbers them in the order they are listed', async () => {
		const options = [{ key: 'z', label: 'z' }, { key: 'y', label: 'y' }, { key: 'x', label: 'x', position: 7 }, { key: 'w', label: 'w' }, { key: 'v', label: 'v' }];
		const res = await field('listed', { options }).expect(201);
		expect(res.body.options.map((o: any) => [o.key, o.position])).toEqual([['z', 1], ['y', 2], ['x', 7], ['w', 8], ['v', 9]]);
		expect(await positions(res.body.id)).toEqual([['z', 1], ['y', 2], ['x', 7], ['w', 8], ['v', 9]]);
	});

	test('twenty creates at the same moment get twenty positions', async () => {
		const busy = await newField('busy');
		const made = await Promise.all(Array.from({ length: 20 }, (_, at) => option(busy, `k${at}`)));
		expect(made.map((o) => o.position).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, at) => at + 1));
	});

	test('an upsert numbers a row that is new, and one that is there keeps its own', async () => {
		const { withRequester } = await import('@shared/base-classes/tenant-context');
		const { FieldOptionRepository } = await import('@gen/modules/field-options/field-option.repository');
		const repository: any = app.get(FieldOptionRepository, { strict: false });
		const upsert = (rows: object[]) =>
			withRequester({ userId: USER, organizationId: null, tenantId: C }, () =>
				repository.upsertRows(rows, { conflictTarget: ['fieldId', 'key'] }),
			);
		const synced = await newField('synced');
		await option(synced, 'there', 5);
		// Given out of the order an upsert writes in: the numbers follow the order they are given.
		await upsert([
			{ fieldId: synced, key: 'z', label: 'z' },
			{ fieldId: synced, key: 'a', label: 'a' },
		]);
		expect(await positions(synced)).toEqual([['there', 5], ['z', 6], ['a', 7]]);
		await upsert([{ fieldId: synced, key: 'there', label: 'renamed' }]);
		expect(await positions(synced)).toEqual([['there', 5], ['z', 6], ['a', 7]]);
	});

	test("another tenant's field is refused as a field that is not there", async () => {
		const before = await rowsOf(A);
		const send = (fieldId: string) => as(C).post('/field_options', { fieldId, key: 'x', label: 'x' });
		const theirs = answered(await send(a.stage), a.stage);
		expect(theirs).toEqual(answered(await send(NOBODY), NOBODY));
		expect(theirs.status).toBe(422);
		expect(await rowsOf(A)).toEqual(before);
	});
});
