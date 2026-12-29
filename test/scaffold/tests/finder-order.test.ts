/**
 * #903 — the reference's finder gives a contact's rows in the order `queries:` declares (`created_at desc`), and settles
 * two rows of one time by `id`, so a `limit` takes the same rows each time.
 *
 * The rows are written in an order that is neither, and of the two with one time the higher id is written first.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { acting } from '../../_acting';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type { accounts as Accounts, contacts as Contacts } from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let accounts: typeof Accounts;
let contacts: typeof Contacts;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in shapes.test.ts).
let ContactRepository: any;
let ContactService: any;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ accounts, contacts } = await import('../schema'));
	({ ContactRepository } = await import('@gen/modules/contacts/contact.repository'));
	({ ContactService } = await import('@gen/modules/contacts/contact.service'));
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

const EARLY = new Date('2026-01-01T00:00:00Z');
const MIDDLE = new Date('2026-02-01T00:00:00Z');
const LATE = new Date('2026-03-01T00:00:00Z');

d("#903 — the reference's finder keeps the declared order", () => {
	test('newest first, one time settled by id, with and without a limit', async () => {
		const db = getTestDb();
		const accountId = randomUUID();
		await db.insert(accounts).values({ id: accountId, name: 'Acme' });
		const [lower, higher] = [randomUUID(), randomUUID()].sort() as [string, string];
		const [early, late] = [randomUUID(), randomUUID()];
		const row = (id: string, createdAt: Date) => ({ id, accountId, createdAt, firstName: 'A', lastName: 'B', email: `${id}@example.com` });
		for (const values of [row(higher, MIDDLE), row(early, EARLY), row(late, LATE), row(lower, MIDDLE)]) {
			await db.insert(contacts).values(values);
		}

		const service = acting({ holds: ['contact.read'] }, new ContactService(new ContactRepository(db)));
		const ids = async (opts?: { limit: number }) => ((await service.findByAccountId(accountId, opts)) as { id: string }[]).map((c) => c.id);

		expect(await ids()).toEqual([late, lower, higher, early]);
		expect(await ids({ limit: 2 })).toEqual([late, lower]);
		expect(await ids({ limit: 3 })).toEqual([late, lower, higher]);
	});
});
