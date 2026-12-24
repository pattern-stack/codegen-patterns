/**
 * Where a smoke's CLI and packages come from: the repo checkout, or (#190, `just test-post-publish`) a packed
 * @pattern-stack/codegen tarball.
 */

import fs from 'node:fs';
import path from 'node:path';

const CLI_PATH = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli', 'index.ts');

// #190 tarball mode: when SMOKE_TARBALL points at a packed
// @pattern-stack/codegen tarball, the smoke installs it into the tmp project
// and runs the CLI from node_modules — so the CLI, hygen templates, vendored
// runtime sources, and examples/ all come from what consumers actually
// receive, not the repo checkout. This is the only mode that catches the
// works-from-checkout-broken-from-tarball class (0.3.0 runtimeRoot, 0.4.1
// missing runtime/*.ts, 0.6.0 prompt.js importing unshipped src/ — #266).
// Run under bun, matching real consumers (`.js`→`.ts` extension resolution
// inside templates only exists in bun).
export const TARBALL = process.env.SMOKE_TARBALL ?? '';
// The workspace packages the root builds against (`@pattern-stack/jobs`), packed beside it by the tarball smoke:
// installed with it, as a consumer installs codegen's peers. One path per line.
const PEER_TARBALLS = (process.env.SMOKE_PEER_TARBALLS ?? '').split('\n').filter(Boolean);
if (TARBALL && !fs.existsSync(TARBALL)) {
	console.error(`SMOKE_TARBALL does not exist: ${TARBALL}`);
	process.exit(2);
}
const INSTALLED_CLI = 'node_modules/@pattern-stack/codegen/dist/src/cli/index.js';

/** Installs the packed packages into the project: the CLI, its templates and the runtime a package-mode app imports. */
export function installTarballs(tmpDir: string, run: (cmd: string, cwd: string) => unknown): void {
	run(`bun add ${[TARBALL, ...PEER_TARBALLS].join(' ')}`, tmpDir);
	console.log(`tarball mode: CLI runs from ${INSTALLED_CLI}`);
}

/** CLI invocation prefix — repo checkout by default, installed package in tarball mode. */
export function cli(tmpDir: string): string {
	return TARBALL ? `bun ${path.join(tmpDir, INSTALLED_CLI)}` : `bun ${CLI_PATH}`;
}
