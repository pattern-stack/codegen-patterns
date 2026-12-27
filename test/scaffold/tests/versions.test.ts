/**
 * VERSION-1 — `version_of` against real Postgres, through the GENERATED repositories.
 *
 * The graph under test is `test/scaffold/entities/price-*-scaffold.yaml`:
 *
 *   survey, tariff                   owned by one user, and by a tenant alone: what a refusal may say of them to another
 *   price_list                       tenant-scoped, soft-deletable
 *   ├─ price_region                  another part of the list, outside its versions
 *   └─ price_list_version            `version_of` the list
 *       ├─ price_section             a tree inside one table (`parent`)
 *       └─ price_line                a `label` and a `number` of its own; refers to a section, a region and two vendors
 *           └─ price_rule            the base of a family, soft-deletable
 *               └─ volume_rule       a family child
 *   price_quote                      outside the versions, and refers to one
 *
 * What it holds: the states are the database's; a frozen version and everything under it refuses every write; no two
 * writers can slip a change past a freeze, and none of the orders they can run in deadlocks; the operations move a
 * version through its states and refuse the rest by name; a copy is equal and shares nothing; and what the database does
 * by itself (a cascade) still happens.
 *
 * Inserts go through raw Drizzle where the point is what the DATABASE refuses, or to build a fixture in one state.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll, afterEach } from 'bun:test';
import { eq, getColumns, getTableName, sql } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { acting } from '../../_acting';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type * as Schema from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let s: typeof Schema;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
let withAllTenants: typeof import('@shared/base-classes/tenant-context').withAllTenants;
let VERSION_STATES: typeof import('@shared/base-classes/versions').VERSION_STATES;
let versionState: typeof import('@shared/base-classes/versions').versionState;
let knownErrorAnswer: typeof import('@shared/known-errors').knownErrorAnswer;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in relation-scope.test.ts).
let repos: Record<'list' | 'version' | 'section' | 'line' | 'rule' | 'volume' | 'survey' | 'surveyVersion' | 'question' | 'tariff' | 'tariffVersion' | 'tariffRate' | 'handbook' | 'handbookVersion' | 'page' | 'note' | 'cover' | 'drawing', any>;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NOWHERE = '00000000-0000-4000-8000-000000000001';
/** The natural key of a price line, for the batch every family's upsert goes through (`BaseRepository.upsertRows`). */
const LINE_KEY = { conflictTarget: ['priceListVersionId', 'code'] };
const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_B = '44444444-4444-4444-8444-444444444444';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	s = await import('../schema');
	({ withRequester, withAllTenants } = await import('@shared/base-classes/tenant-context'));
	({ VERSION_STATES, versionState } = await import('@shared/base-classes/versions'));
	({ knownErrorAnswer } = await import('@shared/known-errors'));
	const db = getTestDb();
	const { PriceListRepository } = await import('@gen/modules/price-lists/price-list.repository');
	const { PriceListVersionRepository } = await import('@gen/modules/price-list-versions/price-list-version.repository');
	const { PriceSectionRepository } = await import('@gen/modules/price-sections/price-section.repository');
	const { PriceLineRepository } = await import('@gen/modules/price-lines/price-line.repository');
	const { PriceRuleRepository } = await import('@gen/modules/price-rules/price-rule.repository');
	const { VolumeRuleRepository } = await import('@gen/modules/volume-rules/volume-rule.repository');
	const { SurveyRepository } = await import('@gen/modules/surveys/survey.repository');
	const { SurveyVersionRepository } = await import('@gen/modules/survey-versions/survey-version.repository');
	const { SurveyQuestionRepository } = await import('@gen/modules/survey-questions/survey-question.repository');
	const { TariffRepository } = await import('@gen/modules/tariffs/tariff.repository');
	const { TariffVersionRepository } = await import('@gen/modules/tariff-versions/tariff-version.repository');
	const { TariffRateRepository } = await import('@gen/modules/tariff-rates/tariff-rate.repository');
	const { HandbookRepository } = await import('@gen/modules/handbooks/handbook.repository');
	const { HandbookVersionRepository } = await import('@gen/modules/handbook-versions/handbook-version.repository');
	const { HandbookPageRepository } = await import('@gen/modules/handbook-pages/handbook-page.repository');
	const { HandbookNoteRepository } = await import('@gen/modules/handbook-notes/handbook-note.repository');
	const { HandbookAssetRepository } = await import('@gen/modules/handbook-assets/handbook-asset.repository');
	const { HandbookCoverRepository } = await import('@gen/modules/handbook-covers/handbook-cover.repository');
	const { HandbookDrawingRepository } = await import('@gen/modules/handbook-drawings/handbook-drawing.repository');
	const rule = new PriceRuleRepository(db);
	const asset = new HandbookAssetRepository(db);
	repos = {
		list: new PriceListRepository(db),
		version: new PriceListVersionRepository(db),
		section: new PriceSectionRepository(db),
		line: new PriceLineRepository(db),
		rule,
		volume: new VolumeRuleRepository(db, rule),
		survey: new SurveyRepository(db),
		surveyVersion: new SurveyVersionRepository(db),
		question: new SurveyQuestionRepository(db),
		tariff: new TariffRepository(db),
		tariffVersion: new TariffVersionRepository(db),
		tariffRate: new TariffRateRepository(db),
		handbook: new HandbookRepository(db),
		handbookVersion: new HandbookVersionRepository(db),
		page: new HandbookPageRepository(db),
		note: new HandbookNoteRepository(db),
		cover: new HandbookCoverRepository(db, asset),
		drawing: new HandbookDrawingRepository(db, asset),
	};
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
	withRequester({ userId: null, organizationId: null, tenantId }, fn);
const inA = <T>(fn: () => Promise<T>): Promise<T> => as(A, fn);
const asUser = <T>(userId: string, fn: () => Promise<T>): Promise<T> => withRequester({ userId, organizationId: null, tenantId: null }, fn);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a call came to: `ok`, an application error's code, or the driver's SQLSTATE. A deadlock is `40P01`. */
async function outcome(call: () => Promise<unknown>): Promise<string> {
	try {
		await call();
		return 'ok';
	} catch (err) {
		for (let e: any = err; e; e = e.cause) if (typeof e.code === 'string') return e.code;
		if ((err as { status?: number }).status === 404) return 'not_found';
		return (err as Error).message;
	}
}

/** A price list with one draft: two sections (one under the other), a line in one of them, a flat and a volume rule. */
async function seed(tenantId = A) {
	return as(tenantId, async () => {
		const db = getTestDb();
		const list = await repos.list.create({ name: 'Retail' });
		const [region] = await db.insert(s.price_regions).values({ priceListId: list.id, tenantId, name: 'North' }).returning();
		const [quoted, kept] = await db.insert(s.vendors).values([{ name: 'Quoted' }, { name: 'Kept' }]).returning();
		const draft = await repos.version.create({ priceListId: list.id, currency: 'EUR' });
		const top = await repos.section.create({ priceListVersionId: draft.id, title: 'Top' });
		const inner = await repos.section.create({ priceListVersionId: draft.id, title: 'Inner', parentId: top.id });
		const line = await repos.line.create({
			priceListVersionId: draft.id,
			code: 'A1',
			label: 'Bolt',
			number: 7,
			price: '10.00',
			priceSectionId: inner.id,
			priceRegionId: region!.id,
			quotedVendorId: quoted!.id,
		});
		const own = await repos.line.create({ priceListVersionId: draft.id, code: 'B2', price: '20.00', keptVendorId: kept!.id });
		const flat = await repos.rule.create({ priceLineId: line.id, rank: 1, kind: 'flat', note: 'net' });
		const volume = await repos.volume.create({ priceLineId: own.id, rank: 1, minQuantity: 10 });
		return { list, region: region!, quoted: quoted!, kept: kept!, draft, top, inner, line, own, flat, volume };
	});
}

/** Everything under a version, by meaning and not by id. */
async function contentOf(versionId: string) {
	const db = getTestDb();
	const { rows } = await db.execute<Record<string, unknown>>(sql`
		select l.code, l.label, l.number, l.price, sec.title as section, parent.title as section_parent, l.price_region_id, l.quoted_vendor_id,
			r.kind, r.note, r.deleted_at is not null as rule_deleted, v.min_quantity
		from price_lines l
		left join price_sections sec on sec.id = l.price_section_id and sec.price_list_version_id = l.price_list_version_id
		left join price_sections parent on parent.id = sec.parent_id and parent.price_list_version_id = l.price_list_version_id
		left join price_rules r on r.price_line_id = l.id
		left join volume_rules v on v.id = r.id
		where l.price_list_version_id = ${versionId}
		order by l.code, r.kind`);
	return rows;
}

/** What a version, its parts and their kinds ask for: the permission of whatever they are all parts of. */
const VERSION_WRITES = { holds: ['price_list.update', 'survey.update'] };

/** A generated service over this repository, with a bus that takes every event, so an update reads its row first. */
async function serviceOf(name: 'PriceListVersion' | 'PriceLine' | 'PriceRule' | 'VolumeRule' | 'SurveyQuestion', repository: unknown): Promise<any> {
	const stem = name.replace(/(?!^)([A-Z])/g, '-$1').toLowerCase();
	const service = acting(VERSION_WRITES, new ((await import(`@gen/modules/${stem}s/${stem}.service`))[`${name}Service`])(repository));
	service.eventBus = { publishMany: async () => undefined };
	return service;
}

const versionRow = async (id: string) => (await getTestDb().select().from(s.price_list_versions).where(eq(s.price_list_versions.id, id)))[0]!;

d('VERSION-1 — the states are the database’s', () => {
	test('every combination of columns that is no state is refused, and so is a second draft, waiting or live version', async () => {
		const db = getTestDb();
		const list = await inA(() => repos.list.create({ name: 'Raw' }));
		const at = new Date('2026-03-01T00:00:00Z');
		const later = new Date('2026-04-01T00:00:00Z');
		const insert = (values: Partial<typeof s.price_list_versions.$inferInsert>) =>
			outcome(() => db.insert(s.price_list_versions).values({ priceListId: list.id, tenantId: A, currency: 'EUR', ...values }));

		expect(await insert({ number: 1 })).toBe('23514'); // a numbered draft
		expect(await insert({ frozenAt: at })).toBe('23514'); // frozen without a number
		expect(await insert({ liveFrom: at })).toBe('23514'); // a live draft
		expect(await insert({ number: 1, frozenAt: at, liveUntil: at })).toBe('23514'); // ended, never begun
		expect(await insert({ number: 1, frozenAt: later, liveFrom: later, liveUntil: at })).toBe('23514'); // ended before it began

		expect(await insert({})).toBe('ok');
		expect(await insert({})).toBe('23505'); // a second draft
		expect(await insert({ number: 1, frozenAt: at, liveFrom: at, liveUntil: later })).toBe('ok');
		expect(await insert({ number: 1, frozenAt: at, liveFrom: at, liveUntil: later })).toBe('23505'); // the same number
		expect(await insert({ number: 2, frozenAt: at, liveFrom: at, liveUntil: later })).toBe('ok'); // any number of past ones
		expect(await insert({ number: 3, frozenAt: at, liveFrom: later })).toBe('ok');
		expect(await insert({ number: 4, frozenAt: at, liveFrom: later })).toBe('23505'); // a second live one
		expect(await insert({ number: 4, frozenAt: at })).toBe('ok'); // one waiting beside the live one
		expect(await insert({ number: 5, frozenAt: at })).toBe('23505'); // a second waiting one
	});

	test('the partial uniques in the database say what VERSION_STATES says, and every stored row is in one state', async () => {
		const db = getTestDb();
		const { rows } = await db.execute<Record<string, unknown>>(sql`select indexname, indexdef from pg_indexes where tablename = 'price_list_versions' and indexdef like '%WHERE%'`);
		const sqlName = { frozenAt: 'frozen_at', liveFrom: 'live_from', liveUntil: 'live_until' } as const;
		for (const state of ['draft', 'waiting', 'live'] as const) {
			const def = rows.find((r) => r['indexname'] === `price_list_versions_one_${state}_uniq`)?.['indexdef'] as string;
			const predicate = def.slice(def.indexOf('WHERE')).replace(/[()]/g, '');
			const expected = Object.entries(VERSION_STATES[state]).map(([c, is]) => `${sqlName[c as keyof typeof sqlName]} IS ${is === 'null' ? '' : 'NOT '}NULL`);
			expect(predicate).toBe(`WHERE ${expected.join(' AND ')}`);
		}

		const { draft } = await seed();
		expect(versionState(await versionRow(draft.id))).toBe('draft');
		await inA(() => repos.version.freeze(draft.id));
		expect(versionState(await versionRow(draft.id))).toBe('waiting');
		await inA(() => repos.version.goLive(draft.id));
		expect(versionState(await versionRow(draft.id))).toBe('live');
		await inA(() => repos.version.retire(draft.id));
		expect(versionState(await versionRow(draft.id))).toBe('past');
	});
});

