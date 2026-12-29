/**
 * What a browser is given by target and by `identity:` (SYNC-3 step 6): the same tree on a Nest app and on a
 * pattern-stack app with Hono, the one function that names the workspace on a request, and entities whose row types have
 * a name the tree has already (`page`, the api client's envelope; `feed_problem`, what a live feed has). The client of an entity
 * with custom fields is compiled here, with calls of it (FIELDS-2). That the other trees compile and work is the smokes'.
 */

import { describe, expect, it } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';

import { WHOLE_SET_STEPS } from '../../../cli/shared/whole-set-steps';
import { projectLayout } from '../../../cli/shared/project-layout';
import { parseCodegenConfig } from '../../../config/project-config';
import { FIXED_TYPES } from '../../../emitters/frontend/emit-index';
import { writeExample } from '../../_custom-fields';

const FIXTURES = resolve(import.meta.dir, '../../../../test/smoke/fixtures-frontend');
const PAGE = resolve(import.meta.dir, '../../../../test/smoke/fixtures/page.yaml');
const PROVIDER = resolve(import.meta.dir, '../../../../test/fixtures/integration-patterns/definitions/providers/google.yaml');

const ON = { generate: { frontend: true }, frontend: { sync: { mode: 'electric' } } };
const NEST = { database: 'postgres', orm: 'drizzle' };
const HONO = { ...NEST, wiring: 'pattern-stack', http: 'hono' };
const NONE = { ...NEST, wiring: 'pattern-stack', http: 'none' };

const listFiles = (dir: string): string[] =>
	readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(dir, f)).isFile()).sort();

/**
 * The tree the `frontend` step of the target's own list writes for the frontend smoke's YAML and a `page` entity, with a
 * provider, so that every module the root barrel can name is there. `read` sees the tree on disk before it goes. The four
 * entities of the custom-field example come with `customFields`.
 */
