/**
 * `codegen dev up`'s schema-push decision (#688 review nit 3).
 *
 * What it would run, and that a fresh scaffold runs none. How it is run (with
 * which database, and what a failure does) is `dev-stack.test.ts`'s.
 */

import { describe, it, expect } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzlePushPlan, drizzlePushError, pushSchema } from '../../cli/commands/dev';

describe('drizzlePushPlan', () => {
	it('plans nothing on a fresh scaffold — `project init` emits no drizzle.config.ts', () => {
		expect(drizzlePushPlan(mkdtempSync(join(tmpdir(), 'cgp-dev-')))).toBeNull();
	});

	it('uses the project\'s own drizzle-kit (`--no-install`), never a global @latest', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cgp-dev-'));
		writeFileSync(join(dir, 'drizzle.config.ts'), 'export default {};\n');
		const plan = drizzlePushPlan(dir);
		expect(plan?.configFile).toBe('drizzle.config.ts');
		expect(plan?.command).toBe('bunx --no-install drizzle-kit push --config drizzle.config.ts');
		expect(plan?.command).not.toMatch(/drizzle-kit@|@latest/);
	});

	it('accepts a .js config too', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cgp-dev-'));
		writeFileSync(join(dir, 'drizzle.config.js'), 'module.exports = {};\n');
		expect(drizzlePushPlan(dir)?.configFile).toBe('drizzle.config.js');
	});
});

describe('drizzlePushError', () => {
	// The failure a consumer actually meets under `--no-install` is "no kit
	// installed", so the message has to name that cause.
	it('names drizzle-kit as the likely cause and keeps the underlying output', () => {
		const msg = drizzlePushError({ stdout: '', stderr: 'error: could not resolve "drizzle-kit"' });
		expect(msg).toContain('is drizzle-kit installed in this project?');
		expect(msg).toContain('could not resolve "drizzle-kit"');
	});

	// What drizzle-kit 1.0.0-rc.4 prints: its progress on stdout, and a refused statement on stderr, the reason and then
	// the whole SQL (`formatQueryError` in its `bin.cjs`).
	const columns = Array.from({ length: 20 }, (_, i) => `\t"customer_field_number_${i}" varchar(255) NOT NULL`).join(',\n');
	const refused =
		'┌── \u001b[41m\u001b[1mquery error:\u001b[22m\u001b[49m \u001b[31mtype "order_state" does not exist\u001b[39m\n\n' +
		`CREATE TABLE "orders" (\n\t"id" uuid PRIMARY KEY,\n\t"state" "order_state",\n${columns}\n);\n\n└──`;
	const progress = '[.] Pulling schema from database...\n'.repeat(60);

	it('keeps the reason of a refused statement, however long the statement is', () => {
		const msg = drizzlePushError({ stdout: progress, stderr: refused });
		expect(msg).toContain('in this project?): ┌── query error: type "order_state" does not exist');
		expect(msg).toContain('"customer_field_number_19"');
	});

	it('shows only the end of the progress', () => {
		const msg = drizzlePushError({ stdout: `${progress}[✗] the last step`, stderr: '' });
		expect(msg).toEndWith('[✗] the last step');
		expect(msg.length).toBeLessThan(700);
	});
});

describe('pushSchema', () => {
	/** A push command that is this shell script. */
	const push = (body: string, limitMs?: number) => {
		const file = join(mkdtempSync(join(tmpdir(), 'cgp-dev-')), 'push');
		writeFileSync(file, `#!/bin/sh\n${body}\n`);
		chmodSync(file, 0o755);
		return pushSchema(file, tmpdir(), process.env, limitMs);
	};

	it('a push that is stopped says that, with the limit, and not that drizzle-kit is missing', () => {
		const error = push("echo 'Reading config file'\nexec sleep 20", 1000);
		expect(error).toBe('schema push timed out: it was stopped after 1 s. Its output ends: Reading config file');
	});

	it('one that exits 0 when it is stopped did not push', () => {
		const error = push("trap 'exit 0' TERM\necho 'Pulling schema'\nsleep 20 &\nwait", 1000);
		expect(error).toStartWith('schema push timed out: it was stopped after 1 s.');
	});

	it('a command that is not there says so', () => {
		const error = pushSchema('no-such-bunx drizzle-kit push', tmpdir(), process.env);
		expect(error).toMatch(/^schema push failed .*: .*no-such-bunx/);
	});

	it('a reason on stdout is kept, whatever is on stderr', () => {
		const error = push('echo \'error: relation "accounts" contains null values\'\necho \'a notice\' >&2\nexit 1');
		expect(error).toContain('relation "accounts" contains null values');
		expect(error).toContain('a notice');
	});

	it('a push that works has no error', () => {
		expect(push('exit 0')).toBeNull();
	});
});
