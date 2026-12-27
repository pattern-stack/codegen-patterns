/**
 * CAP-2 role edges against real Postgres, through the GENERATED repository and relations manifest.
 *
 * LAYER-1 deleted the role relation methods (`callService.caller(callId)`, two queries through the actor's
 * repository). What replaces them is the read every other relation has: REL-1 emits one edge per role, keyed by the
 * role name, so the owner's repository reads the actor in the same statement.
 *
 *   call   patterns: [Communication]
 *          roles: caller (one → agent, NOT NULL), handler (one → agent, nullable): two roles onto ONE actor
 *   agent  patterns: [Actor], soft delete, `shapes.reference: [name]`
 *
 *   RR-1  `findById(id, { with: { caller: true, handler: true } })` returns both actors' rows, keyed by role, in one
 *         statement
 *   RR-2  the actor's scope rides the role hop: a soft-deleted caller reads back `null`, as any hop's target does
 *   RR-3  `CallShapes.detailed` carries each role as the actor's reference (`{ id, name }`), never its other columns
 *   RR-4  the service's API reads (LAYER-2) default to those shapes: `get` (detailed) and `page` (summary) each carry
 *         both roles as the actor's reference, in one statement for `get` and one per query for `page`
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { eq } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { acting } from '../../_acting';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type { agents as Agents, calls as Calls } from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let agents: typeof Agents;
let calls: typeof Calls;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in shapes.test.ts).
let CallRepository: any;
let CallShapes: any;
let CallService: any;
let countingDb: any;
let endCountingPool: () => Promise<void>;
let statementCount = 0;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ agents, calls } = await import('../schema'));
	({ CallRepository } = await import('@gen/modules/calls/call.repository'));
	({ CallShapes } = await import('@gen/modules/calls/call.shapes'));
	({ CallService } = await import('@gen/modules/calls/call.service'));
	// A client that counts the statements it is handed (as shapes.test.ts does).
	const { Pool } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const { relations } = await import('@gen/generated/relations');
	const { scaffoldDatabaseUrl } = await import('../harness-env');
	const pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
	(pool as any).query = (...args: unknown[]) => {
		statementCount++;
		return query(...args);
	};
	countingDb = drizzle({ client: pool, relations });
	endCountingPool = () => pool.end();
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await endCountingPool();
	await closeDb();
});

async function seed() {
	const db = getTestDb();
	const [ada, bo] = await db
		.insert(agents)
		.values([
			{ name: 'Ada', email: 'ada@example.com' },
			{ name: 'Bo', email: 'bo@example.com' },
		])
		.returning();
	const [call] = await db
		.insert(calls)
		.values({ subject: 'Renewal', callerAgentId: ada!.id, handlerAgentId: bo!.id })
		.returning();
	return { ada: ada!, bo: bo!, call: call! };
}

d('CAP-2 — a role reads through the repository, in one statement, scoped like any hop', () => {
	test('RR-1 — both roles onto one actor come back keyed by role, in one statement', async () => {
		const { ada, bo, call } = await seed();
		const repo = new CallRepository(countingDb);

		statementCount = 0;
		const row = await repo.findById(call.id, { with: { caller: true, handler: true } });
		expect(statementCount).toBe(1);

		expect(row.subject).toBe('Renewal');
		expect(row.caller).toMatchObject({ id: ada.id, name: 'Ada', email: 'ada@example.com' });
		expect(row.handler).toMatchObject({ id: bo.id, name: 'Bo', email: 'bo@example.com' });
	});

	test('RR-2 — a soft-deleted actor is out of scope through the role hop', async () => {
		const { ada, bo, call } = await seed();
		await getTestDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, ada.id));

		const row = await new CallRepository(getTestDb()).findById(call.id, { with: { caller: true, handler: true } });
		expect(row.caller).toBeNull();
		expect(row.handler).toMatchObject({ id: bo.id });
	});

	test("RR-3 — the detailed shape carries each role as the actor's reference", async () => {
		const { ada, bo, call } = await seed();
		const repo = new CallRepository(countingDb);

		statementCount = 0;
		const row = await repo.findById(call.id, CallShapes.detailed);
		expect(statementCount).toBe(1);

		expect(row.caller).toEqual({ id: ada.id, name: 'Ada' });
		expect(row.handler).toEqual({ id: bo.id, name: 'Bo' });
	});

	test("RR-4 — the service's get and page carry each role as the actor's reference, by default", async () => {
		const { ada, bo, call } = await seed();
		const service = acting({ holds: ['call.read'] }, new CallService(new CallRepository(countingDb)));

		statementCount = 0;
		const row = await service.get(call.id);
		expect(statementCount).toBe(1);
		expect(row.caller).toEqual({ id: ada.id, name: 'Ada' });
		expect(row.handler).toEqual({ id: bo.id, name: 'Bo' });

		statementCount = 0;
		const page = await service.page();
		// One statement for the rows, one for the count.
		expect(statementCount).toBe(2);
		expect(page.total).toBe(1);
		expect(page.items[0].caller).toEqual({ id: ada.id, name: 'Ada' });
		expect(page.items[0].handler).toEqual({ id: bo.id, name: 'Bo' });
	});
});
