/**
 * PART-4 over HTTP, on a real Postgres: an owner and its parts saved in one request by the generated Nest modules, with
 * the events subsystem on the Drizzle bus, so a part's events are rows of the same transaction.
 *
 * The graph is `test/scaffold/entities/receipt{,-line,-category}-scaffold.yaml`, and two the suite already has:
 * `photo_item` is a kind with parts of its own (`photo_note`), and `album_item` its base, with parts too (`item_tag`).
 *
 *   C-1  three lines are saved and answered in the order sent, each with its owner's workspace and person, its custom
 *        fields, and none of the columns that stay on the server
 *   C-2  a third line that names no category: 422 at `lines.2.categoryId`, and no receipt, line, value or event is stored
 *   C-3  somebody else's private category, and another tenant's, answer exactly as one that doesn't exist
 *   C-4  a value already taken is a 409, and a custom field that isn't there a 400, each with the line's place
 *   C-5  a line that names the workspace, the person or its owner is refused by name, and nothing is saved
 *   C-6  101 lines is a 400; no lines is a receipt with `lines: []`
 *   C-7  a kind with parts is saved with them, and its base's parts are not in its body
 *   C-8  a base with parts takes them for a row of its own, and its kind doesn't
 *   C-9  a line in the receipt's answer has the keys the line's own `POST` answers
 *   C-10 a day in the second line that isn't written as one: 400 at `lines.1.boughtOn`, and nothing is stored (DATE-1)
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { accessStep, as, signIn } from './sign-in';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const ANN = '33333333-3333-4333-8333-333333333333';
const BOB = '44444444-4444-4444-8444-444444444444';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

let setup: any;
let sql: any;
let app: any;
// Each a supertest agent signed in as that person in that workspace.
let ann: any, bob: any, elsewhere: any;
/** Codegen OUTPUT, imported once the CLI has run. */
let examples: [string, any][];

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	const { Test } = await import('@nestjs/testing');
	const supertest = (await import('supertest')).default;
	setup = await import('./setup');
	({ sql } = await import('drizzle-orm'));
	const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
	const { EventsModule } = await import('@shared/subsystems/events/events.module');
	const { DatabaseModule } = await import('../shared/database/database.module');
	const modules = [
		(await import('@gen/modules/receipts/receipts.module')).ReceiptsModule,
		(await import('@gen/modules/receipt-lines/receipt-lines.module')).ReceiptLinesModule,
		(await import('@gen/modules/receipt-categories/receipt-categories.module')).ReceiptCategoriesModule,
		(await import('@gen/modules/field-definitions/field-definitions.module')).FieldDefinitionsModule,
		(await import('@gen/modules/albums/albums.module')).AlbumsModule,
		(await import('@gen/modules/album-items/album-items.module')).AlbumItemsModule,
		(await import('@gen/modules/item-tags/item-tags.module')).ItemTagsModule,
		(await import('@gen/modules/shelves/shelves.module')).ShelvesModule,
		(await import('@gen/modules/photo-rolls/photo-rolls.module')).PhotoRollsModule,
		(await import('@gen/modules/photo-items/photo-items.module')).PhotoItemsModule,
		(await import('@gen/modules/photo-notes/photo-notes.module')).PhotoNotesModule,
		(await import('@gen/modules/annotations/annotations.module')).AnnotationsModule,
	];
	const dtos = [
		['receipt', (await import('@gen/modules/receipts/dto/create-receipt.dto')).CreateReceiptSchema],
		['photo_item', (await import('@gen/modules/photo-items/dto/create-photo-item.dto')).CreatePhotoItemSchema],
		['album_item', (await import('@gen/modules/album-items/dto/create-album-item.dto')).CreateAlbumItemSchema],
	] as const;
	examples = dtos.map(([name, schema]) => [name, schema]);

	@Global()
	@Module({ providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }], exports: [OPENAPI_REGISTRY] })
	class OpenApiModule {}

	const imports = [...(await accessStep()), await signIn(), DatabaseModule, OpenApiModule, EventsModule.forRoot({ backend: 'drizzle' }), ...modules];
	app = (await Test.createTestingModule({ imports }).compile()).createNestApplication();
	await app.init();
	ann = () => as(supertest, app, { userId: ANN, tenantId: TENANT });
	bob = () => as(supertest, app, { userId: BOB, tenantId: TENANT });
	elsewhere = () => as(supertest, app, { userId: ANN, tenantId: OTHER_TENANT });
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await setup.truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await app?.close();
	await setup.closeDb();
});

