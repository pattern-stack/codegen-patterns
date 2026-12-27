/**
 * The frontend goldens and the frontend smoke emit straight from their entity sets, past the pre-flight that refuses an
 * entity which cannot have a feed (SYNC-1). So each set is held to it here: a golden that pins a collection `entity new`
 * would never write is a golden of nothing.
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { loadContext } from '../../../cli/shared/context';
import { projectSync } from '../../../cli/shared/project-sync';
import { parseCodegenConfig } from '../../../config/project-config';
import { syncIssueLine, syncIssuesOf } from '../../../derived/sync';
import { REPO_ROOT } from '../../derived/_inputs';

/** Each set, as its harness generates it: a frontend, whose project says `mode: electric`. */
const SETS = ['test/frontend-golden', 'test/relations-golden', 'test/smoke/fixtures-frontend'];

describe('the frontend fixture sets', () => {
	for (const set of SETS) {
		it(`${set}: every entity that syncs can have a feed`, async () => {
			const cwd = join(REPO_ROOT, set);
			const ctx = await loadContext({ cwd, skipDetection: true });
			const config = parseCodegenConfig({ generate: { frontend: true }, frontend: { sync: { mode: 'electric' } } }, 'codegen.config.yaml');
			const sync = await projectSync({ ...ctx, config }, { entitiesDir: join(cwd, 'entities'), junctionsDir: join(cwd, 'junctions') });
			expect(syncIssuesOf(sync.issues, 'error').map(syncIssueLine)).toEqual([]);
			expect(sync.feeds.length).toBeGreaterThan(0);
		});
	}
});
