/**
 * The app's own `drizzle.config.ts`, read (SCHEMA-1, #348): does it name a file whose tables `<generated>/schema.ts`
 * exports too? drizzle-kit stops on a table it reads twice ("duplicate column name"), and names neither file.
 *
 * `project init` writes the config once and the project owns it after, so regenerating never changes it. Every
 * pattern-stack config init used to write lists `subsystems-schema.ts` beside `schema.ts`, and a Nest app may have listed
 * a subsystem's own schema file.
 */

import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import { SCHEMA_MODULE, SUBSYSTEMS_SCHEMA_MODULE } from '../../config/schema-modules.js';
import type { Context } from './context.js';
import { importSpecifier, projectLayout } from './project-layout.js';
import { subsystemsWithTables } from './subsystem-schema-generator.js';
import type { SubsystemName } from './subsystem-detect.js';
import { SUBSYSTEM_TABLES, vendoredLeafFile } from './subsystem-tables.js';
import { printWarning } from '../ui/output.js';

/** The config files drizzle-kit is run with, in precedence order. */
const DRIZZLE_CONFIG_FILES = ['drizzle.config.ts', 'drizzle.config.js'] as const;

/** The project's drizzle-kit config, by file name, or null when it has none. */
export function drizzleConfigFile(cwd: string): string | null {
	return DRIZZLE_CONFIG_FILES.find((f) => fs.existsSync(path.join(cwd, f))) ?? null;
}

/** Whether `<generated>/schema.ts` exports the subsystems' tables: not one an older version wrote, nor a missing one. */
export function schemaExportsSubsystems(generatedDir: string): boolean {
	const file = path.join(generatedDir, `${SCHEMA_MODULE}.ts`);
	return fs.existsSync(file) && fs.readFileSync(file, 'utf-8').includes(`'./${SUBSYSTEMS_SCHEMA_MODULE}'`);
}

interface SchemaEntry {
	/** As the config writes it, quotes included. */
	text: string;
	/** The path it names, or null for anything but a string. */
	value: string | null;
}

/**
 * What the config's `schema:` lists. Read as code, so a comment that names a file doesn't count, and neither does another
 * option's own `schema` (`migrations: { schema: 'public' }`).
 */
