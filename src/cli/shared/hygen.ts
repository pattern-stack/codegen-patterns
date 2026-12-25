/**
 * Hygen invocation helper — shared between `entity` and `subsystem` nouns.
 *
 * We shell out to `bunx --bun hygen <generator> <action>` with HYGEN_TMPLS
 * pointing at our templates directory.
 *
 * Why `--bun`: hygen's own shebang is `#!/usr/bin/env node`, so plain
 * `bunx hygen` runs the generator under Node. Our `prompt.js` files do
 * `await import('../../../src/patterns/library/index.js')` — where the
 * physical target is `index.ts`. Node's ESM resolver does not map `.js` to
 * `.ts`; Bun's does. `--bun` forces Bun to honor the invocation and the
 * `.js`-pointing-at-`.ts` imports (a convention that matches what the
 * TypeScript source itself uses internally — e.g. `import '../registry.js'`
 * inside a `.ts` file under NodeNext module resolution) resolve cleanly.
 *
 * Dropping `--bun` silently breaks `test-smoke` and any consumer path that
 * exercises the pattern registry through the Hygen subprocess. A
 * unit-level regression test pins the flag in
 * `src/__tests__/cli/hygen.test.ts`.
 *
 * The child also gets a private temp dir so `bunx`'s package cache is not
 * shared with every other checkout on the machine — see `hygenCacheDir()`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CONFIG_PATH_ENV } from '../../config/project-config.js';
import { isJsonMode } from '../ui/json.js';
import { ledgerOpen, noteWritten } from '../../utils/written-files.js';

export interface HygenInvocation {
	/** e.g. 'entity' */
	generator: string;
	/** e.g. 'new' */
	action: string;
	/** Absolute path to the templates/ directory. Defaults to bundled templates. */
	templateRoot?: string;
	/** Extra positional args passed after `<generator> <action>` */
	args?: string[];
	/** Extra env vars merged onto process.env */
	env?: NodeJS.ProcessEnv;
	/** Working directory Hygen executes in. Defaults to process.cwd(). */
	cwd?: string;
	/** If false, the child's output is captured, not shown: under `--json`, stdout is the payload's. Defaults to true. */
	inherit?: boolean;
	/**
	 * The `codegen.config.yaml` the CLI resolved (`ctx.configPath`). Passed to
	 * the prompts as `$CODEGEN_CONFIG_PATH` so they parse the same file — an
	 * explicit `--config` included (CFG-0). Absent ⇒ the prompts walk upward
	 * from `cwd`, which is the CLI's own rule.
	 */
	configPath?: string | null;
}

export interface HygenResult {
	ok: boolean;
	command: string;
	stdout?: string;
	/** On a failure, why, never empty: hygen's own error, which it prints on stdout, or what was written to stderr and how it ended. */
	stderr?: string;
}

/** Hygen's own error in what it printed, or undefined. It is the last thing hygen prints, and can run over several lines. */
function hygenError(stdout: string | undefined): string | undefined {
	return /^\w*Error: [\s\S]*/m.exec(stdout ?? '')?.[0].replace(/^Error: /, '').trim();
}

/** The files hygen's log says it wrote (under `--dry`, would write). */
export function hygenWrites(stdout: string, cwd: string): string[] {
	// eslint-disable-next-line no-control-regex
	const lines = stdout.replace(/\u001b\[[0-9;]*m/g, '').split('\n');
	return lines.flatMap((line) => {
		const written = /^\s*(?:FORCED|added|inject): (.+)$/.exec(line.trimEnd());
		return written ? [resolve(cwd, written[1]!)] : [];
	});
}

/** The templates this installation renders with. */
export function templateRoot(): string {
	// src/cli/shared/hygen.ts → ../../../templates
	return join(import.meta.dirname, '..', '..', '..', 'templates');
}

/**
 * A private `bunx` download cache for this installation of the generator.
 *
 * `bunx` caches a fetched package at a FIXED path under the temp dir —
 * `$TMPDIR/bunx-<uid>-hygen@latest` — shared by every process on the machine.
 * It is fetched rather than resolved from `node_modules/.bin` because most
 * Hygen invocations run with `cwd` set to a throwaway generated project, which
 * has no `node_modules` of its own. Two checkouts generating at the same time
 * therefore read and repopulate one directory, and the loser sees a
 * half-written package: `ENOENT reading ".../hygen/dist/ops/inject.js"`,
 * `Cannot find module './ops'` — a different file each run, always in a test
 * that passes on its own.
 *
 * Keying the cache on THIS package's root gives each checkout (and each
 * consumer project that installs the generator) its own copy. The override
 * exists so CI or a debugging session can pin it.
 */
function hygenCacheDir(): string {
	const override = process.env.CODEGEN_HYGEN_CACHE_DIR;
	if (override) return override;
	// src/cli/shared/hygen.ts → the package root that owns these templates.
	const packageRoot = resolve(import.meta.dirname, '..', '..', '..');
	const id = createHash('sha256').update(packageRoot).digest('hex').slice(0, 8);
	return join(tmpdir(), `codegen-hygen-${id}`);
}

/**
 * The environment the Hygen subprocess runs with.
 *
 * Points the child's temp dir — and therefore `bunx`'s package cache — at a
 * directory only this installation uses (`hygenCacheDir()`). A caller-supplied
 * `TMPDIR` still wins: `callerEnv` is spread last. Exported so the precedence
 * is unit-testable without spawning a child.
 */
export function hygenChildEnv(
	templateRoot: string,
	callerEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
	const cacheDir = hygenCacheDir();
	try {
		mkdirSync(cacheDir, { recursive: true });
	} catch {
		// If the cache dir cannot be created, fall through: the child inherits
		// the ambient temp dir and behaves exactly as it did before. A
		// generation failure here would be far worse than a shared cache.
	}
	return {
		...process.env,
		TMPDIR: cacheDir,
		TMP: cacheDir,
		TEMP: cacheDir,
		HYGEN_TMPLS: templateRoot,
		...callerEnv,
	};
}

function quoteArg(a: string): string {
	if (a === '' || /[\s"'$`\\]/.test(a)) {
		return `"${a.replace(/(["$`\\])/g, '\\$1')}"`;
	}
	return a;
}

