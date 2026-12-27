/**
 * `runtime/db-constraint-errors.ts`: a write Postgres refused on a constraint → a 4xx body naming the field. The
 * driver errors below are node-postgres's, with the detail text Postgres sends, wrapped the way Drizzle wraps them
 * (`DrizzleQueryError`, the driver error as `cause`).
 */
import { describe, expect, it } from 'bun:test';
import * as jobsTables from '../../../packages/jobs/src/postgres/tables';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { constraintViolationBody, constraintViolationOf, MissingReferenceError, RUNTIME_TABLES } from '../../../runtime/db-constraint-errors';
import * as authSchema from '../../../runtime/subsystems/auth/auth-oauth-state.schema';
import * as bridgeSchema from '../../../runtime/subsystems/bridge/bridge-delivery.schema';
import * as cacheSchema from '../../../runtime/subsystems/cache/cache.schema';
import * as domainEventsSchema from '../../../runtime/subsystems/events/domain-events.schema';
import * as integrationSchema from '../../../runtime/subsystems/integration/integration-audit.schema';
import { refusalOf } from '../../../runtime/commands';

class DatabaseError extends Error {
	constructor(
		message: string,
		readonly code: string,
		readonly detail: string,
		readonly constraint: string,
		readonly table: string,
	) {
		super(message);
	}
}
/** What Drizzle throws: its own error with the driver's as `cause`. */
const drizzle = (cause: unknown) => Object.assign(new Error('Failed query: insert into "tasks" …'), { cause });

const FK = new DatabaseError(
	'insert or update on table "tasks" violates foreign key constraint "tasks_project_id_projects_id_fkey"',
	'23503',
	'Key (project_id)=(00000000-0000-4000-8000-000000000001) is not present in table "projects".',
	'tasks_project_id_projects_id_fkey',
	'tasks',
);

describe('a column whose name ends in a digit is named as the request names it', () => {
	it('409 on unique `address_2` says `address_2`, not `address2`', () => {
		const err = new DatabaseError(
			'duplicate key value violates unique constraint "accounts_address_2_billing_address_2_id_key"',
			'23505',
			'Key (address_2, billing_address_2_id)=(x, y) already exists.',
			'accounts_address_2_billing_address_2_id_key',
			'accounts',
		);
		expect(constraintViolationOf(drizzle(err))).toMatchObject({ status: 409, fields: ['address_2', 'billingAddress_2Id'] });
	});
});

