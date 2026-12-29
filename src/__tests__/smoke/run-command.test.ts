import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../../../test/smoke/_run-command';

/** A `bun` first on the PATH that notes each start and then does what a test says. */
describe("a smoke's install", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'run-command-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const run = (cmd: string, script: string, limitMs: number) => {
		writeFileSync(join(dir, 'bun'), `#!/bin/sh\necho $$ >> starts\n${script}\n`);
		chmodSync(join(dir, 'bun'), 0o755);
		runCommand(cmd, { cwd: dir, stdio: 'ignore', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }, limitMs);
	};
	const starts = () => readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').map(Number);
	const HANGS_ONCE = 'if [ ! -e hung ]; then touch hung; exec sleep 30; fi; touch installed';

	it('is stopped when it hangs, and tried once more', () => {
		run('bun add zod@4', HANGS_ONCE, 2_000);
		expect(starts()).toHaveLength(2);
		expect(existsSync(join(dir, 'installed'))).toBe(true);
		// The first is gone, not going on beside the second.
		expect(() => process.kill(starts()[0]!, 0)).toThrow();
	});

	it('is red when it hangs twice', () => {
		expect(() => run('bun add zod@4', 'exec sleep 30', 1_000)).toThrow();
		expect(starts()).toHaveLength(2);
	});

	it('is red at once when it fails', () => {
		expect(() => run('bun add zod@999', 'exit 1', 20_000)).toThrow();
		expect(starts()).toHaveLength(1);
	});

	it('is the only command with a limit', () => {
		run('bun run build', 'sleep 1', 200);
		expect(starts()).toHaveLength(1);
	});
});
