/**
 * LIST-1: a list with no `sort_by` reads the tenant's index backwards and sorts nothing.
 *
 * The statement is the one the GENERATED service's `page()` sends, over the generated repository: it is kept from the
 * pool, then explained with the same values. The 5,000 rows matter: a small table is read whole and sorted whatever it has.
 *
 * The control puts the narrow index back, under the same name, in a transaction that is rolled back.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { scaffoldDatabaseUrl } from '../harness-env';
import { acting } from '../../_acting';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT = '11111111-1111-4111-8111-111111111111';
const EACH = `generate_series(1, 5000) g`;
/** Each row its own `created_at`: the rows of one statement share `now()`. */
const AT = `now() - g * interval '1 second'`;

interface Case {
	readonly entity: 'invoice' | 'category' | 'email';
	/** The table whose index the list reads, and its name. */
	readonly table: string;
	readonly index: string;
	/** What the table had before: the tenant alone. */
	readonly narrow: string;
	readonly seed: readonly string[];
}

const ACCOUNT = randomUUID();

const CASES: readonly (readonly [string, Case])[] = [
	[
		'a table with soft delete and four other indexes on the tenant first, a customer beside each row',
		{
			entity: 'invoice',
			table: 'invoices',
			index: 'invoices_tenant_id_idx',
			narrow: 'tenant_id',
			seed: [
				`INSERT INTO accounts (id, name) VALUES ('${ACCOUNT}', 'Acme')`,
				`INSERT INTO invoices (tenant_id, number, status, line_count, issued_at, customer_id, created_at)
				 SELECT '${TENANT}', 'N-' || g, 'open', 1, now(), '${ACCOUNT}', ${AT} FROM ${EACH}`,
			],
		},
	],
	[
		'a table without soft delete',
		{
			entity: 'category',
			table: 'categories',
			index: 'categories_tenant_id_idx',
			narrow: 'tenant_id',
			seed: [`INSERT INTO categories (tenant_id, code, slug, created_at) SELECT '${TENANT}', 'c' || g, 's' || g, ${AT} FROM ${EACH}`],
		},
	],
	[
		"a family child, whose list sorts its base's rows",
		{
			entity: 'email',
			table: 'communications',
			index: 'communications_tenant_id_idx',
			narrow: 'tenant_id',
			seed: [
				`INSERT INTO communications (id, tenant_id, kind, occurred_at, source, external_id, created_at)
				 SELECT md5(g::text)::uuid, '${TENANT}', 'email', now(), 'test', 'x' || g, ${AT} FROM ${EACH}`,
				`INSERT INTO emails (id, tenant_id, subject) SELECT md5(g::text)::uuid, '${TENANT}', 's' || g FROM ${EACH}`,
			],
		},
	],
];

let pool: Pool;
/** Every statement the pool was handed, with its values. */
const sent: { text: string; values: unknown[] }[] = [];
const services: Record<string, { page(): Promise<{ items: unknown[] }> }> = {};
let asTenant: <T>(fn: () => Promise<T>) => Promise<T>;
let truncateAll: () => Promise<void>;
let closeDb: () => Promise<void>;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ truncateAll, closeDb } = await import('./setup'));
	const { withRequester } = await import('@shared/base-classes/tenant-context');
	asTenant = (fn) => withRequester({ userId: null, organizationId: null, tenantId: TENANT }, fn);
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const { relations, SCOPES } = await import('@gen/generated/relations');
	const { scopedClient } = await import('@shared/base-classes/scoped-client');
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
	(pool as any).query = (config: string | { text: string }, values?: unknown[], ...rest: unknown[]) => {
		sent.push({ text: typeof config === 'string' ? config : config.text, values: values ?? [] });
		return query(config, values, ...rest);
	};
	const db = scopedClient(drizzle({ client: pool, relations }), SCOPES);
	// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in shapes.test.ts).
	const { InvoiceRepository } = (await import('@gen/modules/invoices/invoice.repository')) as any;
	const { InvoiceService } = (await import('@gen/modules/invoices/invoice.service')) as any;
	const { CategoryRepository } = (await import('@gen/modules/categories/category.repository')) as any;
	const { CategoryService } = (await import('@gen/modules/categories/category.service')) as any;
	const { CommunicationRepository } = (await import('@gen/modules/communications/communication.repository')) as any;
	const { EmailRepository } = (await import('@gen/modules/emails/email.repository')) as any;
	const { EmailService } = (await import('@gen/modules/emails/email.service')) as any;
	services.invoice = acting({ holds: ['invoice.read'] }, new InvoiceService(new InvoiceRepository(db)));
	services.category = acting({ holds: ['category.read'] }, new CategoryService(new CategoryRepository(db)));
	services.email = acting({ holds: ['email.read'] }, new EmailService(new EmailRepository(db, new CommunicationRepository(db))));
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await pool.end();
	await closeDb();
});

async function plan(client: Client, statement: { text: string; values: unknown[] }): Promise<string> {
	const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${statement.text}`, statement.values);
	return rows.map((r) => r['QUERY PLAN']).join('\n');
}

d("LIST-1 — the tenant's index carries a list's default order", () => {
	test.each(CASES)(
		'%s',
		async (_name, c) => {
			await truncateAll();
			const client = new Client({ connectionString: scaffoldDatabaseUrl() });
			await client.connect();
			try {
				for (const insert of c.seed) await client.query(insert);
				await client.query('ANALYZE');
				sent.length = 0;
				const page = await asTenant(() => services[c.entity]!.page());
				expect(page.items).toHaveLength(50);
				const statement = sent.find((s) => / order by .* limit /is.test(s.text));
				expect(statement).toBeDefined();

				const read = await plan(client, statement!);
				console.log(`${c.entity}:\n${read}`);
				expect(read).toContain(`Index Scan Backward using ${c.index} on ${c.table}`);
				expect(read).not.toMatch(/\bSort\b/);

				await client.query('BEGIN');
				try {
					await client.query(`DROP INDEX ${c.index}`);
					await client.query(`CREATE INDEX ${c.index} ON ${c.table} (${c.narrow})`);
					const narrow = await plan(client, statement!);
					console.log(`${c.entity}, narrow index:\n${narrow}`);
					expect(narrow).toMatch(/\bSort\b/);
				} finally {
					await client.query('ROLLBACK');
				}
			} finally {
				await client.end();
			}
		},
		60_000,
	);
});
