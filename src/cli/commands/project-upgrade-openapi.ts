/**
 * `codegen project upgrade-openapi` — surgical codemod that brings an existing
 * consumer's `<backend_src>/app.module.ts` + `<backend_src>/main.ts` up to the shape `project
 * init` emits on a fresh project, covering the OPENAPI-4 gap.
 *
 * This is Option A (targeted codemod for the current gap). The generalised
 * additive-install story is tracked in issue #188 for 0.5.0.
 *
 * Behaviour:
 *   1. Resolve project root (`--path` or cwd, walking up for
 *      `codegen.config.yaml` / `package.json`).
 *   2. With `runtime: vendored`, vendor the `<backend_src>/shared/openapi/*` slice of
 *      VENDORED_RUNTIME_FILES (idempotent; `--force` overwrites).
 *   3. Patch `<backend_src>/app.module.ts`:
 *        - Merge `@nestjs/common` import to include `Global`, `Module`.
 *        - Point an import of the OpenAPI runtime at this runtime mode's place
 *          (`openApiPlaces`): an older version of this command wrote the
 *          vendored path into package-mode apps too. `main.ts` the same.
 *        - Insert `@Global() class OpenApiModule {}` above `AppModule` (if
 *          missing), with an import of the two names it uses.
 *        - Add `OpenApiModule` to `AppModule.imports: [...]`.
 *   4. (Re)generate `<paths.generated>/app-config.ts` (CFG-1).
 *   5. Patch `<backend_src>/main.ts` (best-effort):
 *        - If `SwaggerModule.setup` already present → skip.
 *        - Else inject the OPENAPI-4 two-pass Swagger block after
 *          `NestFactory.create(...)`, reading `openapiConfig` from the
 *          generated module (the app never parses codegen.config.yaml).
 *   6. Report what changed, exit 0 on success, 1 on bail.
 *
 * It writes when all of it is worked out. A file it can't be sure of (it doesn't
 * parse, or it has the registry from a path codegen doesn't know) stops it: it
 * changes nothing, names the file and the import to write, and exits 1.
 *
 * `--dry-run` prints the diff but writes nothing.
 */

import { writeRecorded } from '../../utils/written-files.js';
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'clipanion';
import { Project, IndentationText, QuoteKind, NewLineKind, type SourceFile } from 'ts-morph';

import { loadContext } from '../shared/context.js';
import { trackWrites, type OutputGuard } from '../shared/output-guard.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';

import {
	ensureImport,
	ensureClassDeclaration,
	ensureModuleImportEntry,
	ensureMainSwaggerBlock,
	ensureModuleNames,
	repointImports,
	type ModulePlaces,
	type PatchResult,
} from '../shared/ast-patch.js';
import { loadRuntimeFile, openApiImportFrom, tagGroupHeadingsImportFrom, VENDORED_RUNTIME_FILES, type VendoredRuntimeFile } from '../shared/init-scaffold.js';
import { openApiImport, resolveRuntimeMode, type RuntimeMode } from '../shared/runtime-import.js';
import { rowFor } from '../../utils/keyed-row.js';
import { importSpecifier, projectLayout, type ProjectLayout } from '../shared/project-layout.js';
import { APP_CONFIG_FILE, syncAppConfig } from '../shared/app-config-generator.js';
import { emitOpenApiGroups, OPENAPI_GROUPS_FILE } from '../../emitters/openapi-groups.js';
import { loadProjectConfig } from '../../config/project-config.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CONSUMER_SETUP_POINTER =
	'For manual wiring, see docs/CONSUMER-SETUP.md §OpenAPI or ' +
	'https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md';

/**
 * The OpenAPI files each runtime mode copies into the app: the slice of VENDORED_RUNTIME_FILES under `<shared>/openapi/`,
 * and the page's plugin, which the inserted block imports; or none.
 */
const OPENAPI_FILES: Readonly<Record<RuntimeMode, readonly VendoredRuntimeFile[]>> = {
	package: [],
	vendored: VENDORED_RUNTIME_FILES.filter((v) => v.target.startsWith('openapi/') || v.target === 'http/tag-group-headings.ts'),
};

