/**
 * The CLI side of the access derivation (ACCESS-1): load the project's surface as `project surface` does
 * (`loadProjectSurface`), derive (`src/derived/access/`), and write `<generated>/permissions.ts` and `ACCESS.md` as an
 * `entity new` / `junction new` post-step.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
	ENTITY_INSTALLS,
	TENANT_NAMING,
	tenantOptionAt,
	deriveProjectAccess,
	formatAccessIssues,
	issuesOfSeverity,
	OWN_WORK_SUBSYSTEMS,
	ROLES_AT,
	type AccessFix,
	type AccessIssue,
	type OwnWorkInput,
	type ProjectAccess,
} from '../../derived/access/index.js';
import { emitAccess, type EmitAccessResult } from '../../emitters/access/index.js';
import { printInfo, printWarning } from '../ui/output.js';
import { accessFix } from './access-fix.js';
import type { Context } from './context.js';
import { namesItsTenant, ownEventsTable } from './tenant-options.js';
import { outsideActionsOf } from './outside-actions.js';
import { projectLayout } from './project-layout.js';
import { syncOf } from './project-sync.js';
import { loadProjectSurface, type ProjectSurfaceDirs } from './project-surface.js';
import { isSubsystemInstalled } from './subsystem-detect.js';

export type ProjectAccessDirs = ProjectSurfaceDirs;

/** The project's access model, from the surface every whole-set reader loads. */
export async function projectAccess(ctx: Context, dirs: ProjectAccessDirs = {}): Promise<ProjectAccess> {
	const loaded = await loadProjectSurface(ctx, dirs);
	const access = deriveProjectAccess({
		surface: loaded.surface,
		relations: loaded.api.relations,
		feeds: syncOf(ctx, loaded).feeds,
		outside: outsideActionsOf(ctx),
		config: ctx.config,
		ownWork: ownWorkOf(ctx),
	});
	const fix = accessFix({
		access,
		config: ctx.config?.access,
		contexts: ctx.config?.contexts,
		installs: ENTITY_INSTALLS.filter((name) => isSubsystemInstalled(ctx, name)),
		ownEventsTable: ownEventsTable(ctx),
		...configText(ctx),
	});
	return fix === null ? access : { ...access, fix };
}

/** The config as its author sees it: its text, and its name from the project's folder. */
function configText(ctx: Context): { source: string; file: string } {
	if (ctx.configPath === null) return { source: '', file: 'codegen.config.yaml' };
	return { source: fs.readFileSync(ctx.configPath, 'utf8'), file: path.relative(ctx.cwd, ctx.configPath) };
}

/** What the project starts by itself (ACCESS-2b-1): the installed subsystems that do, and whether each names its tenant. */
function ownWorkOf(ctx: Context): OwnWorkInput {
	return {
		installed: new Set(OWN_WORK_SUBSYSTEMS.filter((name) => isSubsystemInstalled(ctx, name))),
		namesItsTenant: namesItsTenant(ctx),
		ownEventsTable: ownEventsTable(ctx),
	};
}

/**
 * Every issue as an author reads it: a declaration that is wrong, a line each; then, once for all the entities, what no
 * role is granted, what the app's own work lacks, and the lines that settle both (`accessFix`).
 */
export function accessProblems(issues: readonly AccessIssue[], fix: AccessFix | undefined): string {
	const said = new Set(fix === undefined ? [] : ['access', ROLES_AT, ...TENANT_NAMING.map(tenantOptionAt), ...fix.ungranted.map((p) => p.slice(0, p.indexOf('.')))]);
	const others = issues.filter((i) => !((i.rule === 'coverage' || i.rule === 'unnamed_tenant') && said.has(i.at)));
	const wrong =
		others.length === 0
			? []
			: [
					`${others.length} problem${others.length === 1 ? '' : 's'} in the access declarations ` +
						`(codegen.config.yaml \`access:\` / \`contexts:\`, an entity's \`permissions:\` or \`tenant_scoped:\`):\n${formatAccessIssues(others)}`,
				];
	return [...wrong, ...(fix && others.length < issues.length ? [fix.text] : [])].join('\n\n');
}

/** Generation stops on these. */
export class AccessIssuesError extends Error {
	override readonly name = 'AccessIssuesError';
	constructor(
		readonly issues: readonly AccessIssue[],
		readonly fix: AccessFix | undefined,
	) {
		super(`access: ${accessProblems(issues, fix)}`);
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
	if (errors.length > 0) throw new AccessIssuesError(errors, access.fix);
	const generatedDir = opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated;
	return { access, warnings: issuesOfSeverity(access, 'warning'), ...emitAccess(access, generatedDir, { dryRun }) };
}

/** What goes wrong, by the rule of a warning: its one line says it, and `project access` says how to fix it. */
const WARNING_SAYS: Readonly<Partial<Record<AccessIssue['rule'], string>>> = {
	synced_fields: "the role 'system' may not save the custom fields a sync brings, so those records fail",
	unused: 'a declaration that reaches nothing',
};

/** The entities every tenant reads without a word that it is meant so (`tenant_unsaid`), which `entity new` also counts on its last line. */
export const openToEveryTenant = (warnings: readonly AccessIssue[]): string[] =>
	warnings.flatMap((i) => (i.rule === 'tenant_unsaid' ? [i.at.replace(/^entity (\S+): .*$/, '$1')] : []));

/** Their own line: rows that are open are not one warning among others. */
function openLine(open: readonly string[]): string {
	return (
		`access: every tenant reads every row of ${open.map((e) => `'${e}'`).join(', ')}, and nothing says that is meant. Write 'tenant_scoped: true' or ` +
		"'tenant_scoped: false' on each. `codegen project access` says more of each; `--check` fails until then."
	);
}

/** One line for every other warning. */
function otherLine(warnings: readonly AccessIssue[]): string {
	return (
		`access: ${warnings.length} warning${warnings.length === 1 ? '' : 's'}: ` +
		`${warnings.map((i) => `${i.at} (${WARNING_SAYS[i.rule] ?? i.rule})`).join('; ')}. ` +
		'`codegen project access` says how to fix each; `--check` fails on them.'
	);
}

/** The lines for the warnings: the open tables' last. */
export function accessWarningLines(warnings: readonly AccessIssue[]): string[] {
	const open = openToEveryTenant(warnings);
	const others = warnings.filter((i) => i.rule !== 'tenant_unsaid');
	return [...(others.length === 0 ? [] : [otherLine(others)]), ...(open.length === 0 ? [] : [openLine(open)])];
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
		warnings: accessWarningLines(result.warnings),
	};
}

/** The step's lines (text mode): what was written, and the warnings. */
export function printAccessStep(ctx: Context, result: RegenerateAccessResult, { dryRun = false } = {}): void {
	const lines = accessReportLines(ctx.cwd, result);
	for (const line of lines.info) printInfo(dryRun ? `[dry run] ${line}` : line);
	for (const line of lines.warnings) printWarning(line);
}
