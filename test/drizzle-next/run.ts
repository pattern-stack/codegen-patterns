/**
 * The runtime's own tests on the Drizzle release after the pin (`DRIZZLE_NEXT`): what a type check can't see, such as the SQL of
 * a scoped read. The jobs package's too, over the same copy. Run by `just test-drizzle-next`, part of `test-all`. No Docker:
 * what these tests send goes to a client that records it.
 *
 * They run in a copy of the repo whose `drizzle-orm` is `drizzle-orm-next`. Nothing lighter does it: from a tsconfig that is
 * passed in bun takes the paths and not the decorator options, so Nest injects nothing, and a plugin isn't asked about a package
 * that is installed.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
/** The first one fails unless the others really run on that release. */
const TESTS = ['test/drizzle-next/version.check.ts', 'src/__tests__/runtime', 'packages/jobs/src'];

const copy = mkdtempSync(join(realpathSync(tmpdir()), 'drizzle-next-'));
process.on('exit', () => rmSync(copy, { recursive: true, force: true }));
// A signal skips `exit`: Ctrl-C, and the SIGTERM of a time limit, would leave the copy, and the tests running in it.
let tests: ChildProcess | undefined;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => {
		if (tests === undefined) process.exit(1);
		tests.once('exit', () => process.exit(1));
		tests.kill('SIGKILL');
	});
}

/** `.mise.toml`: a copy of it isn't trusted, and then every command in the copy fails. */
const LEFT_OUT: ReadonlySet<string> = new Set(['node_modules', '.git', '.context', '.studio-demo', '.mise.toml']);
for (const name of readdirSync(ROOT)) {
	if (LEFT_OUT.has(name)) continue;
	cpSync(join(ROOT, name), join(copy, name), { recursive: true, filter: (file) => !LEFT_OUT.has(basename(file)) });
}

/** The copy's `node_modules`: links to the repo's packages, but for drizzle-orm, and the workspace's own, which must find the copy's. */
function linkPackages(from: string, to: string): void {
	mkdirSync(to, { recursive: true });
	for (const name of readdirSync(from)) {
		if (name.startsWith('.')) continue;
		if (name.startsWith('@')) {
			linkPackages(join(from, name), join(to, name));
			continue;
		}
		const installed = realpathSync(name === 'drizzle-orm' ? NEXT : join(from, name));
		symlinkSync(installed.startsWith(PACKAGES) ? join(copy, 'packages', basename(installed)) : installed, join(to, name));
	}
}
const NEXT = join(ROOT, 'node_modules', 'drizzle-orm-next');
const PACKAGES = join(ROOT, 'packages', '/');
for (const dir of ['', ...readdirSync(PACKAGES).map((name) => join('packages', name))]) {
	const installed = join(ROOT, dir, 'node_modules');
	if (existsSync(installed)) linkPackages(installed, join(copy, dir, 'node_modules'));
}

tests = spawn('bun', ['test', '--timeout', '60000', ...TESTS.map((path) => join(copy, path))], { cwd: copy, stdio: 'inherit' });
tests.once('exit', (code) => process.exit(code ?? 1));