function schemaEntries(source: string): SchemaEntry[] {
	const file = ts.createSourceFile('drizzle.config.ts', source, ts.ScriptTarget.Latest, true);
	let found: ts.Expression | undefined;
	const find = (node: ts.Node): void => {
		if (found) return;
		if (!ts.isPropertyAssignment(node)) ts.forEachChild(node, find);
		else if (node.name.getText(file).replace(/['"]/g, '') === 'schema') found = node.initializer;
	};
	find(file);
	if (found === undefined) return [];
	const items = ts.isArrayLiteralExpression(found) ? [...found.elements] : [found];
	return items.map((e) => ({ text: e.getText(file), value: ts.isStringLiteralLike(e) ? e.text : null }));
}

/** A path without its script extension, so `schema`, `schema.ts` and `schema.js` are one module. */
const moduleOf = (file: string) => file.replace(/\.[cm]?[jt]s$/, '');

/** The files of a vendored subsystem's folder that export its tables: its schema file, its two entries, the old jobs file. */
const tableFilesOf = (name: SubsystemName): readonly string[] => [
	...(vendoredLeafFile(name) === null ? [] : [moduleOf(vendoredLeafFile(name)!)]),
	`${name}/index`,
	`${name}/core`,
	// What `subsystem install jobs` wrote before SCHEMA-1.
	'jobs/job-orchestration.schema',
];

/**
 * What to tell the author when their config names a file `schema.ts` exports too, or null: the files, the one line to
 * write, and when. The order matters: taking the file out while `schema.ts` is still an older version's leaves no
 * subsystem's table in the schema, and the next migration drops them all.
 *
 * A table of the app's own in a subsystem's folder is not such a file. A glob or a folder there may read one, so it is
 * named without the promise that nothing is dropped.
 *
 * Only a config that also reads `schema.ts` (or the app's own schema root, which exports it) reads anything twice. Not
 * seen: a glob or a folder anywhere else, and a file of the app's own that re-exports a table.
 */
export function drizzleConfigWarning(ctx: Context): string | null {
	const configFile = drizzleConfigFile(ctx.cwd);
	if (configFile === null) return null;
	const layout = projectLayout(ctx.cwd, ctx.config);
	const entries = schemaEntries(fs.readFileSync(path.join(ctx.cwd, configFile), 'utf-8'));
	const at = (e: SchemaEntry) => (e.value === null ? null : moduleOf(path.resolve(ctx.cwd, e.value)));

	const generated = path.join(layout.generated, SCHEMA_MODULE);
	const rootExportsIt =
		fs.existsSync(layout.rootSchema) &&
		fs.readFileSync(layout.rootSchema, 'utf-8').includes(importSpecifier(layout.rootSchema, generated));
	const whole = entries.find((e) => at(e) === generated || (rootExportsIt && at(e) === moduleOf(layout.rootSchema)));
	if (whole === undefined) return null;

	// With no subsystem's table in the schema, a second file repeats nothing.
	const listed = subsystemsWithTables(ctx);
	if (listed.length === 0) return null;
	// The published package's schema files, by the end of their path.
	const published = listed.flatMap((name) => {
		const leaf = SUBSYSTEM_TABLES[name]!.leaf;
		return 'runtime' in leaf ? [`/${leaf.runtime}`] : [];
	});
	const tableFiles = new Set(listed.flatMap(tableFilesOf));
	const inSubsystems = (file: string) => path.relative(layout.subsystems, file).split(path.sep).join('/');
	const isTableFile = (e: SchemaEntry): boolean => {
		const file = at(e);
		if (file === null) return false;
		return (
			file === path.join(layout.generated, SUBSYSTEMS_SCHEMA_MODULE) ||
			tableFiles.has(inSubsystems(file)) ||
			published.some((leaf) => file.split(path.sep).join('/').endsWith(leaf))
		);
	};
	// A glob or a folder that reaches a listed subsystem's: it may read a file of the app's own as well.
	const isWide = (e: SchemaEntry): boolean => {
		const file = at(e);
		if (file === null) return false;
		const [folder, ...rest] = inSubsystems(file).split('/');
		if (folder === '..') return false;
		const reaches = folder === '' || folder!.includes('*') || listed.some((name) => name === folder);
		return reaches && (rest.length === 0 || file.includes('*'));
	};
	const wide = entries.filter((e) => !isTableFile(e) && isWide(e));
	const twice = entries.filter((e) => isTableFile(e) || wide.includes(e));
	if (twice.length === 0) return null;

	const rest = entries.filter((e) => !twice.includes(e)).map((e) => e.text);
	const line = `\`schema: ${rest.length === 1 ? rest[0] : `[${rest.join(', ')}]`},\``;
	const named = `${configFile} names ${twice.map((e) => e.value).join(' and ')} beside ${whole.value}`;
	const own =
		wide.length === 0
			? ''
			: ` If ${wide.map((e) => e.value).join(' or ')} also reads a table of your own, name that file there too, or your next ` +
				'migration drops it.';
	if (!schemaExportsSubsystems(layout.generated)) {
		return (
			`${named}, which will export the same tables once you run \`codegen entity new --all\`, and drizzle-kit stops on a table ` +
			`it reads twice. After that command, not before, write ${line} there: before it, your next migration would drop ` +
			`every subsystem's table.${own}`
		);
	}
	return (
		`${named}, which exports the same tables, and drizzle-kit stops on a table it reads twice. Write ${line} there. ` +
		`Now is the safe time: every subsystem's table is in the schema already${own === '' ? ', so your next migration drops none.' : `.${own}`}`
	);
}

/** Prints that warning, if there is one, and adds it to what a command reports under `--json`. */
export function withDrizzleConfigWarning(ctx: Context, checks: { warnings?: string[] }): { warnings?: string[] } {
	const warning = drizzleConfigWarning(ctx);
	if (warning === null) return checks;
	printWarning(warning);
	return { warnings: [...(checks.warnings ?? []), warning] };
}