const rows = async (statement: string): Promise<any[]> => (await setup.getTestDb().execute(sql.raw(statement))).rows;
const made = async (who: any, path: string, body: object): Promise<any> => (await who().post(path).send(body).expect(201)).body;
const categoryOf = async (who: any, name: string): Promise<string> => (await made(who, '/receipt_categories', { name })).id;
/** Everything a create of a receipt with lines writes. */
const stored = async () => [
	await rows('SELECT * FROM receipts'),
	await rows('SELECT * FROM receipt_lines'),
	await rows('SELECT * FROM receipt_line_field_values'),
	await rows("SELECT type FROM domain_events WHERE type LIKE 'receipt%' AND type NOT LIKE 'receipt_category%'"),
];
const NOTHING = [[], [], [], []];
const line = (label: string, more: object = {}) => ({ label, amount: 1, ...more });
/** What a refused create answers, the id it names taken out. */
async function refused(who: any, body: object, named: string): Promise<{ status: number; body: any }> {
	const res = await who().post('/receipts').send(body);
	return { status: res.status, body: JSON.parse(JSON.stringify(res.body).replaceAll(named, '<id>')) };
}

d('a receipt saved with its lines', () => {
	test('C-1 — three lines, answered in order, each with the workspace and person of the receipt', async () => {
		await made(ann, '/field_definitions', { entityType: 'receipt_line', key: 'shop', type: 'text', label: 'shop' });
		const category = await categoryOf(ann, 'paint');
		const receipt = await made(ann, '/receipts', {
			title: 'Saturday',
			lines: [line('third'), line('first', { categoryId: category, fields: { shop: 'corner' }, boughtOn: '2027-01-02' }), line('second')],
		});

		expect(receipt.lines.map((l: any) => l.label)).toEqual(['third', 'first', 'second']);
		expect(receipt.lines.map((l: any) => [l.receiptId, l.userId])).toEqual(Array.from({ length: 3 }, () => [receipt.id, ANN]));
		expect(receipt.lines[1]).toMatchObject({ categoryId: category, fields: { shop: 'corner' } });
		// The line in the receipt's answer is the line read alone, in every column both show.
		const inAnswer = receipt.lines[1];
		const alone = (await ann().get(`/receipt_lines/${inAnswer.id}`).expect(200)).body;
		const both = Object.keys(inAnswer).filter((key) => key in alone);
		expect(both).toEqual(expect.arrayContaining(['label', 'categoryId', 'boughtOn', 'userId']));
		const of = (row: any) => Object.fromEntries(both.map((key) => [key, row[key]]));
		expect(of(inAnswer)).toEqual(of(alone));
		expect(inAnswer.boughtOn).toBe('2027-01-02');
		for (const saved of receipt.lines) {
			for (const column of ['tenantId', 'provider', 'providerMetadata']) expect(Object.keys(saved)).not.toContain(column);
		}
		expect((await rows('SELECT DISTINCT tenant_id, user_id, receipt_id FROM receipt_lines'))).toEqual([{ tenant_id: TENANT, user_id: ANN, receipt_id: receipt.id }]);
		expect((await rows("SELECT count(*)::int AS n FROM domain_events WHERE type = 'receipt_line.created'"))[0].n).toBe(3);
	});

	test("C-9 — a line in the receipt's answer has the keys of the line's own POST", async () => {
		await made(ann, '/field_definitions', { entityType: 'receipt_line', key: 'shop', type: 'text', label: 'shop' });
		const own = { code: 'one', boughtOn: '2027-01-02', fields: { shop: 'corner' } };
		const receipt = await made(ann, '/receipts', { title: 't', lines: [line('a', own)] });
		const alone = await made(ann, '/receipt_lines', { receiptId: receipt.id, ...line('b', { ...own, code: 'two' }) });
		expect(Object.keys(receipt.lines[0]).sort()).toEqual(Object.keys(alone).sort());
		expect(Object.keys(alone)).toEqual(expect.arrayContaining(['userId', 'fields']));
		expect([receipt.lines[0].boughtOn, receipt.lines[0].fields]).toEqual([alone.boughtOn, alone.fields]);
	});

	test('C-2 — the third line names no category: its place, and nothing at all is stored', async () => {
		await made(ann, '/field_definitions', { entityType: 'receipt_line', key: 'shop', type: 'text', label: 'shop' });
		const res = await ann().post('/receipts').send({ title: 't', lines: [line('a', { fields: { shop: 'x' } }), line('b'), line('c', { categoryId: UNKNOWN })] });
		expect([res.status, res.body.code, res.body.fields]).toEqual([422, 'foreign_key_violation', 'lines.2.categoryId']);
		expect(await stored()).toEqual(NOTHING);
	});

	test("C-3 — somebody else's private category, and another tenant's, are answered as one that isn't there", async () => {
		const hers = await categoryOf(ann, 'hers');
		const away = await categoryOf(elsewhere, 'away');
		const body = (categoryId: string) => ({ title: 't', lines: [line('a'), line('b', { categoryId })] });
		const unknown = await refused(bob, body(UNKNOWN), UNKNOWN);
		expect([unknown.status, unknown.body.fields]).toEqual([422, 'lines.1.categoryId']);
		expect(await refused(bob, body(hers), hers)).toEqual(unknown);
		expect(await refused(bob, body(away), away)).toEqual(unknown);
		expect(await stored()).toEqual(NOTHING);
		// Ann can name her own.
		await made(ann, '/receipts', body(hers));
	});

	test('C-4 — a taken value and a custom field that is not there, each at its line', async () => {
		const taken = await ann().post('/receipts').send({ title: 't', lines: [line('a', { code: 'one' }), line('b', { code: 'one' })] });
		expect([taken.status, taken.body.code]).toEqual([409, 'unique_violation']);
		expect(taken.body.fields).toStartWith('lines.1.');
		expect(taken.body.fields).toContain('code');
		const field = await ann().post('/receipts').send({ title: 't', lines: [line('a'), line('b', { fields: { nothing: 'x' } })] });
		expect([field.status, field.body.issues.map((i: any) => i.path)]).toEqual([400, ['lines.1.fields.nothing']]);
		expect(await stored()).toEqual(NOTHING);
	});

	test('C-5 — a line that names the workspace, the person or its owner is refused by name', async () => {
		for (const key of ['tenantId', 'userId', 'receiptId', 'provider']) {
			const res = await ann().post('/receipts').send({ title: 't', lines: [line('a'), line('b', { [key]: UNKNOWN })] });
			expect([key, res.status, res.body.issues.map((i: any) => [i.path, i.message.split('.')[0]])]).toEqual([key, 400, [['lines.1', `Unknown '${key}'`]]]);
		}
		expect(await stored()).toEqual(NOTHING);
	});

	test('C-10 — a day in the second line that is not written as one: its place, and nothing at all is stored', async () => {
		for (const boughtOn of ['03/04/2027', '2027-02-30', '2027-03-04T00:00:00.000Z']) {
			const res = await ann().post('/receipts').send({ title: 't', lines: [line('a', { boughtOn: '2027-03-04' }), line('b', { boughtOn })] });
			expect([boughtOn, res.status, res.body.issues.map((i: any) => [i.path, i.message])]).toEqual([boughtOn, 400, [['lines.1.boughtOn', 'expected a day, as 2027-03-12']]]);
		}
		expect(await stored()).toEqual(NOTHING);
	});

	test('C-6 — 101 lines is refused, and none is `lines: []`', async () => {
		const res = await ann().post('/receipts').send({ title: 't', lines: Array.from({ length: 101 }, (_, i) => line(`${i}`)) });
		expect([res.status, res.body.issues.map((i: any) => i.path)]).toEqual([400, ['lines']]);
		expect(await stored()).toEqual(NOTHING);
		expect((await made(ann, '/receipts', { title: 'bare' })).lines).toEqual([]);
		expect((await made(ann, '/receipts', { title: 'empty', lines: [] })).lines).toEqual([]);
	});
});

