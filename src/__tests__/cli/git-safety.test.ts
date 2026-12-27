/**
 * `checkGitSafety` — the generator commands' uncommitted-changes gate. `entity
 * new`, `junction new` and `relationship new` pass the three generated-output
 * roots from `projectLayout`: `backendSrc`, `modules` (PATH-1: it may lie
 * outside `backend_src`) and `generated`.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkGitSafety } from '../../cli/shared/git-safety';
import { projectLayout } from '../../cli/shared/project-layout';

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function repo(files: string[]): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-safety-'));
	tmpDirs.push(dir);
	const git = (cmd: string) => execSync(`git ${cmd}`, { cwd: dir, stdio: 'ignore' });
	git('init -q');
	git('config user.email t@t');
	git('config user.name t');
	for (const f of files) {
		fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
		fs.writeFileSync(path.join(dir, f), 'v1\n');
	}
	git('add -A');
	git('commit -q -m init');
	return dir;
}

const edit = (dir: string, f: string) => fs.writeFileSync(path.join(dir, f), 'v2\n');

describe('checkGitSafety — the three generated-output roots', () => {
	const config = { paths: { backend_src: 'apps/api/src', modules_dir: 'apps/api/domain', generated: 'apps/api/codegen' } };
	const FILES = ['apps/api/src/app.module.ts', 'apps/api/domain/crews/crew.service.ts', 'apps/api/codegen/modules.ts', 'README.md'];
	const roots = (dir: string) => {
		const layout = projectLayout(dir, config);
		return [layout.backendSrc, layout.modules, layout.generated];
	};

	it('a clean tree is clean', () => {
		const dir = repo(FILES);
		expect(checkGitSafety(roots(dir), dir)).toEqual({ clean: true, dirty: [], inRepo: true });
	});

	it('reports an edit under each root, including a modules_dir outside backend_src', () => {
		const dir = repo(FILES);
		for (const f of FILES.slice(0, 3)) edit(dir, f);
		const result = checkGitSafety(roots(dir), dir);
		expect(result.clean).toBe(false);
		expect(result.dirty.sort()).toEqual(FILES.slice(0, 3).sort());
	});

	it('ignores edits outside the three roots', () => {
		const dir = repo(FILES);
		edit(dir, 'README.md');
		expect(checkGitSafety(roots(dir), dir).clean).toBe(true);
	});

	it('the default layout nests modules_dir in backend_src: an edit there is reported once', () => {
		const dir = repo(['src/modules/crews/crew.service.ts', 'src/generated/modules.ts']);
		edit(dir, 'src/modules/crews/crew.service.ts');
		const layout = projectLayout(dir, null);
		const result = checkGitSafety([layout.backendSrc, layout.modules, layout.generated], dir);
		expect(result.dirty).toEqual(['src/modules/crews/crew.service.ts']);
	});

	it('a root that does not exist yet is fine (first generation)', () => {
		const dir = repo(['apps/api/src/app.module.ts']);
		expect(checkGitSafety(roots(dir), dir)).toEqual({ clean: true, dirty: [], inRepo: true });
	});
});

describe('checkGitSafety — what git says, read as it is', () => {
	const src = (dir: string) => [path.join(dir, 'src')];

	it('names each file of a new folder, an odd name as it is, and a rename by its new name', () => {
		const dir = repo(['src/old.ts']);
		execSync('git mv src/old.ts "src/new name.ts"', { cwd: dir });
		fs.mkdirSync(path.join(dir, 'src/made'));
		for (const f of ['src/made/a "b".ts', 'src/made/é.ts']) fs.writeFileSync(path.join(dir, f), 'v1\n');
		expect(checkGitSafety(src(dir), dir).dirty).toEqual(['src/made/a "b".ts', 'src/made/é.ts', 'src/new name.ts']);
	});

	it('takes a path with a pathspec character as a path', () => {
		const dir = repo(['src/[id].ts', 'src/i.ts']);
		edit(dir, 'src/i.ts');
		expect(checkGitSafety([path.join(dir, 'src/[id].ts')], dir).clean).toBe(true);
	});

	it('looks at every path of a long list', () => {
		const files = Array.from({ length: 450 }, (_, i) => `src/f${String(i).padStart(3, '0')}.ts`);
		const dir = repo(files);
		edit(dir, files[449]!);
		expect(checkGitSafety(files.map((f) => path.join(dir, f)), dir).dirty).toEqual([files[449]!]);
	});

	it('reads a project reached through a symlink', () => {
		const dir = repo(['src/a.ts']);
		const link = `${dir}-link`;
		fs.symlinkSync(dir, link);
		tmpDirs.push(link);
		edit(dir, 'src/a.ts');
		expect(checkGitSafety([path.join(link, 'src')], link).dirty).toEqual(['src/a.ts']);
	});

	it('leaves a path outside the repository alone', () => {
		const dir = repo(['src/a.ts']);
		edit(dir, 'src/a.ts');
		expect(checkGitSafety([path.join(dir, '..', 'elsewhere'), path.join(dir, 'src')], dir).dirty).toEqual(['src/a.ts']);
		expect(checkGitSafety([path.join(dir, '..', 'elsewhere')], dir).clean).toBe(true);
	});
});