const OPEN_API_MODULE_SNIPPET = `/**
 * OpenApiModule — @Global() wrapper around the OPENAPI_REGISTRY singleton.
 *
 * OPENAPI-4: every generated entity module @Inject(OPENAPI_REGISTRY) to
 * register its Zod DTOs in its constructor (OPENAPI-2). NestJS's DI scoping
 * means providers declared in AppModule are NOT automatically visible
 * inside imported feature modules. Making the provider module @Global()
 * broadcasts the token to every module in the application graph.
 */
@Global()
@Module({
  providers: [{ provide: OPENAPI_REGISTRY, useValue: new OpenApiRegistry() }],
  exports: [OPENAPI_REGISTRY],
})
class OpenApiModule {}
`;

const MAIN_SWAGGER_BLOCK = `  // OPENAPI-4: build the document in two passes — registry owns component
  // schemas (Zod-derived), Nest's scanner owns the paths map. \`openapiConfig\`
  // is codegen.config.yaml's \`openapi:\` block, validated and written into
  // <generated>/app-config.ts by the generator (CFG-1). See
  // docs/CONSUMER-SETUP.md §OpenAPI.
  if (openapiConfig.enabled) {
    const registry = app.get<OpenApiRegistry>(OPENAPI_REGISTRY);
    const registryDocument = await registry.build({
      title: openapiConfig.title,
      version: openapiConfig.version,
      description: openapiConfig.description,
    });

    const docBuilder = new DocumentBuilder()
      .setTitle(openapiConfig.title)
      .setVersion(openapiConfig.version);
    if (openapiConfig.description) docBuilder.setDescription(openapiConfig.description);
    if (openapiConfig.auth === 'bearer') docBuilder.addBearerAuth();

    const nestDocument = SwaggerModule.createDocument(app, docBuilder.build());
    nestDocument.components = {
      ...nestDocument.components,
      schemas: {
        ...(nestDocument.components?.schemas ?? {}),
        ...registryDocument.components.schemas,
      } as NonNullable<typeof nestDocument.components>['schemas'],
    };
    SwaggerModule.setup(openapiConfig.path, app, withTagGroups(nestDocument, OPENAPI_GROUPS), {
      swaggerOptions: { persistAuthorization: true, plugins: NEST_SWAGGER_PLUGINS },
    });
  }
`;

/** What the code this command inserts takes from the OpenAPI runtime. */
const REGISTRY_NAMES = ['OPENAPI_REGISTRY', 'OpenApiRegistry'];

/** The OpenAPI runtime as one file of the app imports it: the package's, or the vendored copy by path or by alias. */
function openApiPlaces(mode: RuntimeMode, layout: ProjectLayout, file: string): ModulePlaces {
	const files = ['', ...OPENAPI_FILES.vendored.filter((v) => v.target.startsWith('openapi/')).map((v) => v.target.replace(/^openapi|\.ts$/g, ''))];
	const below = (root: string, target: string): string | undefined =>
		files.find((f) => `${root}${f}` === target.replace(/\.[jt]s$/, ''));
	const vendored = path.join(layout.shared, 'openapi');
	const reached: Readonly<Record<RuntimeMode, (specifier: string) => string | undefined>> = {
		package: (s) => below(openApiImport('package'), s),
		vendored: (s) => below(vendored, path.resolve(path.dirname(file), s)) ?? below(openApiImport('vendored'), s),
	};
	return {
		specifier: openApiImportFrom(mode, layout, file),
		locate: (specifier) => {
			const from = (Object.keys(reached) as RuntimeMode[]).find((m) => reached[m](specifier) !== undefined);
			return from === undefined ? null : { below: reached[from](specifier)!, current: from === mode };
		},
	};
}

/** The other imports the Swagger block needs, `main.ts`-relative where local. */
function mainSwaggerImports(mode: RuntimeMode, layout: ProjectLayout, openApiFrom: string): string[] {
	return [
		"import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';",
		`import { openapiConfig } from '${importSpecifier(layout.mainTs, path.join(layout.generated, 'app-config'))}';`,
		// Its own line, from its own file: the registry's import line stays as it was.
		`import { withTagGroups } from '${openApiFrom}/tag-groups';`,
		`import { OPENAPI_GROUPS } from '${importSpecifier(layout.mainTs, path.join(layout.generated, 'openapi-groups'))}';`,
		`import { NEST_SWAGGER_PLUGINS } from '${tagGroupHeadingsImportFrom(mode, layout, layout.mainTs)}';`,
	];
}