d('VERSION-1 — a frozen version refuses every write, to it and under it', () => {
	/** `seed`, and a rule and a family child that are deleted in the draft: what a restore brings back. */
	const seedWithDeletedRule = async () => {
		const t = await seed();
		return inA(async () => ({
			...t,
			gone: await repos.rule.delete((await repos.rule.create({ priceLineId: t.own.id, rank: 5, kind: 'flat' })).id),
			goneChild: await repos.volume.delete((await repos.volume.create({ priceLineId: t.line.id, rank: 5, minQuantity: 5 })).id),
		}));
	};
	/** Every write a repository offers, on every row of the tree. */
	const writes = (t: Awaited<ReturnType<typeof seedWithDeletedRule>>): Record<string, () => Promise<unknown>> => ({
		'version: update': () => repos.version.update(t.draft.id, { currency: 'USD' }),
		'version: an empty update': () => repos.version.update(t.draft.id, {}),
		'version: label with another column': () => repos.version.update(t.draft.id, { label: 'Spring', currency: 'USD' }),
		'part: create': () => repos.line.create({ priceListVersionId: t.draft.id, code: 'C3', price: '1' }),
		'part: update': () => repos.line.update(t.line.id, { price: '11' }),
		'part: an empty update': () => repos.line.update(t.line.id, {}),
		'part: its own label': () => repos.line.update(t.line.id, { label: 'Nut' }),
		'part: its own number': () => repos.line.update(t.line.id, { number: 8 }),
		'part: a batch upsert, a row that is there and a new one': () =>
			repos.line.upsertRows([{ priceListVersionId: t.draft.id, code: 'A1', price: '98' }, { priceListVersionId: t.draft.id, code: 'D4', price: '1' }], LINE_KEY),
		'part: upsertByNaturalKey, a row that is there': () => repos.line.upsertByNaturalKey({ priceListVersionId: t.draft.id, code: 'A1', price: '99' }),
		'part: upsertByNaturalKey, a new row': () => repos.line.upsertByNaturalKey({ priceListVersionId: t.draft.id, code: 'Z9', price: '99' }),
		'part of a part: create': () => repos.rule.create({ priceLineId: t.line.id, rank: 2, kind: 'flat' }),
		'part of a part: update': () => repos.rule.update(t.flat.id, { note: 'gross' }),
		'part of a part: restore': () => repos.rule.restore(t.gone.id),
		'part of a part: soft delete': () => repos.rule.delete(t.flat.id),
		'family child: create': () => repos.volume.create({ priceLineId: t.line.id, rank: 3, minQuantity: 1 }),
		'family child: its own column': () => repos.volume.update(t.volume.id, { minQuantity: 99 }),
		'family child: its base’s column': () => repos.volume.update(t.volume.id, { note: 'x' }),
		'part of a part: upsertByNaturalKey, a row that is there': () => repos.rule.upsertByNaturalKey({ priceLineId: t.line.id, rank: 1, kind: 'flat', note: 'x' }),
		'family child: upsertByNaturalKey, a row that is there': () => repos.volume.upsertByNaturalKey({ priceLineId: t.own.id, rank: 1, minQuantity: 98 }),
		'family child: upsertByNaturalKey, a new row': () => repos.volume.upsertByNaturalKey({ priceLineId: t.line.id, rank: 9, minQuantity: 1 }),
		'family child: restore': () => repos.volume.restore(t.goneChild.id),
		'family child: delete': () => repos.volume.delete(t.volume.id),
		'part: delete': () => repos.line.delete(t.own.id),
		'version: delete': () => repos.version.delete(t.draft.id),
	});

	test('on a waiting and on a live version, each is refused and nothing moves', async () => {
		const t = await seedWithDeletedRule();
		await inA(() => repos.version.freeze(t.draft.id));
		for (const state of ['waiting', 'live'] as const) {
			if (state === 'live') await inA(() => repos.version.goLive(t.draft.id));
			const before = [await versionRow(t.draft.id), await contentOf(t.draft.id)];
			const outcomes: Record<string, string> = {};
			for (const [name, write] of Object.entries(writes(t))) outcomes[name] = await inA(() => outcome(write));
			expect(outcomes).toEqual(Object.fromEntries(Object.keys(outcomes).map((name) => [name, 'version_frozen'])));
			expect([await versionRow(t.draft.id), await contentOf(t.draft.id)]).toEqual(before);
		}
	});

	test('on the draft, each is accepted, and finds its row', async () => {
		const t = await seedWithDeletedRule();
		const outcomes: Record<string, string> = {};
		const found = (write: () => Promise<unknown>) => async () => {
			if ((await write()) === null) throw new Error('found no row');
		};
		for (const [name, write] of Object.entries(writes(t))) outcomes[name] = await inA(() => outcome(found(write)));
		expect(outcomes).toEqual(Object.fromEntries(Object.keys(outcomes).map((name) => [name, 'ok'])));
		expect(await versionRow(t.draft.id)).toBeUndefined();
	});

	test('the refusal names the version and what to do, as a 409', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.update(t.draft.id, { label: 'Spring' });
			await repos.version.publish(t.draft.id);
			const err: any = await repos.line.update(t.line.id, { price: '11' }).catch((e: unknown) => e);
			expect(err.status).toBe(409);
			expect(err.message).toBe(
				'Version 1 (Spring) is frozen: no price line in it can be added, changed or deleted. Make a new draft from it and change that.',
			);
			expect(err.details).toEqual({ entity: 'price_list_version', version: 1, state: 'live' });
		});
	});

	test('label alone can be written in every state; the operations’ columns in none', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			expect((await repos.version.update(t.draft.id, { label: 'Spring' })).label).toBe('Spring');
			expect((await repos.version.update(t.draft.id, { label: null })).label).toBeNull();
			for (const input of [{ number: 9 }, { frozenAt: null }, { liveFrom: new Date() }, { liveUntil: new Date(), label: 'x' }]) {
				expect(await outcome(() => repos.version.update(t.draft.id, input))).toBe('version_column');
				expect(await outcome(() => repos.version.create({ priceListId: t.list.id, currency: 'EUR', ...input }))).toBe('version_column');
			}
		});
	});

	test('a deleted row of a frozen version is not there, rather than frozen; and only a deleted one can be restored', async () => {
		const t = await seedWithDeletedRule();
		const service = await serviceOf('PriceRule', repos.rule);
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			expect(await repos.rule.update(t.gone.id, { note: 'x' })).toBeNull();
			expect(await repos.rule.delete(t.gone.id)).toBeNull();
			expect(await outcome(() => service.update(t.gone.id, { note: 'x' }))).toBe('not_found');
			expect(await outcome(() => service.delete(t.gone.id))).toBe('not_found');
			expect(await repos.volume.update(t.goneChild.id, { minQuantity: 6 })).toBeNull();
			expect(await repos.volume.update(t.goneChild.id, { note: 'x' })).toBeNull();
			expect(await repos.volume.delete(t.goneChild.id)).toBeNull();
			// The other way round for `restore`: a live row is the one that isn't there.
			expect(await repos.rule.restore(t.flat.id)).toBeNull();
			expect(await repos.volume.restore(t.volume.id)).toBeNull();
		});
	});

	test('a version of a deleted list is not there either, for its label as for the rest', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			await repos.list.delete(t.list.id);
			for (const input of [{ label: 'Spring' }, { currency: 'USD' }]) expect(await repos.version.update(t.draft.id, input)).toBeNull();
			expect(await repos.version.delete(t.draft.id)).toBeNull();
			expect(await repos.line.update(t.line.id, { price: '1' })).toBeNull();
		});
		expect((await versionRow(t.draft.id)).label).toBeNull();
	});

	test('a family child’s patch that deletes its base’s row and changes a column of its own writes both rows, under a draft', async () => {
		const t = await seed();
		const at = new Date('2026-05-01T00:00:00Z');
		expect(await inA(() => repos.volume.update(t.volume.id, { deletedAt: at, minQuantity: 42 }))).toMatchObject({ deletedAt: at, minQuantity: 42 });
		const db = getTestDb();
		expect((await db.select().from(s.price_rules).where(eq(s.price_rules.id, t.volume.id)))[0]!.deletedAt).toEqual(at);
		expect((await db.select().from(s.volume_rules).where(eq(s.volume_rules.id, t.volume.id)))[0]!.minQuantity).toBe(42);
	});

	test('another tenant’s frozen row is not there, rather than frozen', async () => {
		const t = await seed();
		await inA(() => repos.version.publish(t.draft.id));
		await as(B, async () => {
			expect(await repos.line.update(t.line.id, { price: '1' })).toBeNull();
			expect(await repos.line.delete(t.line.id)).toBeNull();
			// A create under it is refused by the key, as under any row of another tenant: no word of a version.
			expect(await outcome(() => repos.line.create({ priceListVersionId: t.draft.id, code: 'X', price: '1' }))).toBe('23503');
			expect(await outcome(() => repos.version.freeze(t.draft.id))).toBe('not_found');
			expect(await repos.version.findById(t.draft.id)).toBeNull();
		});
		expect(await contentOf(t.draft.id)).toHaveLength(2);
	});
});

