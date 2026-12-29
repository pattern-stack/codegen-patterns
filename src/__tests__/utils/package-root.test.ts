/** The package's own folder and version, from wherever its code lies: `codegen --version` said 0.0.0 from the built package. */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { packageRoot, packageVersion } from '../../utils/package-root';

const REPO = join(import.meta.dirname, '..', '..', '..');
const OWN = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { version: string };

describe('the package root', () => {
	it('is found from the source, the built command and a chunk of it, past a package of another name', () => {
		const app = realpathSync(mkdtempSync(join(tmpdir(), 'package-root-')));
		try {
			const installed = join(app, 'node_modules', '@pattern-stack', 'codegen');
			mkdirSync(join(installed, 'dist', 'src', 'cli'), { recursive: true });
			writeFileSync(join(app, 'package.json'), '{"name":"an-app","version":"9.9.9"}');
			writeFileSync(join(installed, 'package.json'), '{"name":"@pattern-stack/codegen","version":"1.2.3"}');
			writeFileSync(join(installed, 'dist', 'package.json'), '{"type":"module"}');
			for (const from of ['dist/src/cli', 'dist', 'src/cli/commands', '.']) {
				expect(packageRoot(join(installed, from))).toBe(installed);
				expect(packageVersion(join(installed, from))).toBe('1.2.3');
			}
			expect(packageRoot(app)).toBeNull();
			expect(packageVersion(app)).toBe('unknown');
		} finally {
			rmSync(app, { recursive: true, force: true });
		}
	});

	it('gives `codegen --version` its number', () => {
		const { stdout } = spawnSync(process.execPath, [join(REPO, 'src/cli/index.ts'), '--version'], { cwd: tmpdir(), encoding: 'utf8' });
		expect(stdout.trim()).toBe(OWN.version);
	});
});
