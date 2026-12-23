/**
 * Package-mode (`runtime: package`, ADR-037) consumer wiring for the checkout
 * smokes. The generated tree imports `@pattern-stack/codegen/runtime/*` and
 * `@pattern-stack/codegen/subsystems`, and no registry has the package of this
 * checkout, so the harness puts it in the project's `node_modules`: the in-repo
 * runtime SOURCES, the contract under test, behind the real `exports` map. The
 * tarball smoke (`just test-post-publish`) covers the built form.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPO_RUNTIME = path.join(REPO_ROOT, 'runtime');

/** One entry of the root package.json's `exports` map. */
interface ExportTarget {
	types: string;
	default: string;
}

/**
 * Installs `@pattern-stack/codegen` into the project from the checkout. Its `exports` are the root package.json's
 * runtime entries, each pointed at the source its built file comes from (`./dist/runtime/x.js` → `./runtime/x.ts`). So a
 * specifier the published package refuses is refused here too: a folder (`…/runtime/subsystems/auth`) is the one a
 * tsconfig `paths` alias let through. The library entry (`.`) and the CLI are not in it; a smoke runs the checkout's.
 *
 * A copy, not a link or an alias to the repo (JOBS-3): the bare imports in it (`@nestjs/core`, `drizzle-orm`) resolve from
 * the project, as an installed package's do, so there is one Nest identity. Being under `node_modules`, its diagnostics
 * stay outside the smoke gate.
 */
export function installPackageRuntime(tmpDir: string): void {
	const root = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8')) as {
		name: string;
		version: string;
		type: string;
		exports: Record<string, ExportTarget>;
	};
	const source = (built: string): string => built.replace(/^\.\/dist\//, './').replace(/(\.d\.ts|\.js)$/, '.ts');
	const exports = Object.fromEntries(
		Object.entries(root.exports)
			.filter(([, target]) => target.default.startsWith('./dist/runtime/'))
			.map(([key, target]) => [key, { types: source(target.types), default: source(target.default) }]),
	);
	const dest = path.join(tmpDir, 'node_modules', root.name);
	fs.rmSync(dest, { recursive: true, force: true });
	fs.cpSync(REPO_RUNTIME, path.join(dest, 'runtime'), {
		recursive: true,
		filter: (src) => !src.split(path.sep).includes('__tests__') && !src.includes(`${path.sep}node_modules`),
	});
	const { name, version, type } = root;
	fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ name, version, type, exports }, null, 2));
}

const JOBS_PACKAGE = path.join(REPO_ROOT, 'packages/jobs');
let jobsTarball: string | undefined;

/**
 * `@pattern-stack/jobs` (JOBS-3) into a smoke project, as a consumer installs it: a packed tarball from the
 * workspace package (built first), so the project gets a real copy whose peers (`@nestjs/common`, `drizzle-orm`)
 * resolve to the project's own — one Nest identity — rather than a symlink back into the repo. Packed once per
 * process. The generated jobs runtime and the generated job files import it in both runtime modes.
 */
export function addJobsPackage(tmpDir: string, run: (cmd: string, cwd: string) => unknown): void {
	if (!jobsTarball) {
		const out = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'jobs-pack-'));
		run(`just build-jobs`, REPO_ROOT);
		run(`bun pm pack --destination ${out}`, JOBS_PACKAGE);
		const tgz = fs.readdirSync(out).find((f) => f.endsWith('.tgz'));
		if (!tgz) throw new Error(`bun pm pack wrote no tarball to ${out}`);
		jobsTarball = path.join(out, tgz);
	}
	run(`bun add ${jobsTarball}`, tmpDir);
}