d('VERSION-1 — an upsert changes only rows of the version it names (UPSERT-1)', () => {
	test('a batch with one row under a frozen version writes none of them', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			const next = await repos.version.draftFrom(t.draft.id);
			const before = [await contentOf(t.draft.id), await contentOf(next.id)];
			const batch = (last: string) => [
				{ priceListVersionId: next.id, code: 'A1', price: '50' },
				{ priceListVersionId: last, code: 'B2', price: '51' },
			];
			expect(await outcome(() => repos.line.upsertRows(batch(t.draft.id), LINE_KEY))).toBe('version_frozen');
			expect([await contentOf(t.draft.id), await contentOf(next.id)]).toEqual(before);
			expect(await outcome(() => repos.line.upsertRows(batch(next.id), LINE_KEY))).toBe('ok');
			const prices = async (id: string) => Object.fromEntries((await repos.line.findByPriceListVersionId(id)).map((l: any) => [l.code, Number(l.price)]));
			expect(await prices(next.id)).toMatchObject({ A1: 50, B2: 51 });
			expect(await contentOf(t.draft.id)).toEqual(before[0]!);
		});
	});

	test('a caller that catches the refusal goes on in its own transaction, and the version is free again', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			const next = await repos.version.draftFrom(t.draft.id);
			const row = (id: string, price: string) => ({ priceListVersionId: id, code: 'A1', price });
			await getTestDb().transaction(async (tx: any) => {
				await repos.line.upsertRows([row(next.id, '60')], LINE_KEY, tx);
				expect(await outcome(() => repos.line.upsertRows([{ ...row(next.id, '70'), code: 'B2' }, row(t.draft.id, '71')], LINE_KEY, tx))).toBe('version_frozen');
				// The savepoint let the frozen version go: somebody else can lock it while this transaction is open.
				expect(await outcome(() => getTestDb().transaction((other: any) => other.execute(sql`select 1 from price_list_versions where id = ${t.draft.id} for update nowait`)))).toBe('ok');
				await repos.line.upsertRows([{ ...row(next.id, '80'), code: 'C3' }], LINE_KEY, tx);
			});
			const prices = Object.fromEntries((await repos.line.findByPriceListVersionId(next.id)).map((l: any) => [l.code, Number(l.price)]));
			expect(prices).toMatchObject({ A1: 60, C3: 80 });
			expect(prices.B2).not.toBe(70);
		});
	});

	const PAGE_KEY = ['handbookVersionId', 'slug'] as const;
	const NOTE_KEY = ['handbookPageId', 'code'] as const;
	const VERSION_KEY = ['handbookId', 'code', 'number'] as const;

	/** A handbook with a version that has one page with one note; a draft, unless `publish` puts it in force. */
	const handbook = async (code: string, publish = false) => {
		const owner = await repos.handbook.create({ title: code });
		const version = await repos.handbookVersion.create({ handbookId: owner.id, code });
		const page = await repos.page.create({ handbookVersionId: version.id, slug: 'intro', body: 'Hello' });
		await repos.note.create({ handbookPageId: page.id, code: 'N1', text: 'first' });
		if (publish) await repos.handbookVersion.publish(version.id);
		return { owner, version, page };
	};
	const versionsOf = (id: string) => getTestDb().select().from(s.handbook_versions).where(eq(s.handbook_versions.handbookId, id)).orderBy(s.handbook_versions.createdAt);

	test('a version’s own row: a key without its owner could take another handbook’s draft, so it is refused, and not offered', async () => {
		await inA(async () => {
			// The table has a unique the key fits, so without the refusal Postgres would find the draft and move it.
			const mine = await handbook('staff');
			const other = await repos.handbook.create({ title: 'other' });
			const input = { handbookId: other.id, code: 'staff' };
			const key = { conflictTarget: ['code', 'number'], emptyValuesEqual: true };
			expect(await outcome(() => repos.handbookVersion.upsertRows([input], key))).toContain("names 'handbookId'");
			expect(await outcome(() => repos.handbookVersion.upsertRow(input, key))).toContain("names 'handbookId'");
			const offered = await outcome(() => repos.handbookVersion.upsertMany([input], ['code', 'number']));
			expect(offered).toContain('(code, number) is not a unique it can upsert on.');
			expect(offered).toContain('(handbookId, code, number)');
			expect(await versionsOf(mine.owner.id)).toHaveLength(1);
			expect(await versionsOf(other.id)).toEqual([]);
		});
	});

	test('with its owner in the key, an upsert of a version finds that handbook’s own draft, and never a frozen one', async () => {
		await inA(async () => {
			const [mine, theirs] = [await handbook('staff'), await handbook('field')];
			const upsert = (id: string, intro: string) => repos.handbookVersion.upsertMany([{ handbookId: id, code: 'staff', intro }], VERSION_KEY);
			expect(await upsert(mine.owner.id, 'one')).toMatchObject([{ id: mine.version.id, intro: 'one', number: null }]);
			// The other handbook, naming the code this one's draft has: refused by the table's own unique, and nothing moves.
			expect(await outcome(() => upsert(theirs.owner.id, 'x'))).toBe('23505');
			expect(await versionsOf(theirs.owner.id)).toMatchObject([{ id: theirs.version.id, code: 'field', intro: null }]);
			expect(await versionsOf(mine.owner.id)).toMatchObject([{ id: mine.version.id, intro: 'one' }]);

			// Frozen, it has a number, and the key's empty one is not it: the upsert makes the next draft.
			await repos.handbookVersion.publish(mine.version.id);
			const [frozen] = await versionsOf(mine.owner.id);
			const [next] = await upsert(mine.owner.id, 'two');
			expect(next.id).not.toBe(mine.version.id);
			expect(await versionsOf(mine.owner.id)).toMatchObject([frozen, { id: next.id, intro: 'two', number: null, frozenAt: null }]);
			// `number` is the operations', in an upsert too: nobody can name a frozen version by it.
			expect(await outcome(() => repos.handbookVersion.upsertMany([{ handbookId: mine.owner.id, code: 'staff', number: 1, intro: 'x' }], VERSION_KEY))).toBe('version_column');
			expect((await versionsOf(mine.owner.id))[0]).toEqual(frozen);
		});
	});

	for (const [ends, outcomeOf] of [
		['commits', 'the frozen version is left alone, and the upsert makes a new draft'],
		['rolls back', 'the draft is still one, and is updated'],
	] as const) {
		test(`a freeze of that draft in flight ${ends}: the upsert waits for it, then ${outcomeOf}`, async () => {
			const { owner, version } = await inA(() => handbook('staff'));
			let end!: () => void;
			const open = new Promise<void>((resolve) => (end = resolve));
			let ready!: () => void;
			const reached = new Promise<void>((resolve) => (ready = resolve));
			const undone = new Error('undone');
			const freeze = inA(() =>
				getTestDb().transaction(async (tx: any) => {
					await repos.handbookVersion.freeze(version.id, tx);
					ready();
					await open;
					if (ends === 'rolls back') throw undone;
				}),
			).catch((e: unknown) => e);
			try {
				await reached;
				let settled = false;
				const upsert = inA(() => repos.handbookVersion.upsertMany([{ handbookId: owner.id, code: 'staff', intro: 'late' }], VERSION_KEY)).finally(() => (settled = true));
				await sleep(150);
				expect(settled).toBe(false);
				end();
				expect(await freeze).toBe(ends === 'commits' ? undefined : undone);
				const [written] = (await upsert) as any[];
				const now = await versionsOf(owner.id);
				if (ends === 'commits') {
					expect(written.id).not.toBe(version.id);
					expect(now).toMatchObject([{ id: version.id, number: 1, intro: null }, { id: written.id, number: null, intro: 'late' }]);
				} else {
					expect(now).toMatchObject([{ id: version.id, number: null, frozenAt: null, intro: 'late' }]);
				}
				expect(now).toHaveLength(ends === 'commits' ? 2 : 1);
			} finally {
				end();
			}
		});
	}

	test('a frozen version by its id and its owner: the key says whose it is and not that it is a draft, so it is refused', async () => {
		await inA(async () => {
			const t = await handbook('staff', true);
			const before = await versionsOf(t.owner.id);
			// The page's `match:` gives the version's table a unique over these two, so without the refusal Postgres updates the row.
			const input = { id: t.version.id, handbookId: t.owner.id, code: 'changed', intro: 'changed' };
			const key = { conflictTarget: ['id', 'handbookId'] };
			for (const upsert of [() => repos.handbookVersion.upsertRows([input], key), () => repos.handbookVersion.upsertRow(input, key)]) {
				expect(await outcome(upsert)).toContain("Upsert on a unique that names 'handbookId' and 'number'");
			}
			expect(await versionsOf(t.owner.id)).toEqual(before);
		});
	});

	test('a row that is there under a frozen version is refused and left as it was: a part, and a part of a part', async () => {
		await inA(async () => {
			const t = await handbook('staff', true);
			const everything = async () => [await getTestDb().select().from(s.handbook_pages), await getTestDb().select().from(s.handbook_notes)];
			const before = await everything();
			const page = { handbookVersionId: t.version.id, slug: 'intro', body: 'Changed' };
			const note = { handbookPageId: t.page.id, code: 'N1', text: 'changed' };
			for (const upsert of [
				() => repos.page.upsertByNaturalKey(page),
				() => repos.page.upsertMany([page], PAGE_KEY),
				() => repos.note.upsertByNaturalKey(note),
				() => repos.note.upsertMany([note], NOTE_KEY),
			]) {
				expect(await outcome(upsert)).toBe('version_frozen');
			}
			expect(await everything()).toEqual(before);
			// The same calls under a draft change the row that is there, and add none.
			const next = await repos.handbookVersion.draftFrom(t.version.id);
			const [copy] = await repos.page.findByHandbookVersionId(next.id);
			expect(await repos.page.upsertMany([{ ...page, handbookVersionId: next.id }], PAGE_KEY)).toMatchObject([{ id: copy.id, body: 'Changed' }]);
			expect((await repos.note.upsertByNaturalKey({ ...note, handbookPageId: copy.id })).created).toBe(false);
		});
	});

	test('every unique the tables have, tried as an upsert’s key on every row that is there: no frozen version changes, and none gains a row', async () => {
		// Uniques come from more than the author: another table's `match:` asks for one over (id, <the owner's key>), a tenant pin
		// for one over (id, tenant). So they are read from the database, and each is tried with every row above to name.
		const book = async (tenantId: string) =>
			as(tenantId, async () => {
				const [staff, field] = [await handbook('staff', true), await handbook('field')];
				await repos.handbookVersion.draftFrom(staff.version.id);
				return [staff, field];
			});
		await book(A);
		await asUser(USER_A, async () => {
			for (const title of ['Pulse', 'Exit']) {
				const owner = await repos.survey.create({ title });
				const version = await repos.surveyVersion.create({ surveyId: owner.id, intro: title });
				await repos.question.create({ surveyVersionId: version.id, code: 'Q1' });
				if (title === 'Pulse') await repos.surveyVersion.publish(version.id).then(() => repos.surveyVersion.draftFrom(version.id));
			}
		});

		const db = getTestDb();
		const trees = [
			{
				callers: [inA, (fn: () => Promise<void>) => inA(() => withAllTenants(fn))],
				tables: [
					{ repo: repos.handbookVersion, table: s.handbook_versions, above: s.handbooks, key: 'handbookId' },
					{ repo: repos.page, table: s.handbook_pages, above: s.handbook_versions, key: 'handbookVersionId' },
					{ repo: repos.note, table: s.handbook_notes, above: s.handbook_pages, key: 'handbookPageId' },
				],
				frozen: sql`select v as version, p as page, n as note from handbook_versions v left join handbook_pages p on p.handbook_version_id = v.id
					left join handbook_notes n on n.handbook_page_id = p.id where v.frozen_at is not null order by v.id, p.id, n.id`,
			},
			{
				callers: [(fn: () => Promise<void>) => asUser(USER_A, fn)],
				tables: [
					{ repo: repos.surveyVersion, table: s.survey_versions, above: s.surveys, key: 'surveyId' },
					{ repo: repos.question, table: s.survey_questions, above: s.survey_versions, key: 'surveyVersionId' },
				],
				frozen: sql`select v as version, q as question from survey_versions v left join survey_questions q on q.survey_version_id = v.id
					where v.frozen_at is not null order by v.id, q.id`,
			},
		];
		const operations = new Set(['number', 'frozenAt', 'liveFrom', 'liveUntil', 'createdAt', 'updatedAt']);
		const undo = new Error('undo');
		const wrong = new Set<string>();
		let [tries, accepted] = [0, 0];
		for (const { callers, tables, frozen } of trees) {
			const contentOfFrozen = async (on: any) => JSON.stringify((await on.execute(frozen)).rows);
			const before = await contentOfFrozen(db);
			for (const { repo, table, above, key } of tables) {
				const columns = getColumns(table) as Record<string, { name: string }>;
				const propOf = new Map(Object.entries(columns).map(([prop, column]) => [column.name, prop]));
				const { rows: uniques } = await db.execute<{ names: string[] }>(sql`
					select array(select a.attname::text from unnest(i.indkey::int2[]) with ordinality k(n, at) join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.n order by k.at) as names
					from pg_index i where i.indrelid = ${getTableName(table)}::regclass and i.indisunique and 0 <> all(i.indkey::int2[])`);
				expect(uniques.length).toBeGreaterThan(1);
				const [there, owners] = [await db.select().from(table), await db.select().from(above)];
				for (const { names } of uniques) {
					const conflictTarget = names.map((name) => propOf.get(name)!).filter((prop) => prop !== 'tenantId');
					// A value the key doesn't hold, so that a row it finds is seen to change.
					const mark = Object.keys(columns).find((prop) => ['intro', 'body', 'text', 'label'].includes(prop) && !conflictTarget.includes(prop));
					for (const row of there as Array<Record<string, unknown>>) {
						for (const owner of owners as Array<{ id: string }>) {
							for (const emptyValuesEqual of [true, false]) {
								for (const caller of callers) {
									tries += 1;
									const input = { ...Object.fromEntries(Object.entries(row).filter(([prop]) => !operations.has(prop))), [key]: owner.id, ...(mark ? { [mark]: 'taken' } : {}) };
									await db
										.transaction(async (tx: any) => {
											await caller(() => repo.upsertRows([input], { conflictTarget, emptyValuesEqual }, tx)).then(
												async () => {
													accepted += 1;
													if ((await contentOfFrozen(tx)) !== before) wrong.add(`${getTableName(table)} (${conflictTarget.join(', ')})`);
												},
												() => undefined,
											);
											throw undo;
										})
										.catch((err: unknown) => {
											if (err !== undo) throw err;
										});
								}
							}
						}
					}
				}
			}
		}
		expect([...wrong]).toEqual([]);
		// Enough of them went through for the line above to mean something.
		expect(accepted).toBeGreaterThan(20);
		expect(tries).toBeGreaterThan(300);
	}, 60_000);

	test('a key that does not name the version is refused, whatever the rows say', async () => {
		const t = await seed();
		const said = await inA(() => outcome(() => repos.line.upsertRows([{ priceListVersionId: t.draft.id, code: 'A1', price: '1' }], { conflictTarget: ['code'] })));
		expect(said).toBe(
			"PriceLineRepository: an upsert on (code) is refused under a version, because it could change a row of another version, " +
				"frozen or not. Upsert on a unique that names 'priceListVersionId', or update the rows by id.",
		);
	});
});

