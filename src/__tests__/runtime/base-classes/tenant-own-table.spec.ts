/**
 * The tenant's own table (TEN-2), without a database: the statements a `household` repository sends when its scope is
 * `{ tenantScoped: true, tenantColumn: 'id' }`. What Postgres does with them is `test/scaffold/tests/tenant-own-table.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { drizzle } from 'drizzle-orm/node-postgres';

import { OutOfScopeWriteError } from '../../../../runtime/base-classes/inheritance';
import { isTenantItself } from '../../../../runtime/base-classes/scope-filters';
import { CrossTenantWriteError, MissingTenantIdError, withAllTenants } from '../../../../runtime/base-classes/tenant-context';
import { MissingReferenceError } from '../../../../runtime/db-constraint-errors';
import {
	as,
	HomeRepository,
	HouseholdRepository,
	HOUSEHOLDS_SCOPE,
	HouseRulesRepository,
	InvoiceRepository,
	INVOICES_SCOPE,
	NoticeRepository,
	OpenHouseRulesRepository,
	OpenRuleRepository,
	RoomRepository,
	RuleRepository,
} from './_household';

const ANN = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

/**
 * A client that records what it is sent, transactions aside, and has no rows (a count of them is 0) but `rows`, the
 * answers to the first statements.
 */
function client(...rows: unknown[][][]) {
	const sent: Array<{ text: string; values: unknown[] }> = [];
	const query = async (cfg: { text: string } | string, values: unknown[] = []) => {
		const text = typeof cfg === 'string' ? cfg : cfg.text;
		if (/^(begin|commit|rollback|savepoint|release)/.test(text)) return { rows: [], fields: [] };
		sent.push({ text, values });
		return { rows: rows[sent.length - 1] ?? (text.includes('count(') ? [[0]] : []), fields: [] };
	};
	return { db: drizzle({ client: { query } as never }) as never, sent };
}
function household() {
	const { db, sent } = client();
	return { repo: new HouseholdRepository(db), sent };
}
type Run = (repo: HouseholdRepository) => Promise<unknown>;

const READS: Array<[string, Run]> = [
	['list', (repo) => repo.list()],
	['count', (repo) => repo.count()],
	['findById', (repo) => repo.findById(BOB)],
	['findByIds', (repo) => repo.findByIds([BOB])],
	['exists', (repo) => repo.exists(BOB)],
];
const CHANGES: Array<[string, Run]> = [
	['findForWrite', (repo) => repo.findForWrite(BOB, {})],
	['update', (repo) => repo.update(BOB, { name: 'X' })],
	['delete', (repo) => repo.delete(BOB)],
	['restore', (repo) => repo.restore(BOB)],
	['softDeleteByExternalId', (repo) => repo.softDeleteByExternalId('x-bob', 'crm')],
];
const UPSERTS: Array<[string, Run]> = [
	['upsertByNaturalKey', (repo) => repo.upsertByNaturalKey({ slug: 'bobs', name: 'X' })],
	['upsertMany', (repo) => repo.upsertMany([{ slug: 'bobs', name: 'X' }])],
	['integrationUpsertOne', (repo) => repo.integrationUpsertOne({ externalId: 'x-bob', name: 'X' }, 'crm')],
];

