/**
 * What git says is uncommitted: the check the commands that write over files make first.
 *
 * `entity new` and `junction new` also leave out what codegen itself wrote (`output-guard.ts`).
 * A project in no repository has nothing uncommitted. A repository git cannot read stops the command.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface GitSafetyResult {
	clean: boolean;
	dirty: string[];
	inRepo: boolean;
	/** Git could not say: what to tell the user. Never clean. */
	problem?: string;
}

/** Paths one `git status` is given at a time, so a long list stays under the argument limit. */
const PATHS_PER_CALL = 200;

/** There is no git to ask. */
export class GitUnavailableError extends Error {}

function git(cwd: string, args: string[]): string {
	try {
		return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT' && fs.existsSync(cwd)) {
			throw new GitUnavailableError('git could not be run (is it installed?)');
		}
		const said = (err as { stderr?: string }).stderr?.trim() || (err instanceof Error ? err.message : String(err));
		const command = args.find((a) => !a.startsWith('-'));
		throw new Error(`git ${command} failed, so what is uncommitted is not known: ${said}`);
	}
}

/** The repository's root (its real path), or null when `cwd` is in none. */
export function repositoryRoot(cwd: string): string | null {
	try {
		return git(cwd, ['rev-parse', '--show-toplevel']).trim() || null;
	} catch (err: unknown) {
		// With a `.git` above, this is a repository git refuses to read, not a folder that is in none.
		for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
			if (fs.existsSync(path.join(dir, '.git'))) throw err;
			if (dir === path.dirname(dir)) return null;
		}
	}
}

/** The real path of `file`, of which only a parent may exist yet. */
export function realPath(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch {
		const parent = path.dirname(file);
		return parent === file ? file : path.join(realPath(parent), path.basename(file));
	}
}

/** Where `git rev-parse --git-path` puts `name`: per worktree, inside the git directory. */
export function gitPath(root: string, name: string): string {
	return path.resolve(root, git(root, ['rev-parse', '--git-path', name]).trim());
}

/** The repository that holds `file`: `root`, or one inside it (a submodule, a nested clone). */
function holder(root: string, file: string): string {
	for (let dir = file; dir.startsWith(`${root}${path.sep}`); dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, '.git'))) return dir;
	}
	return root;
}

/** One repository's answer for `specs`, each from that repository's root. */
function status(repository: string, specs: readonly string[], ignored: boolean): string[] {
	const found: string[] = [];
	for (let i = 0; i < specs.length; i += PATHS_PER_CALL) {
		const output = git(repository, [
			'--literal-pathspecs',
			'status',
			'--porcelain',
			'-z',
			'--untracked-files=all',
			...(ignored ? ['--ignored'] : []),
			'--',
			...specs.slice(i, i + PATHS_PER_CALL),
		]);
		const fields = output.split('\0');
		for (let f = 0; f < fields.length; f++) {
			const entry = fields[f]!;
			if (entry === '') continue;
			found.push(entry.slice(3));
			// A rename or a copy is two fields: the new name, then the old one.
			if (/[RC]/.test(entry.slice(0, 2))) f++;
		}
	}
	return found;
}

/**
 * The uncommitted files at or under `paths`, each from the repository's root. Every file of a new folder is one entry, a
 * renamed file is its new name, a deleted one is listed, and a path outside the repository is nobody's to list. A
 * repository inside this one is asked about its own files.
 */
export function uncommittedFiles(
	root: string,
	cwd: string,
	paths: readonly string[],
	{ ignored = false }: { ignored?: boolean } = {},
): string[] {
	const found = new Set<string>();
	const ask = (files: readonly string[]) => {
		const groups = new Map<string, string[]>();
		for (const file of files) {
			const repository = holder(root, file);
			const spec = path.relative(repository, file).split(path.sep).join('/') || '.';
			groups.set(repository, [...(groups.get(repository) ?? []), spec]);
		}
		for (const [repository, specs] of groups) {
			for (const entry of status(repository, specs, ignored)) {
				const file = path.join(repository, entry);
				// A repository inside shows as one entry, its folder.
				if (file !== repository && fs.existsSync(path.join(file, '.git'))) ask([path.resolve(file)]);
				else found.add(path.relative(root, file).split(path.sep).join('/') + (entry.endsWith('/') ? '/' : ''));
			}
		}
	};
	ask(
		paths
			.map((p) => realPath(path.resolve(cwd, p)))
			.filter((p) => p === root || p.startsWith(`${root}${path.sep}`)),
	);
	return [...found].sort();
}

/** Whether git's index has any of `files` (real paths under `root`, all in one repository). */
export function inIndex(root: string, files: readonly string[]): boolean {
	const repository = holder(root, files[0]!);
	const specs = files.map((file) => path.relative(repository, file));
	return git(repository, ['--literal-pathspecs', 'ls-files', '--', ...specs]) !== '';
}

/** What is uncommitted at or under `paths`. An empty `paths` is clean. */
export function checkGitSafety(paths: string[], cwd: string = process.cwd()): GitSafetyResult {
	try {
		const root = repositoryRoot(cwd);
		if (root === null) return { clean: true, dirty: [], inRepo: false };
		const dirty = uncommittedFiles(root, cwd, paths);
		return { clean: dirty.length === 0, dirty, inRepo: true };
	} catch (err: unknown) {
		const way = err instanceof GitUnavailableError ? ' Install git, or pass --force to go on without the check.' : '';
		const said = err instanceof Error ? err.message : String(err);
		return { clean: false, dirty: [], inRepo: true, problem: `${said}. Nothing was written.${way}` };
	}
}