d('VERSION-1 — a row stays in its version', () => {
	test('a move within a version is accepted; one to another version, or of a version to another owner, is not', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			const next = await repos.version.draftFrom(t.draft.id);
			const lines = await repos.line.findByPriceListVersionId(next.id);
			const [a, b] = [lines.find((l: any) => l.code === 'A1'), lines.find((l: any) => l.code === 'B2')];
			const [rule] = await repos.rule.findByPriceLineId(a.id);
			// The other line has a rule of rank 1 already.
			expect((await repos.rule.update(rule.id, { priceLineId: b.id, rank: 2 })).priceLineId).toBe(b.id);

			// Out of the draft, into the frozen version: a line by its own key, a rule by its line's.
			expect(await outcome(() => repos.line.update(a.id, { priceListVersionId: t.draft.id }))).toBe('version_moved');
			expect(await outcome(() => repos.rule.update(rule.id, { priceLineId: t.line.id }))).toBe('version_moved');
			// The key it already has is no move, however it is spelled.
			expect(await outcome(() => repos.line.update(a.id, { priceListVersionId: next.id.toUpperCase(), price: '12' }))).toBe('ok');

			const other = await repos.list.create({ name: 'Other' });
			expect(await outcome(() => repos.version.update(next.id, { priceListId: other.id }))).toBe('version_moved');
			expect(await outcome(() => repos.version.update(next.id, { priceListId: t.list.id, currency: 'USD' }))).toBe('ok');
		});
	});

	/** Every write that names a row of the tree by a key that cascades, naming `section` and saved under `draft`. */
	const references = (t: { draft: { id: string }; line: any; inner: any }, section: string): Record<string, () => Promise<unknown>> => ({
		'part: create': () => repos.line.create({ priceListVersionId: t.draft.id, code: 'C3', price: '1', priceSectionId: section }),
		'part: update': () => repos.line.update(t.line.id, { priceSectionId: section }),
		'part: a batch upsert': () => repos.line.upsertRows([{ priceListVersionId: t.draft.id, code: 'D4', price: '1', priceSectionId: section }], LINE_KEY),
		'part: upsertByNaturalKey, a row that is there': () =>
			repos.line.upsertByNaturalKey({ priceListVersionId: t.draft.id, code: 'A1', price: '1', priceSectionId: section }),
		'part: upsertByNaturalKey, a new row': () => repos.line.upsertByNaturalKey({ priceListVersionId: t.draft.id, code: 'Z9', price: '1', priceSectionId: section }),
		'a tree inside one table: create': () => repos.section.create({ priceListVersionId: t.draft.id, title: 'New', parentId: section }),
		'a tree inside one table: update': () => repos.section.update(t.inner.id, { parentId: section }),
	});
	const outcomesOf = async (calls: Record<string, () => Promise<unknown>>) => {
		const got: Record<string, string> = {};
		for (const [name, call] of Object.entries(calls)) got[name] = await inA(() => outcome(call));
		return got;
	};
	const all = (calls: Record<string, unknown>, what: string) => Object.fromEntries(Object.keys(calls).map((name) => [name, what]));

	test('a row can’t refer to a row of another list’s version, so an edit of that one’s draft deletes nothing here', async () => {
		const mine = await seed();
		const theirs = await seed();
		const across = references(mine, theirs.top.id);
		expect(await outcomesOf(across)).toEqual(all(across, '23503'));
		await inA(async () => {
			await repos.version.publish(mine.draft.id);
			const before = await contentOf(mine.draft.id);
			expect(before).toHaveLength(2);
			await repos.section.delete(theirs.top.id);
			expect(await contentOf(mine.draft.id)).toEqual(before);
		});
		// Another tenant's row is refused too: the plain key would accept it.
		const foreign = await seed(B);
		const t = await seed();
		expect(await inA(() => outcome(() => repos.line.update(t.line.id, { priceSectionId: foreign.top.id })))).toBe('23503');
		expect(await inA(() => outcome(() => repos.section.create({ priceListVersionId: t.draft.id, title: 'New', parentId: foreign.top.id })))).toBe('23503');
	});

	test('nor, inside one list, to a row of the frozen version its draft came from', async () => {
		const t = await seed();
		await inA(() => repos.version.publish(t.draft.id));
		const { draft, line, sections } = await inA(async () => {
			const next = await repos.version.draftFrom(t.draft.id);
			const lines = await repos.line.findByPriceListVersionId(next.id);
			const copies = await getTestDb().select().from(s.price_sections).where(eq(s.price_sections.priceListVersionId, next.id));
			return { draft: next, line: lines.find((l: any) => l.code === 'A1'), sections: copies };
		});
		const [top, inner] = [sections.find((x: any) => x.title === 'Top')!, sections.find((x: any) => x.title === 'Inner')!];
		const back = references({ draft, line, inner }, t.top.id);
		expect(await outcomesOf(back)).toEqual(all(back, 'version_reference'));
		const err: any = await inA(() => repos.line.update(line.id, { priceSectionId: t.top.id }).catch((e: unknown) => e));
		expect(err.status).toBe(409);
		expect(err.message).toBe("This price line can't refer to a price section of another version (priceSectionId). Name one of its own version.");
		// The same writes, naming a row of the draft itself; and a reference cleared, or to a row that isn't there.
		const own = references({ draft, line, inner }, top.id);
		expect(await outcomesOf(own)).toEqual(all(own, 'ok'));
		expect(await inA(() => outcome(() => repos.line.update(line.id, { priceSectionId: null })))).toBe('ok');
		expect(await inA(() => outcome(() => repos.line.update(line.id, { priceSectionId: NOWHERE })))).toBe('23503');
	});
});

