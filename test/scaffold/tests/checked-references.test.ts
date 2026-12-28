/**
 * REF-2: a write may name a row only if its writer can read that row. Unknown, somebody's private one, another
 * tenant's and a deleted one are one and the same refusal, against real Postgres.
 *
 * The tables are this file's own, in a schema of their own, and the repositories are written by hand in the shape the
 * generator prints (`behaviors.references`), so what is held here is the runtime: the base classes and the one check.
 * Who is asked: Ann and Bob are in one workspace; Cy is in another.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1, see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql, type SQL } from 'drizzle-orm';
import { pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { BaseRepository, type BehaviorConfig } from '../../../runtime/base-classes/base-repository';
import { fillDerivedColumns } from '../../../runtime/base-classes/inheritance';
import { IntegratedEntityRepository } from '../../../runtime/base-classes/integrated-entity-repository';
import type { IntegrationUpsertConfig } from '../../../runtime/base-classes/integration-upsert-config';
import { type LinkEnd, type ScopeConfig, tableScope } from '../../../runtime/base-classes/scope-filters';
import {
	type RequesterContext,
	systemActor,
	withAllTenants,
	withNoRequester,
	withRequester,
} from '../../../runtime/base-classes/tenant-context';
import { constraintViolationBody, constraintViolationOf } from '../../../runtime/db-constraint-errors';
import { scaffoldDatabaseUrl } from '../harness-env';
import { d, SHOULD_RUN_SCAFFOLD } from './_skip-guard';

// ---------------------------------------------------------------------------
// The tables
// ---------------------------------------------------------------------------

const s = pgSchema('checked_references');
const id = () => uuid('id').primaryKey().defaultRandom();
const gone = () => timestamp('deleted_at', { withTimezone: true });

/** Ann's own, in a workspace, and can be soft-deleted. */
const diaries = s.table('diaries', {
	id: id(),
	tenantId: uuid('tenant_id').notNull(),
	userId: uuid('user_id'),
	code: text('code').notNull(),
	externalId: text('external_id'),
	provider: text('provider'),
	deletedAt: gone(),
});
/** One person's own, in no workspace, deleted for good. */
const plans = s.table('plans', { id: id(), userId: uuid('user_id') });
/** A part of a diary. */
const pages = s.table('pages', { id: id(), tenantId: uuid('tenant_id').notNull(), diaryId: uuid('diary_id').notNull() });
/** A private base, and a kind of it. */
const cards = s.table('cards', { id: id(), tenantId: uuid('tenant_id').notNull(), userId: uuid('user_id') });
const photos = s.table('photos', { id: uuid('id').primaryKey(), tenantId: uuid('tenant_id').notNull() });
/** A base whose kind is a part of a diary. */
const assets = s.table('assets', { id: id(), tenantId: uuid('tenant_id').notNull() });
const vans = s.table('vans', { id: uuid('id').primaryKey(), tenantId: uuid('tenant_id').notNull(), diaryId: uuid('diary_id').notNull() });
/** The workspace's own, soft-deleted, synced. */
const accounts = s.table('accounts', {
	id: id(),
	tenantId: uuid('tenant_id').notNull(),
	externalId: text('external_id'),
	provider: text('provider'),
	deletedAt: gone(),
});

/** The workspace's note: it names every one of the above, and refers to nothing of its own. */
const notes = s.table('notes', {
	id: id(),
	tenantId: uuid('tenant_id').notNull(),
	code: text('code').notNull(),
	body: text('body'),
	diaryId: uuid('diary_id'),
	diaryCode: text('diary_code'),
	planId: uuid('plan_id'),
	pageId: uuid('page_id'),
	photoId: uuid('photo_id'),
	assetId: uuid('asset_id'),
	accountId: uuid('account_id'),
	sharedDiaryId: uuid('shared_diary_id'),
});
/** The workspace's clip of a diary, whose key takes the diary's code along (`match: { diary_code: code }`). */
const clips = s.table('clips', { id: id(), tenantId: uuid('tenant_id').notNull(), body: text('body'), diaryId: uuid('diary_id'), diaryCode: text('diary_code') });
/** The workspace's, only soft-deleted, and a part of it: the key of a part pins its owner to its own workspace. */
const boxes = s.table('boxes', { id: id(), tenantId: uuid('tenant_id').notNull(), deletedAt: gone() });
const items = s.table('items', { id: id(), tenantId: uuid('tenant_id').notNull(), boxId: uuid('box_id').notNull() });
/** A person's own log, which names another log. */
const logs = s.table('logs', {
	id: id(),
	tenantId: uuid('tenant_id').notNull(),
	userId: uuid('user_id'),
	code: text('code').notNull(),
	parentId: uuid('parent_id'),
});
/** One person's, in no workspace, naming a plan. */
const reminders = s.table('reminders', { id: id(), userId: uuid('user_id'), planId: uuid('plan_id') });
/** A synced row whose parents are found by their external ids. */
const imports = s.table('imports', {
	id: id(),
	tenantId: uuid('tenant_id').notNull(),
	externalId: text('external_id'),
	provider: text('provider'),
	diaryId: uuid('diary_id'),
	accountId: uuid('account_id'),
});

