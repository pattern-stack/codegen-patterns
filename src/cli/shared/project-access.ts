/**
 * The CLI side of the access derivation (ACCESS-1): load the project's surface as `project surface` does
 * (`loadProjectSurface`), derive (`src/derived/access/`), and write `<generated>/permissions.ts` and `ACCESS.md` as an
 * `entity new` / `junction new` post-step.
 */

import path from 'node:path';

import {
	deriveProjectAccess,
	formatAccessIssues,
	issuesOfSeverity,
	OWN_WORK_SUBSYSTEMS,
	type AccessIssue,
	type OwnWorkInput,
	type ProjectAccess,
} from '../../derived/access/index.js';
import { emitAccess, type EmitAccessResult } from '../../emitters/access/index.js';
import { printInfo, printWarning } from '../ui/output.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import { loadProjectSurface, type ProjectSurfaceDirs } from './project-surface.js';
import { isSubsystemInstalled } from './subsystem-detect.js';

export type ProjectAccessDirs = ProjectSurfaceDirs;

/** The project's access model, from the surface every whole-set reader loads. */
export async function projectAccess(ctx: Context, dirs: ProjectAccessDirs = {}): Promise<ProjectAccess> {
	const { api, surface } = await loadProjectSurface(ctx, dirs);
	return deriveProjectAccess({ surface, definitions: api.relations.definitions.values(), config: ctx.config, ownWork: ownWorkOf(ctx) });
}

/** What the project starts by itself (ACCESS-2b-1): the installed subsystems that do, and whether an event names its tenant. */
function ownWorkOf(ctx: Context): OwnWorkInput {
	return {
		installed: new Set(OWN_WORK_SUBSYSTEMS.filter((name) => isSubsystemInstalled(ctx, name))),
		eventsNameTheirTenant: ctx.config?.events?.multi_tenant === true,
	};
}

/** The declarations are wrong: the message lists every issue generation stops on, one per line. */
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
	/** The issues generation reports and goes on past (their rule's severity is `warning`, `ISSUE_RULES`). */
	warnings: AccessIssue[];
}

/**
 * Regenerate `<generated>/permissions.ts` and `ACCESS.md`. Throws `AccessIssuesError`, writing nothing, on any issue
 * whose severity is `error`.
 */
export async function regenerateAccess(
	opts: ProjectAccessDirs & { ctx: Context; generatedDir?: string; dryRun?: boolean },
): Promise<RegenerateAccessResult> {
	const { ctx, dryRun = false } = opts;
	const access = await projectAccess(ctx, opts);
	const errors = issuesOfSeverity(access, 'error');
	if (errors.length > 0) throw new AccessIssuesError(errors);
	const generatedDir = opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated;
	return { access, warnings: issuesOfSeverity(access, 'warning'), ...emitAccess(access, generatedDir, { dryRun }) };
}

/** How many warnings the post-step names before it says "and N more". */
const WARNINGS_NAMED = 12;

/** One line for every warning, not one per permission: a new entity brings four at once, a new project dozens. */
export function accessWarningLine(warnings: readonly AccessIssue[]): string {
	const named = warnings.slice(0, WARNINGS_NAMED).map((i) => i.at).join(', ');
	const more = warnings.length > WARNINGS_NAMED ? ` and ${warnings.length - WARNINGS_NAMED} more` : '';
	return (
		`access: ${warnings.length} warning${warnings.length === 1 ? '' : 's'} (${named}${more}): a permission no role is ` +
		"granted, a declaration that reaches nothing, or something the app's own work lacks. `codegen project access` names each and " +
		'says how to fix it; ' +
		'`--check` fails on them.'
	);
}

/** What the step reports: the `access` key of every `--json` payload. */
export interface AccessStepReport {
	/** `permissions.ts` and `ACCESS.md`, written (or, on a dry run, planned). */
	files: string[];
	/** Every issue generation goes past. */
	warnings: AccessIssue[];
}

export const accessStepReport = (result: RegenerateAccessResult): AccessStepReport => ({
	files: [result.permissionsFile, result.docFile],
	warnings: result.warnings,
});

/** The post-step's lines for a run that wrote the files: where, and the warnings. */
export function accessReportLines(cwd: string, result: RegenerateAccessResult): { info: string[]; warnings: string[] } {
	const { access } = result;
	return {
		info: [
			`access: ${access.catalog.permissions.length} permissions, ${access.table.roles.length} roles → ` +
				`${path.relative(cwd, result.permissionsFile)}, ${path.relative(cwd, result.docFile)}`,
		],
		warnings: result.warnings.length === 0 ? [] : [accessWarningLine(result.warnings)],
	};
}

/** The step's lines (text mode): what was written, and the warnings. */
export function printAccessStep(ctx: Context, result: RegenerateAccessResult, { dryRun = false } = {}): void {
	const lines = accessReportLines(ctx.cwd, result);
	for (const line of lines.info) printInfo(dryRun ? `[dry run] ${line}` : line);
	for (const line of lines.warnings) printWarning(line);
}
