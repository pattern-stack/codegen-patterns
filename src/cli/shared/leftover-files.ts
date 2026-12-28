/**
 * The generated files no definition writes any more, which `entity new --all` names once it has written: a YAML that was
 * deleted, or an entity or junction whose files go to another folder now. It deletes, moves and changes nothing. From the
 * disk alone a leftover can't be told from a copy, so the author looks and deletes (GIT-1).
 *
 * A file is named when all of this holds:
 *
 * 1. it is under the modules folder and its first line is the banner, naming a YAML of the entities or junctions folder;
 * 2. that YAML is gone, or the file is not in the folder the YAML's files go to;
 * 3. a run over the set as it is now would not write it.
 *
 * With a modules folder outside the project's own, or inside another app in it, nothing is named: that app may write
 * there.
 */

import fs from 'node:fs';
import path from 'node:path';

import { generatedBannerSource } from '../../../templates/_shared/generated-banner.mjs';
import { junctionModuleDir } from '../../config/junction-naming.js';
import { junctionsDirFor } from '../../config/junctions-dir.js';
import { entityModuleNaming } from '../../config/module-tree.js';
import { targetPairRow } from '../../targets/pairs.js';
import { loadJunctionSet } from '../../parser/load-junctions.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { loadEntitiesFromYaml } from '../../utils/yaml-loader.js';
import { printInfo, printWarning } from '../ui/output.js';
import { configOrDefaults } from '../../config/project-config.js';
import type { Context } from './context.js';
import { inIndex, realPath, repositoryRoot } from './git-safety.js';
import { entityNewArgs } from './hygen.js';
import { renderedFiles } from './output-guard.js';
import { projectLayout } from './project-layout.js';

/** The leftovers of one YAML in one module folder. Paths are from the project's folder. */
export interface Leftover {
	/** The YAML the files' banners name. */
	from: string;
	folder: string;
	files: string[];
	/** The author's own files in a folder that is no definition's any more. */
	own: string[];
	/** The folder the definition writes to now, when it is still there. */
	writesTo?: string;
}

export interface Found extends Leftover {
	/** No definition writes in the folder, so it can be deleted whole. */
	whole: boolean;
	/** A junction names the entity that moved, so its files import the old folder. */
	joined: boolean;
}

interface Definition {
	generator: 'entity' | 'junction';
	name: string;
	yaml: string;
	/** The folder its files go to. */
	folder: string;
}

/** The subfolders of a module that templates write into. */
const MODULE_SUBFOLDERS = new Set(['dto', 'use-cases']);

/** What the system calls a file or a folder: one spelt two ways is one. Null for what is not there. */
function identity(file: string): string | null {
	const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	return stat === undefined ? null : `${stat.dev}:${stat.ino}`;
}

const same = (a: string, b: string) => a === b || (identity(a) !== null && identity(a) === identity(b));

/** Whether `file`, there or not, is under `folder`. */
function within(folder: string, file: string): boolean {
	for (let parent = path.dirname(file); parent !== path.dirname(parent); parent = path.dirname(parent)) {
		if (same(folder, parent)) return true;
	}
	return false;
}

/** The module folder a generated file of `file`'s place would belong to. */
function folderOf(file: string): string {
	const parent = path.dirname(file);
	return MODULE_SUBFOLDERS.has(path.basename(parent)) ? path.dirname(parent) : parent;
}

/** Every file under `folder`. A link is followed neither to a folder nor to a file. */
function filesUnder(folder: string): string[] {
	if (!fs.existsSync(folder)) return [];
	return fs.readdirSync(folder, { withFileTypes: true }).flatMap((e) => {
		const file = path.join(folder, e.name);
		if (e.isDirectory()) return e.name === 'node_modules' ? [] : filesUnder(file);
		return e.isFile() ? [file] : [];
	});
}

/** Everything `rm -r` takes under `folder`: files, a link as itself, a `node_modules` as the one folder. */
function entriesUnder(folder: string): string[] {
	return fs.readdirSync(folder, { withFileTypes: true }).flatMap((e) => {
		const file = path.join(folder, e.name);
		return e.isDirectory() && e.name !== 'node_modules' ? entriesUnder(file) : [file];
	});
}