/**
 * Invoke Hygen synchronously, inheriting stdio by default (so users see the
 * generator's own output). Returns {ok:false} on non-zero exit.
 *
 * Captured (`inherit: false`), its stdout is dropped, because under `--json`
 * that is the payload's; its stderr is passed on, since a template's warning
 * (`console.warn`) is said nowhere else.
 */
export function invokeHygen(opts: HygenInvocation): HygenResult {
	const templates = opts.templateRoot ?? templateRoot();
	const extra = (opts.args ?? []).map(quoteArg).join(' ');
	const command = `bunx --bun hygen ${opts.generator} ${opts.action}${extra ? ' ' + extra : ''}`;

	// GIT-1: while the ledger is open, hygen's output is read for the files it wrote, and then passed on.
	const read = ledgerOpen();
	const shown = opts.inherit !== false;
	const { status, signal, error, stdout, stderr } = spawnSync(command, {
		shell: true,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		cwd: opts.cwd ?? process.cwd(),
		env: {
			...(read && shown && process.stdout.isTTY ? { FORCE_COLOR: '1' } : {}),
			...hygenChildEnv(templates, opts.env),
			...(opts.configPath ? { [CONFIG_PATH_ENV]: opts.configPath } : {}),
		},
		// Read output is piped and passed on; a template's prompt still reads the terminal.
		stdio: shown && !read ? 'inherit' : [shown ? 'inherit' : 'pipe', 'pipe', 'pipe'],
	});
	if (read) {
		if (shown && stdout) process.stdout.write(stdout);
		for (const file of hygenWrites(stdout ?? '', opts.cwd ?? process.cwd())) noteWritten(file);
	}
	if (stderr) process.stderr.write(stderr);
	if (status === 0) return { ok: true, command, stdout: stdout ?? undefined };

	const ended = `Command failed${error ? `: ${error.message}` : ` (${signal ?? `exit ${status}`})`}: ${command}`;
	// Stderr holds `bunx`'s progress lines even when hygen's error is on stdout, and Linux's `sh` writes "Killed" there: with
	// no error of hygen's own, it is only part of the reason.
	const why = hygenError(stdout ?? undefined) || [(stderr ?? '').trim(), ended].filter((line) => line !== '').join('\n');
	return { ok: false, command, stdout: stdout ?? undefined, stderr: why };
}

/**
 * The hygen arguments of one `entity new` render: the one definition of the
 * wire format. `templates/entity/new/prompt.js` is the one reader. A render
 * reads the whole entity set from the project's YAML, so the output does not
 * depend on which entities the same run renders or on what is already on disk.
 */
export function entityNewArgs(absoluteYamlPath: string): string[] {
	return ['--yaml', absoluteYamlPath];
}

/**
 * Convenience wrapper for the most common pattern — generating one entity
 * from a YAML path.
 */
export function invokeEntityNew(
	absoluteYamlPath: string,
	cwd?: string,
	configPath?: string | null,
): HygenResult {
	return invokeHygen({
		generator: 'entity',
		action: 'new',
		args: entityNewArgs(absoluteYamlPath),
		cwd,
		configPath,
		inherit: !isJsonMode(),
	});
}

/**
 * Convenience wrapper for generating one relationship from a YAML path.
 */
export function invokeRelationshipNew(
	absoluteYamlPath: string,
	cwd?: string,
	configPath?: string | null,
): HygenResult {
	return invokeHygen({
		generator: 'relationship',
		action: 'new',
		args: ['--yaml', absoluteYamlPath],
		cwd,
		configPath,
		inherit: !isJsonMode(),
	});
}

/**
 * Convenience wrapper for generating one junction from a YAML path.
 *
 * The `--bun` flag in invokeHygen is preserved — junction's prompt.js
 * imports TypeScript source (e.g. patterns/library/index.ts) via
 * `.js`-pointing-at-`.ts` imports under NodeNext module resolution.
 * Bun's ESM resolver handles that mapping; Node's does not.
 */
export function invokeJunctionNew(
	absoluteYamlPath: string,
	cwd?: string,
	configPath?: string | null,
): HygenResult {
	return invokeHygen({
		generator: 'junction',
		action: 'new',
		args: ['--yaml', absoluteYamlPath],
		cwd,
		configPath,
		inherit: !isJsonMode(),
	});
}