describe('constraintViolationOf', () => {
	it('a foreign key that names no row: 422, the property name and the table', () => {
		const v = constraintViolationOf(drizzle(FK))!;
		expect(v).toMatchObject({ status: 422, code: 'foreign_key_violation', fields: ['projectId'], constraint: 'tasks_project_id_projects_id_fkey' });
		expect(v.message).toBe(
			'projectId does not name an existing projects row (constraint tasks_project_id_projects_id_fkey).',
		);
	});

	it('a delete of a row still referenced: 409 still_referenced, naming the referencing table', () => {
		const err = new DatabaseError(
			'update or delete on table "projects" violates foreign key constraint "tasks_project_id_projects_id_fkey" on table "tasks"',
			'23503',
			'Key (id)=(5dfb6118-5c52-4532-8e66-622354517c98) is still referenced from table "tasks".',
			'tasks_project_id_projects_id_fkey',
			'projects',
		);
		const v = constraintViolationOf(drizzle(err))!;
		expect(v).toMatchObject({ status: 409, code: 'still_referenced', fields: [] });
		expect(v.message).toBe(
			'This row is still referenced from tasks (constraint tasks_project_id_projects_id_fkey): delete or reassign those rows first.',
		);
	});

	it("Postgres 18's refused restrict delete (23001, its own words) is the same 409", () => {
		const err = new DatabaseError(
			'update or delete on table "projects" violates RESTRICT setting of foreign key constraint "tasks_project_fk" on table "tasks"',
			'23001',
			'Key (id, tenant_id)=(5dfb6118-5c52-4532-8e66-622354517c98, 11111111-1111-4111-8111-111111111111) is referenced from table "tasks".',
			'tasks_project_fk',
			'projects',
		);
		expect(constraintViolationOf(drizzle(err))).toMatchObject({
			status: 409,
			code: 'still_referenced',
			fields: [],
			message: 'This row is still referenced from tasks (constraint tasks_project_fk): delete or reassign those rows first.',
		});
	});

	it('a key of several columns names the reference alone, and never the tenant beside it', () => {
		const err = new DatabaseError(
			'insert or update on table "notes" violates foreign key constraint "notes_order_fk"',
			'23503',
			'Key (order_id, customer_id, tenant_id)=(515a30d2-0000-4000-8000-000000000001, c0000000-0000-4000-8000-000000000001, 11111111-1111-4111-8111-111111111111) is not present in table "orders".',
			'notes_order_fk',
			'notes',
		);
		expect(constraintViolationBody(constraintViolationOf(drizzle(err))!)).toEqual({
			statusCode: 422,
			error: 'Unprocessable Entity',
			code: 'foreign_key_violation',
			fields: 'orderId',
			constraint: 'notes_order_fk',
			message: 'orderId does not name an orders row it may point to (constraint notes_order_fk).',
		});
	});

	it('... also when a column beside it has a name that can`t be read: no other value comes out', () => {
		const tenant = '11111111-1111-4111-8111-111111111111';
		const of = (columns: string) =>
			constraintViolationOf(
				drizzle(
					new DatabaseError(
						'insert or update on table "notes" violates foreign key constraint "notes_order_fk"',
						'23503',
						`Key (${columns})=(515a30d2-0000-4000-8000-000000000001, ${tenant}) is not present in table "orders".`,
						'notes_order_fk',
						'notes',
					),
				),
			)!;
		expect(of('order_id, Tenant-Id')).toMatchObject({
			status: 422,
			fields: ['orderId'],
			message: 'orderId does not name an orders row it may point to (constraint notes_order_fk).',
		});
		expect(of('Order-Id, tenant_id')).toMatchObject({ status: 422, fields: [] });
		expect(of('Order-Id, tenant_id').message).not.toContain(tenant);
	});

	it('a taken unique value: 409, one field', () => {
		const err = new DatabaseError(
			'duplicate key value violates unique constraint "account_profiles_handle_uniq"',
			'23505',
			'Key (handle)=(acme) already exists.',
			'account_profiles_handle_uniq',
			'account_profiles',
		);
		const v = constraintViolationOf(drizzle(err))!;
		expect(v).toMatchObject({ status: 409, code: 'unique_violation', fields: ['handle'] });
		expect(v.message).toBe('handle is already taken (constraint account_profiles_handle_uniq).');
	});

	it('a taken composite unique: every field, in the constraint\'s order', () => {
		const err = new DatabaseError(
			'duplicate key value violates unique constraint "asset_tags_tenant_id_code_uniq"',
			'23505',
			'Key (tenant_id, code)=(t-1, A7) already exists.',
			'asset_tags_tenant_id_code_uniq',
			'asset_tags',
		);
		const v = constraintViolationOf(err)!;
		expect(v.fields).toEqual(['tenantId', 'code']);
		expect(v.message).toBe('tenantId, code are already taken (constraint asset_tags_tenant_id_code_uniq).');
	});

	it('says it a second time with no table and no constraint, for a caller who may not know there is one', () => {
		const taken = Object.assign(new Error('x'), { code: '23505', detail: 'Key (tenant_id, code)=(t, c) already exists.', constraint: 'tags_tenant_id_code_uniq' });
		const held = Object.assign(new Error('x'), { code: '23503', detail: 'Key (id)=(1) is still referenced from table "secrets".', constraint: 'secrets_project_id_projects_id_fk' });
		const missing = Object.assign(new Error('x'), { code: '23503', detail: 'Key (vault_id)=(1) is not present in table "secrets".', constraint: 'projects_vault_id_secrets_id_fk' });
		const crossed = Object.assign(new Error('x'), { code: '23503', detail: 'Key (order_id, tenant_id)=(1, t) is not present in table "orders".', constraint: 'notes_order_fk' });
		const bare = [Object.assign(new Error('x'), { code: '23505', constraint: 'secrets_uniq' }), Object.assign(new Error('x'), { code: '23503', constraint: 'secrets_fk' })];
		const said = [taken, held, missing, crossed, ...bare].map((err) => constraintViolationOf(err)!.detail);
		expect(said).toEqual([
			'tenantId, code are already taken.',
			'Other records still refer to this one.',
			'vaultId names no record that exists.',
			'orderId names no record it may point to.',
			'A value that must be unique is already taken.',
			'A key names no record that exists.',
		]);
	});

	it.each([
		// What Postgres 16 sends for a unique over an expression: the column inside a function of one column. Any other
		// expression names none, and then neither do its neighbours: `tenantId is already taken` would blame the tenant.
		['tenant_id, lower(number::text)', '(t-1, a7)', ['tenantId', 'number']],
		['lower(contact_email)', '(a@x.test)', ['contactEmail']],
		["COALESCE(share_slug, 'none, x'::text), code", '(none, A7)', []],
		['tenant_id, lower(TRIM(BOTH FROM email))', '(t-1, x@y.test)', []],
		["((COALESCE(a, ''::character varying)::text || ' '::text) || lower(b::text))", '( x)', []],
	])('a taken unique over %s names the request fields it can', (key, values, fields) => {
		const err = Object.assign(new Error('duplicate key value'), { code: '23505', detail: `Key (${key})=${values} already exists.`, constraint: 'u', table: 't' });
		const v = constraintViolationOf(drizzle(err))!;
		expect(v.fields).toEqual(fields);
		expect(v.message).toBe(`${fields.length === 0 ? 'a field' : fields.join(', ')} ${fields.length > 1 ? 'are' : 'is'} already taken (constraint u).`);
	});

	it("a taken unique does not tell a caller to update the row that has the value: it may be another tenant's", () => {
		const err = Object.assign(new Error('duplicate'), { code: '23505', detail: 'Key (share_slug)=(s) already exists.', constraint: 'u', table: 't' });
		expect(refusalOf(drizzle(err))!.instead).toBe('use a value no other row has');
	});

	describe('a CHECK (23514, DDL-1)', () => {
		/** Postgres names the constraint and the table, no column, and puts the whole row in the detail. */
		const check = (constraint: string | undefined, table: string) =>
			drizzle(
				Object.assign(new Error(`new row for relation "${table}" violates check constraint "${constraint}"`), {
					code: '23514',
					detail: 'Failing row contains (5dfb6118-5c52-4532-8e66-622354517c98, secret@example.com, paid, null).',
					constraint,
					table,
				}),
			);

		it('is a 422 naming the rule, and never repeats the row', () => {
			const v = constraintViolationOf(check('invoices_paid_has_a_date', 'invoices'))!;
			const body = constraintViolationBody(v);
			expect(body).toEqual({
				statusCode: 422,
				error: 'Unprocessable Entity',
				code: 'check_violation',
				fields: '',
				constraint: 'invoices_paid_has_a_date',
				message: 'The change would leave a row in invoices that breaks the rule invoices_paid_has_a_date.',
			});
			expect(Object.keys(body)).toEqual(['statusCode', 'error', 'code', 'fields', 'constraint', 'message']);
			expect(JSON.stringify(body)).not.toContain('secret@example.com');
		});

		it('a reference without the column its key is held with: a 422 that says which', () => {
			const v = constraintViolationOf(check('notes_order_id_needs_customer_id_match_check', 'notes'))!;
			expect(v).toMatchObject({ status: 422, code: 'foreign_key_violation', fields: ['orderId'] });
			expect(v.message).toBe('orderId needs customerId (constraint notes_order_id_needs_customer_id_match_check).');
			expect(v.detail).toBe('orderId needs customerId.');
			// The column is eight hex characters when its name didn't fit.
			expect(constraintViolationOf(check('notes_order_id_needs_0a1b2c3d_match_check', 'notes'))!.message).toBe(
				'orderId needs the value it is held with (constraint notes_order_id_needs_0a1b2c3d_match_check).',
			);
		});

		it('is a crash when no constraint is named, or the table is one the runtime writes', () => {
			expect(constraintViolationOf(check(undefined, 'invoices'))).toBeNull();
			expect(constraintViolationOf(check('domain_events_tier_routing_check', 'domain_events'))).toBeNull();
			expect(constraintViolationOf(check('job_runs_max_items_check', 'job_runs'))).toBeNull();
		});

		it('RUNTIME_TABLES is exactly the runtime tables that have a CHECK', () => {
			const modules = [authSchema, bridgeSchema, cacheSchema, domainEventsSchema, integrationSchema, jobsTables];
			const tables = modules.flatMap((m) => Object.values(m).filter((t) => is(t, PgTable)).map((t) => getTableConfig(t as PgTable)));
			// Every runtime file that declares a table is in `modules` (the jobs tables are their package's): add a new one here.
			const root = join(import.meta.dir, '../../..');
			const declaring = [...new Glob('runtime/**/*.ts').scanSync(root)].filter((f) => /= pgTable\(/.test(readFileSync(join(root, f), 'utf8')));
			expect(declaring).toHaveLength(modules.length - 1);
			expect(new Set(tables.filter((t) => t.checks.length > 0).map((t) => t.name))).toEqual(new Set(RUNTIME_TABLES));
		});

		it('a command refuses it with what to do instead', () => {
			expect(refusalOf(check('invoices_paid_has_a_date', 'invoices'))).toMatchObject({
				reason: 'check-violation',
				// The rule, and not the table: the row may be an entity's this caller does not know.
				detail: 'The change would leave a record that breaks the rule paid_has_a_date.',
				instead: 'change the request so that no row breaks the rule it names',
				data: { statusCode: 422, code: 'check_violation' },
			});
		});
	});

	describe('a row another still references, in the words of Postgres 16.13, 17.11, 18.7 and 19.0', () => {
		/** `table` is the referencing one, on every version. A refused new value for a referenced key reads the same. */
		const refused = (code: string, violates: string, constraint: string, detail: string) =>
			drizzle(new DatabaseError(`update or delete on table "projects" violates ${violates} "${constraint}" on table "tasks"`, code, detail, constraint, 'tasks'));
		const byKey = (constraint: string, detail: string) => refused('23503', 'foreign key constraint', constraint, detail);
		const byRestrict = (constraint: string, detail: string) => refused('23001', 'RESTRICT setting of foreign key constraint', constraint, detail);
		const FKEY = 'tasks_project_id_projects_id_fkey';

		it.each([
			['RESTRICT before Postgres 18, and NO ACTION on every version', byKey(FKEY, 'Key (id)=(1) is still referenced from table "tasks".')],
			['RESTRICT from Postgres 18', byRestrict(FKEY, 'Key (id)=(1) is referenced from table "tasks".')],
		])('%s: the same 409 still_referenced', (_what, error) => {
			expect(constraintViolationBody(constraintViolationOf(error)!)).toEqual({
				statusCode: 409,
				error: 'Conflict',
				code: 'still_referenced',
				fields: '',
				constraint: FKEY,
				message: `This row is still referenced from tasks (constraint ${FKEY}): delete or reassign those rows first.`,
			});
		});

		it.each([
			['a composite key', 'Key (id, tenant_id)=(4, 7) is still referenced from table "tasks".', 'Key (id, tenant_id)=(4, 7) is referenced from table "tasks".'],
			['a role that may not read the table', 'Key is still referenced from table "tasks".', 'Key is referenced from table "tasks".'],
		])('%s: the same answer before and after Postgres 18', (_what, before, after) => {
			const answer = constraintViolationOf(byRestrict('c', after))!;
			expect(answer).toMatchObject({ status: 409, code: 'still_referenced', fields: [] });
			expect(answer).toEqual(constraintViolationOf(byKey('c', before))!);
		});

		it('is a command\'s refusal too', () => {
			expect(refusalOf(byRestrict(FKEY, 'Key (id)=(1) is referenced from table "tasks".'))).toMatchObject({ reason: 'still-referenced', data: { statusCode: 409 } });
		});
	});

	it('finds the driver error however deep Drizzle (or a transaction) wrapped it', () => {
		expect(constraintViolationOf(drizzle(drizzle(drizzle(FK))))?.status).toBe(422);
	});

	it('still classifies when the detail is missing (no field to name)', () => {
		const err = Object.assign(new Error('x'), { code: '23505', constraint: 'c_uniq' });
		expect(constraintViolationOf(err)).toMatchObject({ status: 409, fields: [], constraint: 'c_uniq' });
	});

	it('is null for every other error, so it keeps the default handling', () => {
		expect(constraintViolationOf(new Error('boom'))).toBeNull();
		expect(constraintViolationOf(Object.assign(new Error('not null'), { code: '23502' }))).toBeNull();
		expect(constraintViolationOf({ status: 404 })).toBeNull();
		expect(constraintViolationOf(null)).toBeNull();
		expect(constraintViolationOf('23503')).toBeNull();
	});
});

// LINK-1: a link to a row the caller can't read is refused before the insert, with the answer Postgres gives for an id
// that names no row. One reader for both, so the two bodies can't drift apart.
describe('MissingReferenceError', () => {
	const id = '00000000-0000-4000-8000-000000000001';

	it("answers as the driver's foreign-key error does, minus the constraint name it can't know", () => {
		const unnamed = Object.assign(new Error('x'), { code: FK.code, detail: FK.detail });
		const body = constraintViolationBody(constraintViolationOf(new MissingReferenceError('project_id', id, 'projects'))!);
		expect(body).toEqual(constraintViolationBody(constraintViolationOf(drizzle(unnamed))!));
		expect(body).toEqual({
			statusCode: 422,
			error: 'Unprocessable Entity',
			code: 'foreign_key_violation',
			fields: 'projectId',
			constraint: null,
			message: 'projectId does not name an existing projects row.',
		});
	});
});

describe('constraintViolationBody', () => {
	it('has the key order of every generated error body: statusCode, error, code, details, message', () => {
		const body = constraintViolationBody(constraintViolationOf(drizzle(FK))!);
		expect(Object.keys(body)).toEqual(['statusCode', 'error', 'code', 'fields', 'constraint', 'message']);
		expect(body).toMatchObject({ statusCode: 422, error: 'Unprocessable Entity', fields: 'projectId' });
	});

	it('joins several fields with a comma', () => {
		const err = Object.assign(new Error('x'), { code: '23505', detail: 'Key (tenant_id, code)=(t, c) already exists.' });
		expect(constraintViolationBody(constraintViolationOf(err)!).fields).toBe('tenantId,code');
	});
});
