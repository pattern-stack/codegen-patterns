/**
 * Whose rows a page holds (SYNC-3): every generated frontend has `session.ts`, whatever holds rows goes through it, and no
 * generated file needs the browser's types. What happens when the session changes is run by `test/smoke/fixtures-frontend/run/`.
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';

import { loadTree } from './_tree';

const REPO = resolve(import.meta.dir, '../../../..');
const SMOKE = join(REPO, 'test/smoke/fixtures-frontend');

/** The frontend smoke's set, live where its YAML leaves it open and read over REST there. */
const PROJECTS = {
	live: loadTree(SMOKE, { frontend: { sync: { mode: 'electric' } } }).files,
	rest: loadTree(SMOKE, { frontend: { sync: { mode: 'api' } } }).files,
};

/**
 * The globals the generated files use that every version of Node's types has, 18's too. `navigator`, `PerformanceObserver`,
 * `PerformanceEntry` and `window` are not among them: a server on older types has none, so the generated files name what they
 * use of those in types of their own.
 */
const OLDEST_NODE_GLOBALS = [
	...['AbortController', 'AbortSignal', 'Blob', 'Headers', 'Response', 'URL', 'URLSearchParams', 'console'].map((name) => `declare var ${name}: any; type ${name} = any;`),
	'declare function fetch(input: any, init?: any): Promise<any>;',
	'declare function setTimeout(run: (...args: any[]) => void, ms?: number): any;',
	'declare function clearTimeout(timer: any): void;',
].join('\n');

/** The files of a tree whose text has `found`, and how often. */
const count = (text: string, found: RegExp): number => [...text.matchAll(found)].length;

describe.each(Object.entries(PROJECTS))('the %s frontend', (_name, files) => {
	const file = (path: string): string => {
		const found = files.get(path);
		if (found === undefined) throw new Error(`${path} was not emitted`);
		return found;
	};
	const all = [...files.values()].join('\n');

	it('has the session, and what lets go of rows with it', () => {
		expect(file('session.ts')).toContain('export function setSession(');
		expect(file('session-holders.ts')).toContain('export function eachSession(');
		expect(file('index.ts')).toContain("export { Session, SessionOver, setSession } from './session';");
		expect(file('index.ts')).toContain("export { emptyWithSession } from './session-holders';");
	});

	it('makes no collection that keeps its rows from one session to the next', () => {
		const collections = [...files].filter(([path]) => path.startsWith('collections/') && path !== 'collections/index.ts');
		expect(collections.length).toBeGreaterThan(10);
		for (const [path, text] of collections) {
			expect(count(text, /\bcreateCollection\b\(/g), path).toBe(1);
			expect(count(text, /\bofEachSession\(|\bliveCollection(?:<[^(]*>)?\(/g), path).toBe(1);
		}
		const live = files.get('sync/live.ts');
		if (live !== undefined) expect(live).toContain('return eachSession(page, open);');
	});

	it('empties its query client with the session, and has no other', () => {
		expect(file('query-client.ts')).toContain('emptyWithSession(queryClient);');
		expect(count(all, /new QueryClient\(/g)).toBe(1);
	});

	it('drops what a request of an ended session answers, every page of a list too', () => {
		expect(file('api/client.ts')).toContain('return inThisSession()(send<T>(method, path, body, dates, lists));');
		const lists = [...files].filter(([path, text]) => path.startsWith('api/') && text.includes('listAll: async'));
		expect(lists.length).toBeGreaterThan(10);
		for (const [path, text] of lists) {
			expect(text, path).toContain('const own = inThisSession();');
			expect(text, path).toContain('await own(request<');
		}
	});

	it('empties the lookups and the resolver cache', () => {
		expect(file('store/index.ts')).toContain('onSession(() => store.lookups.clear());');
		for (const path of ['store/lookups.ts', 'store/resolvers.ts']) expect(file(path), path).toMatch(/^\s*onSession\(\(\) => \{/m);
	});

	it('hands out no hooks of an entity but those that run anew with the session, and write into a collection only then', () => {
		const made = count(all, /\bcreateEntityHooks</g);
		expect(made).toBeGreaterThan(10);
		expect(count(all, /\bofSession\(\w+Collection, \(collection\) => createEntityHooks</g)).toBe(made);
		// But the collection a create puts the saved parts into: `savedWithParts` asks whose session it is before it writes.
		const parts = count(all, /\{ lists: \w+Keys\.lists\(\), collection: \w+Collection \}/g);
		expect(count(all, /\bcollection: \w+Collection\b/g)).toBe(parts);
		expect(file('session-holders.ts')).toMatch(/await saving;\n\s*if \(began !== sessionNumber\(\)\) throw new SessionOver\(\);/);
	});
});

/**
 * What TypeScript says of names a file of `files` uses that a server's type check doesn't have: the language and Node's
 * types, none of the browser's. What isn't installed here (React, the client libraries) is no error of this kind.
 */
function browserNames(files: Map<string, string>, globals?: string): string[] {
	const dir = mkdtempSync(join(tmpdir(), 'codegen-server-check-'));
	try {
		const roots = [...files].map(([path, text]) => {
			const at = join(dir, path);
			mkdirSync(dirname(at), { recursive: true });
			writeFileSync(at, text);
			return at;
		});
		// With globals of the test's own there are none of Node's types at all.
		if (globals !== undefined) {
			writeFileSync(join(dir, 'globals.d.ts'), globals);
			roots.push(join(dir, 'globals.d.ts'));
		}
		const program = ts.createProgram(roots, {
			lib: ['lib.es2022.d.ts'],
			types: globals === undefined ? ['node'] : [],
			typeRoots: [join(REPO, 'node_modules/@types')],
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			module: ts.ModuleKind.ESNext,
			target: ts.ScriptTarget.ES2022,
			strict: true,
			noEmit: true,
		});
		const missing = program.getGlobalDiagnostics().map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
		const used = program.getSemanticDiagnostics().flatMap((d) => {
			const said = ts.flattenDiagnosticMessageText(d.messageText, ' ');
			// A name nobody declares, or one read from `globalThis` that it hasn't.
			const ours = /^Cannot find name |typeof globalThis|^Namespace 'globalThis' has no exported member/.test(said);
			if (!ours || !d.file) return [];
			const name = d.file.text.slice(d.start!, d.start! + d.length!);
			return [`${d.file.fileName.slice(dir.length + 1)}: ${name}: ${said.split('.')[0]}`];
		});
		return [...new Set([...missing, ...used])].sort();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('a server’s type check of the generated files', () => {
	let found: Record<string, string[]>;
	beforeAll(() => {
		found = Object.fromEntries(Object.entries(PROJECTS).map(([name, files]) => [name, browserNames(files)]));
	});

	it('finds none of the browser’s names', () => {
		expect(found).toEqual({ live: [], rest: [] });
	});

	it('finds none where Node’s types are an older version’s', () => {
		for (const files of Object.values(PROJECTS)) expect(browserNames(files, OLDEST_NODE_GLOBALS)).toEqual([]);
	});

	it('would find one', () => {
		const probe = new Map([['probe.ts', 'export const here = [window, document.title, globalThis.localStorage, globalThis.location];\nexport type There = globalThis.Window;\n']]);
		const said = browserNames(probe).join('\n');
		expect(said).toContain("Cannot find name 'window'");
		expect(said).toContain("Cannot find name 'document'");
		expect(said).toContain("type 'typeof globalThis'");
		expect(said).toContain("no exported member 'Window'");
	});
});
