/**
 * VERSION-1 over HTTP, on the GENERATED Nest modules as emitted: a write to a frozen version, or under one, is a 409
 * with a body that names the version, never a 500. (`test/smoke/fixtures-hono-parity` holds the Hono target to the same
 * answers.) The create DTO refuses what a body may not say of a version, by name (HTTP-1).
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT = '11111111-1111-4111-8111-111111111111';
const NOWHERE = '00000000-0000-4000-8000-000000000001';

let app: any;
let request: any;
let versions: any;
let withRequester: any;
let truncateAll: any;
let closeDb: any;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	const { Test } = await import('@nestjs/testing');
	const supertest = (await import('supertest')).default;
	({ truncateAll, closeDb } = await import('./setup'));
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
	const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
	const { KnownErrorsModule } = await import('@shared/nest-error-filter');
	const { DatabaseModule } = await import('../shared/database/database.module');
	const { PriceListsModule } = await import('@gen/modules/price-lists/price-lists.module');
	const { PriceListVersionsModule } = await import('@gen/modules/price-list-versions/price-list-versions.module');
	const { PriceListVersionService } = await import('@gen/modules/price-list-versions/price-list-version.service');
	const { PriceLinesModule } = await import('@gen/modules/price-lines/price-lines.module');
	const { PriceChangesModule } = await import('@gen/modules/price-changes/price-changes.module');

	@Global()
	@Module({ providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }], exports: [OPENAPI_REGISTRY] })
	class OpenApiModule {}

	@Module({ imports: [KnownErrorsModule, DatabaseModule, OpenApiModule, PriceListsModule, PriceListVersionsModule, PriceLinesModule, PriceChangesModule] })
	class PriceListsApp {}

	const moduleRef = await Test.createTestingModule({ imports: [PriceListsApp] }).compile();
	app = moduleRef.createNestApplication();
	app.use((_req: any, _res: any, next: () => void) => withRequester({ userId: null, organizationId: null, tenantId: TENANT }, () => next()));
	await app.init();
	request = supertest(app.getHttpServer());
	versions = app.get(PriceListVersionService, { strict: false });
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await app?.close();
	await closeDb();
});

const operate = (op: string, id: string) => withRequester({ userId: null, organizationId: null, tenantId: TENANT }, () => versions[op](id));

d('VERSION-1 over HTTP (Nest)', () => {
	test('a draft is written like any row; once frozen, every write to it and under it is a 409 that names it', async () => {
		const list = (await request.post('/price_lists').send({ name: 'Retail' }).expect(201)).body;
		// A version's number and times are the operations' own: a body that names one is refused, and a new version is a draft.
		const owned = await request.post('/price_list_versions').send({ priceListId: list.id, currency: 'EUR', number: 9, liveFrom: '2026-01-01T00:00:00Z' }).expect(400);
		expect(owned.body.issues[0].message).toBe("Unknown 'number', 'liveFrom'. This request takes priceListId, currency, label.");
		const draft = (await request.post('/price_list_versions').send({ priceListId: list.id, currency: 'EUR' }).expect(201)).body;
		expect(draft).toMatchObject({ number: null, frozenAt: null, liveFrom: null, liveUntil: null });
		const line = (await request.post('/price_lines').send({ priceListVersionId: draft.id, code: 'A1', price: '10' }).expect(201)).body;
		await request.patch(`/price_list_versions/${draft.id}`).send({ currency: 'USD' }).expect(200);

		await operate('publish', draft.id);
		const refused = {
			statusCode: 409,
			error: 'Conflict',
			code: 'version_frozen',
			entity: 'price_list_version',
			version: 1,
			state: 'live',
		};
		const patch = await request.patch(`/price_lines/${line.id}`).send({ price: '11' }).expect(409);
		expect(patch.body).toEqual({
			...refused,
			message: 'Version 1 is frozen: no price line in it can be added, changed or deleted. Make a new draft from it and change that.',
		});
		expect(Object.keys(patch.body)).toEqual(['statusCode', 'error', 'code', 'entity', 'version', 'state', 'message']);
		for (const call of [
			request.patch(`/price_list_versions/${draft.id}`).send({ currency: 'GBP' }),
			request.delete(`/price_list_versions/${draft.id}`),
			request.post('/price_lines').send({ priceListVersionId: draft.id, code: 'B2', price: '1' }),
			request.delete(`/price_lines/${line.id}`),
		]) {
			expect((await call).body).toMatchObject(refused);
		}
		expect((await request.patch(`/price_list_versions/${draft.id}`).send({ label: 'Spring' }).expect(200)).body.label).toBe('Spring');
	});

	test('a second draft is the database’s 409; a missing row is still a 404', async () => {
		const list = (await request.post('/price_lists').send({ name: 'Retail' }).expect(201)).body;
		await request.post('/price_list_versions').send({ priceListId: list.id, currency: 'EUR' }).expect(201);
		const second = await request.post('/price_list_versions').send({ priceListId: list.id, currency: 'EUR' }).expect(409);
		expect(second.body).toMatchObject({ code: 'unique_violation', constraint: 'price_list_versions_one_draft_uniq', fields: 'priceListId' });
		await request.patch(`/price_lines/${NOWHERE}`).send({ price: '1' }).expect(404);
	});

	test('rows that are only ever added: a POST adds one, a second under its key is a 409, and there is no PATCH or DELETE', async () => {
		const list = (await request.post('/price_lists').send({ name: 'Retail' }).expect(201)).body;
		const entry = { priceListId: list.id, entry: 1, note: 'opened' };
		const added = (await request.post('/price_changes').send(entry).expect(201)).body;
		expect((await request.post('/price_changes').send(entry).expect(409)).body.code).toBe('unique_violation');
		await request.patch(`/price_changes/${added.id}`).send({ note: 'x' }).expect(404);
		await request.delete(`/price_changes/${added.id}`).expect(404);
		expect((await request.get(`/price_changes/${added.id}`).expect(200)).body.note).toBe('opened');
		// The list's own read carries its other parts and not its log, which only grows; an include asks for it.
		const plain = (await request.get(`/price_lists/${list.id}`).expect(200)).body;
		expect(plain).toHaveProperty('regions');
		expect(plain).not.toHaveProperty('changes');
		const asked = (await request.get(`/price_lists/${list.id}?include=changes`).expect(200)).body;
		expect(asked.changes.map((c: any) => c.note)).toEqual(['opened']);
	});

	test('an owner’s default read carries no version; an include asks for the live one', async () => {
		const list = (await request.post('/price_lists').send({ name: 'Retail' }).expect(201)).body;
		const draft = (await request.post('/price_list_versions').send({ priceListId: list.id, currency: 'EUR' }).expect(201)).body;
		await request.post('/price_lines').send({ priceListVersionId: draft.id, code: 'A1', price: '10' }).expect(201);
		await operate('publish', draft.id);
		const plain = (await request.get(`/price_lists/${list.id}`).expect(200)).body;
		expect(plain).not.toHaveProperty('versions');
		expect(plain).not.toHaveProperty('liveVersion');
		const live = (await request.get(`/price_lists/${list.id}?include=liveVersion.lines`).expect(200)).body.liveVersion;
		expect([live.number, live.lines.map((l: any) => l.code)]).toEqual([1, ['A1']]);
	});
});
