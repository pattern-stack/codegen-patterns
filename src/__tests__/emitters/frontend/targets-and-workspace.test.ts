/**
 * What a browser is given by target and by `identity:` (SYNC-3 step 6): the same tree on a Nest app and on a
 * pattern-stack app with Hono, the one function that names the workspace on a request, and an entity called `page`,
 * whose row type has the name of the api client's envelope. That the trees compile and work is the smokes'.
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
 * provider, so that every module the root barrel can name is there. `read` sees the tree on disk before it goes.
 */
function generate(
	wiring: 'nest' | 'pattern-stack',
	raw: Record<string, unknown>,
	read: (outDir: string) => void = () => {},
	withPage = true,
): Map<string, string> {
	const cwd = mkdtempSync(join(tmpdir(), 'codegen-targets-'));
	try {
		cpSync(join(FIXTURES, 'entities'), join(cwd, 'entities'), { recursive: true });
		cpSync(join(FIXTURES, 'junctions'), join(cwd, 'junctions'), { recursive: true });
		if (withPage) cpSync(PAGE, join(cwd, 'entities', 'page.yaml'));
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
		expect(api).toContain("type Page as RuntimePage, request, toListQueryString } from './client';");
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
		generate('pattern-stack', { ...ON, target: HONO }, (outDir) => (found = fixedNames(outDir)), false);
		expect(found).toEqual([...FIXED_TYPES].sort());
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
		expect(file(hono, 'api/client.ts')).not.toContain('inWorkspace');
	});

	it('goes on every request the client sends, and changes nothing else in the tree', () => {
		const tree = withIdentity('header');
		const client = file(tree, 'api/client.ts');
		expect(client).toContain("import { inWorkspace } from '../workspace';");
		expect(client).toContain('const sent = inWorkspace({ path, headers });');
		expect(client).toContain('fetch(`${BASE_URL}${sent.path}`, {');
		expect(client).toContain('headers: sent.headers,');
		expect([...tree].filter(([path, text]) => hono.get(path) !== text).map(([path]) => path).sort()).toEqual(['api/client.ts', 'workspace.ts']);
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