d('VERSION-1 — a refusal says nothing about a row the caller can’t see', () => {
	/** What a call answers, whole: its value, or the status and body every HTTP layer sends for its error, the id masked. */
	async function answer(call: (id: string) => Promise<unknown>, id: string): Promise<unknown> {
		try {
			return { ok: (await call(id)) ?? null };
		} catch (err) {
			const known = knownErrorAnswer(err);
			// A key an upsert can't take is the program's mistake, and has no HTTP answer of its own.
			const { message } = err as Error;
			if (known === null && message.includes('is refused under a version')) return { thrown: message.replaceAll(id, '<id>') };
			if (known === null) throw err;
			return { status: known.status, body: JSON.parse(JSON.stringify(known.body).replaceAll(id, '<id>')) };
		}
	}

	/** Each call, naming a row that is there and hidden, answers as it does for an id that names no row. */
	async function sameAsNothing(calls: Record<string, [hidden: string, call: (id: string) => Promise<unknown>]>) {
		const said: Record<string, any> = {};
		for (const [name, [hidden, call]] of Object.entries(calls)) {
			const theirs = await answer(call, hidden);
			expect({ [name]: theirs }).toEqual({ [name]: await answer(call, NOWHERE) });
			said[name] = theirs;
		}
		return said;
	}

	const operations = (repo: any, id: string): Record<string, [string, (id: string) => Promise<unknown>]> => ({
		...Object.fromEntries(
			['draftFrom', 'freeze', 'goLive', 'publish', 'withdraw', 'retire'].map((op) => [op, [id, (x: string) => repo[op](x)]]),
		),
		lockDraft: [id, (x) => getTestDb().transaction((tx: any) => repo.lockDraft(x, tx))],
	});

	/** One user's survey, with a published version and a draft, a question in each. */
	const survey = (userId: string) =>
		asUser(userId, async () => {
			const owner = await repos.survey.create({ title: 'Pulse' });
			const first = await repos.surveyVersion.create({ surveyId: owner.id, intro: 'Hello', label: 'Spring' });
			const question = await repos.question.create({ surveyVersionId: first.id, code: 'Q1' });
			await repos.surveyVersion.publish(first.id);
			const draft = await repos.surveyVersion.draftFrom(first.id);
			const [inDraft] = await repos.question.findBySurveyVersionId(draft.id);
			return { owner, frozen: first, question, draft, inDraft };
		});

	test('another user’s survey: reads, writes and operations', async () => {
		const hidden = await survey(USER_A);
		const mine = await survey(USER_B);
		const rows = () => getTestDb().select().from(s.survey_questions).orderBy(s.survey_questions.id);
		const before = await rows();
		const under = (id: string) => ({ surveyVersionId: id, code: 'Q9' });
		const refer = (id: string) => ({ surveyVersionId: mine.draft.id, code: 'Q9', followsId: id });
		const said = await asUser(USER_B, () =>
			sameAsNothing({
				'read a version': [hidden.frozen.id, (id) => repos.surveyVersion.findById(id)],
				'read a question': [hidden.question.id, (id) => repos.question.findById(id)],
				'a version of the survey': [hidden.owner.id, (id) => repos.surveyVersion.create({ surveyId: id, intro: 'x' })],
				'a draft moved to the survey': [hidden.owner.id, (id) => repos.surveyVersion.update(mine.draft.id, { surveyId: id })],
				'a question under the frozen version': [hidden.frozen.id, (id) => repos.question.create(under(id))],
				'a question under the draft': [hidden.draft.id, (id) => repos.question.create(under(id))],
				'a batch upsert under the frozen version': [hidden.frozen.id, (id) => repos.question.upsertRows([under(id)], { conflictTarget: ['surveyVersionId', 'code'] })],
				'upsertByNaturalKey under it': [hidden.frozen.id, (id) => repos.question.upsertByNaturalKey(under(id))],
				'a question moved under it': [hidden.frozen.id, (id) => repos.question.update(mine.inDraft.id, { surveyVersionId: id })],
				'a reference on create': [hidden.question.id, (id) => repos.question.create(refer(id))],
				'a reference on update': [hidden.question.id, (id) => repos.question.update(mine.inDraft.id, { followsId: id })],
				'a reference on upsert': [hidden.inDraft.id, (id) => repos.question.upsertByNaturalKey(refer(id))],
				'update the frozen version': [hidden.frozen.id, (id) => repos.surveyVersion.update(id, { intro: 'x' })],
				'label it': [hidden.frozen.id, (id) => repos.surveyVersion.update(id, { label: 'x' })],
				'update its question': [hidden.question.id, (id) => repos.question.update(id, { code: 'x' })],
				'delete its question': [hidden.question.id, (id) => repos.question.delete(id)],
				'delete it': [hidden.frozen.id, (id) => repos.surveyVersion.delete(id)],
				...operations(repos.surveyVersion, hidden.frozen.id),
			}),
		);
		expect(said['read a version']).toEqual({ ok: null });
		expect(said['a question under the frozen version']).toMatchObject({ status: 422, body: { code: 'foreign_key_violation', fields: 'surveyVersionId' } });
		expect(said['a reference on create']).toMatchObject({ status: 422, body: { code: 'foreign_key_violation', fields: 'followsId' } });
		expect(said['publish'].status).toBe(404);
		expect(await rows()).toEqual(before);
	});

	test('an update that names an owner the caller can’t read says that, whatever its own version’s state, and nothing of a version', async () => {
		const hidden = await survey(USER_A);
		const mine = await survey(USER_B);
		const theirs = await seed(A);
		const own = await seed(B);
		await as(B, () => repos.version.publish(own.draft.id));
		const questions = await serviceOf('SurveyQuestion', repos.question);
		const volumes = await serviceOf('VolumeRule', repos.volume);
		for (const [by, question, volume] of [['the repository', repos.question, repos.volume], ['a service with events', questions, volumes]] as const) {
			const asB = await asUser(USER_B, () =>
				sameAsNothing({
					[`${by}: a question of a frozen version`]: [hidden.frozen.id, (id) => question.update(mine.question.id, { surveyVersionId: id })],
					[`${by}: a question of a draft`]: [hidden.frozen.id, (id) => question.update(mine.inDraft.id, { surveyVersionId: id })],
				}),
			);
			const inB = await as(B, () =>
				sameAsNothing({ [`${by}: a family child of a frozen version, by its base’s key`]: [theirs.line.id, (id) => volume.update(own.volume.id, { priceLineId: id })] }),
			);
			for (const [name, said] of Object.entries({ ...asB, ...inB })) expect([name, said.status]).toEqual([name, 422]);
			// And a row that isn't there is not found, whatever the update names.
			const missing = await asUser(USER_B, () => answer((id) => question.update(id, { surveyVersionId: hidden.frozen.id }), NOWHERE));
			expect(missing).toEqual(question === repos.question ? { ok: null } : expect.objectContaining({ status: 404 }));
		}
	});

	test('another tenant’s price list: writes and operations', async () => {
		const hidden = await seed(A);
		await inA(async () => {
			await repos.version.update(hidden.draft.id, { label: 'Spring' });
			await repos.version.publish(hidden.draft.id);
			await repos.version.draftFrom(hidden.draft.id);
		});
		const mine = await seed(B);
		const under = (id: string) => ({ priceListVersionId: id, code: 'Z9', price: '1' });
		const refer = (id: string) => ({ priceListVersionId: mine.draft.id, code: 'Z9', price: '1', priceSectionId: id });
		const said = await as(B, () =>
			sameAsNothing({
				'a version of the list': [hidden.list.id, (id) => repos.version.create({ priceListId: id, currency: 'EUR' })],
				'a draft moved to the list': [hidden.list.id, (id) => repos.version.update(mine.draft.id, { priceListId: id })],
				'a line under the frozen version': [hidden.draft.id, (id) => repos.line.create(under(id))],
				'upsertByNaturalKey under it': [hidden.draft.id, (id) => repos.line.upsertByNaturalKey(under(id))],
				'a line moved under it': [hidden.draft.id, (id) => repos.line.update(mine.line.id, { priceListVersionId: id })],
				'a rule under its line': [hidden.line.id, (id) => repos.rule.create({ priceLineId: id, rank: 1, kind: 'flat' })],
				'a rule moved under its line': [hidden.line.id, (id) => repos.rule.update(mine.flat.id, { priceLineId: id })],
				'a family child under its line': [hidden.line.id, (id) => repos.volume.create({ priceLineId: id, rank: 1, minQuantity: 1 })],
				'a reference on create': [hidden.top.id, (id) => repos.line.create(refer(id))],
				'a reference on update': [hidden.top.id, (id) => repos.line.update(mine.line.id, { priceSectionId: id })],
				'a reference on upsert': [hidden.top.id, (id) => repos.line.upsertByNaturalKey(refer(id))],
				'a reference inside one table': [hidden.top.id, (id) => repos.section.update(mine.inner.id, { parentId: id })],
				'delete its line': [hidden.line.id, (id) => repos.line.delete(id)],
				...operations(repos.version, hidden.draft.id),
			}),
		);
		expect(said['a line under the frozen version'].status).toBe(422);
		expect(said['a reference on update']).toMatchObject({ status: 422, body: { fields: 'priceSectionId' } });
		expect(await contentOf(hidden.draft.id)).toHaveLength(2);
	});

	test('another tenant’s handbook: a batch upsert under its frozen version, one level down, and on the version itself', async () => {
		const book = (tenantId: string, publish: boolean) =>
			as(tenantId, async () => {
				const owner = await repos.handbook.create({ title: 'Staff' });
				const version = await repos.handbookVersion.create({ handbookId: owner.id, code: 'staff' });
				const page = await repos.page.create({ handbookVersionId: version.id, slug: 'intro', body: 'Hello' });
				if (publish) await repos.handbookVersion.publish(version.id);
				return { owner, version, page };
			});
		const [frozen, draft, mine] = [await book(A, true), await book(A, false), await book(B, false)];
		const page = (id: string) => ({ handbookVersionId: id, slug: 'intro', body: 'x' });
		const note = (id: string) => ({ handbookPageId: id, code: 'N1', text: 'x' });
		const version = (id: string) => ({ handbookId: id, code: 'staff', intro: 'x' });
		const said = await as(B, () =>
			sameAsNothing({
				'pages under its frozen version': [frozen.version.id, (id) => repos.page.upsertMany([page(mine.version.id), page(id)], ['handbookVersionId', 'slug'])],
				'notes under its page': [frozen.page.id, (id) => repos.note.upsertMany([note(mine.page.id), note(id)], ['handbookPageId', 'code'])],
				'a version of a handbook that has a draft': [draft.owner.id, (id) => repos.handbookVersion.upsertMany([version(id)], ['handbookId', 'code', 'number'])],
				'a version by a key without the handbook': [
					draft.owner.id,
					(id) => repos.handbookVersion.upsertRows([version(id)], { conflictTarget: ['code', 'number'], emptyValuesEqual: true }),
				],
			}),
		);
		expect(said['pages under its frozen version']).toMatchObject({ status: 422, body: { code: 'foreign_key_violation' } });
		expect(said['notes under its page'].status).toBe(422);
		expect(said['a version of a handbook that has a draft'].status).toBe(422);
		expect(said['a version by a key without the handbook'].thrown).toContain("names 'handbookId'");
	});

	test('a deleted price list: a line added under its frozen version, by its own tenant', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			await repos.list.delete(t.list.id);
			const said = await sameAsNothing({
				'a line under it': [t.draft.id, (id) => repos.line.create({ priceListVersionId: id, code: 'Z9', price: '1' })],
			});
			expect(said['a line under it'].status).toBe(422);
		});
	});

	test('an owner nothing hides but its tenant: its versions, though it has a draft, and rates, though one has that code', async () => {
		const tariff = (tenantId: string) =>
			as(tenantId, async () => {
				const owner = await repos.tariff.create({ name: 'Peak' });
				const draft = await repos.tariffVersion.create({ tariffId: owner.id, rate: 1 });
				return { owner, draft, rate: await repos.tariffRate.create({ tariffVersionId: draft.id, code: 'R1' }) };
			});
		const hidden = await tariff(A);
		const mine = await tariff(B);
		const said = await as(B, () =>
			sameAsNothing({
				'a version of the tariff': [hidden.owner.id, (id) => repos.tariffVersion.create({ tariffId: id, rate: 2 })],
				'a draft moved to it': [hidden.owner.id, (id) => repos.tariffVersion.update(mine.draft.id, { tariffId: id })],
				'a rate with a code its version has': [hidden.draft.id, (id) => repos.tariffRate.create({ tariffVersionId: id, code: 'R1' })],
				'a rate moved there': [hidden.draft.id, (id) => repos.tariffRate.update(mine.rate.id, { tariffVersionId: id })],
				...operations(repos.tariffVersion, hidden.draft.id),
			}),
		);
		expect(said['a version of the tariff']).toMatchObject({ status: 422, body: { code: 'foreign_key_violation', fields: 'tariffId' } });
		expect(said['a draft moved to it']).toMatchObject({ status: 409, body: { code: 'version_moved' } });
		expect(said['a rate with a code its version has']).toMatchObject({ status: 422, body: { fields: 'tariffVersionId' } });
		// To a caller who can see it, the draft that is there is named.
		expect(await inA(() => outcome(() => repos.tariffVersion.create({ tariffId: hidden.owner.id, rate: 2 })))).toBe('23505');
	});
});