/** Whether a folder below `root`, down to `folder`, has a config of its own: it is another app's. */
function inAnotherApp(root: string, folder: string): boolean {
	for (let dir = folder; within(root, dir); dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, 'codegen.config.yaml'))) return true;
	}
	return false;
}

/** The definitions of the project as it is, each with the folder its files go to. */
function definitionsOf(ctx: Context, modules: string): Definition[] {
	const layout = projectLayout(ctx.cwd, ctx.config);
	const entities = loadEntitiesFromYaml(listEntityYamls(layout.entities, layout.nonEntityDirs)).successes;
	return [
		...entities.map((s): Definition => ({
			generator: 'entity',
			name: s.definition.entity.name,
			yaml: realPath(s.filePath),
			folder: path.resolve(entityModuleNaming(s.definition.entity, modules).moduleDir),
		})),
		...loadJunctionSet(junctionsDirFor(ctx.cwd)).junctions.map((j): Definition => ({
			generator: 'junction',
			name: j.name,
			yaml: realPath(j.file),
			folder: path.resolve(junctionModuleDir(j.name, modules)),
		})),
	];
}

/** Reads a file's banner: the definition it was made from, when that is one of the entities or junctions folder. */
function sourceReader(ctx: Context): (file: string) => string | null {
	const layout = projectLayout(ctx.cwd, ctx.config);
	// The banner's path is relative to the folder the templates ran in, which the system gives by its real path.
	const root = realPath(path.resolve(ctx.cwd));
	const entities = realPath(layout.entities);
	const junctions = realPath(junctionsDirFor(ctx.cwd));
	const others = layout.nonEntityDirs.map(realPath);
	const read = new Map<string, string | null>();
	return (file) => {
		if (!read.has(file)) {
			const named = generatedBannerSource(fs.readFileSync(file, 'utf8').split('\n', 1)[0] ?? '');
			const yaml = named === null ? null : realPath(path.resolve(root, named));
			const defines = yaml !== null && (within(junctions, yaml) || (within(entities, yaml) && !others.some((o) => within(o, yaml))));
			read.set(file, defines ? yaml : null);
		}
		return read.get(file)!;
	};
}

/** What `entity new --all` has to name. Reads only. `elsewhere` are files another step of the run removes. */
export function findLeftovers(ctx: Context, elsewhere: readonly string[] = []): Found[] {
	const layout = projectLayout(ctx.cwd, ctx.config);
	if (!fs.existsSync(layout.modules)) return [];
	const root = realPath(path.resolve(ctx.cwd));
	const modules = realPath(layout.modules);
	if (!within(root, modules) || inAnotherApp(root, modules)) return [];
	const definitions = definitionsOf(ctx, modules);
	const sourceOf = sourceReader(ctx);
	const definedBy = (yaml: string) => definitions.find((d) => same(d.yaml, yaml));
	const taken = new Set(elsewhere.map(identity));

	let left = filesUnder(modules).filter((file) => {
		const yaml = sourceOf(file);
		if (yaml === null || taken.has(identity(file))) return false;
		const definition = definedBy(yaml);
		return definition === undefined || !same(definition.folder, folderOf(file));
	});

	// Only a file under a folder some definition writes to can be one of this set's, so only those are rendered.
	const shared = definitions.filter((d) => left.some((file) => within(d.folder, file)));
	if (shared.length > 0) {
		const rendered = renderedFiles(
			shared.map((d) => ({ generator: d.generator, action: 'new', args: entityNewArgs(d.yaml), cwd: ctx.cwd, configPath: ctx.configPath })),
		);
		if ('failed' in rendered) throw new Error(rendered.failed.stderr);
		const written = new Set(rendered.files.map(identity));
		left = left.filter((file) => !written.has(identity(file)));
	}

	const groups = new Map<string, { folder: string; yaml: string; files: string[] }>();
	for (const file of left.sort()) {
		const folder = folderOf(file);
		const yaml = sourceOf(file)!;
		const key = `${folder}\0${yaml}`;
		if (!groups.has(key)) groups.set(key, { folder, yaml, files: [] });
		groups.get(key)!.files.push(file);
	}

	const junctions = loadJunctionSet(junctionsDirFor(ctx.cwd)).junctions;
	const shown = (file: string) => path.relative(root, file);
	const named = new Set(left);
	return [...groups.keys()].sort().map((key): Found => {
		const { folder, yaml, files } = groups.get(key)!;
		const definition = definedBy(yaml);
		const whole = !definitions.some((d) => same(folder, d.folder) || within(folder, d.folder) || within(d.folder, folder));
		const own = whole
			? entriesUnder(folder).filter((file) => !named.has(file) && !taken.has(identity(file)) && path.basename(file) !== '.DS_Store')
			: [];
		return {
			from: shown(yaml),
			folder: shown(folder),
			files: files.map(shown),
			own: own.map(shown).sort(),
			...(definition ? { writesTo: shown(definition.folder) } : {}),
			whole,
			joined: definition?.generator === 'entity' && junctions.some((j) => j.between.includes(definition.name)),
		};
	});
}

