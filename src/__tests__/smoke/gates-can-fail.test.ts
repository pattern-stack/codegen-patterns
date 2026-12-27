/**
 * The gates can fail on their own subject (CLI-2 §6; #298, #885, #920). Each rule here is about the harness code itself,
 * read as text, because the way each was broken was a line that looked harmless: a missing exit status read as success, a
 * compiler fetched from npm in place of the repo's, a tracked folder used as scratch space.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { findPinned } from '../_pinned-tools';

const REPO = path.resolve(import.meta.dir, '../../..');
const rel = (f: string) => path.relative(REPO, f).split(path.sep).join('/');

function sources(...dirs: string[]): { file: string; text: string }[] {
	const walk = (dir: string): string[] =>
		fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
			if (e.isDirectory()) return ['node_modules', 'tmp', 'gen', 'baseline'].includes(e.name) ? [] : walk(path.join(dir, e.name));
			return /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : [];
		});
	return dirs
		.flatMap((d) => walk(path.join(REPO, d)))
		.map((f) => ({ file: rel(f), text: fs.readFileSync(f, 'utf8') }))
		.filter(({ file }) => file !== rel(import.meta.path));
}

describe('a process that never ran is not a pass (#298, #688)', () => {
	/** `r.status ?? 0`, `|| 0`, `=== null ? 0 : …` and `!== null ? … : 0`: a process that never started reads as a pass. */
	const readsMissingAsPass = (line: string) =>
		/\b(status|exitCode|code)\s*(\?\?|\|\|)\s*0\b/.test(line) ||
		/\b(status|exitCode|code)\s*===?\s*(null|undefined)\s*\?\s*0\b/.test(line) ||
		/\b(status|exitCode|code)\s*!==?\s*(null|undefined)\s*\?[^:]*:\s*0\b/.test(line);

	test('the rule sees each way of writing it, and no other', () => {
		for (const line of ['r.status ?? 0', 'code || 0', 'r.status === null ? 0 : r.status', 'x.exitCode == undefined ? 0 : 1', 'r.status !== null ? r.status : 0'])
			expect([line, readsMissingAsPass(line)]).toEqual([line, true]);
		for (const line of ['r.status ?? 1', 'r.status === null ? 1 : r.status', 'r.status === 0 ? [] : [out]', 'status !== null ? status : 1'])
			expect([line, readsMissingAsPass(line)]).toEqual([line, false]);
	});

	test('no harness or test reads a missing exit status as 0', () => {
		const found = sources('test', 'src/__tests__').flatMap(({ file, text }) =>
			text.split('\n').flatMap((line, i) => (readsMissingAsPass(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [])),
		);
		expect(found).toEqual([]);
	});

	test('every smoke that runs tsc judges it with tscGateErrors', () => {
		const runsTsc = sources('test/smoke', 'test/smoke-integration', 'test/integration').filter(({ text }) => /['"`]?bunx['"`]?,?\s*\[?['"`]?\s*tsc\b/.test(text));
		expect(runsTsc.length).toBeGreaterThan(5);
		expect(runsTsc.filter(({ text }) => !/\btscGateErrors\(/.test(text)).map(({ file }) => file)).toEqual([]);
	});
});

describe('the unit tests use the tools the repo pins (#885)', () => {
	test('none of them spawns bunx, which fetches the newest one into a shared cache', () => {
		const spawns = /\b(spawn|spawnSync|exec|execSync|execFileSync|Bun\.spawnSync|Bun\.spawn)\(\s*\[?\s*['"`]bunx\b/;
		expect(sources('src/__tests__').filter(({ text }) => spawns.test(text)).map(({ file }) => file)).toEqual([]);
	});

	test("the compiler is package.json's, from any folder", () => {
		const { version } = JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules/typescript/package.json'), 'utf8')) as { version: string };
		const { stdout } = spawnSync(process.execPath, [findPinned('tsc'), '--version'], { cwd: '/', encoding: 'utf8' });
		expect(stdout.trim()).toBe(`Version ${version}`);
	});
});

