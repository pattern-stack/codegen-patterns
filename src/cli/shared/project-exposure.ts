/**
 * The CLI side of who can be reached how, as run-level rejections, so the run stops before anything is written: the entities
 * whose `expose:` can't be generated (ADR-051 §2), and what would give out an encrypted column (USER-1). The rules are the
 * derivation's (`src/derived/api/neighbours.ts`, `encrypted.ts`); which ways in the project generates is `projectWaysIn`'s.
 *
 * Only for a set every other pre-flight check passed. One whose relations can't be loaded has a cause of its own, which
 * the relations and access post-steps report by name; the composition refuses the same issues again before it writes one.
 */

import { configOrDefaults } from '../../config/project-config.js';
import { junctionsDirFor } from '../../config/junctions-dir.js';
import { encryptedIssues } from '../../derived/api/encrypted.js';
import { exposureIssues, type ExposureIssue } from '../../derived/api/neighbours.js';
import { emitsFrontend, projectSyncMode } from '../../derived/sync/index.js';
import { loadRelationsEmitContext, type RelationsConfigInput } from '../../emitters/relations/load-context.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { WayIn } from '../../schema/expose.js';
import { isPatternStackWiring } from '../../targets/apps.js';
import { targetPairRow } from '../../targets/pairs.js';
import { projectWaysIn } from '../../targets/ways-in.js';
import type { Context } from './context.js';
import { textRejection, type RunRejection } from './run-rejections.js';

export function exposureRejections(ctx: Context, sourceOf: (entity: string) => string | null): RunRejection[] {
	const ways = projectWaysIn(configOrDefaults(ctx.config));
	let relations: RelationsEmitContext;
	let issues: ExposureIssue[];
	try {
		relations = loadRelationsEmitContext(ctx.cwd, ctx.config as RelationsConfigInput | null | undefined, { junctionsDir: junctionsDirFor(ctx.cwd) }).ctx;
		issues = exposureIssues(relations, ways);
	} catch {
		return [];
	}
	return [
		...issues.map((issue) => ({ file: sourceOf(issue.entity), message: `expose: ${issue.message}` })),
		...encryptedRejections(ctx, relations, ways, sourceOf),
	];
}

function encryptedRejections(ctx: Context, relations: RelationsEmitContext, ways: WayIn[], sourceOf: (entity: string) => string | null): RunRejection[] {
	const { target } = configOrDefaults(ctx.config);
	// Tables and nothing else: nothing is given out.
	if (targetPairRow(target).layers === 'storage') return [];
	try {
		return encryptedIssues({
			relations,
			ways,
			commands: isPatternStackWiring(target),
			projectMode: projectSyncMode(ctx.config),
			frontend: emitsFrontend(ctx.config),
		}).map(({ on, name, message, edits }) => ({ file: on === 'entity' ? sourceOf(name) : null, message, details: [...edits] }));
	} catch (err) {
		// The set's relations are sound by now, so a table that can't be worked out is this check's to report: never a pass.
		return [textRejection(null, (err as Error).message)];
	}
}
