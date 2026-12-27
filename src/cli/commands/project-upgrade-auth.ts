/**
 * `codegen project upgrade-auth` — surgical codemod that wires the ADR-043 guard into an existing consumer's
 * `<backend_src>/app.module.ts`: every route of the app's own is closed too, unless it says `@Public()`.
 *
 * Sibling of `project upgrade-openapi`; same ts-morph AST-patch toolkit, same
 * idempotent / surgical / honest-bail discipline.
 *
 * Behaviour:
 *   1. Resolve project root (`--path` or cwd, walking up for
 *      `codegen.config.yaml` / `package.json`); resolve the runtime mode so the
 *      auth import specifier matches package vs vendored.
 *   2. Patch `<backend_src>/app.module.ts`:
 *        - Add `import { AuthModule } from '<auth-barrel>'`.
 *        - Insert `AuthModule.forRoot({...})` into `AppModule.imports` (binds the
 *          global AuthenticatedGuard via APP_GUARD).
 *   3. Report what changed, exit 0 on success, 1 on bail.
 *
 * It does NOT bind `AUTH_USER_CONTEXT` — that is always app-specific (the
 * consumer's session/JWT scheme). Until they bind it, an app with generated routes refuses to serve, and who is
 * asking on each request needs no line here either: both are the generated `AccessModule`'s (ACCESS-2b-2, ACCESS-2c-2).
 *
 * `--dry-run` prints the diff but writes nothing.
 */

import { writeRecorded } from '../../utils/written-files.js';
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'clipanion';
import { Project, IndentationText, QuoteKind, NewLineKind } from 'ts-morph';

import { loadContext } from '../shared/context.js';
import { trackWrites, type OutputGuard } from '../shared/output-guard.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { resolveRuntimeMode, runtimeImport, subsystemsImport } from '../shared/runtime-import.js';
import { loadProjectConfig, type CodegenConfig } from '../../config/project-config.js';
import { importSpecifier, projectLayout, type ProjectLayout } from '../shared/project-layout.js';
import {
	ensureImport,
	ensureModuleDynamicImportEntry,
	type PatchResult,
} from '../shared/ast-patch.js';

const CONSUMER_SETUP_POINTER =
	'For manual wiring, see docs/CONSUMER-SETUP.md §Auth or ' +
	'https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md';

/** The dynamic-module entry inserted into AppModule.imports. */
const AUTH_MODULE_ENTRY = "AuthModule.forRoot({ encryptionKey: 'env', oauthStateStore: 'memory' })";