d('VERSION-1 — writers and a freeze at once', () => {
	const unreleased = new Set<() => void>();
	// A test that fails half-way must not leave a transaction open: the next one's TRUNCATE would wait for it for ever.
	afterEach(() => {
		for (const release of unreleased) release();
		unreleased.clear();
	});

	/** Run `hold` in a transaction kept open until `release`, so another writer meets it half-way. */
	function held(hold: (tx: any) => Promise<unknown>) {
		let release!: () => void;
		const open = new Promise<void>((resolve) => (release = resolve));
		unreleased.add(release);
		let ready!: () => void;
		const reached = new Promise<void>((resolve) => (ready = resolve));
		const done = inA(() =>
			getTestDb().transaction(async (tx) => {
				await hold(tx);
				ready();
				await open;
			}),
		);
		return { release, reached, done };
	}

	test('a part update in flight: the freeze waits for it, and freezes what it wrote', async () => {
		const t = await seed();
		// An UPDATE, not an insert: an insert's foreign key would hold the freeze back by itself and prove nothing.
		const writer = held((tx) => repos.line.update(t.line.id, { price: '11.00' }, tx));
		await writer.reached;
		let frozen = false;
		const freeze = inA(() => repos.version.freeze(t.draft.id)).then(() => (frozen = true));
		await sleep(150);
		expect(frozen).toBe(false);
		writer.release();
		await writer.done;
		await freeze;
		expect((await contentOf(t.draft.id))[0]!['price']).toBe('11.00');
	});

	test('a freeze in flight: each write waits for it, then is refused', async () => {
		const t = await seed();
		const freezer = held((tx) => repos.version.freeze(t.draft.id, tx));
		await freezer.reached;
		const writes = [
			() => repos.line.update(t.line.id, { price: '99' }),
			() => repos.line.create({ priceListVersionId: t.draft.id, code: 'LATE', price: '1' }),
			() => repos.volume.update(t.volume.id, { minQuantity: 99 }),
			() => repos.rule.delete(t.flat.id),
			() => repos.line.upsertByNaturalKey({ priceListVersionId: t.draft.id, code: 'A1', price: '98' }),
			() => repos.line.upsertRows([{ priceListVersionId: t.draft.id, code: 'B2', price: '97' }], LINE_KEY),
			() => repos.version.update(t.draft.id, { currency: 'USD' }),
			() => repos.version.delete(t.draft.id),
		];
		const before = await contentOf(t.draft.id);
		let settled = 0;
		const results = writes.map((write) => inA(() => outcome(write)).then((o) => (settled++, o)));
		await sleep(150);
		expect(settled).toBe(0);
		freezer.release();
		await freezer.done;
		expect(await Promise.all(results)).toEqual(writes.map(() => 'version_frozen'));
		expect(await contentOf(t.draft.id)).toEqual(before);
	});

	test('an erasure in flight while a version is copied: the copy waits for it, and says to try again', async () => {
		const t = await seed();
		await inA(() => repos.version.publish(t.draft.id));
		const erase = held((tx) => tx.delete(s.vendors).where(eq(s.vendors.id, t.quoted.id)));
		await erase.reached;
		const copy = inA(() => repos.version.draftFrom(t.draft.id).catch((e: unknown) => e));
		await sleep(150);
		erase.release();
		await erase.done;
		const err: any = await copy;
		expect([err.status, err.code]).toEqual([409, 'version_copy_interrupted']);
		expect(err.message).toBe('A row that Version 1 refers to was deleted while it was being copied. Try again.');
		// Nothing of it was kept, and the next one works.
		expect(await inA(() => outcome(() => repos.version.draftFrom(t.draft.id)))).toBe('ok');
	});

	test('two updates of one draft’s own row, started together: both land, every time', async () => {
		const t = await seed();
		// Each reads the row and then writes it. With a shared lock on the read, both would hold it, each would wait for the
		// other to let go, and Postgres would end one (40P01). Rounds, because one round may not interleave.
		for (let round = 0; round < 12; round++) {
			const update = (currency: string) => inA(() => outcome(() => repos.version.update(t.draft.id, { currency })));
			expect(await Promise.all([update('USD'), update('GBP'), update('CHF')])).toEqual(['ok', 'ok', 'ok']);
		}
	});

	test('two operations on two versions of one owner: the second sees what the first did', async () => {
		const t = await seed();
		const next = await inA(async () => {
			await repos.version.publish(t.draft.id);
			const draft = await repos.version.draftFrom(t.draft.id);
			await repos.version.freeze(draft.id);
			return draft;
		});
		let retired: any;
		const retire = held(async (tx) => (retired = await repos.version.retire(t.draft.id, tx)));
		await retire.reached;
		const goLive = inA(() => repos.version.goLive(next.id));
		await sleep(150);
		retire.release();
		await retire.done;
		// The live version ended when it was retired. Without the owner's lock, going live would still find it in force
		// and move its end.
		expect((await goLive).closed).toBeNull();
		expect((await versionRow(t.draft.id)).liveUntil).toEqual(retired.liveUntil);
	});

	test('two whole saves that each end in a freeze: lockDraft lets one in, and the other is refused', async () => {
		const t = await seed();
		const save = (lineId: string, price: string) =>
			inA(() =>
				outcome(() =>
					getTestDb().transaction(async (tx) => {
						await repos.version.lockDraft(t.draft.id, tx);
						await repos.line.update(lineId, { price }, tx);
						await sleep(80);
						await repos.version.freeze(t.draft.id, tx);
					}),
				),
			);
		const results = await Promise.all([save(t.line.id, '11.00'), save(t.own.id, '21.00')]);
		expect(results.sort()).toEqual(['ok', 'version_is_waiting']);
		// One save whole, the other not at all.
		const prices = (await contentOf(t.draft.id)).map((r) => r['price']);
		expect([['11.00', '20.00'], ['10.00', '21.00']]).toContainEqual(prices as string[]);
	});

	test('a whole save against a freeze from elsewhere: no deadlock, in either order', async () => {
		const t = await seed();
		const save = held(async (tx) => {
			await repos.version.lockDraft(t.draft.id, tx);
			await repos.line.update(t.line.id, { price: '11.00' }, tx);
			await sleep(100);
			await repos.version.freeze(t.draft.id, tx);
		});
		await sleep(40);
		const other = inA(() => outcome(() => repos.version.freeze(t.draft.id)));
		await save.reached;
		save.release();
		await save.done;
		expect(await other).toBe('version_is_waiting');
		expect((await versionRow(t.draft.id)).number).toBe(1);
	});

	test('two writers of one draft’s parts do not wait for each other', async () => {
		const t = await seed();
		const first = held((tx) => repos.line.update(t.line.id, { price: '11.00' }, tx));
		await first.reached;
		expect(await inA(() => outcome(() => repos.line.update(t.own.id, { price: '21.00' })))).toBe('ok');
		first.release();
		await first.done;
	});

	/** Wait until this many statements wait for a lock. */
	async function waiting(n: number) {
		for (let i = 0; i < 200; i++) {
			const { rows } = await getTestDb().execute<{ n: number }>(
				sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
			);
			if (rows[0]!.n >= n) return;
			await sleep(25);
		}
		throw new Error(`${n} statements never waited for a lock`);
	}

	/** Changes to a row under a version, through its service with events on, and the same row's edit by somebody else. */
	const changes = {
		'an update of a line': {
			of: ['PriceLine', 'line'],
			change: (service: any, t: any) => service.update(t.line.id, { price: '11.00' }),
			edit: (t: any, tx: any) => repos.line.update(t.line.id, { price: '12.00' }, tx),
		},
		'an update of a rule': {
			of: ['PriceRule', 'rule'],
			change: (service: any, t: any) => service.update(t.flat.id, { note: 'gross' }),
			edit: (t: any, tx: any) => repos.rule.update(t.flat.id, { note: 'theirs' }, tx),
		},
		'an update of a family child': {
			of: ['VolumeRule', 'volume'],
			change: (service: any, t: any) => service.update(t.volume.id, { minQuantity: 11 }),
			edit: (t: any, tx: any) => repos.volume.update(t.volume.id, { minQuantity: 12 }, tx),
		},
		'a delete of a family child': {
			of: ['VolumeRule', 'volume'],
			change: (service: any, t: any) => service.delete(t.volume.id),
			edit: (t: any, tx: any) => repos.volume.update(t.volume.id, { minQuantity: 12 }, tx),
		},
	} as const;

	for (const [name, { of, change, edit }] of Object.entries(changes)) {
		test(`${name}, against a save that holds the draft and edits that row: no deadlock`, async () => {
			const t = await seed();
			const service = await serviceOf(of[0], repos[of[1]]);
			let changing!: Promise<string>;
			const saving = await inA(() =>
				outcome(() =>
					getTestDb().transaction(async (tx: any) => {
						await repos.version.lockDraft(t.draft.id, tx);
						changing = outcome(() => change(service, t));
						await waiting(1);
						await edit(t, tx);
					}),
				),
			);
			expect({ saving, changing: await changing }).toEqual({ saving: 'ok', changing: 'ok' });
		});

		if (!name.startsWith('an update')) continue;
		test(`${name}, against a delete of its draft: no deadlock`, async () => {
			const t = await seed();
			// Stopped between its locked read and its write, where it holds the row.
			let read!: () => void;
			let goOn!: () => void;
			const hasRead = new Promise<void>((resolve) => (read = resolve));
			const released = new Promise<void>((resolve) => (goOn = resolve));
			unreleased.add(goOn);
			const real = repos[of[1]];
			const stopping = Object.assign(Object.create(real), {
				findForWrite: async (...args: unknown[]) => {
					const row = await real.findForWrite(...args);
					read();
					await released;
					return row;
				},
			});
			const service = await serviceOf(of[0], stopping);
			const changing = inA(() => outcome(() => change(service, t)));
			await hasRead;
			const deleting = inA(() => outcome(() => repos.version.delete(t.draft.id)));
			await waiting(1);
			goOn();
			expect({ changing: await changing, deleting: await deleting }).toEqual({ changing: 'ok', deleting: 'ok' });
			expect(await versionRow(t.draft.id)).toBeUndefined();
		});
	}

	test('an update of a draft that names its list, against a transaction that adds a row referring to the draft and then updates it: no deadlock', async () => {
		const t = await seed();
		const service = await serviceOf('PriceListVersion', repos.version);
		let changing!: Promise<string>;
		const rival = await inA(() =>
			outcome(() =>
				getTestDb().transaction(async (tx: any) => {
					await tx.insert(s.price_quotes).values({ reference: 'Q-1', priceListVersionId: t.draft.id });
					// The list is a column of the version's uniques, so this update takes the strongest lock.
					changing = outcome(() => service.update(t.draft.id, { priceListId: t.list.id, currency: 'USD' }));
					await waiting(1);
					await repos.version.update(t.draft.id, { label: 'Spring' }, tx);
				}),
			),
		);
		expect({ rival, changing: await changing }).toEqual({ rival: 'ok', changing: 'ok' });
		expect(await versionRow(t.draft.id)).toMatchObject({ label: 'Spring', currency: 'USD' });
	});

	/** This repository, stopped after its guard has answered and before what it guards is sent, the first time it asks. */
	function stoppedAfterGuard(real: any) {
		let asked!: () => void;
		let goOn!: () => void;
		const guarded = new Promise<void>((resolve) => (asked = resolve));
		const released = new Promise<void>((resolve) => (goOn = resolve));
		unreleased.add(goOn);
		const repository = Object.assign(Object.create(real), {
			changing: (change: unknown, tx: unknown, write: (handle: unknown) => Promise<unknown>) =>
				real.changing.call(repository, change, tx, async (handle: unknown) => {
					asked();
					await released;
					return write(handle);
				}),
		});
		return { repository, guarded, goOn };
	}

	const NOT_FOUND = 'found no row';
	/** A row that isn't there when the guard asks for it, and is there, under a frozen version, before the write is sent. */
	const lateRows: Record<string, { gone: (t: any) => Promise<unknown>; back: (t: any) => Promise<unknown>; writes: Record<string, [on: string, (rows: any, t: any) => Promise<unknown>]> }> = {
		'a deleted list with a live version, restored': {
			gone: async (t) => {
				await repos.version.publish(t.draft.id);
				await repos.list.delete(t.list.id);
			},
			back: (t) => repos.list.restore(t.list.id),
			writes: {
				'an update of a line': ['line', (rows, t) => rows.update(t.line.id, { price: '99.00' })],
				'a delete of a line': ['line', (rows, t) => rows.delete(t.line.id)],
				'the locked read of a line': ['line', (rows, t) => rows.findForWrite(t.line.id, { price: '99.00' })],
				'an update of the version': ['version', (rows, t) => rows.update(t.draft.id, { currency: 'USD' })],
				'a delete of the version': ['version', (rows, t) => rows.delete(t.draft.id)],
				'an update of a family child': ['volume', (rows, t) => rows.update(t.volume.id, { minQuantity: 99 })],
				'a delete of a family child': ['volume', (rows, t) => rows.delete(t.volume.id)],
			},
		},
		'a deleted rule of a draft, restored and then frozen': {
			gone: (t) => repos.rule.delete(t.flat.id),
			back: async (t) => {
				await repos.rule.restore(t.flat.id);
				await repos.version.freeze(t.draft.id);
			},
			writes: {
				'an update of the rule': ['rule', (rows, t) => rows.update(t.flat.id, { note: 'late' })],
				'a delete of the rule': ['rule', (rows, t) => rows.delete(t.flat.id)],
			},
		},
		'a live rule of a draft, deleted and then frozen': {
			gone: async () => undefined,
			back: async (t) => {
				await repos.rule.delete(t.flat.id);
				await repos.version.freeze(t.draft.id);
			},
			writes: { 'a restore of the rule': ['rule', (rows, t) => rows.restore(t.flat.id)] },
		},
	};
	for (const [scene, { gone, back, writes }] of Object.entries(lateRows)) {
		for (const [name, [on, write]] of Object.entries(writes)) {
			test(`${scene} before the write is sent: ${name} finds no row, and nothing changes`, async () => {
				const t = await seed();
				await inA(() => gone(t));
				const { repository, guarded, goOn } = stoppedAfterGuard(repos[on as keyof typeof repos]);
				const writing = inA(() =>
					outcome(async () => {
						if ((await write(repository, t)) === null) throw new Error(NOT_FOUND);
					}),
				);
				// A write that isn't sent at all is over before it could be stopped.
				await Promise.race([guarded, writing]);
				await inA(() => back(t));
				const before = [await versionRow(t.draft.id), await contentOf(t.draft.id)];
				goOn();
				expect(await writing).toBe(NOT_FOUND);
				expect([await versionRow(t.draft.id), await contentOf(t.draft.id)]).toEqual(before);
			});
		}
	}

	test('the same through a service, with events and without: a 404, and nothing changes', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			await repos.list.delete(t.list.id);
		});
		const before = [await versionRow(t.draft.id), await contentOf(t.draft.id)];
		for (const events of [true, false]) {
			for (const [name, write] of Object.entries({
				update: (service: any) => service.update(t.line.id, { price: '99.00' }),
				delete: (service: any) => service.delete(t.line.id),
			})) {
				const { repository, guarded, goOn } = stoppedAfterGuard(repos.line);
				const service = await serviceOf('PriceLine', repository);
				if (!events) service.eventBus = null;
				const writing = inA(() => outcome(() => write(service)));
				await Promise.race([guarded, writing]);
				await inA(() => repos.list.restore(t.list.id));
				goOn();
				expect([name, events, await writing]).toEqual([name, events, 'not_found']);
				expect([await versionRow(t.draft.id), await contentOf(t.draft.id)]).toEqual(before);
				await inA(() => repos.list.delete(t.list.id));
			}
		}
	});

	test('two publishers of one draft: one version, one 409', async () => {
		const t = await seed();
		const publish = () => inA(() => outcome(() => repos.version.publish(t.draft.id)));
		expect((await Promise.all([publish(), publish()])).sort()).toEqual(['ok', 'version_is_live']);
		expect(await versionRow(t.draft.id)).toMatchObject({ number: 1, liveUntil: null });
	});

	test('a reader outside the transaction sees the old version whole, then the new one whole', async () => {
		const t = await seed();
		await inA(() => repos.version.publish(t.draft.id));
		const next = await inA(async () => {
			const draft = await repos.version.draftFrom(t.draft.id);
			await repos.line.create({ priceListVersionId: draft.id, code: 'C3', price: '30.00' });
			return draft;
		});
		const seen = new Set<string>();
		let reading = true;
		const reader = inA(async () => {
			while (reading) {
				const list = await repos.list.findById(t.list.id, { with: { liveVersion: { with: { lines: true } } } });
				seen.add(`${list.liveVersion?.number ?? 'none'}: ${list.liveVersion?.lines.map((l: any) => l.code).sort().join(' ')}`);
			}
		});
		await sleep(60);
		const swap = held((tx) => repos.version.publish(next.id, tx));
		await swap.reached;
		// Rows that refer to the live version go in while a swap is open: nobody else is held up.
		await sleep(60);
		swap.release();
		await swap.done;
		await sleep(60);
		reading = false;
		await reader;
		expect([...seen]).toEqual(['1: A1 B2', '2: A1 B2 C3']);
	});
});

