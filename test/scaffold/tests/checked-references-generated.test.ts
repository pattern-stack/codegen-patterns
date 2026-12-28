/**
 * REF-2 in the code codegen prints: a write names a row only if its writer can read it, against real Postgres. The check itself
 * and its every case are `checked-references.test.ts`'s, over repositories written by hand; here are the writes a template
 * prints beside the base class's.
 *
 *   scan_item (a kind of album_item) → scanner     `belongs_to`; the scanner is one person's, the scan the workspace's
 *   site × sensor                                  a link: both ends are one person's, and `scanner_id` in its payload is a key too
 *
 *   KL-1  a kind's create is refused, and neither of its rows is written
 *   KL-2  a kind's update is refused, its base's half with it; the key it has passes, in capitals too
 *   KL-3  a kind's upsert is refused, a new pair taken back whole; the key it has passes
 *   KL-4  a link's create is refused, by an end and by its payload
 *   KL-5  a link's update is refused, by an end and by its payload; what the link has passes
 *   KL-6  Ann, whose rows they are, may name them in every one of these
 *
 * Ann and Bob are in one workspace. Every refusal is compared with the one an id that names nothing gets.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { constraintViolationBody, constraintViolationOf } from '../../../runtime/db-constraint-errors';
import { d, SHOULD_RUN_SCAFFOLD } from './_skip-guard';

import type { closeDb as CloseDb, getTestDb as GetTestDb, truncateAll as TruncateAll } from './setup';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in family-delete.test.ts).
let albums: any, scanners: any, scans: any, regions: any, sites: any, sensors: any, links: any;

const HOME = '11111111-1111-4111-8111-111111111111';
const ANN = '33333333-3333-4333-8333-333333333333';
const BOB = '44444444-4444-4444-8444-444444444444';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

/** `any`, as the generated repositories above are: there is no type to name here. */
const as = (userId: string, fn: () => Promise<any>): Promise<any> => withRequester({ userId, organizationId: null, tenantId: HOME }, fn);
const asAnn = (fn: () => Promise<any>) => as(ANN, fn);
const asBob = (fn: () => Promise<any>) => as(BOB, fn);

/** The body a refused write answers with, the id it names taken out. */
async function refusal(write: () => Promise<unknown>, named: string): Promise<unknown> {
	try {
		await write();
	} catch (err) {
		const violation = constraintViolationOf(err);
		return JSON.parse(JSON.stringify(violation ? constraintViolationBody(violation) : String(err)).replaceAll(named, '<id>'));
	}
	return 'written';
}
/** Bob's write with `hidden` is refused exactly as it is with an id that names nothing, and as a missing reference. */
async function refusedAsUnknown(write: (named: string) => Promise<unknown>, hidden: string): Promise<void> {
	const unknown = await refusal(() => asBob(() => write(UNKNOWN)), UNKNOWN);
	expect(unknown).toMatchObject({ statusCode: 422, code: 'foreign_key_violation' });
	expect(await refusal(() => asBob(() => write(hidden)), hidden)).toEqual(unknown);
}

/** The rows as they are stored, whoever may read them. */
const stored = async (table: string): Promise<Record<string, unknown>[]> =>
	((await (getTestDb() as any).execute(sql.raw(`SELECT * FROM ${table} ORDER BY 1, 2`))) as { rows: Record<string, unknown>[] }).rows;

let album: string;
/** Two of Ann's scanners, which Bob can't read, and one of his. */
let hers: string;
let herOther: string;
let his: string;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
	const db = getTestDb() as any;
	const items = new (await import('@gen/modules/album-items/album-item.repository')).AlbumItemRepository(db);
	albums = new (await import('@gen/modules/albums/album.repository')).AlbumRepository(db);
	scanners = new (await import('@gen/modules/scanners/scanner.repository')).ScannerRepository(db);
	scans = new (await import('@gen/modules/scan-items/scan-item.repository')).ScanItemRepository(db, items);
	regions = new (await import('@gen/modules/regions/region.repository')).RegionRepository(db);
	sites = new (await import('@gen/modules/sites/site.repository')).SiteRepository(db);
	sensors = new (await import('@gen/modules/sensors/sensor.repository')).SensorRepository(db);
	links = new (await import('@gen/modules/site-sensors/site-sensor.repository')).SiteSensorRepository(db);
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
	const scanner = async (who: string, name: string) => (await as(who, () => scanners.create({ name }))).id as string;
	album = (await asAnn(() => albums.create({ title: 'Trip' }))).id;
	[hers, herOther, his] = [await scanner(ANN, 'hers'), await scanner(ANN, 'her other'), await scanner(BOB, 'his')];
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