// ---------------------------------------------------------------------------
// Project root resolution
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Report shape
// ---------------------------------------------------------------------------

interface UpgradeChange {
	path: string;
	action: 'created' | 'updated' | 'unchanged' | 'skipped';
	note?: string;
	diff?: string;
}

interface UpgradeReport {
	projectRoot: string;
	changes: UpgradeChange[];
	bail?: { file: string; reason: string; snippet?: string };
}

// ---------------------------------------------------------------------------
// Core runner
// ---------------------------------------------------------------------------

export interface UpgradeOptions {
	projectRoot: string;
	dryRun: boolean;
	force: boolean;
}

export async function runUpgradeOpenapi(opts: UpgradeOptions): Promise<UpgradeReport> {
	const { projectRoot, dryRun, force } = opts;
	const changes: UpgradeChange[] = [];
	// Every write, done once the whole upgrade is worked out: a bail changes nothing.
	const writes: Array<() => void> = [];
	const bailed = (file: string, reason: string, snippet?: string): UpgradeReport => ({
		projectRoot,
		changes: [],
		bail: { file, reason, ...(snippet ? { snippet } : {}) },
	});
	// Every target resolves from the project's `paths.*` (PATH-0).
	const config = loadProjectConfig(projectRoot);
	const layout = projectLayout(projectRoot, config);
	const mode = resolveRuntimeMode(config);
	const relToRoot = (abs: string) => path.relative(projectRoot, abs).split(path.sep).join('/');
	const appModuleRel = relToRoot(layout.appModule);
	const mainRel = relToRoot(layout.mainTs);

	// 1. Vendor openapi files
	for (const v of rowFor('runtime mode', OPENAPI_FILES, mode)) {
		const target = path.join(layout.shared, v.target);
		const targetRel = relToRoot(target);
		const exists = fs.existsSync(target);
		const newContent = loadRuntimeFile(v.runtime);
		if (exists && !force) {
			const existing = fs.readFileSync(target, 'utf-8');
			if (existing === newContent) {
				changes.push({ path: targetRel, action: 'unchanged' });
			} else {
				changes.push({
					path: targetRel,
					action: 'skipped',
					note: 'exists with different content — pass --force to overwrite',
				});
			}
		} else {
			writes.push(() => {
				fs.mkdirSync(path.dirname(target), { recursive: true });
				writeRecorded(target, newContent);
			});
			changes.push({
				path: targetRel,
				action: exists ? 'updated' : 'created',
			});
		}
	}

	// 2. Patch app.module.ts
	const appModulePath = layout.appModule;
	const appPlaces = openApiPlaces(mode, layout, appModulePath);
	if (!fs.existsSync(appModulePath)) {
		return bailed(appModuleRel, 'file does not exist — run `codegen project init` first, or author it manually');
	}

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

	const appSource = project.addSourceFileAtPath(appModulePath);
	const appBefore = appSource.getFullText();
	const appUnsure = syntaxError(project, appSource);
	if (appUnsure) return bailed(appModuleRel, appUnsure, importToWrite(appModuleRel, appPlaces));

	if (!appSource.getClass('AppModule')) {
		return bailed(
			appModuleRel,
			'no `AppModule` class found (factory function or unusual shape)',
			suggestAppModuleSnippet(appPlaces.specifier),
		);
	}

	const patches: PatchResult[] = [];
	patches.push(repointImports(appSource, appPlaces, REGISTRY_NAMES));
	patches.push(ensureImport(appSource, '@nestjs/common', ['Global', 'Module']));
	// The snippet's own names. A class that is there has whatever it uses.
	if (!appSource.getClass('OpenApiModule')) patches.push(ensureModuleNames(appSource, appPlaces, REGISTRY_NAMES));
	const unsure = patches.find((p) => p.bail);
	if (unsure) return bailed(appModuleRel, unsure.bail!, importToWrite(appModuleRel, appPlaces));
	patches.push(
		ensureClassDeclaration(appSource, 'OpenApiModule', OPEN_API_MODULE_SNIPPET, {
			insertBeforeClass: 'AppModule',
		})
	);
	// Re-resolve AppModule after potential insertText above — ts-morph
	// forgets nodes when raw text is inserted into the source file.
	const appModuleClassFresh = appSource.getClass('AppModule');
	if (!appModuleClassFresh) {
		return bailed(appModuleRel, 'AppModule disappeared after patching (parser desync)', suggestAppModuleSnippet(appPlaces.specifier));
	}
	const importEntry = ensureModuleImportEntry(appModuleClassFresh, 'OpenApiModule');
	patches.push(importEntry);
	if (importEntry.bail) return bailed(appModuleRel, importEntry.bail, suggestAppModuleSnippet(appPlaces.specifier));

	const appAfter = appSource.getFullText();
	const appChanged = appAfter !== appBefore;
	if (appChanged) {
		writes.push(() => writeRecorded(appSource.getFilePath(), appSource.getFullText()));
		const notes = patches
			.filter((p) => p.changed)
			.map((p) => p.note)
			.filter(Boolean)
			.join('; ');
		changes.push({
			path: appModuleRel,
			action: 'updated',
			note: notes,
			diff: simpleDiff(appBefore, appAfter),
		});
	} else {
		changes.push({ path: appModuleRel, action: 'unchanged' });
	}

	// 3. (Re)generate <generated>/app-config.ts — the patched block imports
	// `openapiConfig` from it (CFG-1).
	{
		const action = syncAppConfig(layout.generated, config, true);
		writes.push(() => void syncAppConfig(layout.generated, config, false));
		changes.push({ path: relToRoot(path.join(layout.generated, APP_CONFIG_FILE)), action });
	}

	// 4. Patch main.ts (the Swagger block is best-effort)
	const mainPath = layout.mainTs;
	if (fs.existsSync(mainPath)) {
		const mainPlaces = openApiPlaces(mode, layout, mainPath);
		const mainSource = project.addSourceFileAtPath(mainPath);
		const mainBefore = mainSource.getFullText();
		const mainUnsure = syntaxError(project, mainSource);
		if (mainUnsure) return bailed(mainRel, mainUnsure, importToWrite(mainRel, mainPlaces));
		const repointed = repointImports(mainSource, mainPlaces, REGISTRY_NAMES);
		const block = ensureMainSwaggerBlock(mainSource, {
			swaggerImports: mainSwaggerImports(mode, layout, mainPlaces.specifier),
			swaggerBlock: MAIN_SWAGGER_BLOCK,
		});
		const names: PatchResult = block.changed ? ensureModuleNames(mainSource, mainPlaces, REGISTRY_NAMES) : { changed: false };
		const uncertain = repointed.bail ?? names.bail;
		if (uncertain) return bailed(mainRel, uncertain, importToWrite(mainRel, mainPlaces));
		// The block imports the groups' file: written over no entity when `entity new` has not written it yet.
		const groupsPath = path.join(layout.generated, OPENAPI_GROUPS_FILE);
		if (block.changed && !fs.existsSync(groupsPath)) {
			writes.push(() => void emitOpenApiGroups({ tags: [], groups: [] }, layout.generated, openApiImport(mode)));
			changes.push({ path: relToRoot(groupsPath), action: 'created' });
		}

		const mainAfter = mainSource.getFullText();
		const blockNote = block.bail ? `${block.bail} — see CONSUMER-SETUP §OpenAPI` : block.note;
		if (mainAfter !== mainBefore) {
			writes.push(() => writeRecorded(mainSource.getFilePath(), mainSource.getFullText()));
			changes.push({
				path: mainRel,
				action: 'updated',
				note: [repointed.changed ? repointed.note : undefined, blockNote].filter(Boolean).join('; '),
				diff: simpleDiff(mainBefore, mainAfter),
			});
		} else {
			changes.push({ path: mainRel, action: block.bail ? 'skipped' : 'unchanged', note: blockNote });
		}
	} else {
		changes.push({
			path: mainRel,
			action: 'skipped',
			note: "does not exist — run `codegen project init` to scaffold",
		});
	}

	if (!dryRun) for (const write of writes) write();
	return { projectRoot, changes };
}

