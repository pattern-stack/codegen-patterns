/**
 * The app's own file that builds its Drizzle client (SCOPE-1): where it is, how it imports the scoped client, and the
 * check that it wraps the client with it.
 *
 * `project init` writes the file once and the project owns it after, so regenerating never changes it. An app that
 * upgrades keeps an unwrapped client, whose `db.query.<table>` reads see every tenant's rows at the root, while the
 * regenerated manifest no longer has the helper such reads used to scope themselves with. So every command that writes
 * the manifest stops there first ({@link scopedClientPreflight}).
 */

import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import { configOrDefaults } from '../../config/project-config.js';
import { targetWiring, type TargetWiring } from '../../targets/apps.js';
import { targetPairRow } from '../../targets/pairs.js';
import { rowFor } from '../../utils/keyed-row.js';
import { isJsonMode, printJson } from '../ui/json.js';
import { printError, printWarning } from '../ui/output.js';
import type { Context } from './context.js';
import { importSpecifier, projectLayout, type ProjectLayout } from './project-layout.js';
import { resolveRuntimeMode, runtimeImport, type RuntimeMode } from './runtime-import.js';

/** Where each wiring's app builds its client. */
const DATABASE_FILES: Record<TargetWiring, (layout: ProjectLayout) => string> = {
	nest: (layout) => layout.databaseModule,
	'pattern-stack': (layout) => layout.databaseSystem,
};

const SCOPED_CLIENT = 'base-classes/scoped-client';
const SETTINGS = 'settings';

/** The file that builds the client under this wiring (absolute). */
export function databaseFile(layout: ProjectLayout, wiring: TargetWiring): string {
	return rowFor('target.wiring', DATABASE_FILES, wiring)(layout);
}

/** A runtime file's specifier from one of the app's own files: the package, or the vendored copy relative to the file. */
function ownFileImport(mode: RuntimeMode, layout: ProjectLayout, fromFile: string, runtimeFile: string): string {
	return mode === 'vendored'
		? importSpecifier(fromFile, path.join(layout.shared, runtimeFile))
		: runtimeImport(mode, runtimeFile);
}

/** Where an app's own file imports `scopedClient` from. */
export const scopedClientImport = (mode: RuntimeMode, layout: ProjectLayout, fromFile: string): string =>
	ownFileImport(mode, layout, fromFile, SCOPED_CLIENT);

/** Where an app's own file imports `loadSettings` from. */
export const settingsLoaderImport = (mode: RuntimeMode, layout: ProjectLayout, fromFile: string): string =>
	ownFileImport(mode, layout, fromFile, SETTINGS);

/**
 * Whether a source file calls `scopedClient(…)`: under its own name, under the one an import gives it
 * (`{ scopedClient as wrap }`), or on a namespace (`scope.scopedClient(…)`). Read as code, so a comment or a string that
 * names it doesn't count.
 */
export function callsScopedClient(source: string): boolean {
	const file = ts.createSourceFile('database.ts', source, ts.ScriptTarget.Latest, false);
	const names = new Set(['scopedClient']);
	for (const statement of file.statements) {
		const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
		if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
		for (const each of bindings.elements) if (each.propertyName?.text === 'scopedClient') names.add(each.name.text);
	}
	const isIt = (callee: ts.Expression): boolean =>
		(ts.isIdentifier(callee) && names.has(callee.text)) ||
		(ts.isPropertyAccessExpression(callee) && callee.name.text === 'scopedClient');
	const calls = (node: ts.Node): boolean =>
		(ts.isCallExpression(node) && isIt(node.expression)) || ts.forEachChild(node, calls) === true;
	return calls(file);
}

/** What a command does about the client: nothing, a warning (no file to read), or a refusal. */
type ScopedClientCheck =
	| { status: 'wrapped' }
	| { status: 'missing-file'; message: string }
	| { status: 'unwrapped'; message: string };

function checkScopedClient(ctx: Context): ScopedClientCheck {
	const target = configOrDefaults(ctx.config).target;
	// A storage-only target generates no client and no manifest.
	if (targetPairRow(target).layers === 'storage') return { status: 'wrapped' };
	const layout = projectLayout(ctx.cwd, ctx.config);
	const mode = resolveRuntimeMode(ctx.config);
	const file = databaseFile(layout, targetWiring(target));
	const shown = path.relative(layout.root, file).split(path.sep).join('/');
	if (!fs.existsSync(file)) {
		return {
			status: 'missing-file',
			message:
				`${shown} not found, so nothing checked that the app's Drizzle client is scoped. Build it with ` +
				"scopedClient(drizzle({ … }), SCOPES), or a db.query read written by hand returns every tenant's rows.",
		};
	}
	if (callsScopedClient(fs.readFileSync(file, 'utf8'))) return { status: 'wrapped' };
	const vendoredCopyMissing =
		mode === 'vendored' && !fs.existsSync(path.join(layout.shared, `${SCOPED_CLIENT}.ts`));
	return {
		status: 'unwrapped',
		message:
			`${shown} builds a client with no scope: a db.query read written by hand would return every tenant's rows. ` +
			(vendoredCopyMissing ? 'Run codegen project update, then import' : 'Import') +
			` scopedClient from '${scopedClientImport(mode, layout, file)}' and SCOPES beside relations, ` +
			'and wrap the client: scopedClient(drizzle({ … }), SCOPES)',
	};
}

/**
 * Run by every command that writes the relations manifest, before it writes anything, on a dry run too. `null` means
 * stop with exit code 1: the refusal is already printed. Otherwise what the command adds to its `--json` payload: a
 * missing database file is a warning, and printing one is a no-op there.
 */
export function scopedClientPreflight(command: string, ctx: Context): { warnings?: string[] } | null {
	const check = checkScopedClient(ctx);
	if (check.status === 'wrapped') return {};
	if (check.status === 'missing-file') {
		printWarning(check.message);
		return { warnings: [check.message] };
	}
	if (isJsonMode()) printJson({ command, status: 'error', error: check.message });
	else printError(check.message);
	return null;
}
