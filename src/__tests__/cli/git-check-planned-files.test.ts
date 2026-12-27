/**
 * GIT-1: the git check protects what a run is about to write, so what it takes a run to write must be all of it. Each
 * project here is generated, every file codegen wrote is marked, and a run shows which of them it writes again. Those
 * are then replaced by files of the owner's own: `--force` must name exactly them.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { grantEverything } from '../../../test/_grant-everything';

setDefaultTimeout(180_000);

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const FIXTURES = path.resolve(import.meta.dir, '../../../test/fixtures');
const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
const commit = (repo: string) => {
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '--allow-empty', '-m', 'save');
};
const lines = (out: string) => out.split('\n').filter(Boolean).sort();

function project(config: string): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-planned-'));
	tmpDirs.push(root);
	fs.cpSync(path.join(FIXTURES, 'integration-patterns', 'definitions'), path.join(root, 'definitions'), { recursive: true });
	fs.cpSync(path.join(FIXTURES, 'events'), path.join(root, 'events'), { recursive: true });
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), config);
	grantEverything(root);
	git(root, 'init', '-q');
	commit(root);
	return root;
}

function entityNew(root: string, ...flags: string[]): { code: number; out: string; stdout: string } {
	const res = spawnSync('bun', [CLI, 'entity', 'new', '--all', ...flags, '--cwd', root], { encoding: 'utf8', cwd: root });
	return { code: res.status ?? -1, stdout: res.stdout, out: `${res.stdout}\n${res.stderr}` };
}

const PATHS = 'paths:\n  entities: definitions/entities\n';
const CASES: Record<string, string> = {
	'Nest, with a frontend, a semantic model and subsystems': `${PATHS}generate:\n  frontend: true\n  semantic: true\nsubsystems:\n  install: [events, jobs, bridge, integration]\n`,
	'pattern-stack': `${PATHS}target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: hono\nsubsystems:\n  install: [events, jobs, bridge, integration]\n`,
};

describe('every file a run writes is one the check protects', () => {
	for (const [name, config] of Object.entries(CASES)) {
		test(name, () => {
			const root = project(config);
			const first = entityNew(root);
			expect({ code: first.code, out: first.code ? first.out : '' }).toEqual({ code: 0, out: '' });
			const generated = lines(git(root, 'ls-files', '--others', '--exclude-standard'));
			commit(root);

			// Marked, so that a write of the same bytes is still seen.
			for (const file of generated) fs.appendFileSync(path.join(root, file), file.endsWith('.json') ? ' \n' : '\n// marked\n');
			commit(root);
			const again = entityNew(root, '--force');
			expect({ code: again.code, out: again.code ? again.out : '' }).toEqual({ code: 0, out: '' });
			// `.env.example` is left alone once it is the owner's, so it is never written over.
			const written = lines(git(root, 'diff', '--name-only')).filter((f) => f !== '.env.example');
			expect(written.length).toBeGreaterThan(50);
			git(root, 'checkout', '-q', '.');

			// Each of them is now the owner's uncommitted file: the run names all of them and writes none.
			for (const file of written) fs.writeFileSync(path.join(root, file), '// mine\n');
			const refused = entityNew(root, '--force', '--json');
			expect(refused.code).toBe(1);
			const named: string[] = JSON.parse(refused.stdout).files;
			expect(written.filter((f) => !named.includes(f))).toEqual([]);
			expect(named.filter((f) => !written.includes(f))).toEqual([]);
			for (const file of written) expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe('// mine\n');
		});
	}
});
