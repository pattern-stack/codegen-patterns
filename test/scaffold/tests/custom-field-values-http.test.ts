/**
 * FIELDS-2 — custom field values over the generated Nest routes, on real Postgres: two tenants with a signed-in caller,
 * and roles that hold only what the record asks for (test/scaffold/entities/{customer,warehouse,catalog-entry,
 * field-definition,field-option}-scaffold.yaml).
 *
 * The store is held by test/integration/custom-field-store.integration.test.ts. Here: what reaches it over HTTP from
 * another tenant's caller, and who may do what.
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