const DDL = `
DROP SCHEMA IF EXISTS checked_references CASCADE;
CREATE SCHEMA checked_references;
SET search_path TO checked_references;
CREATE TABLE diaries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, user_id uuid, code text NOT NULL UNIQUE, external_id text, provider text, deleted_at timestamptz, UNIQUE (id, code));
CREATE TABLE plans (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
CREATE TABLE pages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, diary_id uuid NOT NULL REFERENCES diaries ON DELETE CASCADE);
CREATE TABLE cards (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, user_id uuid);
CREATE TABLE photos (id uuid PRIMARY KEY REFERENCES cards ON DELETE CASCADE, tenant_id uuid NOT NULL);
CREATE TABLE assets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL);
CREATE TABLE vans (id uuid PRIMARY KEY REFERENCES assets ON DELETE CASCADE, tenant_id uuid NOT NULL, diary_id uuid NOT NULL REFERENCES diaries ON DELETE CASCADE);
CREATE TABLE accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, external_id text, provider text, deleted_at timestamptz);
CREATE TABLE notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, code text NOT NULL, body text,
  diary_id uuid REFERENCES diaries, diary_code text REFERENCES diaries (code), plan_id uuid REFERENCES plans, page_id uuid REFERENCES pages,
  photo_id uuid REFERENCES photos, asset_id uuid REFERENCES assets, account_id uuid REFERENCES accounts, shared_diary_id uuid REFERENCES diaries,
  UNIQUE (tenant_id, code));
CREATE TABLE clips (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, body text, diary_id uuid, diary_code text,
  FOREIGN KEY (diary_id, diary_code) REFERENCES diaries (id, code));
CREATE TABLE boxes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, deleted_at timestamptz, UNIQUE (id, tenant_id));
CREATE TABLE items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, box_id uuid NOT NULL,
  FOREIGN KEY (box_id, tenant_id) REFERENCES boxes (id, tenant_id) ON DELETE CASCADE);
CREATE TABLE logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, user_id uuid, code text NOT NULL, parent_id uuid REFERENCES logs, UNIQUE (tenant_id, code));
CREATE TABLE reminders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, plan_id uuid REFERENCES plans);
CREATE TABLE imports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, external_id text, provider text,
  diary_id uuid REFERENCES diaries, account_id uuid REFERENCES accounts, UNIQUE (tenant_id, provider, external_id));
`;
const TABLES = 'clips, items, boxes, notes, logs, reminders, imports, pages, photos, cards, vans, assets, accounts, plans, diaries';

// ---------------------------------------------------------------------------
// The scopes, and the lists the generator would print
// ---------------------------------------------------------------------------

const inTenant = { tenantScoped: true, tenantColumn: 'tenantId' } as const;
const noTenant = { tenantScoped: false } as const;
const DIARIES_SCOPE: ScopeConfig = { ...inTenant, softDelete: true, userTracking: true };
const PLANS_SCOPE: ScopeConfig = { ...noTenant, softDelete: false, userTracking: true };
/** A diary's scope as what follows it carries it: the tenant off, the key pins it. */
const ofDiary = { table: diaries, key: 'diaryId', scope: { ...noTenant, softDelete: true, userTracking: true } as ScopeConfig };
const PAGES_SCOPE: ScopeConfig = { ...inTenant, softDelete: false, userTracking: false, ownerScope: ofDiary };
const PHOTOS_SCOPE: ScopeConfig = {
	...inTenant,
	softDelete: false,
	userTracking: false,
	baseScope: { table: cards, scope: { ...noTenant, softDelete: false, userTracking: true } },
};
const ASSETS_SCOPE: ScopeConfig = { ...inTenant, softDelete: false, userTracking: false, children: [{ table: vans, ownerScope: ofDiary }] };
const ACCOUNTS_SCOPE: ScopeConfig = { ...inTenant, softDelete: true, userTracking: false };
const LOGS_SCOPE: ScopeConfig = { ...inTenant, softDelete: false, userTracking: true };

const NOTES_REFERENCES: readonly LinkEnd[] = [
	{ table: diaries, key: 'diaryId', scope: DIARIES_SCOPE },
	{ table: diaries, key: 'diaryCode', column: 'code', scope: DIARIES_SCOPE },
	{ table: plans, key: 'planId', scope: PLANS_SCOPE },
	{ table: pages, key: 'pageId', scope: PAGES_SCOPE },
	{ table: photos, key: 'photoId', scope: PHOTOS_SCOPE },
	{ table: assets, key: 'assetId', scope: ASSETS_SCOPE },
	{ table: accounts, key: 'accountId', scope: ACCOUNTS_SCOPE },
	// `cross_tenant: true`: it may name another tenant's row, and whose row it is is still asked.
	{ table: diaries, key: 'sharedDiaryId', scope: { ...DIARIES_SCOPE, tenantScoped: false, tenantColumn: undefined } },
];