d('VERSION-1 — the operations', () => {
	/** A list with one version in each state, `past` and `live` first, and a draft made from the live one. */
	async function everyState() {
		const t = await seed();
		return inA(async () => {
			await repos.version.publish(t.draft.id);
			const live = await repos.version.draftFrom(t.draft.id);
			await repos.version.publish(live.id);
			const waiting = await repos.version.draftFrom(live.id);
			await repos.version.freeze(waiting.id);
			const draft = await repos.version.draftFrom(live.id);
			return { ...t, ids: { past: t.draft.id, live: live.id, waiting: waiting.id, draft: draft.id } as Record<string, string> };
		});
	}

	test('each refuses, by the state it finds, every version it can’t start from', async () => {
		const { ids } = await everyState();
		const db = getTestDb();
		const table: Record<string, Record<string, string>> = {};
		// Rolled back each time, so every cell is asked of the same four versions.
		for (const op of ['draftFrom', 'freeze', 'goLive', 'publish', 'withdraw', 'retire', 'lockDraft']) {
			table[op] = {};
			for (const state of ['draft', 'waiting', 'live', 'past']) {
				const result = await inA(() =>
					outcome(() =>
						db.transaction(async (tx) => {
							await repos.version[op](ids[state]!, tx);
							throw Object.assign(new Error('rolled back'), { code: 'ok' });
						}),
					),
				);
				table[op]![state] = result;
			}
		}
		expect(table).toEqual({
			draftFrom: { draft: 'version_is_draft', waiting: 'owner_has_draft', live: 'owner_has_draft', past: 'owner_has_draft' },
			freeze: { draft: 'owner_has_waiting', waiting: 'version_is_waiting', live: 'version_is_live', past: 'version_is_past' },
			goLive: { draft: 'version_is_draft', waiting: 'ok', live: 'version_is_live', past: 'version_is_past' },
			publish: { draft: 'owner_has_waiting', waiting: 'ok', live: 'version_is_live', past: 'version_is_past' },
			withdraw: { draft: 'version_is_draft', waiting: 'owner_has_draft', live: 'version_is_live', past: 'version_is_past' },
			retire: { draft: 'version_is_draft', waiting: 'version_is_waiting', live: 'ok', past: 'version_is_past' },
			lockDraft: { draft: 'ok', waiting: 'version_is_waiting', live: 'version_is_live', past: 'version_is_past' },
		});
		expect(await inA(() => outcome(() => repos.version.freeze(NOWHERE)))).toBe('not_found');
	});

	test('a refusal by state says what the version is and what to do instead', async () => {
		const { ids } = await everyState();
		const said = async (state: string) => ((await inA(() => repos.version.retire(ids[state]!).catch((e: unknown) => e))) as Error).message;
		expect(await said('draft')).toBe("This draft can't be retired: it is a draft. It was never in force: delete it instead.");
		expect(await said('waiting')).toBe("Version 3 can't be retired: it is waiting to go live. Withdraw it instead.");
		expect(await said('past')).toMatch(/^Version 1 can't be retired: it was in force until \d{4}-\d{2}-\d{2}T[\d:.]+Z\.$/);
	});

	test('a swap ends one version at the instant the next begins, and returns both', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			const next = await repos.version.draftFrom(t.draft.id);
			await repos.version.freeze(next.id);
			const { version, closed } = await repos.version.goLive(next.id);
			expect([version.id, closed.id]).toEqual([next.id, t.draft.id]);
			expect(closed.liveUntil).toEqual(version.liveFrom);
			const { rows } = await getTestDb().execute<Record<string, unknown>>(
				sql`select a.live_until = b.live_from as same from price_list_versions a, price_list_versions b where a.id = ${closed.id} and b.id = ${version.id}`,
			);
			expect(rows[0]!['same']).toBe(true);
		});
	});

	test('the service returns the version it was asked for, and announces every version that changed', async () => {
		const { PriceListVersionService } = await import('@gen/modules/price-list-versions/price-list-version.service');
		const service: any = acting(VERSION_WRITES, new (PriceListVersionService as any)(repos.version));
		const heard: string[] = [];
		service.eventBus = {
			publishMany: async (events: Array<{ type: string; aggregateId: string }>) => void heard.push(...events.map((e) => `${e.type} ${e.aggregateId}`)),
		};
		const t = await seed();
		const said = async (op: string, id: string) => {
			heard.length = 0;
			const row = await service[op](id);
			return [row.id, [...heard]] as const;
		};
		await inA(async () => {
			const first = t.draft.id;
			expect(await said('publish', first)).toEqual([first, [`price_list_version.updated ${first}`]]);
			const [second, made] = await said('draftFrom', first);
			expect(made).toEqual([`price_list_version.created ${second}`]);
			expect(await said('freeze', second)).toEqual([second, [`price_list_version.updated ${second}`]]);
			// Both ends of the swap: the one that ended, then the one that began.
			expect(await said('goLive', second)).toEqual([second, [`price_list_version.updated ${first}`, `price_list_version.updated ${second}`]]);
			expect(await said('retire', second)).toEqual([second, [`price_list_version.updated ${second}`]]);
			heard.length = 0;
			expect(await outcome(() => service.retire(second))).toBe('version_is_past');
			expect(heard).toEqual([]);
		});
	});

	/** A live version, a waiting one after it, and a service of theirs over `bus`. */
	async function swapReady(bus: unknown) {
		const t = await seed();
		const next = await inA(async () => {
			await repos.version.publish(t.draft.id);
			return repos.version.freeze((await repos.version.draftFrom(t.draft.id)).id);
		});
		const service = await serviceOf('PriceListVersion', repos.version);
		service.eventBus = bus;
		const stored = () => getTestDb().select().from(s.price_list_versions).orderBy(s.price_list_versions.number);
		return { live: t.draft.id, next: next.id as string, service, stored };
	}

	test('an operation whose event can’t be recorded leaves every version as it was, whichever it is', async () => {
		const rejects = { publishMany: async () => { throw new Error('the outbox is gone'); } };
		const { live, next, service, stored } = await swapReady(rejects);
		await inA(async () => {
			const refused = async (op: string, id: string) => {
				const before = await stored();
				expect([op, await outcome(() => service[op](id))]).toEqual([op, 'the outbox is gone']);
				expect([op, await stored()]).toEqual([op, before]);
			};
			// The waiting version goes live and ends the live one: neither moves.
			for (const op of ['goLive', 'publish', 'withdraw']) await refused(op, next);
			for (const op of ['retire', 'draftFrom']) await refused(op, live);
			await repos.version.withdraw(next);
			await refused('freeze', next);
		});
	});

	test('it records its events on its own transaction, or the caller’s: for each version that changed the lifecycle event, then the declared one', async () => {
		const heard: Array<{ what: string; on: unknown }> = [];
		const { live, next, service } = await swapReady({
			publishMany: async (events: Array<{ type: string; aggregateId: string }>, tx: unknown) => void heard.push(...events.map((e) => ({ what: `${e.type} ${e.aggregateId}`, on: tx }))),
		});
		service.typedWriteEvents = { updated: async (row: { id: string }, { tx }: { tx?: unknown }) => void heard.push({ what: `declared ${row.id}`, on: tx }) };
		const swap = [`price_list_version.updated ${live}`, `declared ${live}`, `price_list_version.updated ${next}`, `declared ${next}`];
		const mine: unknown[] = [];
		await inA(async () => {
			const rolledBack = await outcome(() =>
				getTestDb().transaction(async (tx: any) => {
					mine.push(tx);
					await service.goLive(next, tx);
					throw new Error('the caller failed');
				}),
			);
			expect(rolledBack).toBe('the caller failed');
			expect(heard.map((h) => h.what)).toEqual(swap);
			expect(heard.every((h) => h.on === mine[0])).toBe(true);
			expect(versionState(await versionRow(next))).toBe('waiting');

			heard.length = 0;
			await service.goLive(next);
			expect(heard.map((h) => h.what)).toEqual(swap);
			// One transaction for the swap and all four events, and not no transaction.
			expect(heard[0]!.on).toBeDefined();
			expect(new Set(heard.map((h) => h.on)).size).toBe(1);
		});
		// With no bus at all, the declared event alone still opens the operation's transaction.
		service.eventBus = null;
		service.typedWriteEvents = { updated: async () => { throw new Error('the outbox is gone'); } };
		await inA(async () => {
			expect(await outcome(() => service.retire(next))).toBe('the outbox is gone');
			expect(versionState(await versionRow(next))).toBe('live');
		});
	});

	test('a clock behind the last swap ends nothing before it began', async () => {
		const t = await seed();
		await inA(() => repos.version.publish(t.draft.id));
		// The live version began an hour from now, as far as this database's clock can tell.
		const ahead = new Date(Date.now() + 3_600_000);
		await getTestDb().update(s.price_list_versions).set({ liveFrom: ahead }).where(eq(s.price_list_versions.id, t.draft.id));
		const retired: any = await inA(() => repos.version.retire(t.draft.id));
		expect(retired.liveUntil).toEqual(ahead);
	});

	test('nor begins one before the last one ended, when nothing is live', async () => {
		const t = await seed();
		const next: any = await inA(async () => {
			await repos.version.publish(t.draft.id);
			await repos.version.retire(t.draft.id);
			return repos.version.draftFrom(t.draft.id);
		});
		// No CHECK compares two rows, so only the operation keeps their order.
		const ahead = new Date(Date.now() + 3_600_000);
		await getTestDb().update(s.price_list_versions).set({ liveUntil: ahead }).where(eq(s.price_list_versions.id, t.draft.id));
		expect((await inA(() => repos.version.publish(next.id))).version.liveFrom).toEqual(ahead);
	});

	test('the instant is when the lock was held, not when the transaction began', async () => {
		const t = await seed();
		const [began, live, retired] = await inA(() =>
			getTestDb().transaction(async (tx) => {
				const { rows } = await tx.execute<Record<string, unknown>>(sql`select floor(extract(epoch from now()) * 1000)::float8 as at`);
				await sleep(20);
				// Another connection swaps, after this transaction began.
				const { version } = await repos.version.publish(t.draft.id);
				await sleep(20);
				return [Number(rows[0]!['at']), version, await repos.version.retire(t.draft.id, tx)] as const;
			}),
		);
		expect(live.liveFrom.getTime()).toBeGreaterThan(began);
		expect(retired.liveUntil.getTime()).toBeGreaterThan(live.liveFrom.getTime());
	});

	test('withdraw gives the number back, and the next freeze takes it', async () => {
		const t = await seed();
		await inA(async () => {
			expect((await repos.version.freeze(t.draft.id)).number).toBe(1);
			expect(await repos.version.withdraw(t.draft.id)).toMatchObject({ number: null, frozenAt: null });
			expect(await outcome(() => repos.line.update(t.line.id, { price: '11' }))).toBe('ok');
			expect((await repos.version.freeze(t.draft.id)).number).toBe(1);
		});
	});

	test('retire leaves nothing in force until the next publish, and leaves a waiting version alone', async () => {
		const { list, ids } = await everyState();
		await inA(async () => {
			const live = async () => (await repos.list.findById(list.id, { with: { liveVersion: true } })).liveVersion?.id ?? null;
			expect(await live()).toBe(ids['live']!);
			await repos.version.retire(ids['live']!);
			expect(await live()).toBeNull();
			expect(versionState(await versionRow(ids['waiting']!))).toBe('waiting');
			const { closed } = await repos.version.publish(ids['waiting']!);
			expect(closed).toBeNull();
			expect(await live()).toBe(ids['waiting']!);
		});
	});

	test('a caller whose own work fails leaves the version as it was', async () => {
		const t = await seed();
		const live = await inA(async () => (await repos.version.publish(t.draft.id)).version);
		const next = await inA(() => repos.version.draftFrom(t.draft.id));
		const failing = (op: string, id: string) =>
			inA(() =>
				outcome(() =>
					getTestDb().transaction(async (tx) => {
						await repos.version[op](id, tx);
						throw new Error('the caller failed');
					}),
				),
			);
		expect(await failing('publish', next.id)).toBe('the caller failed');
		expect(await failing('retire', live.id)).toBe('the caller failed');
		expect(await versionRow(live.id)).toEqual(live);
		expect(versionState(await versionRow(next.id))).toBe('draft');
	});

	test('a second draft by `create` is the database’s refusal', async () => {
		const t = await seed();
		expect(await inA(() => outcome(() => repos.version.create({ priceListId: t.list.id, currency: 'EUR' })))).toBe('23505');
	});

	test('an entity with `writes: false` keeps its operations on the repository and has none on its service', async () => {
		await asUser(USER_A, async () => {
			const survey = await repos.survey.create({ title: 'Pulse' });
			const draft = await repos.surveyVersion.create({ surveyId: survey.id, intro: 'Hello' });
			expect((await repos.surveyVersion.publish(draft.id)).version.number).toBe(1);
		});
		const { SurveyVersionService } = await import('@gen/modules/survey-versions/survey-version.service');
		const { PriceListVersionService } = await import('@gen/modules/price-list-versions/price-list-version.service');
		for (const op of ['draftFrom', 'freeze', 'goLive', 'publish', 'withdraw', 'retire', 'lockDraft']) {
			expect(op in SurveyVersionService.prototype).toBe(false);
			expect(op in PriceListVersionService.prototype).toBe(true);
		}
	});
});

