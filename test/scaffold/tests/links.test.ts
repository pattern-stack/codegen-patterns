/**
 * PART-3 — a link is an entity: what the deleted `relationship:` kind got wrong, on real Postgres.
 *
 * The links under test are `employment` (a contact at an account, over time), `contact_link` (one contact and another)
 * and `person_organization`, the file `links.md` tells an upgrading app to write, between one user's own row and a
 * tenant's. They are copied from the relationship smoke's set, where `tsc` holds their types. Everything goes through
 * the GENERATED repositories and DTOs.
 *
 *   LK-1  an omitted `status` is stored as its default, through the repository and through SQL (#943: the kind's
 *         column was nullable with no default, so it stored NULL)
 *   LK-2  away from UTC, the date and the decimal the create DTO parsed are what the row reads back, the stored day is
 *         the day sent, and the output DTO accepts the row (#771, #867, #942)
 *   LK-3  a second period for the same pair is a second row, and `upsertByNaturalKey` updates the first
 *   LK-4  one read from a contact follows its links both ways, and the database refuses to delete a linked contact
 *   LK-5  a link between a tenant's row and a user's is stamped with both, and read by that user in that tenant alone:
 *         by its repository, by a read written by hand and as an include; with nobody asking, it refuses
 *   LK-6  a declared `is_active` is stored as sent, `true` when it isn't, and changes with an update
 *   LK-7  a link outlives a soft-deleted end, which reads back `null`
 *   LK-8  the pair is unique per tenant and person, and each end has an index that serves it, read back from Postgres
 *   LK-9  the SQL `links.md` gives an upgrading app, run as written over the old kind's own table: the generated table then
 *         takes every row, an ended link is still an ended one, before its planned end too, and the old unique index is gone
 *   LK-10 its lines for a memo shared with a user: whom it is for moves to `with_user_id`, and `user_id` says whose it is
 *   LK-11 an end its reader may not see can't be named (REF-2); one that is reads back `null`, by name or by hand, and the link
 *         is its maker's alone; the database too refuses a link to an end of another tenant (KEY-1)
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { Pool, type PoolClient } from 'pg';
import { scaffoldDatabaseUrl } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in parts.test.ts).
let ContactRepository: any;
let AccountRepository: any;
let EmploymentRepository: any;
let ContactLinkRepository: any;
let CreateEmploymentSchema: any;
let EmploymentOutputSchema: any;
let PersonRepository: any;
let OrganizationRepository: any;
let PersonOrganizationRepository: any;
let CreatePersonOrganizationSchema: any;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ ContactRepository } = await import('@gen/modules/contacts/contact.repository'));
	({ AccountRepository } = await import('@gen/modules/accounts/account.repository'));
	({ EmploymentRepository } = await import('@gen/modules/employments/employment.repository'));
	({ ContactLinkRepository } = await import('@gen/modules/contact-links/contact-link.repository'));
	({ CreateEmploymentSchema } = await import('@gen/modules/employments/dto/create-employment.dto'));
	({ EmploymentOutputSchema } = await import('@gen/modules/employments/dto/employment-output.dto'));
	({ PersonRepository } = await import('@gen/modules/persons/person.repository'));
	({ OrganizationRepository } = await import('@gen/modules/organizations/organization.repository'));
	({ PersonOrganizationRepository } = await import('@gen/modules/person-organizations/person-organization.repository'));
	({ CreatePersonOrganizationSchema } = await import('@gen/modules/person-organizations/dto/create-person-organization.dto'));
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
});
afterAll(async () => {
	if (SHOULD_RUN_SCAFFOLD) await closeDb();
});

const rowsOf = async (query: ReturnType<typeof sql>) => (await getTestDb().execute(query)).rows as Record<string, unknown>[];

d('links as entities (PART-3)', () => {
	let ada: { id: string };
	let grace: { id: string };
	let acme: { id: string };
	beforeEach(async () => {
		await truncateAll();
		const contacts = new ContactRepository(getTestDb());
		ada = await contacts.create({ firstName: 'Ada', lastName: 'L', email: 'ada@example.com' });
		grace = await contacts.create({ firstName: 'Grace', lastName: 'H', email: 'grace@example.com' });
		acme = await new AccountRepository(getTestDb()).create({ name: 'Acme' });
	});

	test('LK-1: an omitted status is stored as its default, by the repository and by SQL', async () => {
		const row = await new EmploymentRepository(getTestDb()).create({
			contactId: ada.id,
			accountId: acme.id,
			type: 'employed_by',
			validFrom: new Date('2026-01-15'),
		});
		expect(row.status).toBe('active');
		await getTestDb().execute(
			sql`insert into employments (contact_id, account_id, type, valid_from) values (${ada.id}, ${acme.id}, 'advises', '2026-01-15')`,
		);
		expect(await rowsOf(sql`select type, status from employments order by type`)).toEqual([
			{ type: 'advises', status: 'active' },
			{ type: 'employed_by', status: 'active' },
		]);
	});

	test('LK-3: a second period is a second row; the natural key updates the first', async () => {
		const employments = new EmploymentRepository(getTestDb());
		const first = { contactId: ada.id, accountId: acme.id, type: 'employed_by', validFrom: new Date('2020-01-01') };
		const a = await employments.upsertByNaturalKey({ ...first, title: 'Engineer' });
		const b = await employments.upsertByNaturalKey({ ...first, validFrom: new Date('2025-01-01'), title: 'Director' });
		const again = await employments.upsertByNaturalKey({ ...first, title: 'Senior engineer', status: 'ended' });
		expect([a.created, b.created, again.created]).toEqual([true, true, false]);
		expect(again.row.id).toBe(a.row.id);
		expect(await rowsOf(sql`select title, status from employments order by valid_from`)).toEqual([
			{ title: 'Senior engineer', status: 'ended' },
			{ title: 'Director', status: 'active' },
		]);
	});

	test('LK-4: one read follows a contact’s links both ways; a linked contact can’t be deleted', async () => {
		const links = new ContactLinkRepository(getTestDb());
		await links.create({ fromContactId: ada.id, toContactId: grace.id, type: 'reports_to' });
		await links.create({ fromContactId: grace.id, toContactId: ada.id, type: 'introduced', introducerId: grace.id });

		const name = { columns: { firstName: true } } as const;
		const read = await new ContactRepository(getTestDb()).findById(ada.id, {
			columns: { firstName: true },
			with: {
				linksFrom: { columns: { type: true }, with: { toContact: name } },
				linksTo: { columns: { type: true }, with: { fromContact: name, introducer: name } },
			},
		});
		expect(read).toEqual({
			firstName: 'Ada',
			linksFrom: [{ type: 'reports_to', toContact: { firstName: 'Grace' } }],
			linksTo: [{ type: 'introduced', fromContact: { firstName: 'Grace' }, introducer: { firstName: 'Grace' } }],
		});

		// Contacts soft-delete through their repository, so the refusal is asked of the database itself.
		const refused = await getTestDb()
			.execute(sql`delete from contacts where id = ${grace.id}`)
			.then(() => null, (e: any) => e.cause?.code ?? e.code);
		expect(refused).toBe('23503');
	});

	d('away from UTC', () => {
		const before = process.env.TZ;
		beforeAll(() => {
			process.env.TZ = 'America/New_York';
		});
		afterAll(() => {
			// Bun ignores a TZ set after a delete, so an unset one goes back to the zone `bun test` starts in.
			process.env.TZ = before ?? 'UTC';
		});

		test('LK-2: the row reads back what the create DTO parsed, and its output DTO accepts it', async () => {
			// West of UTC, midnight UTC is the day before: the zone in which a shifted day would show.
			expect(new Date(2026, 0, 15).getTimezoneOffset()).toBe(300);

			const dto = CreateEmploymentSchema.parse({
				contactId: ada.id,
				accountId: acme.id,
				type: 'employed_by',
				validFrom: '2026-01-15',
				confidence: '0.75',
			});
			const row = await new EmploymentRepository(getTestDb()).create(dto);
			expect(row.validFrom).toEqual(dto.validFrom);
			expect(row.confidence).toBe('0.75');
			expect(await rowsOf(sql`select valid_from::text as day from employments`)).toEqual([{ day: '2026-01-15' }]);
			const output = EmploymentOutputSchema.safeParse(row);
			expect(output.error?.issues ?? []).toEqual([]);
			expect(output.data.validFrom).toEqual(new Date('2026-01-15T00:00:00.000Z'));
		});
	});
});

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_B = '44444444-4444-4444-8444-444444444444';

d('a link between a user’s own row and a tenant’s (PART-3)', () => {
	const as = <T>(userId: string, tenantId: string, run: () => Promise<T>): Promise<T> => withRequester({ userId, tenantId }, run);
	const mine = <T>(run: () => Promise<T>) => as(USER_A, TENANT_A, run);
	let links: any;
	let organizations: any;
	let ada: { id: string };
	let acme: { id: string };
	let link: { id: string; tenantId: string; userId: string };
	const input = () => ({ personId: ada.id, organizationId: acme.id, type: 'employed_by', validFrom: '2026-01-15' });

	beforeEach(async () => {
		await truncateAll();
		links = new PersonOrganizationRepository(getTestDb());
		organizations = new OrganizationRepository(getTestDb());
		await mine(async () => {
			ada = await new PersonRepository(getTestDb()).create({ name: 'Ada' });
			acme = await organizations.create({ name: 'Acme' });
			link = await links.create(CreatePersonOrganizationSchema.parse(input()));
		});
	});

	/** Every way to read the link, as what each returns: how many rows. */
	const reads = async (): Promise<Record<string, number>> => {
		const db = getTestDb() as any;
		const byId = await links.findById(link.id);
		return {
			byId: byId ? 1 : 0,
			list: (await links.list()).length,
			count: await links.count(),
			byOrganization: (await links.findByOrganizationId(acme.id)).length,
			byHand: (await db.query.person_organizations.findMany()).length,
		};
	};

	test('LK-5: stamped with the tenant and the user, and read by that user in that tenant alone', async () => {
		expect([link.tenantId, link.userId]).toEqual([TENANT_A, USER_A]);
		const all = { byId: 1, list: 1, count: 1, byOrganization: 1, byHand: 1 };
		const none = { byId: 0, list: 0, count: 0, byOrganization: 0, byHand: 0 };
		expect(await mine(reads)).toEqual(all);
		expect(await as(USER_B, TENANT_A, reads)).toEqual(none);
		expect(await as(USER_A, TENANT_B, reads)).toEqual(none);
		await expect(links.list()).rejects.toThrow(/PersonOrganizationRepository/);
		// The scope is built when the query is awaited, so the refusal comes from inside an async function.
		await expect((async () => (getTestDb() as any).query.person_organizations.findMany())()).rejects.toThrow(/person_organizations: No requester/);
	});

	test('LK-6: `is_active` is stored as sent, true when it isn’t, and changes with an update', async () => {
		await mine(async () => {
			await links.create(CreatePersonOrganizationSchema.parse({ ...input(), type: 'advises', isActive: false }));
			const stored = () => rowsOf(sql`select type::text, is_active from person_organizations order by person_organizations.type`);
			expect(await stored()).toEqual([
				{ type: 'advises', is_active: false },
				{ type: 'employed_by', is_active: true },
			]);
			await links.update(link.id, { isActive: false });
			expect((await stored())[1]).toEqual({ type: 'employed_by', is_active: false });
		});
	});

	test('LK-7: a link outlives a soft-deleted end, which reads back null', async () => {
		await mine(async () => {
			await organizations.delete(acme.id);
			const read = await links.findById(link.id, {
				columns: { type: true },
				with: { organization: { columns: { name: true } }, person: { columns: { name: true } } },
			});
			expect(read).toEqual({ type: 'employed_by', organization: null, person: { name: 'Ada' } });
		});
	});

	test('LK-11: a link says nothing of an end its reader may not see, and is not read by whose end it is', async () => {
		const ends = { columns: { type: true }, with: { person: { columns: { name: true } }, organization: { columns: { name: true } } } } as const;
		const minesAlone = [{ type: 'employed_by', person: { name: 'Ada' }, organization: { name: 'Acme' } }];
		const advises = () => links.create(CreatePersonOrganizationSchema.parse({ ...input(), type: 'advises' }));
		const code = (write: () => Promise<unknown>) => write().then(() => null, (e: any) => ({ code: e.cause?.code ?? e.code, constraint: e.cause?.constraint }));
		/** As a link written before its maker lost sight of Ada, or by the app itself: past the repository. */
		const stored = (userId: string, tenantId: string) =>
			(getTestDb() as any).execute(sql`
				insert into person_organizations (person_id, organization_id, type, valid_from, user_id, tenant_id)
				select person_id, organization_id, 'advises', valid_from, ${userId}, ${tenantId} from person_organizations where type = 'employed_by'`);
		// Ada is user A's own, and Acme is tenant A's.
		const seen = { type: 'advises', person: null, organization: { name: 'Acme' } };
		await as(USER_B, TENANT_A, async () => {
			// They can't name Ada (REF-2), and a link that does so already says nothing of her.
			expect(await code(advises)).toEqual({ code: '23503', constraint: undefined });
			await stored(USER_B, TENANT_A);
			const [made] = await links.list();
			expect(await links.findById(made.id, ends)).toEqual(seen);
			expect(await links.list(ends)).toEqual([seen]);
			expect(await (getTestDb() as any).query.person_organizations.findMany(ends)).toEqual([seen]);
		});
		expect(await mine(() => links.list(ends))).toEqual(minesAlone);

		// From another tenant there is no such link, not even their own user's: both ends are tenant A's.
		await as(USER_A, TENANT_B, async () => {
			expect(await code(advises)).toEqual({ code: '23503', constraint: undefined });
			expect(await code(() => stored(USER_A, TENANT_B))).toEqual({ code: '23503', constraint: 'person_organizations_person_fk' });
			expect(await links.list(ends)).toEqual([]);
		});
		expect(await mine(() => links.list(ends))).toEqual(minesAlone);
	});

	test('LK-8: unique per tenant and person, and an index that serves each end behind the tenant', async () => {
		const indexes = await rowsOf(sql`select indexname, indexdef from pg_indexes where tablename = 'person_organizations' order by 1`);
		const columns = Object.fromEntries(indexes.map((i) => [i.indexname, /\((.*)\)/.exec(String(i.indexdef))?.[1]]));
		expect(columns).toEqual({
			person_organizations_pkey: 'id',
			person_organizations_tenant_id_idx: 'tenant_id, created_at, id',
			person_organizations_tenant_id_organization_id_idx: 'tenant_id, organization_id',
			person_organizations_unique_idx: 'tenant_id, person_id, organization_id, type, valid_from, user_id',
			person_organizations_user_id_idx: 'user_id',
		});
		// A second period is a second row, and the same one updates the first.
		await mine(async () => {
			const again = await links.upsertByNaturalKey({ ...CreatePersonOrganizationSchema.parse(input()), title: 'Engineer' });
			const later = await links.upsertByNaturalKey(CreatePersonOrganizationSchema.parse({ ...input(), validFrom: '2026-06-01' }));
			expect([again.created, again.row.id, later.created]).toEqual([false, link.id, true]);
		});
	});
});

