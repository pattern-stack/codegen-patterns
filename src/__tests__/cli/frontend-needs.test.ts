/**
 * What the generated browser code needs installed, as the real `entity new` says it on both targets: `bun add` with no version gives an
 * older `@pattern-stack/frontend-patterns` than the tree is written for, and nothing said so.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { grantEverything } from '../../../test/_grant-everything';
import { FRONTEND_DEP_OVERRIDES, FRONTEND_EMITTED_DEPS } from '../../emitters/frontend/deps';

const REPO = join(import.meta.dirname, '..', '..', '..');
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'frontend-needs-')));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const LIBRARY = '@pattern-stack/frontend-patterns';
const RIGHT = Object.fromEntries(Object.entries(FRONTEND_EMITTED_DEPS).map(([name, range]) => [name, range.replace('^', '')]));

let made = 0;
function entityNew(target: string, installed: Readonly<Record<string, string>>, ...flags: string[]): string {
	const dir = join(temp, `app-${++made}`);
	mkdirSync(join(dir, 'entities'), { recursive: true });
	for (const [name, version] of Object.entries(installed)) {
		const at = join(dir, 'apps/frontend/node_modules', name);
		mkdirSync(at, { recursive: true });
		writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version }));
	}
	writeFileSync(join(dir, 'codegen.config.yaml'), `target: { database: postgres, orm: drizzle${target} }\ngenerate: { frontend: true }\n`);
	writeFileSync(join(dir, 'package.json'), '{}');
	writeFileSync(join(dir, 'entities/note.yaml'), 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n');
	grantEverything(dir);
	const { status, stdout, stderr } = spawnSync('bun', [join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', ...flags], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
	expect({ status, stderr: status === 0 ? '' : stderr }).toEqual({ status: 0, stderr: '' });
	return stdout + (flags.includes('--json') ? '' : stderr);
}
const needs = (target: string, installed: Readonly<Record<string, string>>) => (JSON.parse(entityNew(target, installed, '--json')) as { frontend: { needs: string[] } }).frontend.needs;

const HONO = ', wiring: pattern-stack, http: hono';
const OLDER = `${LIBRARY} 0.2.0-alpha.12 is installed, and codegen works with ^0.2.0-alpha.18. Run \`bun add '${LIBRARY}@^0.2.0-alpha.18'\`.`;

describe.each([['Nest', ''], ['Hono', HONO]])('on %s', (_name, target) => {
	it('an older library is named with the line to type, in --json and in text; the right versions are not', () => {
		expect(needs(target, { ...RIGHT, [LIBRARY]: '0.2.0-alpha.12' })).toEqual([OLDER]);
		expect(entityNew(target, { ...RIGHT, [LIBRARY]: '0.2.0-alpha.12' })).toContain(OLDER);
		expect(needs(target, RIGHT)).toEqual([]);
	}, 60_000);
});

it('what is not installed is one line to type, with where and the overrides that go first', () => {
	const { [LIBRARY]: _, ...others } = RIGHT;
	expect(needs(HONO, others)).toEqual([
		`The generated frontend needs packages that aren't installed. In apps/frontend, put {"@tanstack/db":"$@tanstack/db"} under "overrides" in package.json, then run \`bun add '${LIBRARY}@^0.2.0-alpha.18'\`.`,
	]);
}, 60_000);

it('the browser guide has the same line and the same overrides', () => {
	const guide = readFileSync(join(REPO, 'consumer-skills/codegen/browser.md'), 'utf8');
	expect(guide).toContain(`bun add ${Object.entries(FRONTEND_EMITTED_DEPS).map(([name, range]) => `'${name}@${range}'`).join(' ')}\n`);
	for (const [name, spec] of Object.entries(FRONTEND_DEP_OVERRIDES)) expect(guide).toContain(`"overrides": { "${name}": "${spec}" }`);
});