d('a kind that names a row its writer cannot read', () => {
	const scan = (caption: string, scannerId: string) => ({ caption, albumId: album, dpi: 300, scannerId });

	test('KL-1 — its create is refused, and neither of its rows is written', async () => {
		await refusedAsUnknown((named) => scans.create(scan('new', named)), hers);
		expect([await stored('album_items'), await stored('scan_items')]).toEqual([[], []]);
		expect(await asBob(() => scans.create(scan('new', his)))).toMatchObject({ caption: 'new', scannerId: his });
	});

	test("KL-2 — its update is refused, its base's half with it; the key it has passes", async () => {
		const mine = await asBob(() => scans.create(scan('of Bob', his)));
		const before = [await stored('album_items'), await stored('scan_items')];
		await refusedAsUnknown((named) => scans.update(mine.id, { caption: 'moved', scannerId: named }), hers);
		expect([await stored('album_items'), await stored('scan_items')]).toEqual(before);
		// Ann's, which Bob can change, names a scanner he can't read.
		const anns = await asAnn(() => scans.create(scan('of Ann', hers)));
		expect(await asBob(() => scans.update(anns.id, { caption: 'read by Bob', dpi: 600 }))).toMatchObject({ dpi: 600, scannerId: hers });
		expect(await asBob(() => scans.update(anns.id, { ...scan('sent back whole', hers.toUpperCase()) }))).toMatchObject({ caption: 'sent back whole' });
		await refusedAsUnknown((named) => scans.update(anns.id, { scannerId: named }), herOther);
		expect(await asBob(() => scans.update(UNKNOWN, { scannerId: hers }))).toBeNull();
	});

	test('KL-3 — its upsert is refused, a new pair taken back whole; the key it has passes', async () => {
		await refusedAsUnknown((named) => scans.upsertByNaturalKey(scan('new', named)), hers);
		expect([await stored('album_items'), await stored('scan_items')]).toEqual([[], []]);
		const anns = await asAnn(() => scans.create(scan('of Ann', hers)));
		const again = await asBob(() => scans.upsertByNaturalKey({ ...scan('of Ann', hers.toUpperCase()), dpi: 600 }));
		expect(again).toMatchObject({ created: false, row: { id: anns.id, dpi: 600, scannerId: hers } });
		await refusedAsUnknown((named) => scans.upsertByNaturalKey({ ...scan('of Ann', named), dpi: 900 }), herOther);
		expect(await stored('scan_items')).toMatchObject([{ dpi: 600, scanner_id: hers }]);
	});
});

d('a link that names a row its writer cannot read', () => {
	/** A site and two sensors of each. */
	let ann: { site: string; sensor: string; other: string };
	let bob: { site: string; sensor: string; other: string };

	beforeEach(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		const of = (who: string) =>
			as(who, async () => {
				const region = await regions.create({ name: 'North' });
				const id = async (made: Promise<{ id: string }>) => (await made).id;
				return {
					site: await id(sites.create({ name: 'Yard', regionId: region.id })),
					sensor: await id(sensors.create({ label: 'one' })),
					other: await id(sensors.create({ label: 'two' })),
				};
			});
		[ann, bob] = [await of(ANN), await of(BOB)];
	});

	test('KL-4 — its create is refused, by an end and by its payload', async () => {
		await refusedAsUnknown((named) => links.create({ siteId: named, sensorId: bob.sensor }), ann.site);
		await refusedAsUnknown((named) => links.create({ siteId: bob.site, sensorId: named }), ann.sensor);
		await refusedAsUnknown((named) => links.create({ siteId: bob.site, sensorId: bob.sensor, scannerId: named }), hers);
		expect(await stored('site_sensors')).toEqual([]);
		expect(await asBob(() => links.create({ siteId: bob.site, sensorId: bob.sensor, scannerId: his }))).toMatchObject({ scannerId: his });
	});

	test('KL-5 — its update is refused, by an end and by its payload; what the link has passes', async () => {
		// Written by the app when the scanner was Bob's to read: his link names one of Ann's.
		await (getTestDb() as any).execute(
			sql`INSERT INTO site_sensors (site_id, sensor_id, scanner_id) VALUES (${bob.site}, ${bob.sensor}, ${hers})`,
		);
		const update = (input: object) => links.updateLink(bob.site, bob.sensor, input);
		const before = await stored('site_sensors');
		await refusedAsUnknown((named) => update({ sensorId: named }), ann.sensor);
		await refusedAsUnknown((named) => update({ siteId: named }), ann.site);
		await refusedAsUnknown((named) => update({ scannerId: named }), herOther);
		expect(await stored('site_sensors')).toEqual(before);
		const whole = { siteId: bob.site, sensorId: bob.sensor, scannerId: hers.toUpperCase() };
		expect(await asBob(() => update(whole))).toMatchObject([{ scannerId: hers }]);
		expect(await asBob(() => update({ sensorId: bob.other, scannerId: his }))).toMatchObject([{ sensorId: bob.other, scannerId: his }]);
		// Another link of his holds no key of Ann's, so sending hers names a new one.
		await refusedAsUnknown((named) => links.updateLink(bob.site, bob.other, { scannerId: named }), hers);
	});

	test('KL-7 — a key its update passes because the link has it is not written, so a clear in between stays', async () => {
		const run = (statement: ReturnType<typeof sql>) => (getTestDb() as any).execute(statement);
		await run(sql`INSERT INTO site_sensors (site_id, sensor_id, scanner_id) VALUES (${bob.site}, ${bob.sensor}, ${hers})`);
		const check = links.assertFollowedReadable;
		links.assertFollowedReadable = async (...args: unknown[]) => {
			const kept = await check.apply(links, args);
			await run(sql`UPDATE site_sensors SET scanner_id = NULL`);
			return kept;
		};
		try {
			await asBob(() => links.updateLink(bob.site, bob.sensor, { sensorId: bob.other, scannerId: hers }));
		} finally {
			delete links.assertFollowedReadable;
		}
		expect(await stored('site_sensors')).toMatchObject([{ sensor_id: bob.other, scanner_id: null }]);
	});

	test('KL-6 — Ann may name her own in every one of these', async () => {
		const scan = { caption: 'x', albumId: album, dpi: 300 };
		await asAnn(async () => {
			const made = await scans.create({ ...scan, scannerId: hers });
			expect(await scans.update(made.id, { scannerId: herOther })).toMatchObject({ scannerId: herOther });
			expect(await scans.upsertByNaturalKey({ ...scan, scannerId: hers })).toMatchObject({ row: { id: made.id, scannerId: hers } });
			await links.create({ siteId: ann.site, sensorId: ann.sensor, scannerId: hers });
			expect(await links.updateLink(ann.site, ann.sensor, { sensorId: ann.other, scannerId: herOther })).toHaveLength(1);
		});
	});
});