d('VERSION-1 — a new draft from a frozen version', () => {
	test('it is equal, shares no id, refers only to itself, and leaves its source as it was', async () => {
		const t = await seed();
		const db = getTestDb();
		const [copy, before] = await inA(async () => {
			await repos.rule.delete(t.flat.id); // a soft-deleted part is copied as it is
			await repos.version.update(t.draft.id, { label: 'Spring' });
			await repos.version.publish(t.draft.id);
			const before = await contentOf(t.draft.id);
			return [await repos.version.draftFrom(t.draft.id), before] as const;
		});
		expect(copy).toMatchObject({ priceListId: t.list.id, currency: 'EUR', number: null, label: null, frozenAt: null, liveFrom: null, liveUntil: null });
		expect(await contentOf(copy.id)).toEqual(before);
		expect(before[0]).toMatchObject({ code: 'A1', section: 'Inner', section_parent: 'Top', rule_deleted: true });

		// Every key of the copy that points inside a version points inside THIS one, not only at an id the source lacks.
		const { rows } = await db.execute<Record<string, unknown>>(sql`
			select
				(select count(*)::int from price_lines l join price_sections p on p.id = l.price_section_id
					where l.price_list_version_id = ${copy.id} and p.price_list_version_id <> ${copy.id}) as line_section,
				(select count(*)::int from price_sections c join price_sections p on p.id = c.parent_id
					where c.price_list_version_id = ${copy.id} and p.price_list_version_id <> ${copy.id}) as section_parent,
				(select count(*)::int from price_lines a join price_lines b using (id)
					where a.price_list_version_id = ${copy.id} and b.price_list_version_id = ${t.draft.id}) as shared,
				(select count(*)::int from price_rules r join price_lines l on l.id = r.price_line_id where l.price_list_version_id = ${copy.id}) as rules,
				(select count(*)::int from volume_rules v join price_rules r on r.id = v.id join price_lines l on l.id = r.price_line_id
					where l.price_list_version_id = ${copy.id}) as volumes`);
		expect(rows[0]).toEqual({ line_section: 0, section_parent: 0, shared: 0, rules: 2, volumes: 1 });

		await inA(async () => {
			const [line] = await repos.line.findByPriceListVersionId(copy.id);
			await repos.line.update(line.id, { price: '99.00' });
			await repos.section.create({ priceListVersionId: copy.id, title: 'New' });
		});
		expect(await contentOf(t.draft.id)).toEqual(before);
	});

	test('a past version can be the source, and its rows keep their times', async () => {
		const t = await seed();
		const db = getTestDb();
		const copy = await inA(async () => {
			await repos.version.publish(t.draft.id);
			await repos.version.retire(t.draft.id);
			await db.update(s.price_lines).set({ createdAt: new Date('2020-01-01T00:00:00Z') }).where(eq(s.price_lines.priceListVersionId, t.draft.id));
			return repos.version.draftFrom(t.draft.id);
		});
		const created = async (id: string) =>
			(await db.select({ at: s.price_lines.createdAt }).from(s.price_lines).where(eq(s.price_lines.priceListVersionId, id))).map((r) => r.at.getUTCFullYear());
		expect(await created(t.draft.id)).toEqual([2020, 2020]);
		expect((await created(copy.id)).every((year) => year > 2020)).toBe(true);
	});

	test('a version of many rows is one statement a table, past the parameter limit', async () => {
		const t = await seed();
		await getTestDb().execute(
			sql`insert into price_lines (price_list_version_id, tenant_id, code, price) select ${t.draft.id}, ${A}, 'n' || i, i from generate_series(1, 40000) i`,
		);
		const copy = await inA(async () => {
			await repos.version.publish(t.draft.id);
			return repos.version.draftFrom(t.draft.id);
		});
		expect(await getTestDb().$count(s.price_lines, eq(s.price_lines.priceListVersionId, copy.id))).toBe(40002);
	}, 60_000);
});

d('VERSION-1 — what the database does by itself', () => {
	test('an outside row a frozen part cascades from is erased: the part goes, the version stays, live and still refusing', async () => {
		const t = await seed();
		const live = await inA(async () => (await repos.version.publish(t.draft.id)).version);
		const copy = await inA(() => repos.version.draftFrom(t.draft.id));
		await getTestDb().delete(s.vendors).where(eq(s.vendors.id, t.quoted.id));

		// Out of the frozen version and out of its copy, which kept the reference; with what was under it.
		for (const id of [t.draft.id, copy.id]) expect((await contentOf(id)).map((r) => r['code'])).toEqual(['B2']);
		expect(await getTestDb().$count(s.price_rules)).toBe(2);
		expect(await versionRow(t.draft.id)).toEqual(live);
		await inA(async () => {
			expect(await outcome(() => repos.version.update(t.draft.id, { currency: 'USD' }))).toBe('version_frozen');
			expect(await outcome(() => repos.line.update(t.own.id, { price: '1' }))).toBe('version_frozen');
		});
		// The author who chose `restrict` (the default) gets the other answer.
		expect(await outcome(() => getTestDb().delete(s.vendors).where(eq(s.vendors.id, t.kept.id)))).toBe('23503');
	});

	test('the erased part has others that refer to it: they go with it, and what they carry', async () => {
		const t = await seed();
		const [owner] = await getTestDb().insert(s.vendors).values({ name: 'Section owner' }).returning();
		await inA(() => repos.section.update(t.inner.id, { vendorId: owner!.id }));
		const live = await inA(async () => (await repos.version.publish(t.draft.id)).version);
		await getTestDb().delete(s.vendors).where(eq(s.vendors.id, owner!.id));

		const left = await getTestDb().select().from(s.price_sections).where(eq(s.price_sections.priceListVersionId, t.draft.id));
		expect(left.map((x) => x.title)).toEqual(['Top']);
		// The line was in that section, and its rule was the line's.
		expect((await contentOf(t.draft.id)).map((r) => r['code'])).toEqual(['B2']);
		expect(await getTestDb().$count(s.price_rules)).toBe(1);
		expect(await versionRow(t.draft.id)).toEqual(live);
	});

	test('an owner is deleted with its frozen versions, also when their parts refer to each other and to its other parts', async () => {
		const t = await seed();
		await inA(async () => {
			await repos.version.publish(t.draft.id);
			await repos.version.draftFrom(t.draft.id);
		});
		const db = getTestDb();
		expect(await outcome(() => db.delete(s.price_lists).where(eq(s.price_lists.id, t.list.id)))).toBe('ok');
		for (const table of [s.price_list_versions, s.price_sections, s.price_lines, s.price_rules, s.volume_rules, s.price_regions]) {
			expect(await db.$count(table)).toBe(0);
		}
	});

	test('an owner with family children of its own is deleted through its repository: every version goes, and no base row stays', async () => {
		await inA(async () => {
			const whole = async (code: string) => {
				const owner = await repos.handbook.create({ title: code });
				const version = await repos.handbookVersion.create({ handbookId: owner.id, code });
				const page = await repos.page.create({ handbookVersionId: version.id, slug: 'intro', body: 'Hello' });
				await repos.note.create({ handbookPageId: page.id, code: 'N1', text: 'first' });
				// One kind on the handbook itself, one on a page of a version: each is two rows, reached by a key of its own.
				await repos.cover.create({ handbookId: owner.id, title: `${code} cover`, colour: 'blue' });
				await repos.drawing.create({ handbookPageId: page.id, title: `${code} drawing`, scale: 2 });
				await repos.handbookVersion.publish(version.id);
				await repos.handbookVersion.draftFrom(version.id);
				return owner;
			};
			const [gone, kept] = [await whole('staff'), await whole('field')];
			const counts = () =>
				Promise.all(
					[s.handbooks, s.handbook_versions, s.handbook_pages, s.handbook_notes, s.handbook_covers, s.handbook_drawings, s.handbook_assets].map((table) => getTestDb().$count(table)),
				);
			expect(await counts()).toEqual([2, 4, 4, 4, 2, 2, 4]);
			await repos.handbook.delete(gone.id);
			expect(await counts()).toEqual([1, 2, 2, 2, 1, 1, 2]);
			expect((await getTestDb().select().from(s.handbook_assets)).map((a) => a.title).sort()).toEqual(['field cover', 'field drawing']);
			expect(await repos.handbook.findById(kept.id)).not.toBeNull();
		});
	});

	test('a draft is deleted with what is under it', async () => {
		const t = await seed();
		await inA(() => repos.version.delete(t.draft.id));
		expect(await getTestDb().$count(s.price_lines)).toBe(0);
	});
});

d('VERSION-1 — reads', () => {
	test('an owner’s versions and its live one are its edges, scoped as every edge is', async () => {
		const t = await seed();
		const theirs = await seed(B);
		await inA(() => repos.version.publish(t.draft.id));
		await inA(async () => {
			const list = await repos.list.findById(t.list.id, { with: { versions: true, liveVersion: { with: { lines: true } } } });
			expect(list.versions.map((v: any) => v.id)).toEqual([t.draft.id]);
			expect(list.liveVersion.lines).toHaveLength(2);
			expect(await repos.list.findById(theirs.list.id, { with: { liveVersion: true } })).toBeNull();
			// Deleting the list (softly) hides its versions with it, frozen or not.
			await repos.list.delete(t.list.id);
			expect(await repos.version.findById(t.draft.id)).toBeNull();
			expect(await outcome(() => repos.version.retire(t.draft.id))).toBe('not_found');
		});
	});
});