function generate(
	wiring: 'nest' | 'pattern-stack',
	raw: Record<string, unknown>,
	read: (outDir: string) => void = () => {},
	{
		withPage = true,
		customFields = false,
		more = [],
		reaching = { relationships: '', field: '' },
	}: { withPage?: boolean; customFields?: boolean; more?: string[]; reaching?: { relationships: string; field: string } } = {},
): Map<string, string> {
	const cwd = mkdtempSync(join(tmpdir(), 'codegen-targets-'));
	try {
		cpSync(join(FIXTURES, 'entities'), join(cwd, 'entities'), { recursive: true });
		cpSync(join(FIXTURES, 'junctions'), join(cwd, 'junctions'), { recursive: true });
		if (withPage) cpSync(PAGE, join(cwd, 'entities', 'page.yaml'));
		if (customFields) writeExample(cwd);
		for (const name of more) {
			const yaml = `${reaching.relationships}entity:\n  name: ${name}\n  plural: ${name}s\nfields:\n  title:\n    type: string\n${reaching.field}`;
			writeFileSync(join(cwd, 'entities', `${name}.yaml`), yaml);
		}
		mkdirSync(join(cwd, 'definitions', 'providers'), { recursive: true });
		cpSync(PROVIDER, join(cwd, 'definitions', 'providers', 'google.yaml'));
		const config = parseCodegenConfig(raw, 'codegen.config.yaml');
		const input = { ctx: { cwd, config }, layout: projectLayout(cwd, config) };
		const step = WHOLE_SET_STEPS[wiring].frontend;
		const result = step.run(input as unknown as Parameters<typeof step.run>[0], { dryRun: false }) as { outDir: string } | null;
		if (result === null) return new Map();
		read(result.outDir);
		return new Map(listFiles(result.outDir).map((f) => [f, readFileSync(join(result.outDir, f), 'utf8')]));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

const nest = generate('nest', { ...ON, target: NEST });
const hono = generate('pattern-stack', { ...ON, target: HONO });
const file = (tree: Map<string, string>, path: string): string => {
	const found = tree.get(path);
	if (found === undefined) throw new Error(`${path} was not emitted`);
	return found;
};

describe('the two targets', () => {
	it('are given the same files, byte for byte, from the same YAML', () => {
		expect(nest.size).toBeGreaterThan(50);
		expect([...hono.keys()]).toEqual([...nest.keys()]);
		for (const [path, text] of nest) expect(hono.get(path), path).toBe(text);
	});

	it('give an app with no HTTP none', () => {
		expect(generate('pattern-stack', { ...ON, target: NONE }).size).toBe(0);
	});
});

describe('an entity called `page`', () => {
	it('keeps its row type: the client’s envelope is imported under another name', () => {
		const api = file(hono, 'api/page.ts');
		expect(api).toContain("type Page as RuntimePage, request, toListQueryString } from '../request';");
		expect(api).toMatch(/^import type \{ Page, PageSummary, PageDetailed \} from '\.\.\/rows\/page';$/m);
		expect(api).toContain('Promise<RuntimePage<PageSummary>>');
	});

	it('wins the name at the root, where both barrels export it', () => {
		expect(file(hono, 'index.ts')).toContain("export type * from './rows/index';\nexport type { Page } from './rows/index';\n");
	});
});

/**
 * The PascalCase names a row type could have that `index.ts` gets through `export *` from a module other than the rows,
 * less those named after an entity (`AccountRefs`, `AccountGraph`).
 */
function fixedNames(outDir: string): string[] {
	const root = join(outDir, 'index.ts');
	const program = ts.createProgram([root], { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, noLib: true, types: [] });
	const checker = program.getTypeChecker();
	const exportsOf = (module: ts.Node) => checker.getExportsOfModule(checker.getSymbolAtLocation(module)!).map((s) => s.name);
	const starred = program.getSourceFile(root)!.statements.flatMap((statement) =>
		ts.isExportDeclaration(statement) && !statement.exportClause ? [statement.moduleSpecifier as ts.StringLiteral] : [],
	);
	const [rows, rest] = [true, false].map((isRows) =>
		starred.filter((specifier) => (specifier.text === './rows/index') === isRows).flatMap(exportsOf),
	);
	return [...new Set(rest)].filter((name) => /^[A-Z].*[a-z]/.test(name) && !rows!.some((entity) => name.includes(entity))).sort();
}

describe('an entity named like a type the other barrels export', () => {
	it('wins the name, because the root barrel’s list is the names the emitted tree really has', () => {
		let found: string[] = [];
		// Without the `page` entity, whose names are some of the ones looked for.
		generate('pattern-stack', { ...ON, target: HONO }, (outDir) => (found = fixedNames(outDir)), { withPage: false, customFields: true });
		expect(found).toEqual([...FIXED_TYPES].sort());
	});
});

/** What the client's `session.ts` takes of React. */
const REACT = `declare module 'react' {
	export type ReactNode = unknown;
	export const Fragment: unknown;
	export function createElement(...args: unknown[]): ReactNode;
	export function useState<T>(first: () => T): [T, (next: T) => void];
	export function useEffect(run: () => void | (() => void), on: unknown[]): void;
	export function useLayoutEffect(run: () => void | (() => void), on: unknown[]): void;
	export function useSyncExternalStore<T>(subscribe: (hear: () => void) => () => void, now: () => T, onServer: () => T): T;
}
`;

/** What `tsc` says of `usage`, a module beside the tree's own, under a consumer's strict options. The sign-in module is the app's, and React isn't installed here. */
function diagnostics(outDir: string, usage: string): string[] {
	const file = join(outDir, 'usage.ts');
	writeFileSync(file, usage);
	const app = join(outDir, 'app.d.ts');
	writeFileSync(app, `declare module '@/lib/collections/auth' { export const getAuthorizationHeader: () => string }\n${REACT}`);
	const program = ts.createProgram([file, app], {
		strict: true, noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2022, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
		module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
	});
	return ts.getPreEmitDiagnostics(program).map((d) => `${d.file?.fileName.split('/').at(-1)}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
}

/** Every `@ts-expect-error` is one `tsc` would report if nothing under it were wrong (TS2578). */
const CUSTOM_FIELD_CALLS = `
import { customerApi, warehouseApi } from './api/index';

export async function calls(id: string) {
	const saved = await customerApi.create({ name: 'Ann', fields: { tags: ['food'], budget: '12.50', visits: 3, vip: true } });
	await customerApi.update(id, { fields: { budget: null } });
	const listed = (await customerApi.list()).items[0]!;
	const got = await customerApi.get(id);
	const values: (string | boolean | string[] | undefined)[] = [saved.fields.tags, listed.fields.tags, got.fields.tags, (await customerApi.listAll())[0]!.fields.tags];
	// @ts-expect-error a field may have no value
	const tags: string | boolean | string[] = got.fields.tags;
	// @ts-expect-error a number comes back as text
	const visits: number = got.fields.visits as Exclude<typeof got.fields.visits, undefined>;
	// @ts-expect-error a value is no object
	customerApi.update(id, { fields: { budget: { amount: 12 } } });
	// @ts-expect-error custom fields go inside \`fields\`
	customerApi.create({ name: 'Ann', budget: '12.50' });
	// @ts-expect-error a warehouse has none
	warehouseApi.create({ name: 'North', fields: {} });
	// @ts-expect-error and answers none
	const none = (await warehouseApi.get(id)).fields;
	return { values, tags, visits, none };
}
`;

describe('an entity with custom fields', () => {
	it('takes `fields` in a create and an update, and has them in every answer', () => {
		let found = ['nothing ran'];
		generate('pattern-stack', { ...ON, target: HONO }, (outDir) => (found = diagnostics(outDir, CUSTOM_FIELD_CALLS)), { customFields: true });
		expect(found).toEqual([]);
	});

	it('is alone in that: a tree without one has none of the types', () => {
		expect([...hono].filter(([, text]) => text.includes('CustomFields')).map(([path]) => path)).toEqual([]);
	});
});

/** The type-like names `index.ts` names one by one from a module other than the rows. */
function namedAtRoot(index: string): string[] {
	return ts.createSourceFile('index.ts', index, ts.ScriptTarget.Latest).statements.flatMap((statement) => {
		if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) return [];
		if ((statement.moduleSpecifier as ts.StringLiteral).text === './rows/index') return [];
		return statement.exportClause.elements.map((element) => element.name.text).filter((name) => /^[A-Z]/.test(name));
	});
}

/** The file of the emitted tree that each of these names at the root is declared in. */
function declaredIn(outDir: string, names: string[]): Record<string, string> {
	const root = join(outDir, 'index.ts');
	const program = ts.createProgram([root], { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, noLib: true, types: [] });
	const checker = program.getTypeChecker();
	const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(root)!)!);
	return Object.fromEntries(
		names.map((name) => {
			let symbol = exported.find((s) => s.name === name)!;
			if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
			const path = symbol.declarations![0]!.getSourceFile().fileName;
			return [name, path.slice(path.lastIndexOf('generated/') + 'generated/'.length)];
		}),
	);
}

/** Each file of the tree that has one name for two things, with the name. */
function namedTwice(outDir: string): string[] {
	const roots = listFiles(outDir).map((f) => join(outDir, f));
	const program = ts.createProgram(roots, { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, noLib: true, types: [] });
	return program.getSemanticDiagnostics().flatMap((d) => {
		const said = ts.flattenDiagnosticMessageText(d.messageText, ' ');
		return /^(Duplicate identifier|Import declaration conflicts)/.test(said) ? [`${d.file!.fileName.slice(outDir.length + 1)}: ${said}`] : [];
	});
}

describe('an entity named like a type the root names itself', () => {
	const names = namedAtRoot(file(hono, 'index.ts'));

	it('has names to try', () => {
		expect([...names].sort()).toEqual(['FeedId', 'FeedProblem', 'Session', 'SessionOver']);
	});

	it('wins each of them: at the root the name is its row type, not the other one, which would hide it without an error', () => {
		const entities = names.map((name) => name.replace(/(?<=[a-z])(?=[A-Z])/g, '_').toLowerCase());
		let found: Record<string, string> = {};
		const tree = generate('pattern-stack', { ...ON, target: HONO }, (outDir) => (found = declaredIn(outDir, names)), { withPage: false, more: entities });
		expect(found).toEqual({
			FeedId: 'rows/feed-id.ts',
			FeedProblem: 'rows/feed-problem.ts',
			Session: 'rows/session.ts',
			SessionOver: 'rows/session-over.ts',
		});
		const index = file(tree, 'index.ts');
		expect(index).toContain("export { setSession } from './session';");
		expect(index).toContain("A row type has the names Session, SessionOver here: the other is in './session'");
		expect(index).toContain("export { feedProblem, useFeedProblem } from './sync/live';");
		expect(index).toContain("A row type has the names FeedProblem, FeedId here: the other is in './sync/live'");
	});

	// A graph file imports the row types of what it reaches, and says what is wrong with a feed: one name for both doesn't compile.
	it('leaves every file able to compile where one of them has relations', () => {
		const reaching = {
			relationships: 'relationships:\n  account:\n    type: belongs_to\n    target: account\n    foreign_key: account_id\n',
			field: '  account_id:\n    type: uuid\n    foreign_key: accounts.id\n',
		};
		let twice: string[] = [];
		let graphs: string[] = [];
		const read = (outDir: string): void => {
			twice = namedTwice(outDir);
			graphs = listFiles(outDir).filter((path) => path.startsWith('graph/feed'));
		};
		generate('pattern-stack', { ...ON, target: HONO }, read, { withPage: false, more: ['feed_id', 'feed_problem'], reaching });
		expect(graphs.length).toBe(2);
		expect(twice).toEqual([]);
	});
});

/** The emitted `inWorkspace`, run with the workspace the app says. */
async function named(source: string, workspaceId: string | null): Promise<unknown> {
	const dir = mkdtempSync(join(tmpdir(), 'codegen-workspace-'));
	try {
		mkdirSync(join(dir, 'app'));
		writeFileSync(join(dir, 'app', 'auth.ts'), `export const getWorkspaceId = (): string | null => ${JSON.stringify(workspaceId)};\n`);
		writeFileSync(join(dir, 'workspace.ts'), source.replace("'@/lib/collections/auth'", "'./app/auth'"));
		const { inWorkspace } = (await import(join(dir, 'workspace.ts'))) as { inWorkspace: (request: unknown) => unknown };
		return inWorkspace({ path: '/accounts?page=2', headers: { Authorization: 'token' } });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('which workspace a request names', () => {
	const id = '7b0c2f36-5d0a-4a57-9a5e-0d6c3a1a2b10';
	const withIdentity = (from: 'header' | 'path') => generate('pattern-stack', { ...ON, target: HONO, identity: { workspace_from: from } });
	const unnamed = { path: '/accounts?page=2', headers: { Authorization: 'token' } };

	it('is none without `identity:`: the client is as it was, and there is no `workspace.ts`', () => {
		expect(hono.has('workspace.ts')).toBe(false);
		expect(file(hono, 'server.ts')).not.toContain('inWorkspace');
	});

	it('goes on every request the client sends, and changes nothing else in the tree', () => {
		const tree = withIdentity('header');
		const server = file(tree, 'server.ts');
		expect(server).toContain("import { inWorkspace } from './workspace';");
		expect(server).toContain('const sent = inWorkspace({ path, headers:');
		expect(server).toContain('return { url: `${BASE_URL}${sent.path}`, headers: sent.headers };');
		expect([...tree].filter(([path, text]) => hono.get(path) !== text).map(([path]) => path).sort()).toEqual(['server.ts', 'workspace.ts']);
	});

	it('is the server’s header, `identity.workspace_from: header`', async () => {
		const source = file(withIdentity('header'), 'workspace.ts');
		expect(await named(source, id)).toEqual({ path: '/accounts?page=2', headers: { Authorization: 'token', 'X-Workspace': id } });
		expect(await named(source, null)).toEqual(unnamed);
	});

	it('is in front of the path, `identity.workspace_from: path`', async () => {
		const source = file(withIdentity('path'), 'workspace.ts');
		expect(await named(source, id)).toEqual({ path: `/w/${id}/accounts?page=2`, headers: { Authorization: 'token' } });
		expect(await named(source, null)).toEqual(unnamed);
	});
});