type Row = Record<string, any>;
const tenantBehaviors = { timestamps: false, softDelete: false, userTracking: false, ...inTenant } as const;

let db: any;
let pool: Pool;
/** Every statement sent, for the counts. */
const statements: string[] = [];

class Notes extends BaseRepository<Row, typeof notes, any> {
	protected readonly table = notes;
	protected override readonly behaviors: BehaviorConfig = { ...tenantBehaviors, references: NOTES_REFERENCES };
	/** What somebody else commits after a write's check and before its statement. */
	meanwhile: () => Promise<unknown> = async () => {};
	protected override changing(change: any, tx: any, write: (tx: any) => Promise<any>): Promise<any> {
		return super.changing(change, tx, async (handle: any) => {
			await this.meanwhile();
			return write(handle);
		});
	}
	upsertMany(rows: Row[], tx?: any) {
		return this.upsertRows(rows, { conflictTarget: ['code'] }, tx);
	}
	upsertOne(row: Row, tx?: any) {
		return this.upsertRow(row, { conflictTarget: ['code'] }, tx);
	}
	/** As a link's `updateLink` is printed: the rows it addresses are what `current` names. */
	updateByCode(code: string, input: Row) {
		return this.updateMatching(eq(this.table.code, code), input);
	}
	/** The same over several rows, as a pair that is linked by two roles. */
	updateByBody(body: string, input: Row) {
		return this.updateMatching(eq(this.table.body, body), input);
	}
	private async updateMatching(rows: SQL, input: Row) {
		const where = this.scopeAnd(rows);
		const kept = await this.assertFollowedReadable(input, undefined, { current: where });
		await this.meanwhile();
		return this.db.update(this.table).set({ ...input, ...kept } as any).where(where).returning();
	}
}

class Clips extends BaseRepository<Row, typeof clips, any> {
	protected readonly table = clips;
	protected override readonly behaviors: BehaviorConfig = {
		...tenantBehaviors,
		references: [{ table: diaries, key: 'diaryId', scope: DIARIES_SCOPE }],
	};
	meanwhile: () => Promise<unknown> = async () => {};
	protected override changing(change: any, tx: any, write: (tx: any) => Promise<any>): Promise<any> {
		return super.changing(change, tx, async (handle: any) => {
			await this.meanwhile();
			return write(handle);
		});
	}
	protected override deriveColumns(data: Row, mode: 'create' | 'update') {
		return fillDerivedColumns('clip', data, mode, [
			{
				key: 'diaryCode',
				sources: [{ fkKey: 'diaryId', fkColumn: clips.diaryId, parentTable: diaries, parentId: diaries.id, parentValue: diaries.code }],
			},
		]);
	}
}

class Items extends BaseRepository<Row, typeof items, any> {
	protected readonly table = items;
	protected override readonly behaviors: BehaviorConfig = {
		...tenantBehaviors,
		ownerScope: { table: boxes, key: 'boxId', scope: { ...noTenant, softDelete: true, userTracking: false } },
	};
}

class Logs extends BaseRepository<Row, typeof logs, any> {
	protected readonly table = logs;
	protected override readonly behaviors: BehaviorConfig = {
		...tenantBehaviors,
		userTracking: true,
		references: [{ table: logs, key: 'parentId', scope: LOGS_SCOPE }],
	};
	upsertMany(rows: Row[], tx?: any) {
		return this.upsertRows(rows, { conflictTarget: ['code'] }, tx);
	}
	upsertOne(row: Row, tx?: any) {
		return this.upsertRow(row, { conflictTarget: ['code'] }, tx);
	}
}

class Reminders extends BaseRepository<Row, typeof reminders, any> {
	protected readonly table = reminders;
	protected override readonly behaviors: BehaviorConfig = {
		timestamps: false,
		softDelete: false,
		userTracking: true,
		...noTenant,
		references: [{ table: plans, key: 'planId', scope: PLANS_SCOPE }],
	};
}

class Imports extends IntegratedEntityRepository<Row, typeof imports, any, Row, Row> {
	protected readonly table = imports;
	protected override readonly behaviors: BehaviorConfig = {
		...tenantBehaviors,
		references: [
			{ table: diaries, key: 'diaryId', scope: DIARIES_SCOPE },
			{ table: accounts, key: 'accountId', scope: ACCOUNTS_SCOPE },
		],
	};
	protected override readonly integrationConfig: IntegrationUpsertConfig = {
		conflictTarget: ['provider', 'externalId'],
		writeColumns: [],
		fkResolvers: [
			{ column: 'diaryId', writeKey: 'diary', lookup: 'parent', ref: tableScope(diaries, DIARIES_SCOPE), strict: true },
			{ column: 'accountId', writeKey: 'account', lookup: 'parent', ref: tableScope(accounts, ACCOUNTS_SCOPE) },
		],
		localFks: [],
		projectionColumns: ['id', 'diaryId', 'accountId'],
		softDelete: false,
		eav: false,
	};
}

