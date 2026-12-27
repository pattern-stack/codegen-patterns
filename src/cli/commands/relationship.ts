/**
 * Relationship noun — codegen relationship new / relationship list
 *
 * Generates code for first-class relationship definitions (junction tables
 * between core entities). Mirrors the entity noun but delegates to the
 * relationship template set.
 */

import { patternStackWiringRefusal, storageOnlyRefusal } from '../shared/storage-only.js';
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'clipanion';
import type { CommandClass } from 'clipanion';

import { loadRelationshipFromYaml, detectYamlType } from '../../utils/yaml-loader.js';
import { findYamlFiles } from '../../utils/find-yaml-files.js';
import { relationshipsDirFor } from '../../config/junctions-dir.js';

import { loadContext, type Context } from '../shared/context.js';
import { invokeRelationshipNew } from '../shared/hygen.js';
import { guardOutput, type OutputGuard } from '../shared/output-guard.js';
import {
	regenerateBarrels,
} from '../shared/barrel-generator.js';
import { projectLayout } from '../shared/project-layout.js';

import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { regenerateRelationsManifest } from '../shared/relations-generator.js';
import { scopedClientRejections, scopedClientWarnings } from '../shared/database-file.js';
import { definitionSetRejections } from '../shared/entity-render.js';
import { printRejections, reportPreflightStop } from '../shared/run-rejections.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { reportRegenerationFailure } from '../shared/generated-file.js';
import type { PaneOutput } from '../ui/pane.js';
import type { Hint } from '../ui/hints.js';
import type { NounModule } from '../noun-module.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function listRelationshipYamls(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	// Only include files that are actual relationship definitions.
	return findYamlFiles(dir).filter(
		(full) => detectYamlType(full) === 'relationship',
	);
}

interface RelationshipSummaryRow {
	name: string;
	from: string;
	to: string;
	types: number;
	temporal: boolean;
	sourced: boolean;
	file: string;
}

function summarizeRelationshipFile(filePath: string): RelationshipSummaryRow | null {
	const result = loadRelationshipFromYaml(filePath);
	if (!result.success) return null;
	const def = result.definition;
	const types = def.relationship.types
		? Array.isArray(def.relationship.types)
			? def.relationship.types.length
			: Object.keys(def.relationship.types).length
		: 0;
	return {
		name: def.relationship.name,
		from: def.relationship.from,
		to: def.relationship.to,
		types,
		temporal: def.relationship.temporal,
		sourced: def.relationship.sourced,
		file: filePath,
	};
}

