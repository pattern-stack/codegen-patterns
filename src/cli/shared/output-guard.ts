/**
 * The git check of `entity new`, `junction new` and `relationship new` (GIT-1, `docs/specs/GIT-1.md`).
 *
 * Codegen remembers what it wrote: path from the repository's root → sha256, in `codegen/written.json` inside the git
 * directory, so per worktree and never committed. An uncommitted file that still has the remembered content is
 * codegen's own and untouched, and does not count. Two things stop a run:
 *
 * - without `--force`, any other uncommitted file under the backend source, the modules and the generated folder. A
 *   file that is only deleted has nothing left to lose, so it counts only when this run would write it again;
 * - always, a file this run would write that codegen did not make: uncommitted, not remembered, and without a
 *   codegen banner. It may hold somebody's only copy.
 *
 * `subsystem install` and `project update` keep their own checks and record what they write ({@link trackWrites}).
 */

import fs from 'node:fs';
import path from 'node:path';

import { isCodegenBanner } from '../../utils/generated-file.js';
import { closeLedger, DELETED, fingerprint, openLedger } from '../../utils/written-files.js';
import { isJsonMode, printJson } from '../ui/json.js';
import { printError, printWarning } from '../ui/output.js';
import type { Context } from './context.js';
import { GitUnavailableError, gitPath, repositoryRoot, realPath, uncommittedFiles } from './git-safety.js';
import { hygenWrites, invokeHygen, type HygenInvocation, type HygenResult } from './hygen.js';
import { projectLayout } from './project-layout.js';

/** The record's place inside the git directory. */
const RECORD = 'codegen/written.json';
/** How many files a message names before it says "and N more". `--json` lists them all. */
const NAMED = 10;

/** What a run would write. */
export interface PlannedOutput {
	/** The files the steps that are not hygen's say they write. */
	files: readonly string[];
	/** The targets hygen renders: all of their templates write under the modules folder. */
	renders: readonly Omit<HygenInvocation, 'inherit' | 'env'>[];
}

export interface OutputGuard {
	/** Remember what the run has written by now. Call it however the run ends. */
	remember(): void;
}

function hasBanner(file: string): boolean {
	try {
		return isCodegenBanner(fs.readFileSync(file, 'utf8').split('\n', 1)[0] ?? '');
	} catch {
		return false;
	}
}