// ---------------------------------------------------------------------------
// Who asks
// ---------------------------------------------------------------------------

const HOME = '11111111-1111-4111-8111-111111111111';
const AWAY = '22222222-2222-4222-8222-222222222222';
const ANN = '33333333-3333-4333-8333-333333333333';
const BOB = '44444444-4444-4444-8444-444444444444';
const CY = '55555555-5555-4555-8555-555555555555';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const person = (userId: string, tenantId: string, more: Partial<RequesterContext> = {}): RequesterContext => ({
	userId,
	organizationId: null,
	tenantId,
	roles: [],
	grants: new Map(),
	...more,
});
const as = <T>(who: RequesterContext, fn: () => Promise<T>): Promise<T> => withRequester(who, fn);
const asAnn = <T>(fn: () => Promise<T>) => as(person(ANN, HOME), fn);
const asBob = <T>(fn: () => Promise<T>) => as(person(BOB, HOME), fn);

/** The body a refused write answers with, with the id it names taken out; `written` when it went through. */
async function refusal(write: () => Promise<unknown>, named: string): Promise<unknown> {
	try {
		await write();
	} catch (err) {
		const violation = constraintViolationOf(err);
		const body = violation ? constraintViolationBody(violation) : String(err);
		return JSON.parse(JSON.stringify(body).replaceAll(named, '<id>'));
	}
	return 'written';
}

const count = async (table: string) => Number((await pool.query(`select count(*) from checked_references.${table}`)).rows[0].count);

let notesRepo: Notes;
let logsRepo: Logs;
let remindersRepo: Reminders;
let importsRepo: Imports;

/** Ann's rows, and the workspace's, as Ann has them. */
let ann: {
	diary: string;
	diaryCode: string;
	deletedDiary: string;
	plan: string;
	page: string;
	photo: string;
	asset: string;
	log: string;
	account: string;
	deletedAccount: string;
	otherDeletedAccount: string;
};

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	await pool.query(DDL);
	await pool.query('SET search_path TO public');
	db = drizzle({ client: pool, logger: { logQuery: (query: string) => void statements.push(query) } });
	notesRepo = new Notes(db);
	logsRepo = new Logs(db);
	remindersRepo = new Reminders(db);
	importsRepo = new Imports(db);
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await db.execute(sql.raw(`TRUNCATE ${TABLES.split(', ').map((t) => `checked_references.${t}`).join(', ')}`));
	const one = async (table: any, values: Row): Promise<string> => ((await db.insert(table).values(values).returning()) as Row[])[0]!.id;
	const mine = { tenantId: HOME, userId: ANN };
	const diary = await one(diaries, { ...mine, code: 'ann', externalId: 'ann-diary', provider: 'p' });
	const plan = await one(plans, { userId: ANN });
	const page = await one(pages, { tenantId: HOME, diaryId: diary });
	const photo = await one(cards, mine);
	await db.insert(photos).values({ id: photo, tenantId: HOME });
	const asset = await one(assets, { tenantId: HOME });
	await db.insert(vans).values({ id: asset, tenantId: HOME, diaryId: diary });
	ann = {
		diary,
		diaryCode: 'ann',
		deletedDiary: await one(diaries, { ...mine, code: 'ann-gone', deletedAt: new Date() }),
		plan,
		page,
		photo,
		asset,
		log: await one(logs, { ...mine, code: 'ann-log' }),
		account: await one(accounts, { tenantId: HOME, externalId: 'open', provider: 'p' }),
		deletedAccount: await one(accounts, { tenantId: HOME, externalId: 'gone', provider: 'p', deletedAt: new Date() }),
		otherDeletedAccount: await one(accounts, { tenantId: HOME, externalId: 'gone-too', provider: 'p', deletedAt: new Date() }),
	};
	statements.length = 0;
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await pool.query('DROP SCHEMA IF EXISTS checked_references CASCADE');
	await pool.end();
});

/** Each key a note has, with a row Bob can't read and a value that names nothing. */
const HIDDEN: ReadonlyArray<readonly [what: string, key: string, hidden: () => string, unknown: string]> = [
	['a private row', 'diaryId', () => ann.diary, UNKNOWN],
	['a private row, by another column', 'diaryCode', () => ann.diaryCode, 'nothing'],
	['a private row with no tenant', 'planId', () => ann.plan, UNKNOWN],
	['a part of a private owner', 'pageId', () => ann.page, UNKNOWN],
	['a kind of a private base', 'photoId', () => ann.photo, UNKNOWN],
	["a base of a private kind's owner", 'assetId', () => ann.asset, UNKNOWN],
	['a deleted row', 'accountId', () => ann.deletedAccount, UNKNOWN],
	['a private row, across tenants', 'sharedDiaryId', () => ann.diary, UNKNOWN],
];