d('a kind and its base, each with parts', () => {
	const place = async () => {
		const album = (await made(ann, '/albums', { title: 'Trip' })).id;
		const shelf = (await made(ann, '/shelves', { name: 'top' })).id;
		const roll = (await made(ann, '/photo_rolls', { name: 'one', shelfId: shelf })).id;
		const item = (await made(ann, '/album_items', { kind: 'text', albumId: album, caption: 'noted' })).id;
		return { album, roll, item };
	};

	test('C-7 — a kind with parts is saved with them, each a kind itself', async () => {
		const { album, roll, item } = await place();
		const photo = await made(ann, '/photo_items', {
			albumId: album,
			caption: 'sea',
			frame: 1,
			rollId: roll,
			notes: [{ body: 'b', itemId: item, position: 2 }, { body: 'a', itemId: item, position: 1 }],
		});
		expect(photo).toMatchObject({ caption: 'sea', frame: 1 });
		expect(photo.notes.map((n: any) => [n.body, n.position, n.photoId])).toEqual([['b', 2, photo.id], ['a', 1, photo.id]]);
		expect(Object.keys(photo)).not.toContain('tags');

		const tagged = await ann().post('/photo_items').send({ albumId: album, caption: 'sky', frame: 2, rollId: roll, tags: [{ label: 'x' }] });
		expect([tagged.status, tagged.body.issues.map((i: any) => i.message.split('.')[0])]).toEqual([400, ["Unknown 'tags'"]]);
	});

	test("C-8 — a base's row of its own takes the base's parts", async () => {
		const { album } = await place();
		const item = await made(ann, '/album_items', { kind: 'text', albumId: album, caption: 'tagged', tags: [{ label: 'x' }, { label: 'y' }] });
		expect(item.tags.map((t: any) => [t.label, t.itemId])).toEqual([['x', item.id], ['y', item.id]]);
	});

	test('each example in the API document is a body its schema takes', () => {
		for (const [name, schema] of examples) expect([name, schema.safeParse(schema.meta().example).error?.issues ?? []]).toEqual([name, []]);
	});
});