function readRecord(file: string): Map<string, string> {
	try {
		if (!fs.existsSync(file)) return new Map();
		const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
		return new Map(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
	} catch (err: unknown) {
		printWarning(`could not read ${file}, so no file counts as codegen's own: ${err instanceof Error ? err.message : String(err)}`);
		return new Map();
	}
}

function writeRecord(file: string, record: ReadonlyMap<string, string>): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${JSON.stringify(Object.fromEntries([...record].sort()), null, '\t')}\n`);
	} catch (err: unknown) {
		printWarning(
			`could not write ${file}, so the next run won't know which uncommitted files codegen wrote: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/** The files hygen's templates would write: each target rendered with `--dry`, which logs a path and writes nothing. */
function renderedFiles(renders: PlannedOutput['renders']): { files: string[] } | { failed: HygenResult } {
	const files: string[] = [];
	for (const render of renders) {
		const result = invokeHygen({ ...render, args: [...(render.args ?? []), '--dry'], inherit: false });
		if (!result.ok) return { failed: result };
		files.push(...hygenWrites(result.stdout ?? '', render.cwd ?? process.cwd()));
	}
	return { files };
}

/** A repository as the check and the record see it. */
function openRecord(ctx: Context, root: string) {
	const layout = projectLayout(ctx.cwd, ctx.config);
	const checked = [layout.backendSrc, layout.modules, layout.generated];
	const recordFile = gitPath(root, RECORD);
	const record = readRecord(recordFile);
	const at = (file: string) => path.join(root, file);
	const list = (paths: readonly string[], ignored = false) => uncommittedFiles(root, ctx.cwd, paths, { ignored });
	const own = (file: string) => record.get(file) !== undefined && record.get(file) === fingerprint(at(file));
	const deleted = (file: string) => fingerprint(at(file)) === DELETED;
	const foreign = (file: string) => !own(file) && !deleted(file) && !hasBanner(at(file));

	/**
	 * Open the ledger; `remember` then records what the run wrote itself. With `keepOwners`, for a command that adds to
	 * files: one that was somebody else's uncommitted work stays theirs, unless the run changed it into a file with a
	 * codegen banner.
	 */
	function recordRun({ keepOwners }: { keepOwners: boolean }): OutputGuard {
		const theirs = new Map(
			(keepOwners ? list([ctx.cwd, ...checked]).filter((f) => !own(f) && !deleted(f)) : []).map((f) => [f, fingerprint(at(f))]),
		);
		const written = openLedger();
		return {
			remember() {
				try {
					const real = fs.realpathSync(root);
					for (const [absolute, hash] of written) {
						const file = path.relative(real, realPath(absolute)).split(path.sep).join('/');
						if (theirs.has(file) && (theirs.get(file) === hash || !hasBanner(at(file)))) continue;
						record.set(file, hash);
					}
					// Only what is still uncommitted needs remembering.
					const uncommitted = new Set(list([...record.keys()].map(at), true));
					for (const file of record.keys()) if (!uncommitted.has(file)) record.delete(file);
					writeRecord(recordFile, record);
				} catch (err: unknown) {
					printWarning(`could not remember what this run wrote: ${err instanceof Error ? err.message : String(err)}`);
				} finally {
					closeLedger();
				}
			},
		};
	}

	return { layout, checked, at, list, own, deleted, foreign, recordRun };
}

/**
 * For a command with a git check of its own, which writes files a later `entity new` would otherwise count as the
 * owner's work (`subsystem install`, `project update`). Never stops the command.
 */
export function trackWrites(ctx: Context): OutputGuard {
	try {
		const root = repositoryRoot(ctx.cwd);
		if (root !== null) {
			return openRecord(ctx, root).recordRun({ keepOwners: true });
		}
	} catch (err: unknown) {
		printWarning(`what this run writes won't be remembered: ${err instanceof Error ? err.message : String(err)}`);
	}
	return { remember: () => {} };
}

/** Say why the run stops, naming the files. */
function refuse(command: string, ctx: Context, root: string, files: readonly string[], message: (count: number) => string): null {
	const shown = files.map((f) => path.relative(fs.realpathSync(ctx.cwd), path.join(root, f)));
	const more = shown.length > NAMED ? [`  and ${shown.length - NAMED} more`] : [];
	const error = [`${message(shown.length)}`, ...shown.slice(0, NAMED).map((f) => `  ${f}`), ...more].join('\n');
	if (isJsonMode()) printJson({ command, status: 'error', error, files: shown });
	else printError(error, { whole: true });
	return null;
}

/**
 * Check before anything is written. Null: the run stops, and why has been said. In no repository there is nothing to
 * check and nothing to remember.
 */
export function guardOutput(
	ctx: Context,
	command: string,
	{ force, planned }: { force: boolean; planned: PlannedOutput },
): OutputGuard | null {
	try {
		const root = repositoryRoot(ctx.cwd);
		if (root === null) return { remember: () => {} };
		const { layout, checked, list, own, deleted, foreign, recordRun } = openRecord(ctx, root);
		const uncommitted = (n: number) =>
			`Uncommitted changes in ${n} file(s) where codegen writes. Commit them, then run this again (--force writes over generated files that were edited):`;

		// What the owner deleted and left uncommitted. It stops the run only where the run would write it again.
		const gone = new Set<string>();
		if (!force) {
			const changed = list(checked).filter((f) => !own(f));
			const present = changed.filter((f) => !deleted(f));
			if (present.length > 0) return refuse(command, ctx, root, present, uncommitted);
			for (const file of changed) gone.add(file);
		}

		// The frontend and the other folders outside the checked three: an edit there is lost just the same.
		if (!force) {
			const edited = list(planned.files).filter((f) => !own(f) && !deleted(f));
			if (edited.length > 0) return refuse(command, ctx, root, edited, uncommitted);
		}

		// Git-ignored files too: nothing has a copy of one.
		const written = list(planned.files, true);
		// A dry render is as long as a real one, so it is made only when something under the modules depends on it.
		if (list([layout.modules], true).some((f) => foreign(f) || gone.has(f))) {
			const rendered = renderedFiles(planned.renders);
			if ('failed' in rendered) {
				printError(`could not tell which files this run would write, so nothing was written: ${rendered.failed.stderr}`);
				return null;
			}
			written.push(...list(rendered.files, true));
		}
		const unique = [...new Set(written)].sort();
		const rewritten = unique.filter((f) => gone.has(f));
		if (rewritten.length > 0) return refuse(command, ctx, root, rewritten, uncommitted);
		const kept = unique.filter(foreign);
		if (kept.length > 0) {
			return refuse(
				command,
				ctx,
				root,
				kept,
				(n) => `This run would write over ${n} uncommitted file(s) codegen didn't make. Move or commit them, then run this again:`,
			);
		}

		return recordRun({ keepOwners: false });
	} catch (err: unknown) {
		const said = err instanceof Error ? err.message : String(err);
		if (err instanceof GitUnavailableError && force) {
			printWarning(`${said}, so nothing could be checked for uncommitted work`);
			return { remember: () => {} };
		}
		const way = err instanceof GitUnavailableError ? ' Install git, or pass --force to generate without the check.' : '';
		printError(`${said}. Nothing was written.${way}`, { whole: true });
		return null;
	}
}
