/**
 * What a way in still needs before the app compiles, as the real `entity new` says it (`waysInNeeds`): the package that
 * `package.json` doesn't list, and, with the runtime vendored, the runtime file that isn't there.
 */
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ways-in-needs-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let made = 0;
function entityNew(runtime: string, packageJson: object, ...flags: string[]): string {
	const dir = path.join(temp, `app-${++made}`);
	fs.mkdirSync(path.join(dir, 'entities'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, 'codegen.config.yaml'),
		`runtime: ${runtime}\ntarget: { database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }\ngenerate: { trpc: true }\n`,
	);
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(packageJson));
	fs.writeFileSync(path.join(dir, 'entities/note.yaml'), 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n');
	grantEverything(dir);
	const { status, stdout, stderr } = spawnSync('bun', [CLI, 'entity', 'new', '--all', ...flags], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
	expect({ status, stderr: status === 0 ? '' : stderr }).toEqual({ status: 0, stderr: '' });
	return stdout + (flags.includes('--json') ? '' : stderr);
}
const needs = (out: string) => (JSON.parse(out) as { needs: string[] }).needs;

const PACKAGE = 'tRPC needs @trpc/server@11, which package.json does not list. Run `bun add @trpc/server@11`.';

test('the package, until package.json lists it, in --json and in text', () => {
	expect(needs(entityNew('package', {}, '--json'))).toEqual([PACKAGE]);
	expect(entityNew('package', {})).toContain(PACKAGE);
	expect(needs(entityNew('package', { dependencies: { '@trpc/server': '^11' } }, '--json'))).toEqual([]);
}, 60_000);

test('with the runtime vendored, the runtime files too', () => {
	expect(needs(entityNew('vendored', { dependencies: { '@trpc/server': '^11' } }, '--json'))).toEqual([
		'tRPC needs its runtime (trpc.ts, days.ts). Run `codegen project update`.',
	]);
}, 60_000);