/** Why a file can't be patched: its first syntax error. Null when it parses. */
function syntaxError(project: Project, source: SourceFile): string | null {
	const [first] = project.getProgram().getSyntacticDiagnostics(source);
	if (!first) return null;
	const message = first.getMessageText();
	return `line ${first.getLineNumber()} does not parse: ${typeof message === 'string' ? message : message.getMessageText()}`;
}

/** The import a person writes where the command can't be sure of the one that is there. */
const importToWrite = (file: string, places: ModulePlaces): string =>
	`Nothing was changed. In ${file}, import the registry with this line, in place of any other, and run the command again:\n\n` +
	`  import { ${REGISTRY_NAMES.join(', ')} } from '${places.specifier}';\n`;

function suggestAppModuleSnippet(openApiImport: string): string {
	return `Expected shape:

  import { Global, Module } from '@nestjs/common';
  import { OPENAPI_REGISTRY, OpenApiRegistry } from '${openApiImport}';

  @Global()
  @Module({
    providers: [{ provide: OPENAPI_REGISTRY, useValue: new OpenApiRegistry() }],
    exports: [OPENAPI_REGISTRY],
  })
  class OpenApiModule {}

  @Module({
    imports: [/* ...existing, */ OpenApiModule /*, ...GENERATED_MODULES */],
  })
  export class AppModule {}
`;
}

