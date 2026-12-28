/**
 * What a way in still needs before the app compiles, as the real `entity new` says it (`waysInNeeds`): the package that
 * `package.json` doesn't list, and, with the runtime vendored, the runtime file that isn't there. And a package that is
 * installed in another version than codegen works with (`otherVersionsInstalled`).
 */
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../../../test/_grant-everything';
import { otherVersionsInstalled } from '../../cli/shared/installed-package';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ways-in-needs-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let made = 0;
function install(dir: string, versions: Readonly<Record<string, string>>): void {
	for (const [name, version] of Object.entries(versions)) {
		fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true });
		fs.writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
	}
}
function entityNew(runtime: string, packageJson: object, ...flags: string[]): string {
	return entityNewWith({}, runtime, packageJson, ...flags);
}
function entityNewWith(installed: Readonly<Record<string, string>>, runtime: string, packageJson: object, ...flags: string[]): string {
	const dir = path.join(temp, `app-${++made}`);
	fs.mkdirSync(path.join(dir, 'entities'), { recursive: true });
	install(dir, installed);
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

const PACKAGE = "tRPC needs @trpc/server@^11.15.0, which package.json does not list. Run `bun add '@trpc/server@^11.15.0'`.";

test('the package, until package.json lists it, in --json and in text', () => {
	expect(needs(entityNew('package', {}, '--json'))).toEqual([PACKAGE]);
	expect(entityNew('package', {})).toContain(PACKAGE);
	expect(needs(entityNew('package', { dependencies: { '@trpc/server': '^11' } }, '--json'))).toEqual([]);
}, 60_000);

test('with the runtime vendored, the runtime files too', () => {
	expect(needs(entityNew('vendored', { dependencies: { '@trpc/server': '^11' } }, '--json'))).toEqual([
		'tRPC needs its runtime (trpc.ts). Run `codegen project update`.',
	]);
}, 60_000);

const TRPC = { dependencies: { '@trpc/server': '^11' } };
const HONO_5 = "hono 5.0.6 is installed, and codegen works with ^4.13.0. Run `bun add 'hono@^4.13.0'`.";

test('another version than codegen works with, in --json and in text; the run goes on', () => {
	const installed = { hono: '5.0.6', '@hono/node-server': '1.19.19', '@trpc/server': '10.45.2' };
	expect(needs(entityNewWith(installed, 'package', TRPC, '--json'))).toEqual([
		HONO_5,
		"@trpc/server 10.45.2 is installed, and codegen works with ^11.15.0. Run `bun add '@trpc/server@^11.15.0'`.",
	]);
	expect(entityNewWith(installed, 'package', TRPC)).toContain(HONO_5);
	expect(needs(entityNewWith({ hono: '4.13.0', '@hono/node-server': '1.0.0', '@trpc/server': '11.15.0' }, 'package', TRPC, '--json'))).toEqual([]);
}, 60_000);

test('which versions a row takes', () => {
	const dir = path.join(temp, 'versions');
	const refused = (wanted: string, versions: string[]) =>
		versions.filter((version) => {
			install(dir, { hono: version });
			return otherVersionsInstalled([wanted], path.join(dir, 'src')).length > 0;
		});
	const versions = ['3.12.12', '4.0.0', '4.9.12', '4.12.99', '4.13.0', '4.13.23', '4.14.0', '5.0.0', '14.0.0'];
	expect(refused('hono@^4.13.0', versions)).toEqual(['3.12.12', '4.0.0', '4.9.12', '4.12.99', '5.0.0', '14.0.0']);
	expect(refused('hono@4', versions)).toEqual(['3.12.12', '5.0.0', '14.0.0']);
	expect(refused('hono@0.6.17', ['0.6.16', '0.6.17', '0.6.18', '1.6.17'])).toEqual(['0.6.16', '0.6.18', '1.6.17']);
	expect(refused('hono@^0.2.0-alpha.18', ['0.2.0-alpha.12', '0.2.0-alpha.18', '0.2.0-alpha.20', '0.2.0', '0.2.1', '0.3.0', '1.0.0'])).toEqual(['0.2.0-alpha.12', '0.3.0', '1.0.0']);
	expect(otherVersionsInstalled(['not-installed-anywhere@1'], dir)).toEqual([]);
});