function padRight(s: string, n: number): string {
	return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

// ---------------------------------------------------------------------------
// summary + hints
// ---------------------------------------------------------------------------

async function summary(ctx: Context): Promise<PaneOutput> {
	const relDir = relationshipsDirFor(ctx.cwd);
	const files = listRelationshipYamls(relDir);

	if (files.length === 0) {
		return {
			title: 'relationships',
			body: [
				'No relationship definitions found.',
				'',
				`Create one at ${theme.system('relationships/<name>.yaml')} to get started.`,
			],
		};
	}

	const rows = files
		.map(summarizeRelationshipFile)
		.filter((r): r is RelationshipSummaryRow => r !== null);

	const nameCol = Math.max(4, ...rows.map((r) => r.name.length));
	const endpointsCol = Math.max(9, ...rows.map((r) => `${r.from} → ${r.to}`.length));

	const body = rows.map((r) => {
		const endpoints = `${r.from} → ${r.to}`;
		const flags = [
			r.types > 0 ? `${r.types} types` : '',
			r.temporal ? 'temporal' : '',
			r.sourced ? 'sourced' : '',
		]
			.filter(Boolean)
			.join(', ');
		return `${theme.system(icons.bullet)} ${padRight(r.name, nameCol)}  ${theme.muted(
			padRight(endpoints, endpointsCol)
		)}  ${theme.muted(flags)}`;
	});

	return {
		title: 'relationships',
		body,
		footer: `${rows.length} relationships`,
	};
}

async function hints(_ctx: Context): Promise<Hint[]> {
	return [
		{ command: 'codegen relationship new <file>', description: 'Generate one relationship' },
		{ command: 'codegen relationship new --all', description: 'Generate all relationships' },
		{ command: 'codegen relationship list', description: 'List relationship definitions' },
	];
}

// ---------------------------------------------------------------------------
// RelationshipNewCommand
// ---------------------------------------------------------------------------

export class RelationshipNewCommand extends Command {
	static paths = [['relationship', 'new']];
	static usage = Command.Usage({
		description: 'Generate code for one or more relationships from YAML',
		examples: [
			['Generate a single relationship', 'codegen relationship new relationships/person_organization.yaml'],
			['Generate all relationships', 'codegen relationship new --all'],
			['Preview without writing', 'codegen relationship new relationships/person_organization.yaml --dry-run'],
		],
	});

	yaml = Option.String({ required: false });
	all = Option.Boolean('--all', false);
	dryRun = Option.Boolean('--dry-run', false);
	force = Option.Boolean('--force', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	private guard: OutputGuard | null = null;

	async execute(): Promise<number> {
		try {
			return await this.generate();
		} finally {
			// GIT-1: however the run ended, what it wrote is codegen's.
			if (!this.dryRun) this.guard?.remember();
		}
	}

	private async generate(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		const refusal = storageOnlyRefusal(ctx, 'relationship new') ?? patternStackWiringRefusal(ctx, 'relationship new');
		if (refusal) {
			printError(refusal);
			return 1;
		}

		if (this.all && this.yaml) {
			printError('Pass either a YAML path or --all, not both.');
			return 2;
		}

		let targets: string[] = [];
		if (this.all) {
			const dir = relationshipsDirFor(ctx.cwd);
			targets = listRelationshipYamls(dir);
			if (targets.length === 0) {
				printError(`No relationship YAML files found in ${dir}`);
				return 1;
			}
		} else if (this.yaml) {
			targets = [path.resolve(ctx.cwd, this.yaml)];
		} else {
			printError('Missing YAML path. Pass a file or --all.');
			return 2;
		}

		// Its post-steps (barrels, relations manifest) read every entity,
		// relationship and junction definition: a file that fails validation —
		// a target or not — stops the run in every mode, named (#915).
		// SCOPE-1: and it writes the relations manifest, so the app's client must be scoped first.
		const rejections = [...definitionSetRejections(ctx, { relationships: targets }), ...scopedClientRejections(ctx)];
		if (rejections.length > 0) {
			printRejections(rejections);
			return reportPreflightStop('relationship new', rejections);
		}
		const validated: Array<{ file: string; name: string }> = [];
		for (const file of targets) {
			const result = loadRelationshipFromYaml(file);
			if (result.success) validated.push({ file, name: result.definition.relationship.name });
		}

		const warnings = scopedClientWarnings(ctx);
		for (const warning of warnings) printWarning(warning);
		const clientCheck = warnings.length > 0 ? { warnings } : {};

		// What the steps after hygen write, planned: each of the two builds its files and writes none.
		const at = projectLayout(ctx.cwd, ctx.config);
		let planned: string[];
		try {
			const where = { ctx, entitiesDir: at.entities, generatedDir: at.generated, dryRun: true };
			const barrels = await regenerateBarrels({ ...where, nonEntityDirs: at.nonEntityDirs, relationshipsDir: relationshipsDirFor(ctx.cwd) });
			const relations = await regenerateRelationsManifest(where);
			planned = [...barrels.files, relations.file, relations.includesFile];
		} catch (err: unknown) {
			return reportRegenerationFailure('relationship new', err);
		}
		this.guard = guardOutput(ctx, 'relationship new', {
			force: this.force,
			planned: {
				files: planned,
				renders: validated.map((v) => ({ generator: 'relationship', action: 'new', args: ['--yaml', v.file], cwd: ctx.cwd, configPath: ctx.configPath })),
			},
		});
		if (this.guard === null) return 1;

		if (this.dryRun) {
			if (isJsonMode()) {
				printJson({
					command: 'relationship new',
					...clientCheck,
					dryRun: true,
					relationships: validated.map((v) => ({ name: v.name, file: v.file })),
					totals: { planned: validated.length },
				});
			} else {
				printInfo(`Dry run — ${validated.length} relationships would be generated:`);
				for (const v of validated) {
					console.log(`  ${theme.muted(icons.arrow)} ${v.name}  ${theme.muted(v.file)}`);
				}
			}
			return 0;
		}

		// Invoke Hygen for each validated target.
		const succeeded: string[] = [];
		const failed: Array<{ name: string; file: string; message: string }> = [];
		for (const v of validated) {
			if (!isJsonMode()) {
				printInfo(`generating ${v.name}`);
			}
			const res = invokeRelationshipNew(v.file, ctx.cwd, ctx.configPath);
			if (res.ok) {
				succeeded.push(v.name);
				if (!isJsonMode()) printSuccess(`${v.name}`);
			} else {
				failed.push({
					name: v.name,
					file: v.file,
					message: res.stderr ?? 'Hygen invocation failed',
				});
				if (!isJsonMode()) printError(`${v.name} — ${res.stderr ?? 'failed'}`);
			}
		}

		// Regenerate barrels so new junction modules land in GENERATED_MODULES
		// and src/generated/schema.ts. Mirrors what `entity new` does.
		const entitiesDir = projectLayout(ctx.cwd, ctx.config).entities;
		const relationshipsDir = relationshipsDirFor(ctx.cwd);
		const generatedDir = projectLayout(ctx.cwd, ctx.config).generated;
		// The app imports both barrels: a failed regeneration fails the command,
		// naming the file (JOBS-0, #655).
		let barrelResult: Awaited<ReturnType<typeof regenerateBarrels>>;
		try {
			barrelResult = await regenerateBarrels({
				ctx,
				entitiesDir,
				nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
				relationshipsDir,
				generatedDir,
			});
		} catch (err: unknown) {
			return reportRegenerationFailure('relationship new', err);
		}

		// Relations manifest (REL-1, ADR-044). Whole-set, like the barrels above.
		// NOT warn-but-don't-fail: the emitted `database.module.ts` imports the
		// manifest, so continuing past a failure ships a project that does not
		// compile (docs/specs/REL-1.md §3).
		try {
			const relationsResult = await regenerateRelationsManifest({
				ctx,
				entitiesDir,
				generatedDir,
			});
			if (!isJsonMode()) {
				for (const warning of relationsResult.warnings) {
					printWarning(`relations: ${warning}`);
				}
				printInfo(
					`relations manifest regenerated → ${path.relative(ctx.cwd, relationsResult.file)}`,
				);
			}
		} catch (err: unknown) {
			return reportRegenerationFailure('relationship new', err);
		}

		if (isJsonMode()) {
			printJson({
				command: 'relationship new',
				...clientCheck,
				totals: {
					succeeded: succeeded.length,
					failed: failed.length,
				},
				succeeded,
				failed,
				barrels: {
					modules: barrelResult.modulesBarrel,
					schema: barrelResult.schemaBarrel,
					entityCount: barrelResult.entityCount,
				},
			});
		} else {
			const total = validated.length;
			console.log('');
			if (failed.length === 0) {
				printSuccess(`${total} relationships · ${succeeded.length} succeeded`);
			} else {
				printWarning(
					`${total} relationships · ${succeeded.length} succeeded · ${failed.length} failed`
				);
			}
			printInfo(
				`barrels regenerated (${barrelResult.entityCount} modules) → ${path.relative(ctx.cwd, barrelResult.modulesBarrel)}, ${path.relative(ctx.cwd, barrelResult.schemaBarrel)}`,
			);
		}

		return failed.length === 0 ? 0 : 1;
	}
}

// ---------------------------------------------------------------------------
// RelationshipListCommand
// ---------------------------------------------------------------------------

export class RelationshipListCommand extends Command {
	static paths = [['relationship', 'list']];
	static usage = Command.Usage({
		description: 'List defined relationships as a table',
	});

	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		const relDir = relationshipsDirFor(ctx.cwd);
		const files = listRelationshipYamls(relDir);

		if (files.length === 0) {
			printInfo('No relationship definitions found.');
			return 0;
		}

		const rows = files
			.map(summarizeRelationshipFile)
			.filter((r): r is RelationshipSummaryRow => r !== null);

		if (isJsonMode()) {
			printJson({
				command: 'relationship list',
				relationships: rows,
			});
			return 0;
		}

		const nameW = Math.max(4, ...rows.map((r) => r.name.length));
		const fromW = Math.max(4, ...rows.map((r) => r.from.length));
		const toW = Math.max(2, ...rows.map((r) => r.to.length));

		console.log(
			theme.muted(
				`${padRight('NAME', nameW)}  ${padRight('FROM', fromW)}  ${padRight('TO', toW)}  TYPES  FLAGS`
			)
		);
		for (const r of rows) {
			const flags = [r.temporal ? 'T' : '', r.sourced ? 'S' : ''].filter(Boolean).join(',');
			console.log(
				`${padRight(r.name, nameW)}  ${padRight(r.from, fromW)}  ${padRight(r.to, toW)}  ${padRight(String(r.types), 5)}  ${flags}`
			);
		}
		return 0;
	}
}

// ---------------------------------------------------------------------------
// NounModule default export
// ---------------------------------------------------------------------------

const relationshipNoun: NounModule = {
	name: 'relationship',
	commandClasses: [RelationshipNewCommand, RelationshipListCommand] as CommandClass[],
	summary,
	hints,
};

export default relationshipNoun;