describe("the tenant's own table", () => {
	it('is the one whose tenant column is its own `id`', () => {
		expect(isTenantItself(HOUSEHOLDS_SCOPE)).toBe(true);
		expect(isTenantItself(INVOICES_SCOPE)).toBe(false);
		expect(isTenantItself({ tenantScoped: false })).toBe(false);
	});

	it.each([...READS, ...CHANGES])('%s asks for the row that is the tenant', async (_name, run) => {
		const { repo, sent } = household();
		await as(ANN, () => run(repo));
		expect(sent).toHaveLength(1);
		const at = sent[0]!.values.indexOf(ANN) + 1;
		expect(at).toBeGreaterThan(0);
		expect(sent[0]!.text).toContain(`"households"."id" = $${at}`);
	});

	it.each([...READS, ...CHANGES, ...UPSERTS])('%s is refused with no tenant named, and nothing is sent', async (_name, run) => {
		const { repo, sent } = household();
		await expect(as(undefined, () => run(repo))).rejects.toBeInstanceOf(MissingTenantIdError);
		expect(sent).toEqual([]);
	});

	it.each(CHANGES)('%s is refused inside `withAllTenants`, and nothing is sent', async (_name, run) => {
		const { repo, sent } = household();
		await expect(as(ANN, () => withAllTenants(() => run(repo)))).rejects.toBeInstanceOf(CrossTenantWriteError);
		expect(sent).toEqual([]);
	});

	it.each(UPSERTS)("%s inside `withAllTenants` may update any household's row: its key names one over them all", async (_name, run) => {
		const { repo, sent } = household();
		// This client answers with no row, which reads as one the guard left alone. The statement is what says it had none.
		await expect(as(ANN, () => withAllTenants(() => run(repo)))).rejects.toBeInstanceOf(OutOfScopeWriteError);
		// The write, and for the two repository upserts the read behind a row it did not return (IMPORT-1).
		expect(sent).toHaveLength(_name === 'integrationUpsertOne' ? 1 : 2);
		const { text, values } = sent[0]!;
		// Nothing in the statement's `where` says whose household.
		expect(text).toMatch(/on conflict \(("slug"|"provider","external_id")\) do update set (?!.* where .*"households"\."id" =)/);
		expect(values).not.toContain(ANN);
	});

	it.each([
		['with a tenant', (run: () => Promise<unknown>) => as(ANN, run)],
		['with none', (run: () => Promise<unknown>) => as(undefined, run)],
		['across them all', (run: () => Promise<unknown>) => as(ANN, () => withAllTenants(run))],
	] as const)('a create %s writes no tenant and asks for none', async (_who, asWho) => {
		const { repo, sent } = household();
		await asWho(() => repo.create({ name: 'Cabin' }));
		expect(sent).toHaveLength(1);
		expect(sent[0]!.values).not.toContain(ANN);
		expect(sent[0]!.text).toMatch(/^insert into .*"households" .* values \(default, /);
	});

	it.each(UPSERTS)('%s: its key as declared, for a unique over all tenants, and only the caller’s row updated', async (_name, run) => {
		const { repo, sent } = household();
		await expect(as(ANN, () => run(repo))).rejects.toBeInstanceOf(OutOfScopeWriteError);
		expect(sent).toHaveLength(_name === 'integrationUpsertOne' ? 1 : 2);
		const { text, values } = sent[0]!;
		expect(text).toMatch(/on conflict \(("slug"|"provider","external_id")\) do update set /);
		expect(text.split(' do update set ')[1]).toContain(`"households"."id" = $${values.indexOf(ANN) + 1}`);
	});
});

describe("what is under the tenant's own row", () => {
	it.each([
		['a tenant-scoped part', (db: never) => new RoomRepository(db), { householdId: ANN, name: 'Hall' }],
		['a part with no word about tenants', (db: never) => new NoticeRepository(db), { householdId: ANN, name: 'Hall' }],
		['a tenant-scoped version', (db: never) => new HouseRulesRepository(db), { householdId: ANN }],
		['a version with no word about tenants', (db: never) => new OpenHouseRulesRepository(db), { householdId: ANN }],
	] as const)('%s asks for the household by its `id`, once, before it is written', async (_which, make, input) => {
		const { db, sent } = client();
		// This client has no household, so each is refused as one under an id that names none.
		await expect(as<unknown>(ANN, () => make(db).create(input as never))).rejects.toBeInstanceOf(MissingReferenceError);
		expect(sent).toHaveLength(1);
		// The one it names, and the tenant asked on the household's own `id`.
		expect(sent[0]!.text).toMatch(/"households"\."id" in \(\$1\)\) and .*"households"\."id" = \$2/);
		expect(sent[0]!.values).toEqual([ANN, ANN]);
	});

	it.each([
		['a tenant-scoped version', (db: never) => new HouseRulesRepository(db)],
		['a version with no word about tenants', (db: never) => new OpenHouseRulesRepository(db)],
	] as const)('%s asks for its household again in its own transaction, by its `id` too', async (_which, make) => {
		// The household is there when the write asks first, and is not when the version tree does.
		const { db, sent } = client([[ANN]]);
		await expect(as(ANN, () => make(db).create({ householdId: ANN }))).rejects.toBeInstanceOf(MissingReferenceError);
		expect(sent).toHaveLength(2);
		expect(sent[1]!.text).toMatch(/^select "id" from "tenant_own_table"\."households" where /);
		expect(sent[1]!.text.match(/"households"\."id" = /g)).toHaveLength(2);
		expect(sent[1]!.values).toEqual([ANN, ANN]);
	});

	it.each([
		['create', (repo: NoticeRepository) => repo.create({ householdId: BOB, name: 'X' })],
		['findForWrite', (repo: NoticeRepository) => repo.findForWrite(BOB, {})],
		['update', (repo: NoticeRepository) => repo.update(BOB, { name: 'X' })],
		['delete', (repo: NoticeRepository) => repo.delete(BOB)],
		['upsertMany', (repo: NoticeRepository) => repo.upsertMany([{ householdId: BOB, name: 'X' }])],
	] as const)('%s of a part with no tenant column is refused inside `withAllTenants`, and nothing is sent', async (_name, run) => {
		const { db, sent } = client();
		await expect(as<unknown>(ANN, () => withAllTenants(() => run(new NoticeRepository(db)) as Promise<unknown>))).rejects.toBeInstanceOf(CrossTenantWriteError);
		expect(sent).toEqual([]);
	});

	it('nor is one two rows below it written there: neither a version with no tenant column, nor a part of it', async () => {
		const { db, sent } = client();
		await expect(as<unknown>(ANN, () => withAllTenants(() => new OpenRuleRepository(db).update(BOB, { name: 'X' })))).rejects.toBeInstanceOf(CrossTenantWriteError);
		await expect(as<unknown>(ANN, () => withAllTenants(() => new OpenHouseRulesRepository(db).publish(BOB)))).rejects.toBeInstanceOf(CrossTenantWriteError);
		expect(sent).toEqual([]);
	});

	it('a sync looks a household up by its external id among the one it may, or all of them inside `withAllTenants`', async () => {
		const lookup = async (who: (run: () => Promise<unknown>) => Promise<unknown>) => {
			const { db, sent } = client([[BOB]], [[BOB]], [[ANN]], [[BOB]]);
			const run = () => new InvoiceRepository(db).integrationUpsertOne({ externalId: 'i1', name: 'Rent', householdId: ANN, payerExternalId: 'x-bob' }, 'crm');
			// The invoice's own insert has no answer here. Before it came its lookup, whether that household may be read, and whether both may be named.
			await expect(who(run)).rejects.toBeInstanceOf(OutOfScopeWriteError);
			expect(sent).toHaveLength(5);
			expect(sent[4]!.values).toContain(BOB);
			return sent[0]!;
		};
		const own = await lookup((run) => as(ANN, run));
		expect(own.text).toContain('"households"."id" = ');
		expect(own.values).toEqual(['crm', 'x-bob', ANN, 1]);
		const all = await lookup((run) => as(ANN, () => withAllTenants(run)));
		expect(all.text).toContain('from "tenant_own_table"."households" where ');
		expect(all.text).not.toContain('"households"."id" = ');
		expect(all.values).toEqual(['crm', 'x-bob', 1]);
	});

	it('a part of a version is read through both', async () => {
		const { db, sent } = client();
		await as(ANN, () => new RuleRepository(db).list());
		expect(sent[0]!.text).toMatch(/exists \(select 1 from "tenant_own_table"."house_rules" .*exists \(select 1 from "tenant_own_table"."households" /);
	});

	it('a kind, which has its id, is asked for by its own', async () => {
		const { db, sent } = client();
		await as(ANN, () => new HomeRepository(db).update(BOB, { floors: 1 }));
		expect(sent[0]!.text).toContain('"homes"."id" = ');
		expect(sent[0]!.values).toContain(ANN);
	});
});
