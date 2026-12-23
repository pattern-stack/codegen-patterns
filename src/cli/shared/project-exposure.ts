/**
 * The CLI side of `expose:` (ADR-051 §2): the entities whose exposure can't be generated, as run-level rejections, so the
 * run stops before anything is written. The rules are the derivation's (`src/derived/api/neighbours.ts`); which ways in the
 * project generates is `projectWaysIn`'s.
 *
 * Only for a set every other pre-flight check passed. One whose relations can't be loaded has a cause of its own, which
 * the relations and access post-steps report by name; the composition refuses the same issues again before it writes one.
 */

import { configOrDefaults } from '../../config/project-config.js';
import { junctionsDirFor } from '../../config/junctions-dir.js';
import { exposureIssues, type ExposureIssue } from '../../derived/api/neighbours.js';
import { loadRelationsEmitContext, type RelationsConfigInput } from '../../emitters/relations/load-context.js';
import { projectWaysIn } from '../../targets/ways-in.js';
import type { Context } from './context.js';
import type { RunRejection } from './run-rejections.js';

export function exposureRejections(ctx: Context, sourceOf: (entity: string) => string | null): RunRejection[] {
	let issues: ExposureIssue[];
	try {
		const { ctx: relations } = loadRelationsEmitContext(ctx.cwd, ctx.config as RelationsConfigInput | null | undefined, {
			junctionsDir: junctionsDirFor(ctx.cwd),
		});
		issues = exposureIssues(relations, projectWaysIn(configOrDefaults(ctx.config)));
	} catch {
		return [];
	}
	return issues.map((issue) => ({ file: sourceOf(issue.entity), message: `expose: ${issue.message}` }));
}