describe('the baseline never writes over a tracked file (#920)', () => {
	test('no folder it wipes and fills holds one', () => {
		const text = fs.readFileSync(path.join(REPO, 'test/run-test.ts'), 'utf8');
		const block = /const OUTPUTS[^=]*= \[([\s\S]*?)\n\];/.exec(text)?.[1];
		const folders = [...(block ?? '').matchAll(/written: '([^']+)'/g)].map((m) => m[1]!);
		expect(folders).toHaveLength(3);
		for (const folder of folders) {
			expect(spawnSync('git', ['ls-files', '--', folder], { cwd: REPO, encoding: 'utf8' }).stdout).toBe('');
			expect(spawnSync('git', ['check-ignore', '-q', `${folder}/x.ts`], { cwd: REPO }).status).toBe(0);
		}
	});
});

describe('CI runs every test of test/integration', () => {
	/** No glob runs that folder: a file runs when a recipe names it and a step of ci.yml runs that recipe. */
	test('each file is named by a recipe that a CI step runs', () => {
		const steps = [...fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8').matchAll(/^\s*run: just ([\w-]+)$/gm)].map((m) => m[1]!);
		const recipes = fs.readFileSync(path.join(REPO, 'justfile'), 'utf8').split(/\n(?=\S)/);
		const run = recipes.filter((text) => steps.includes(/^[\w-]+/.exec(text)?.[0] ?? '')).join('\n');
		const files = fs.readdirSync(path.join(REPO, 'test/integration')).filter((name) => name.endsWith('.test.ts'));
		expect(files.length).toBeGreaterThan(5);
		expect(files.filter((name) => !run.includes(`/test/integration/${name}"`))).toEqual([]);
	});
});

describe('a test listens where it calls', () => {
	/**
	 * Port 0, or none, with no host is every address, and on macOS the port the system picks can already be another process's on
	 * 127.0.0.1. A test that calls 127.0.0.1 or `localhost` then reads that server's answer: a 404, about once in 300.
	 */
	const hostless = (text: string): number[] =>
		[...text.matchAll(/(\.listen|\bserve)\(/g)].flatMap(({ index, 0: call, 1: name }) => {
			if (/(^|\s)\/\/|^\s*\/?\*(?!.*\*\/)/.test(text.slice(text.lastIndexOf('\n', index) + 1, index))) return []; // said in a comment
			let end = index + call.length;
			for (let depth = 1; end < text.length && depth > 0; end++) depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0;
			const args = text.slice(index + call.length, end - 1);
			const picked = /\bport:\s*0\b/.test(args) || (name === '.listen' && /^\s*(0\b|$)/.test(args));
			const hosted = /\bhost(name)?:/.test(args) || /^\s*0\s*,\s*['"`]/.test(args);
			return picked && !hosted ? [text.slice(0, index).split('\n').length] : [];
		});

	test('the rule sees each way of writing it, and no other', () => {
		for (const call of ['app.listen(0)', 'app.listen()', 'server.listen(0, done)', 'server.listen({ port: 0 }, done)', '/* now */ app.listen(0)', 'Bun.serve({ port: 0, fetch })', 'serve({ fetch: f(app).fetch,\n port: 0 }, () => ok(s))'])
			expect([call, hostless(`\n${call}`)]).toEqual([call, [2]]);
		for (const call of ["app.listen(0, '127.0.0.1')", 'app.listen(3000)', "server.listen({ port: 0, host: '127.0.0.1' })", '// before `app.listen()`', '/** Inside `app.listen()`. */', ' * inside `app.listen()`', "test('init() without listen()'", "serve({ fetch, port: 0, hostname: '127.0.0.1' })", 'createStudioServer({ port: 0 })'])
			expect([call, hostless(call)]).toEqual([call, []]);
	});

	test('no test or harness listens on every address', () => {
		const found = sources('test', 'src/__tests__').flatMap(({ file, text }) => hostless(text).map((line) => `${file}:${line}`));
		expect(found).toEqual([]);
	});
});