/** The list as `--json` has it. */
export const leftoversJson = (found: readonly Found[]): Leftover[] => found.map(({ whole, joined, ...leftover }) => leftover);

/** A path as a shell takes it. */
const quoted = (file: string) => (/^[\w./@-]+$/.test(file) ? file : `'${file.replaceAll("'", "'\\''")}'`);

/** `git rm` where git has any of one folder's files, `rm` where it has none, and null when git can't say. */
function removeWith(ctx: Context, files: readonly string[]): 'git rm' | 'rm' | null {
	try {
		const root = repositoryRoot(ctx.cwd);
		const real = files.map((file) => realPath(path.resolve(ctx.cwd, file)));
		return root !== null && inIndex(root, real) ? 'git rm' : 'rm';
	} catch {
		return null;
	}
}

/**
 * What the leftovers do to the app's type check, as `tsc` answers on a generated app. A repository reads its table by the
 * plural, so one whose entity or junction is gone, or changed its plural, no longer compiles. After a changed context the
 * old copy compiles only while nothing else in the definition changes, now or later. In a folder a definition still
 * writes to, the name is another table's now, and it depends on the columns. A storage-only target's leftovers are tables
 * that stand alone.
 */
function compileWarning(ctx: Context, found: readonly Found[]): string {
	if (targetPairRow(configOrDefaults(ctx.config).target).layers === 'storage') return 'The app still compiles with them there.';
	const moved = ({ folder, writesTo }: Found) => writesTo !== undefined && path.basename(writesTo) === path.basename(folder);
	return found.some((l) => l.whole && !moved(l)) ? "The app won't compile until they are gone." : 'The app may not compile until they are gone.';
}

export function printLeftovers(ctx: Context, found: readonly Found[], { dryRun = false }: { dryRun?: boolean } = {}): void {
	if (found.length === 0) return;
	const commandFor = new Map(
		found.map(({ folder }) => [folder, removeWith(ctx, found.filter((l) => l.folder === folder).flatMap((l) => l.files))]),
	);
	printWarning(
		`${dryRun ? '[dry run] ' : ''}Generated files are left that no definition writes any more. Nothing was deleted. ` +
			`${compileWarning(ctx, found)} Look at each, then delete it, from the project folder.` +
			([...commandFor.values()].includes('git rm') ? ' Git refuses a file with an uncommitted change.' : ''),
	);
	for (const [i, { from, folder, files, own, writesTo, whole }] of found.entries()) {
		const now = writesTo === undefined ? '' : `, which now writes to ${writesTo}`;
		printInfo(`  ${folder}: ${files.length} generated file(s) from ${from}${now}`);
		// A whole folder has one command and one list of yours, after the last YAML that left files in it.
		if (whole && found[i + 1]?.folder === folder) continue;
		if (own.length > 0) {
			printInfo('    Yours, in that folder. Move them first:');
			for (const file of own) printInfo(`      ${file}`);
		}
		const command = commandFor.get(folder)!;
		if (command === null) {
			if (!whole) for (const file of files) printInfo(`      ${file}`);
		} else {
			printInfo(`    ${command}${whole ? ' -r' : ''} ${(whole ? [folder] : files).map(quoted).join(' ')}`);
		}
	}
	if (found.some((l) => l.joined)) printInfo("  A junction names an entity that moved: run 'codegen junction new --all' after it.");
}
