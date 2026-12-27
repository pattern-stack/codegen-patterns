/**
 * The sync golden (SYNC-1): the feeds of the sync fixture project (`test/fixtures/sync/`), read through the CLI's own
 * loader, and what each printer prints from them.
 *
 * - `feeds.json`: the derivation (`deriveProjectFeeds`).
 * - `electric.sql`: what `entity new` writes to `<generated>/sync/electric.sql`.
 * - `table.txt`: what `codegen project sync` prints.
 *
 * A change to what syncs, or to which table a rule reads, changes a file here.
 *
 * Regenerate after an intentional change:
 *   UPDATE_SYNC_GOLDEN=1 bun test src/__tests__/derived/sync/sync-golden.test.ts
 */

import { describe, expect, it } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadContext } from '../../../cli/shared/context';
import { projectSync } from '../../../cli/shared/project-sync';
import { formatFeeds, renderElectricSql } from '../../../emitters/sync';
import { REPO_ROOT } from '../_inputs';

const SNAPSHOT_DIR = join(REPO_ROOT, 'test/sync-golden');
const UPDATE = process.env.UPDATE_SYNC_GOLDEN === '1';

const ctx = await loadContext({ cwd: join(REPO_ROOT, 'test/fixtures/sync'), skipDetection: true });
const sync = await projectSync(ctx);
const current: Record<string, string> = {
	'electric.sql': renderElectricSql(sync.tables),
	'feeds.json': `${JSON.stringify(sync, null, '\t')}\n`,
	'table.txt': `${formatFeeds(sync).join('\n')}\n`,
};

describe('sync golden', () => {
	if (UPDATE) {
		it('regenerates the checked-in snapshots', () => {
			mkdirSync(SNAPSHOT_DIR, { recursive: true });
			for (const [file, content] of Object.entries(current)) writeFileSync(join(SNAPSHOT_DIR, file), content);
			expect(readdirSync(SNAPSHOT_DIR).sort()).toEqual(Object.keys(current).sort());
		});
		return;
	}

	it('covers these files, and nothing else', () => {
		expect(readdirSync(SNAPSHOT_DIR).sort()).toEqual(Object.keys(current).sort());
	});

	for (const [file, content] of Object.entries(current)) {
		it(`${file} matches its snapshot`, () => {
			expect(content).toBe(readFileSync(join(SNAPSHOT_DIR, file), 'utf8'));
		});
	}

	it('the fixture has no problem, and publishes a table that has no feed of its own', () => {
		expect(sync.issues).toEqual([]);
		expect(sync.tables.filter((t) => !sync.feeds.some((f) => f.table === t))).toEqual(['app_invoices']);
	});
});