/** One row Bob can write, to update and to upsert over. */
const bobsNote = () => asBob(() => notesRepo.create({ code: 'bob' }));

const WRITES: ReadonlyArray<readonly [write: string, run: (values: Row) => Promise<unknown>]> = [
	['create', (values) => asBob(() => notesRepo.create({ code: 'new', ...values }))],
	['update', async (values) => {
		const note = await bobsNote();
		return asBob(() => notesRepo.update(note.id, values));
	}],
	['findForWrite and update', async (values) => {
		const note = await bobsNote();
		return asBob(() =>
			notesRepo.transaction(async (tx) => {
				await notesRepo.findForWrite(note.id, values, tx);
				return notesRepo.update(note.id, values, tx);
			}),
		);
	}],
	['upsertMany, a new row', (values) => asBob(() => notesRepo.upsertMany([{ code: 'first' }, { code: 'second', ...values }]))],
	['upsertMany, onto a row', async (values) => {
		await bobsNote();
		return asBob(() => notesRepo.upsertMany([{ code: 'bob', ...values }]));
	}],
	['upsertRow', (values) => asBob(() => notesRepo.upsertOne({ code: 'new', ...values }))],
	['updateLink', async (values) => {
		await bobsNote();
		return asBob(() => notesRepo.updateByCode('bob', values));
	}],
];

