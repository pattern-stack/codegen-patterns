/**
 * The CLI side of the access derivation (ACCESS-1): load the project's set as `project surface` does, derive
 * (`src/derived/access/`), and write `<generated>/permissions.ts` and `ACCESS.md` as an `entity new` post-step.
 */

import path from 'node:path';

import { junctionsDirFor, relationshipsDirFor } from '../../config/junctions-dir.js';
import { deriveProjectAccess, formatAccessIssues, type AccessIssue, type ProjectAccess } from '../../derived/access/index.js';
import { deriveProjectApiSurface, loadProjectApiContext } from '../../derived/api/project.js';
import { emitAccess, type EmitAccessResult } from '../../emitters/access/index.js';
import type { RelationsConfigInput } from '../../emitters/relations/index.js';
import { isJsonMode } from '../ui/json.js';
import { printError, printInfo, printWarning } from '../ui/output.js';
import type { Context } from './context.js';
import { loadAppPatternsForCli } from './pattern-globs.js';
import { projectLayout } from './project-layout.js';

export interface ProjectAccessDirs {
	/** Absolute path to the entities directory. Defaults to the project layout's. */
	entitiesDir?: string;
	/** Absolute path to the junctions directory. Defaults to `<cwd>/junctions`. */
	junctionsDir?: string;
}

/**
 * The project's access model. Loads the app patterns first, as every whole-set step does: a pattern decides an
 * entity's service methods, and so what a permission gates.
 */
export async function projectAccess(ctx: Context, dirs: ProjectAccessDirs = {}): Promise<ProjectAccess> {
	const loadErrors = await loadAppPatternsForCli(ctx);
	if (loadErrors.length > 0) {
		throw new Error(
			'app patterns could not be loaded, so the permissions their methods need cannot be derived:\n' +
				loadErrors.map((e) => `  ${e.file}: ${e.message}`).join('\n'),
		);
	}
	const api = loadProjectApiContext(ctx.cwd, ctx.config as RelationsConfigInput | null | undefined, {
		entitiesDir: dirs.entitiesDir ?? projectLayout(ctx.cwd, ctx.config).entities,
		junctionsDir: dirs.junctionsDir ?? junctionsDirFor(ctx.cwd),
		relationshipsDir: relationshipsDirFor(ctx.cwd),
	});
	return deriveProjectAccess({
		surface: deriveProjectApiSurface(api),
		definitions: api.relations.definitions.values(),
		config: ctx.config,
	});
}

/**
 * What generation does with each rule's issues. A `reference` issue (a grant naming something that does not exist)
 * always stops the files being written. A `coverage` issue (a permission no role is granted) is printed and the
 * files are still written: nothing checks a permission yet, so an ungranted one refuses nobody. ACCESS-2 turns the
 * check on and this cell to `error` in the same change. `codegen project access --check` fails on both today.
 */
export const GENERATION_SEVERITY: Readonly<Record<AccessIssue['rule'], 'error' | 'warning'>> = {
	reference: 'error',
	coverage: 'warning',
};

/** The declarations are wrong: the message lists every issue, one per line. */
export class AccessIssuesError extends Error {
	override readonly name = 'AccessIssuesError';
	constructor(readonly issues: readonly AccessIssue[]) {
		super(
			`access: ${issues.length} problem${issues.length === 1 ? '' : 's'} in the access declarations ` +
				`(codegen.config.yaml \`access:\` / \`contexts:\`, an entity's \`permissions:\`):\n${formatAccessIssues(issues)}`,
		);
	}
}

export interface RegenerateAccessResult extends EmitAccessResult {
	access: ProjectAccess;
	/** The issues generation reports and goes on past (`GENERATION_SEVERITY`: `warning`). */
	warnings: AccessIssue[];
}

/**
 * Regenerate `<generated>/permissions.ts` and `ACCESS.md`. Throws `AccessIssuesError`, writing nothing, when an issue's
 * rule is an `error` in `GENERATION_SEVERITY`.
 */
export async function regenerateAccess(
	opts: ProjectAccessDirs & { ctx: Context; generatedDir?: string; dryRun?: boolean },
): Promise<RegenerateAccessResult> {
	const { ctx, dryRun = false } = opts;
	const access = await projectAccess(ctx, opts);
	const errors = access.issues.filter((i) => GENERATION_SEVERITY[i.rule] === 'error');
	if (errors.length > 0) throw new AccessIssuesError(errors);
	const generatedDir = opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated;
	return {
		access,
		warnings: access.issues.filter((i) => GENERATION_SEVERITY[i.rule] === 'warning'),
		...emitAccess(access, generatedDir, { dryRun }),
	};
}

/** How many ungranted permissions the post-step names before it says "and N more". */
const UNGRANTED_NAMED = 12;

function ungrantedLine(permissions: readonly string[]): string {
	const named = permissions.slice(0, UNGRANTED_NAMED).join(', ');
	const more = permissions.length > UNGRANTED_NAMED ? ` and ${permissions.length - UNGRANTED_NAMED} more` : '';
	return (
		`access: ${permissions.length} permission${permissions.length === 1 ? ' is' : 's are'} granted to no role: ${named}${more}. ` +
		'Grant each in the `access:` block of codegen.config.yaml, or list it under `access.nobody`. ' +
		'`codegen project access` prints the table; `--check` fails on these.'
	);
}

/** The post-step's lines for a run that wrote the files: where, and each warning. */
export function accessReportLines(cwd: string, result: RegenerateAccessResult): { info: string[]; warnings: string[] } {
	const { access } = result;
	return {
		info: [
			`access: ${access.catalog.permissions.length} permissions, ${access.table.roles.length} roles → ` +
				`${path.relative(cwd, result.permissionsFile)}, ${path.relative(cwd, result.docFile)}`,
		],
		// One line, not one per permission: a new entity brings four at once, a new project dozens.
		warnings: result.warnings.length === 0 ? [] : [ungrantedLine(result.warnings.map((i) => i.at))],
	};
}

/**
 * The post-step as `entity new` and `junction new` run it: regenerate (or plan, on a dry run), print what was written
 * and each warning, and say whether it failed. A failure prints its error and fails the command: `permissions.ts` is
 * imported by app code, so a stale one is not optional output.
 */
export async function runAccessPostStep(
	opts: ProjectAccessDirs & { ctx: Context; generatedDir?: string; dryRun?: boolean },
): Promise<{ ok: boolean; result: RegenerateAccessResult | null }> {
	let result: RegenerateAccessResult;
	try {
		result = await regenerateAccess(opts);
	} catch (err: unknown) {
		printError(err instanceof Error ? err.message : String(err));
		return { ok: false, result: null };
	}
	if (!isJsonMode()) {
		const lines = accessReportLines(opts.ctx.cwd, result);
		for (const line of lines.info) printInfo(opts.dryRun ? `[dry run] ${line}` : line);
		for (const line of lines.warnings) printWarning(line);
	}
	return { ok: true, result };
}