/**
 * Very-coarse line-level diff — only used for `--dry-run` user-facing output.
 * Pure deletions / additions are counted; we don't try to match LCS.
 */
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

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export class ProjectUpgradeOpenapiCommand extends Command {
	static paths = [['project', 'upgrade-openapi']];
	static usage = Command.Usage({
		description:
			'Patch an existing consumer app.module.ts + main.ts to wire OpenApiModule (OPENAPI-4)',
		examples: [
			['Patch the current project', 'codegen project upgrade-openapi'],
			['Preview changes without writing', 'codegen project upgrade-openapi --dry-run'],
			['Target a specific project dir', 'codegen project upgrade-openapi --path ./apps/api'],
			['Overwrite vendored files', 'codegen project upgrade-openapi --force'],
		],
	});

	dryRun = Option.Boolean('--dry-run', false);
	force = Option.Boolean('--force', false);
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
			report = await runUpgradeOpenapi({
				projectRoot,
				dryRun: this.dryRun,
				force: this.force,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			printError(`upgrade-openapi failed: ${msg}`);
			process.stderr.write(`\n${CONSUMER_SETUP_POINTER}\n`);
			return 1;
		} finally {
			written?.remember();
		}

		if (isJsonMode()) {
			printJson({
				command: 'project upgrade-openapi',
				projectRoot: report.projectRoot,
				dryRun: this.dryRun,
				changes: report.changes,
				bail: report.bail ?? null,
			});
			return report.bail ? 1 : 0;
		}

		// Render report
		printInfo(`OpenAPI upgrade summary (${report.projectRoot}):`);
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
				for (const line of c.diff.split('\n').slice(0, 20)) {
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
			if (report.bail.snippet) {
				process.stderr.write('\n' + report.bail.snippet + '\n');
			}
			process.stderr.write('\n' + CONSUMER_SETUP_POINTER + '\n');
			return 1;
		}

		console.log('');
		if (this.dryRun) {
			printWarning('dry-run — no files written');
		} else {
			const changed = report.changes.some((c) => c.action === 'created' || c.action === 'updated');
			printSuccess(changed ? 'upgrade-openapi complete' : 'upgrade-openapi: nothing to change');
		}
		console.log('');
		printInfo('Next steps:');
		console.log(
			`  1. ${theme.system('bun add @nestjs/swagger')} (peer dep)`
		);
		console.log(
			`  2. ${theme.system('codegen subsystem install openapi-config')} (adds openapi: block to config)`
		);
		console.log(
			`  3. ${theme.system('bun run build && bun run start')} — verify /docs and /docs-json`
		);
		return 0;
	}
}
