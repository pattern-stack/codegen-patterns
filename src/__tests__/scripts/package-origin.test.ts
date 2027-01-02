/**
 * Every package says which repository and folder it comes from. npm compares `repository.url` with the repository that
 * publishes, and refuses a package that has none (422). `npm publish --dry-run` and the tarball smoke don't ask, so
 * without this test the first to notice is the release itself, half published.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { publishOrder } from '../../../scripts/publish-order';

const REPO = path.resolve(import.meta.dir, '../../..');

interface Manifest {
	private?: boolean;
	workspaces?: string[];
	repository?: { type?: string; url?: string; directory?: string };
}
const manifestAt = (dir: string): Manifest => JSON.parse(fs.readFileSync(path.join(REPO, dir, 'package.json'), 'utf-8'));

const root = manifestAt('.');
const workspaces = (root.workspaces ?? [])
	.flatMap((glob) => [...new Bun.Glob(`${glob}/package.json`).scanSync({ cwd: REPO })])
	.map((file) => path.dirname(file))
	.filter((dir) => manifestAt(dir).private !== true)
	.sort();

describe('where a package comes from', () => {
	it('looks at every package that gets published', () => {
		const published = publishOrder(REPO).map((p) => path.relative(REPO, p.dir) || '.');
		expect(published.length).toBeGreaterThan(1);
		expect(['.', ...workspaces]).toEqual(expect.arrayContaining(published));
	});

	it('the root names this repository, and no folder', () => {
		expect(root.repository).toEqual({ type: 'git', url: 'git+https://github.com/pattern-stack/codegen-patterns.git' });
	});

	it.each(workspaces)("%s names the root's repository and its own folder", (dir) => {
		expect(manifestAt(dir).repository).toEqual({ ...root.repository, directory: dir });
	});
});
