/**
 * A generated controller without its guard stops generation (Nest): its routes answer somebody nobody signed in as.
 * `entity new` writes an entity's again, so after an upgrade only what the run leaves alone can lack one: another entity's in
 * a run for one, or a file no run writes any more. That is one whose YAML is gone, whose entity's files go to another folder
 * now or has no routes any more, or a `relationship:` file's (PART-3): the entity that takes the link over often has a
 * `plural:` or a `context:` of its own, and so another folder. So a file is told by its place, never by its name.
 */

import fs from 'node:fs';
import path from 'node:path';

import { generatedBannerSource } from '../../../templates/_shared/generated-banner.mjs';
import type { ParsedEntity } from '../../analyzer/types.js';
import { emittedStem } from '../../config/file-naming.js';
import { entityModuleNaming } from '../../config/module-tree.js';
import { configOrDefaults } from '../../config/project-config.js';
import { exposure } from '../../derived/api/exposure.js';
import { isPatternStackWiring } from '../../targets/apps.js';
import { detectYamlType, loadEntityFromYaml } from '../../utils/yaml-loader.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import type { RunRejection } from './run-rejections.js';

export interface ControllerWrites {
	/** Every entity of the project that loaded. */
	entities: readonly ParsedEntity[];
	/** The names of the entities this run writes. */
	written: ReadonlySet<string>;
	/** The YAML files that are refused already: nothing is said about their controllers. */
	refused: readonly string[];
}

/** The controllers `entity new` writes for an entity: none when it has no routes. */
function controllersOf(entity: ParsedEntity, modules: string): string[] {
	const loaded = loadEntityFromYaml(entity.sourcePath);
	if (loaded.success && !exposure(loaded.definition, 'rest').exposed) return [];
	const { moduleDir } = entityModuleNaming(entity, modules);
	return [`${emittedStem(entity.name)}.controller.ts`, `${emittedStem(entity.name, 'search')}.controller.ts`].map((file) => path.join(moduleDir, file));
}

/** What to do about a controller that no `entity new` writes, whatever it is run for. */
function whyNoRunWritesIt(from: string, yaml: string, entities: readonly ParsedEntity[]): string {
	const entity = entities.find((e) => e.sourcePath === yaml);
	if (entity) return `'${entity.name}' writes no controller here any more (${from}): delete the file, and its module if the entity's files go to another folder now`;
	if (from.startsWith('relationships/')) return `it is a \`relationship:\` file's (${from}), and that kind is gone: a link is an entity, with files of its own. Delete the file and its module`;
	return `its YAML is gone (${from}): delete the file and its module, or put the YAML back and run 'codegen entity new --all'`;
}

export function openControllerRejections(ctx: Context, { entities, written, refused }: ControllerWrites): RunRejection[] {
	if (isPatternStackWiring(configOrDefaults(ctx.config).target)) return [];
	const { root, modules } = projectLayout(ctx.cwd, ctx.config);
	if (!fs.existsSync(modules)) return [];
	const files = fs.readdirSync(modules, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.controller.ts')).sort();
	const open = files.flatMap((name) => {
		const file = path.join(modules, name);
		const source = fs.readFileSync(file, 'utf8');
		// The banner is on a line of its own, below whatever the app put on top. A controller with no banner is the app's own.
		const from = source.split('\n').map(generatedBannerSource).find((s) => s !== null);
		if (from === undefined || !/^@Controller\(/m.test(source) || /^@UseGuards\(.*\bSignedInGuard\b/m.test(source)) return [];
		return [{ file, from }];
	});
	if (open.length === 0) return [];
	const writer = new Map(entities.flatMap((e) => controllersOf(e, modules).map((file) => [file, e.name] as const)));
	const loads = new Set(entities.map((e) => e.sourcePath));
	const refusedFiles = new Set(refused.map((f) => path.resolve(ctx.cwd, f)));
	return open.flatMap(({ file, from }) => {
		const yaml = path.resolve(ctx.cwd, from);
		const name = writer.get(file);
		if ((name !== undefined && written.has(name)) || refusedFiles.has(yaml)) return [];
		// An entity's YAML that is there and didn't load can't say where its files go: once it loads, the next run tells.
		const unread = !loads.has(yaml) && !from.startsWith('relationships/') && fs.existsSync(yaml) && detectYamlType(yaml) !== 'junction';
		const writes = name !== undefined || unread;
		return [
			{
				file,
				message: `the routes of this generated controller answer without a sign-in (${path.relative(root, file)}). It is from before every generated route needed one. What to do:`,
				details: [writes ? "run 'codegen entity new --all'" : whyNoRunWritesIt(from, yaml, entities)],
			},
		];
	});
}