/** The page's fenced SQL: what to look for first, then what to run. */
const pageSql = () => {
	const page = readFileSync(resolve(import.meta.dir, '../../../consumer-skills/entities/links.md'), 'utf8');
	return [...page.matchAll(/^```sql\n([\s\S]*?)^```$/gm)].map((m) => m[1]!);
};

d('the page’s SQL over the old kind’s table (PART-3)', () => {
	let client: PoolClient;
	let pool: Pool;
	const [ADA, BO, ACME, BOLT] = ['a', 'b', 'c', 'd'].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
	const query = async (text: string) => (await client.query(text)).rows as Record<string, unknown>[];
	/** A statement at a time, going on after an error, as `psql` reads a file. In one message Postgres would undo it all by itself. */
	const asPsql = async (text: string): Promise<string[]> => {
		const errors: string[] = [];
		for (const statement of text.split(/;(?=[ \t]*(?:--.*)?$)/m).filter((part) => part.trim() !== '')) {
			await client.query(statement).catch((e: { code: string }) => errors.push(e.code));
		}
		return errors;
	};
	const columns = async () => (await query(`select column_name from information_schema.columns where table_schema = 'old_kind' and table_name = 'person_organizations'`)).map((r) => r.column_name);

	beforeEach(async () => {
		await truncateAll();
		pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
		client = await pool.connect();
		// What `relationship new` printed for the page's own "before" file, `temporal: true` written out, so the index held `valid_from`.
		await client.query(`
			drop schema if exists old_kind cascade; create schema old_kind; set search_path to old_kind; set timezone to 'UTC';
			create type person_organization_type as enum ('employed_by', 'advises');
			create type person_organization_source as enum ('manual', 'system', 'import', 'integration', 'ai');
			create table persons (id uuid primary key, name text, tenant_id uuid, user_id uuid not null);
			create table organizations (id uuid primary key, name text, tenant_id uuid);
			create table person_organizations (
				id uuid primary key default gen_random_uuid(),
				person_id uuid not null references persons, organization_id uuid not null references organizations,
				type person_organization_type not null, valid_from date, valid_to date, is_current boolean default true,
				source person_organization_source, confidence numeric(3,2), title text, is_active boolean default true,
				created_at timestamptz not null default now(), updated_at timestamptz not null default now()
			);
			create unique index person_organizations_unique_idx on person_organizations (person_id, organization_id, type, valid_from);
			insert into persons values ('${ADA}', 'Ada', '${TENANT_A}', '${USER_A}'), ('${BO}', 'Bo', '${TENANT_B}', '${USER_B}');
			insert into organizations values ('${ACME}', 'Acme', '${TENANT_A}'), ('${BOLT}', 'Bolt', '${TENANT_B}');
			insert into person_organizations (person_id, organization_id, type, valid_from, valid_to, is_current, is_active, title, created_at, updated_at) values
				('${ADA}', '${ACME}', 'employed_by', '2024-01-15', null, true, true, 'current', '2024-01-15', '2024-01-15'),
				('${ADA}', '${ACME}', 'employed_by', '2020-01-15', null, false, true, 'ended, no day', '2020-01-15', '2023-06-30'),
				('${ADA}', '${ACME}', 'employed_by', '2019-01-15', '2019-12-31', false, null, 'ended', '2019-01-15', '2023-06-30'),
				('${ADA}', '${ACME}', 'employed_by', '2025-01-15', '2999-12-31', true, true, 'planned end', '2025-01-15', '2025-01-15'),
				('${ADA}', '${ACME}', 'employed_by', '2018-01-15', '2999-12-31', false, true, 'ended early', '2018-01-15', '2023-06-30'),
				('${ADA}', '${ACME}', 'advises', null, null, true, true, 'undated', '2024-03-01', '2024-03-01'),
				('${ADA}', '${ACME}', 'advises', null, null, true, true, 'undated twin', '2024-03-01', '2024-03-01'),
				('${ADA}', '${BOLT}', 'advises', '2024-05-01', null, true, true, 'two tenants', '2024-05-01', '2024-05-01');`);
	});
	afterEach(async () => {
		await client.query('rollback; reset search_path; drop schema if exists old_kind cascade');
		client.release();
		await pool.end();
	});

	test('LK-9: its queries find what to decide, a clash changes nothing, and then the generated table takes every row', async () => {
		const [look, run] = pageSql();
		const [tenants, clashes, planned] = look!.split(/;$/m).filter((q) => q.trim() !== '');
		expect(await query(tenants!)).toEqual([expect.objectContaining({ tenant_id: TENANT_A, other_tenant_id: TENANT_B })]);
		const found = await query(clashes!);
		expect(found).toHaveLength(1);
		expect(found[0]!.ids).toHaveLength(2);
		const ends = await query(planned!);
		expect(await query(`select id from person_organizations where title = 'planned end'`)).toEqual(ends.map(({ id }) => ({ id })));

		const oldIndex = () => query(`select indexname from pg_indexes where schemaname = 'old_kind' and indexname = 'person_organizations_unique_idx'`);

		// Run anyway, it stops on the twins and leaves the table as it was.
		expect((await asPsql(run!))[0]).toBe('23505');
		expect(await columns()).toContain('is_current');
		expect(await columns()).not.toContain('tenant_id');
		expect(await oldIndex()).toHaveLength(1);

		await client.query(`update person_organizations set valid_from = '2024-02-01' where title = 'undated twin'; delete from person_organizations where title = 'two tenants'`);
		expect(await query(tenants!)).toEqual([]);
		expect(await query(clashes!)).toEqual([]);
		expect(await asPsql(run!)).toEqual([]);
		expect(await columns()).not.toContain('is_current');
		// Left there, the push would ask whether the new one is it renamed.
		expect(await oldIndex()).toEqual([]);
		expect(await query('select title, valid_from::text as from, valid_to::text as to, is_active from person_organizations order by valid_from')).toEqual([
			{ title: 'ended early', from: '2018-01-15', to: '2023-06-30', is_active: true },
			{ title: 'ended', from: '2019-01-15', to: '2019-12-31', is_active: true },
			{ title: 'ended, no day', from: '2020-01-15', to: '2023-06-30', is_active: true },
			{ title: 'current', from: '2024-01-15', to: null, is_active: true },
			{ title: 'undated twin', from: '2024-02-01', to: null, is_active: true },
			{ title: 'undated', from: '2024-03-01', to: null, is_active: true },
			{ title: 'planned end', from: '2025-01-15', to: '2999-12-31', is_active: true },
		]);
		// The page's rule for an app whose links can end on a day still to come.
		expect((await query('select title from person_organizations where valid_to IS NULL OR valid_to > now() order by valid_from')).map((r) => r.title)).toEqual([
			'current',
			'undated twin',
			'undated',
			'planned end',
		]);

		// The generated table's own rules (NOT NULL, the unique per tenant, the CHECK, both keys) take every row as it now is.
		const same = 'id, person_id, organization_id, valid_from, valid_to, confidence, title, is_active, created_at, updated_at, tenant_id, user_id';
		await client.query(`
			insert into public.persons (id, name, tenant_id, user_id) select id, name, tenant_id, user_id from persons;
			insert into public.organizations (id, name, tenant_id) select id, name, tenant_id from organizations;
			insert into public.person_organizations (${same}, type) select ${same}, type::text from person_organizations`);
		const read = await withRequester({ userId: USER_A, tenantId: TENANT_A }, () => new PersonOrganizationRepository(getTestDb()).list());
		expect(read).toHaveLength(7);
	});

	test('LK-10: a memo shared with Bob stays shared with Bob, and is Ann’s', async () => {
		const [ANN, BOB, MEMO] = [USER_A, USER_B, ACME];
		// The kind's own table for `from: memo`, `to: user`: the user it is for is on `user_id`.
		await client.query(`
			create table users (id uuid primary key); create table memos (id uuid primary key, user_id uuid not null);
			create table memo_users (id uuid primary key default gen_random_uuid(), memo_id uuid not null references memos, user_id uuid not null references users);
			create unique index memo_users_unique_idx on memo_users (memo_id, user_id);
			insert into users values ('${ANN}'), ('${BOB}'); insert into memos values ('${MEMO}', '${ANN}');
			insert into memo_users (memo_id, user_id) values ('${MEMO}', '${BOB}')`);
		const [, , rename] = pageSql();
		expect(await asPsql(rename!)).toEqual([]);
		expect(await query('select memo_id, with_user_id, user_id from memo_users')).toEqual([{ memo_id: MEMO, with_user_id: BOB, user_id: ANN }]);
	});
});