function resolveProjectRoot(startDir: string): string {
	let dir = path.resolve(startDir);
	for (let i = 0; i < 16; i++) {
		if (
			fs.existsSync(path.join(dir, 'codegen.config.yaml')) ||
			fs.existsSync(path.join(dir, 'package.json'))
		) {
			return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return path.resolve(startDir);
}

function authBarrelImport(config: CodegenConfig | null, layout: ProjectLayout): string {
	return resolveRuntimeMode(config) === 'vendored'
		? importSpecifier(layout.mainTs, path.join(layout.subsystems, 'auth'))
		: subsystemsImport('package', 'auth');
}

interface UpgradeChange {
	path: string;
	action: 'created' | 'updated' | 'unchanged' | 'skipped';
	note?: string;
	diff?: string;
}

interface UpgradeReport {
	projectRoot: string;
	changes: UpgradeChange[];
	bail?: { file: string; reason: string };
}

export interface UpgradeAuthOptions {
	projectRoot: string;
	dryRun: boolean;
}

export async function runUpgradeAuth(opts: UpgradeAuthOptions): Promise<UpgradeReport> {
	const { projectRoot, dryRun } = opts;
	const changes: UpgradeChange[] = [];
	// Every target resolves from the project's `paths.*` (PATH-0) — the parsed
	// config (CFG-0; an invalid file throws `CodegenConfigError`).
	const config = loadProjectConfig(projectRoot);
	const layout = projectLayout(projectRoot, config);
	const relToRoot = (abs: string) => path.relative(projectRoot, abs).split(path.sep).join('/');
	const appModuleRel = relToRoot(layout.appModule);
	const authImport = authBarrelImport(config, layout);

	const project = new Project({
		useInMemoryFileSystem: false,
		manipulationSettings: {
			indentationText: IndentationText.TwoSpaces,
			quoteKind: QuoteKind.Single,
			newLineKind: NewLineKind.LineFeed,
		},
		skipAddingFilesFromTsConfig: true,
		skipFileDependencyResolution: true,
		skipLoadingLibFiles: true,
	});

	// 1. Patch app.module.ts
	const appModulePath = layout.appModule;
	if (!fs.existsSync(appModulePath)) {
		return {
			projectRoot,
			changes,
			bail: {
				file: appModuleRel,
				reason: 'file does not exist — run `codegen project init` first, or author it manually',
			},
		};
	}

	const appSource = project.addSourceFileAtPath(appModulePath);
	const appBefore = appSource.getFullText();
	if (!appSource.getClass('AppModule')) {
		return {
			projectRoot,
			changes,
			bail: { file: appModuleRel, reason: 'no `AppModule` class found (factory function or unusual shape)' },
		};
	}

	const patches: PatchResult[] = [];
	patches.push(ensureImport(appSource, authImport, ['AuthModule']));
	const appModuleClass = appSource.getClass('AppModule')!;
	const entry = ensureModuleDynamicImportEntry(appModuleClass, 'AuthModule', AUTH_MODULE_ENTRY);
	patches.push(entry);
	if (entry.bail) {
		return { projectRoot, changes, bail: { file: appModuleRel, reason: entry.bail } };
	}

	const appAfter = appSource.getFullText();
	if (appAfter !== appBefore) {
		if (!dryRun) writeRecorded(appSource.getFilePath(), appSource.getFullText());
		changes.push({
			path: appModuleRel,
			action: 'updated',
			note: patches.filter((p) => p.changed).map((p) => p.note).filter(Boolean).join('; '),
			diff: simpleDiff(appBefore, appAfter),
		});
	} else {
		changes.push({ path: appModuleRel, action: 'unchanged' });
	}

	return { projectRoot, changes };
}

function simpleDiff(before: string, after: string): string {
	const b = before.split('\n');
	const a = after.split('\n');
	const bSet = new Set(b);
	const aSet = new Set(a);
	const added = a.filter((l) => !bSet.has(l)).map((l) => '+ ' + l);
	const removed = b.filter((l) => !aSet.has(l)).map((l) => '- ' + l);
	if (added.length === 0 && removed.length === 0) return '';
	return [...removed, ...added].join('\n');
}

export class ProjectUpgradeAuthCommand extends Command {
	static paths = [['project', 'upgrade-auth']];
	static usage = Command.Usage({
		description:
			'Patch an existing consumer app.module.ts: AuthModule with its guard for every route (ADR-043)',
		examples: [
			['Patch the current project', 'codegen project upgrade-auth'],
			['Preview changes without writing', 'codegen project upgrade-auth --dry-run'],
			['Target a specific project dir', 'codegen project upgrade-auth --path ./apps/api'],
		],
	});

	dryRun = Option.Boolean('--dry-run', false);
	pathOpt = Option.String('--path', { required: false });
	json = Option.Boolean('--json', false);

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);

		const startDir = this.pathOpt ? path.resolve(this.pathOpt) : process.cwd();
		if (!fs.existsSync(startDir)) {
			printError(`Directory not found: ${startDir}`);
			return 1;
		}
		const projectRoot = resolveProjectRoot(startDir);

		let report: UpgradeReport;
		let written: OutputGuard | null = null;
		try {
			// GIT-1: what a codemod writes is codegen's to the next `entity new`.
			if (!this.dryRun) written = trackWrites(await loadContext({ cwd: projectRoot, json: this.json, skipDetection: true }));
			report = await runUpgradeAuth({ projectRoot, dryRun: this.dryRun });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			printError(`upgrade-auth failed: ${msg}`);
			process.stderr.write(`\n${CONSUMER_SETUP_POINTER}\n`);
			return 1;
		} finally {
			written?.remember();
		}

		if (isJsonMode()) {
			printJson({
				command: 'project upgrade-auth',
				projectRoot: report.projectRoot,
				dryRun: this.dryRun,
				changes: report.changes,
				bail: report.bail ?? null,
			});
			return report.bail ? 1 : 0;
		}

		printInfo(`Auth upgrade summary (${report.projectRoot}):`);
		console.log('');
		for (const c of report.changes) {
			const icon =
				c.action === 'created' || c.action === 'updated'
					? theme.success(icons.check)
					: c.action === 'skipped'
						? theme.warning(icons.warning)
						: theme.muted(icons.dash);
			const tag = c.action.padEnd(10);
			const reason = c.note ? theme.muted(`  (${c.note})`) : '';
			console.log(`  ${icon} ${theme.muted(tag)} ${c.path}${reason}`);
			if (this.dryRun && c.diff) {
				for (const line of c.diff.split('\n').slice(0, 24)) {
					const colored = line.startsWith('+')
						? theme.success(line)
						: line.startsWith('-')
							? theme.error(line)
							: line;
					console.log(`      ${colored}`);
				}
			}
		}

		if (report.bail) {
			console.log('');
			printError(`bail: ${report.bail.file} — ${report.bail.reason}`);
			process.stderr.write('\n' + CONSUMER_SETUP_POINTER + '\n');
			return 1;
		}

		console.log('');
		if (this.dryRun) {
			printWarning('dry-run — no files written');
		} else {
			printSuccess('upgrade-auth complete');
		}
		console.log('');
		printInfo('Next step: bind an IUserContext under AUTH_USER_CONTEXT in your AppModule');
		console.log(
			`  (your session/JWT scheme) — until then the data plane refuses to serve. ${theme.muted('ADR-043 §4')}`,
		);
		return 0;
	}
}