d('REF-2: what a write names, its writer can read', () => {
	for (const [what, key, hidden, unknown] of HIDDEN) {
		for (const [write, run] of WRITES) {
			// A sync or an upsert leaves soft deletes out: a deleted row of the workspace's is written there.
			if (what === 'a deleted row' && write.startsWith('upsert')) continue;
			test(`${write}: ${what} is refused like an unknown one, and nothing is written`, async () => {
				const expected = await refusal(() => run({ [key]: unknown }), unknown);
				expect(expected).toMatchObject({ statusCode: 422, code: 'foreign_key_violation', constraint: null });
				await db.execute(sql`delete from checked_references.notes`);
				expect(await refusal(() => run({ [key]: hidden() }), hidden())).toEqual(expected);
				const written = (await db.select().from(notes)) as Row[];
				expect(written.filter((row) => row[key] !== null)).toEqual([]);
				// Refused whole: a batch with one refused row leaves none.
				expect(written.map((row) => row.code).filter((code) => code !== 'bob')).toEqual([]);
			});
		}
	}

	test('the row owner passes, and so do an admin for a member, a superuser and a job', async () => {
		const values = () => ({ diaryId: ann.diary, diaryCode: ann.diaryCode, planId: ann.plan, pageId: ann.page, photoId: ann.photo, assetId: ann.asset, accountId: ann.account });
		await asAnn(() => notesRepo.create({ code: 'ann', ...values() }));
		await as(person(BOB, HOME, { scope: 'org', orgUserIds: [ANN, BOB] }), () => notesRepo.create({ code: 'admin', ...values() }));
		await as(person(BOB, HOME, { scope: 'superuser' }), () => notesRepo.create({ code: 'super', ...values() }));
		await as(systemActor(HOME), () => notesRepo.create({ code: 'job', ...values() }));
		expect(await count('notes')).toBe(4);
	});

	test('a deleted row is refused on create and update to its owner, a superuser and a job too', async () => {
		for (const who of [person(ANN, HOME), person(BOB, HOME, { scope: 'superuser' }), systemActor(HOME)]) {
			for (const values of [{ accountId: ann.deletedAccount }, { diaryId: ann.deletedDiary }]) {
				const named = Object.values(values)[0]!;
				expect(await refusal(() => as(who, () => notesRepo.create({ code: 'x', ...values })), named)).toMatchObject({ statusCode: 422 });
			}
		}
		expect(await count('notes')).toBe(0);
	});

	test('an upsert onto a deleted row of the workspace is written', async () => {
		await asBob(() => notesRepo.upsertMany([{ code: 'a', accountId: ann.deletedAccount }]));
		await asBob(() => notesRepo.upsertOne({ code: 'b', accountId: ann.deletedAccount }));
		await asAnn(() => notesRepo.upsertOne({ code: 'c', diaryId: ann.deletedDiary }));
		expect(await count('notes')).toBe(3);
	});

	test('with no requester, or no tenant, a write that names a private row throws; the null tenant is a 422', async () => {
		for (const diaryId of [ann.diary, UNKNOWN]) {
			expect(await refusal(() => withNoRequester(() => remindersRepo.create({ planId: diaryId })), diaryId)).toContain('No requester context');
		}
		expect(await refusal(() => as(systemActor(undefined), () => notesRepo.create({ code: 'x', diaryId: ann.diary })), ann.diary)).toContain('MissingTenantId');
		// A row that has no tenant of its own, so that the question is the reference's.
		expect(await refusal(() => as(systemActor(undefined), () => remindersRepo.create({ userId: ANN, planId: ann.plan })), ann.plan)).toBe('written');
		class Loose extends Notes {
			protected override readonly behaviors: BehaviorConfig = { ...tenantBehaviors, tenantNullable: true, references: NOTES_REFERENCES };
		}
		expect(await refusal(() => as(systemActor(null), () => new Loose(db).create({ code: 'x', diaryId: ann.diary })), ann.diary)).toMatchObject({ statusCode: 422 });
	});

	test('a private row that belongs to nobody is read by no person, and the app can name it', async () => {
		await db.update(diaries).set({ userId: null }).where(eq(diaries.id, ann.diary));
		for (const who of [person(ANN, HOME), person(BOB, HOME, { scope: 'org', orgUserIds: [ANN, BOB] })]) {
			expect(await refusal(() => as(who, () => notesRepo.create({ code: 'x', diaryId: ann.diary })), ann.diary)).toMatchObject({ statusCode: 422 });
		}
		await as(systemActor(HOME), () => notesRepo.create({ code: 'job', diaryId: ann.diary }));
	});

	test('inside withAllTenants() whose row it is is still asked', async () => {
		expect(await refusal(() => asBob(() => withAllTenants(() => notesRepo.create({ code: 'x', tenantId: HOME, diaryId: ann.diary }))), ann.diary)).toMatchObject({ statusCode: 422 });
		await asAnn(() => withAllTenants(() => notesRepo.create({ code: 'x', tenantId: HOME, diaryId: ann.diary })));
	});

	test('a reference that crosses tenants names another tenant’s row of one’s own, and no other', async () => {
		await as(person(ANN, AWAY), () => notesRepo.create({ code: 'mine', sharedDiaryId: ann.diary }));
		expect(await refusal(() => as(person(CY, AWAY), () => notesRepo.create({ code: 'x', sharedDiaryId: ann.diary })), ann.diary)).toMatchObject({ statusCode: 422 });
		// Without `cross_tenant`, one's own row of the other tenant is not read here.
		expect(await refusal(() => as(person(ANN, AWAY), () => notesRepo.create({ code: 'y', diaryId: ann.diary })), ann.diary)).toMatchObject({ statusCode: 422 });
	});

	test('a row that already names a hidden one: another column, the whole row sent back, an upsert; a move is refused', async () => {
		const values = { diaryId: ann.diary, accountId: ann.deletedAccount };
		const [note] = (await db.insert(notes).values({ tenantId: HOME, code: 'old', ...values }).returning()) as Row[];
		await asBob(async () => {
			await notesRepo.update(note!.id, { body: 'another column' });
			await notesRepo.update(note!.id, { ...values, body: 'the whole row' });
			await notesRepo.update(note!.id, { diaryId: ann.diary.toUpperCase(), accountId: ann.deletedAccount.toUpperCase() });
			await notesRepo.updateByCode('old', { ...values, diaryId: ann.diary.toUpperCase() });
			await notesRepo.upsertMany([{ code: 'old', ...values, body: 'upserted' }]);
			await notesRepo.upsertOne({ code: 'old', ...values, body: 'upserted again' });
		});
		for (const moved of [{ diaryId: ann.deletedDiary }, { accountId: ann.otherDeletedAccount }]) {
			const named = Object.values(moved)[0]!;
			expect(await refusal(() => asBob(() => notesRepo.update(note!.id, moved)), named)).toMatchObject({ statusCode: 422 });
			expect(await refusal(() => asBob(() => notesRepo.updateByCode('old', moved)), named)).toMatchObject({ statusCode: 422 });
		}
		expect(await refusal(() => asBob(() => notesRepo.upsertMany([{ code: 'old', diaryId: ann.deletedDiary }])), ann.deletedDiary)).toMatchObject({ statusCode: 422 });
		// No such row is still not found, whatever the update names.
		expect(await asBob(() => notesRepo.update(UNKNOWN, { diaryId: ann.diary }))).toBeNull();
	});

	test('a write over several rows passes a key only when every one of them has it', async () => {
		const row = { tenantId: HOME, body: 'pair' };
		await db.insert(notes).values([{ ...row, code: 'one', diaryId: ann.diary }, { ...row, code: 'two' }]);
		const write = (diaryId: string) => () => asBob(() => notesRepo.updateByBody('pair', { diaryId }));
		const unknown = await refusal(write(UNKNOWN), UNKNOWN);
		expect(unknown).toMatchObject({ statusCode: 422, constraint: null });
		expect(await refusal(write(ann.diary), ann.diary)).toEqual(unknown);
		const held = async () => ((await db.select().from(notes).orderBy(notes.code)) as Row[]).map((note) => note.diaryId);
		expect(await held()).toEqual([ann.diary, null]);
		// Another hidden row on the second is still not this one.
		await db.update(notes).set({ diaryId: ann.deletedDiary }).where(eq(notes.code, 'two'));
		expect(await refusal(write(ann.diary), ann.diary)).toEqual(unknown);
		await db.update(notes).set({ diaryId: ann.diary }).where(eq(notes.code, 'two'));
		expect(await refusal(write(ann.diary), ann.diary)).toBe('written');
		// No row at all: nothing holds it, so the answer is the unknown one's.
		expect(await refusal(() => asBob(() => notesRepo.updateByBody('none', { diaryId: ann.diary })), ann.diary)).toEqual(unknown);
	});

	for (const [write, run] of [
		['update', (noteId: string, values: Row) => notesRepo.update(noteId, values)],
		['updateLink', (_noteId: string, values: Row) => notesRepo.updateByCode('old', values)],
	] as const) {
		test(`${write}: a key that passes because the row has it is not written, so a clear in between stays`, async () => {
			const [note] = (await db.insert(notes).values({ tenantId: HOME, code: 'old', diaryId: ann.diary, planId: ann.plan }).returning()) as Row[];
			notesRepo.meanwhile = () => db.update(notes).set({ diaryId: null }).where(eq(notes.id, note!.id));
			try {
				await asBob(() => run(note!.id, { diaryId: ann.diary, planId: ann.plan, body: 'the whole row' }));
			} finally {
				notesRepo.meanwhile = async () => {};
			}
			const [after] = (await db.select().from(notes).where(eq(notes.id, note!.id))) as Row[];
			expect(after).toMatchObject({ diaryId: null, planId: ann.plan, body: 'the whole row' });
			// A key the writer may name is written as sent.
			await asAnn(() => run(note!.id, { diaryId: ann.diary }));
			expect(((await db.select().from(notes).where(eq(notes.id, note!.id))) as Row[])[0]).toMatchObject({ diaryId: ann.diary });
		});
	}

	test('a column copied from the row a kept key names follows the key the row has when it is written', async () => {
		const clipsRepo = new Clips(db);
		const [other] = (await db.insert(diaries).values({ tenantId: HOME, userId: ANN, code: 'ann-other' }).returning()) as Row[];
		for (const [moved, code] of [[other!.id, 'ann-other'], [null, null]] as const) {
			const clip = await asAnn(() => clipsRepo.create({ diaryId: ann.diary }));
			expect(clip).toMatchObject({ diaryCode: 'ann' });
			clipsRepo.meanwhile = () => db.update(clips).set({ diaryId: moved, diaryCode: code }).where(eq(clips.id, clip.id));
			const written = await asBob(() => clipsRepo.update(clip.id, { diaryId: ann.diary, body: 'the whole row' }));
			clipsRepo.meanwhile = async () => {};
			expect(written).toMatchObject({ diaryId: moved, diaryCode: code, body: 'the whole row' });
		}
	});

	test("a part's owner in another workspace is refused like an unknown one, on create and on update", async () => {
		const itemsRepo = new Items(db);
		const box = async (tenantId: string) => ((await db.insert(boxes).values({ tenantId }).returning()) as Row[])[0]!.id as string;
		const [here, there] = [await box(HOME), await box(AWAY)];
		const create = (boxId: string) => refusal(() => asBob(() => itemsRepo.create({ boxId })), boxId);
		const unknown = await create(UNKNOWN);
		expect(unknown).toMatchObject({ statusCode: 422, constraint: null });
		expect(await create(there)).toEqual(unknown);
		const item = await asBob(() => itemsRepo.create({ boxId: here }));
		const move = (boxId: string) => refusal(() => asBob(() => itemsRepo.update(item.id, { boxId })), boxId);
		expect(await move(UNKNOWN)).toEqual(unknown);
		expect(await move(there)).toEqual(unknown);
		expect(await count('items')).toBe(1);
	});

	test("an upsert over a unique that Ann's row holds answers the same whatever her row names", async () => {
		const [parent] = (await db.insert(logs).values({ tenantId: HOME, userId: ANN, code: 'parent' }).returning()) as Row[];
		await db.update(logs).set({ parentId: parent!.id }).where(eq(logs.id, ann.log));
		const same = await refusal(() => asBob(() => logsRepo.upsertMany([{ code: 'ann-log', parentId: parent!.id }])), parent!.id);
		const other = await refusal(() => asBob(() => logsRepo.upsertMany([{ code: 'ann-log', parentId: ann.log }])), ann.log);
		expect(same).toMatchObject({ statusCode: 422 });
		expect(other).toEqual(same);
	});

	test('a batch holds a row and one that names it', async () => {
		const parent = crypto.randomUUID();
		await asBob(() => logsRepo.upsertMany([{ id: parent, code: 'parent' }, { code: 'child', parentId: parent.toUpperCase() }]));
		const own = crypto.randomUUID();
		await asBob(() => logsRepo.upsertOne({ id: own, code: 'itself', parentId: own }));
		expect(await count('logs')).toBe(4);
	});

	test("a batch that names Ann's id in a row found by another unique, and points at it in the next, is refused", async () => {
		await asBob(() => logsRepo.upsertMany([{ code: 'bob-log' }]));
		const unknown = await refusal(() => asBob(() => logsRepo.upsertMany([{ code: 'x', parentId: UNKNOWN }])), UNKNOWN);
		const write = () =>
			asBob(() => logsRepo.upsertMany([{ id: ann.log, code: 'bob-log' }, { code: 'points', parentId: ann.log }]));
		expect(await refusal(write, ann.log)).toEqual(unknown);
		expect(await count('logs')).toBe(2);
		// One row alone, naming the id it gives itself and doesn't keep: written and taken back.
		const itself = { id: ann.log, code: 'bob-log', parentId: ann.log };
		for (const alone of [() => logsRepo.upsertMany([itself]), () => logsRepo.upsertOne(itself)]) {
			expect(await refusal(() => asBob<unknown>(alone), ann.log)).toEqual(unknown);
		}
		expect((await db.select().from(logs).where(eq(logs.code, 'bob-log'))) as Row[]).toMatchObject([{ parentId: null }]);
		// In a caller's transaction, which goes on: the batch alone is taken back.
		await asBob(() =>
			logsRepo.transaction(async (tx) => {
				await logsRepo.upsertMany([{ id: ann.log, code: 'bob-log' }, { code: 'points', parentId: ann.log }], tx).catch(() => undefined);
				await logsRepo.create({ code: 'after' }, tx);
			}),
		);
		expect(await count('logs')).toBe(3);
	});

	test('a sync run as Bob: a parent he cannot read is not found, in the words of one that is not there', async () => {
		const run = (diary: string) => () => asBob(() => importsRepo.integrationUpsertOne({ externalId: 'r', diary }, 'p'));
		const unknown = await refusal(run('nothing'), 'nothing');
		const hidden = await refusal(run('ann-diary'), 'ann-diary');
		expect(unknown).toContain('unresolved parent');
		expect(hidden).toEqual(unknown);
		expect(JSON.stringify(hidden)).not.toContain(ann.diary);
		expect(await count('imports')).toBe(0);
		// An optional one is left empty, and a deleted row of the workspace's is written, by a sync.
		await asAnn(() => importsRepo.integrationUpsertOne({ externalId: 'r', diary: 'ann-diary', account: 'gone' }, 'p'));
		const [row] = (await db.select().from(imports)) as Row[];
		expect(row).toMatchObject({ diaryId: ann.diary, accountId: ann.deletedAccount });
		// And Bob's sync of the row that already names Ann's diary goes through.
		await asBob(() => importsRepo.integrationUpsertOne({ externalId: 'r', diary: 'ann-diary' }, 'p'));
	});

	test("nobody can stop Ann from deleting her own row, from her workspace or through an entity with no tenant", async () => {
		const fresh = (await db.insert(plans).values({ userId: ANN }).returning()) as Row[];
		const plan = fresh[0]!.id as string;
		expect(await refusal(() => asBob(() => notesRepo.create({ code: 'x', planId: plan })), plan)).toMatchObject({ statusCode: 422 });
		expect(await refusal(() => as(person(CY, AWAY), () => remindersRepo.create({ planId: plan })), plan)).toMatchObject({ statusCode: 422 });
		class Plans extends BaseRepository<Row, typeof plans, any> {
			protected readonly table = plans;
			protected override readonly behaviors: BehaviorConfig = { timestamps: false, softDelete: false, userTracking: true, ...noTenant };
		}
		expect(await asAnn(() => new Plans(db).delete(plan))).toMatchObject({ id: plan });
	});

	test('one read for each checked key a write names, one for each key of a batch, none for any other', async () => {
		const reads = () => statements.filter((q) => q.startsWith('select')).length;
		await asAnn(() => notesRepo.create({ code: 'none', body: 'b', diaryId: null }));
		expect(reads()).toBe(0);
		await asAnn(() => notesRepo.create({ code: 'two', diaryId: ann.diary, planId: ann.plan }));
		expect(reads()).toBe(2);
		statements.length = 0;
		await asAnn(() => notesRepo.upsertMany([1, 2, 3].map((n) => ({ code: `batch-${n}`, diaryId: ann.diary, planId: ann.plan }))));
		expect(reads()).toBe(2);
		statements.length = 0;
		const [note] = (await db.select().from(notes).where(eq(notes.code, 'two'))) as Row[];
		statements.length = 0;
		await asAnn(() =>
			notesRepo.transaction(async (tx) => {
				const patch = { diaryId: ann.diary };
				await notesRepo.findForWrite(note!.id, patch, tx);
				await notesRepo.update(note!.id, patch, tx);
			}),
		);
		// The reference once, and the locked row.
		expect(reads()).toBe(2);
	});
});
