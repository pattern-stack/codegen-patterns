/**
 * The access golden (ACCESS-1, ADR-049 §4): what the derivation says, and what each printer prints from it, pinned
 * for real projects read through the CLI's own loader (`projectAccess`, as `codegen project access` reads them).
 *
 * - `baseline/`: the baseline fixture set with its config's `access:` block (`test/fixtures/`).
 * - `fixture/`: the access fixture project (`test/fixtures/access/`), which uses every rule: a context a grant
 *   covers and one it does not, a base that grants its kinds and one that does not, a part, a part with its own
 *   action, a read-only entity, declared actions, `includes:`, grant sets, `default_role` and `nobody`.
 *
 * - `fixture-with-problems/`: the access fixture with two edits (admin's `{ entity: invoice, actions: [delete] }` line
 *   removed, member's `task` line renamed to `tsak`): one grant that resolves to nothing, two permissions uncovered.
 *
 * Each has `access.json` (the derivation, with provenance); the two clean ones `table.txt` (what `codegen project
 * access` prints); the fixture also `ACCESS.md` and `permissions.ts` (the baseline's are in `test/baseline/`, where
 * `just test-baseline` compares and typechecks them). A change to who can do what, or to why, changes a file here.
 * Studio's Access tab tests read the two fixture `access.json` files as they are (`tools/studio/src/__tests__/`), so
 * they test what the CLI prints today, not a copy.
 *
 * Regenerate after an intentional change:
 *   UPDATE_ACCESS_GOLDEN=1 bun test src/__tests__/derived/access/access-golden.test.ts
 */

import { describe, expect, it } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadContext } from '../../../cli/shared/context';
import { projectAccess } from '../../../cli/shared/project-access';
import type { ProjectAccess } from '../../../derived/access';
import { formatAccessTable, renderAccessMarkdown, renderPermissionsModule } from '../../../emitters/access';
import { BASELINE_CONFIG_FILE, REPO_ROOT } from '../_inputs';

const SNAPSHOT_DIR_REL = 'test/access-golden';
const SNAPSHOT_DIR = join(REPO_ROOT, SNAPSHOT_DIR_REL);
const UPDATE = process.env.UPDATE_ACCESS_GOLDEN === '1';

const FIXTURE_ROOT = join(REPO_ROOT, 'test/fixtures/access');
const FIXTURE_CONFIG = join(FIXTURE_ROOT, 'codegen.config.yaml');

/** A project as `codegen project access` reads it: the CLI's context and its loader. */
async function projectAccessOf(root: string, configFile: string): Promise<ProjectAccess> {
	return projectAccess(await loadContext({ cwd: root, configPath: configFile, skipDetection: true }));
}

/** admin's line, the only grant of invoice.delete, taken out. */
const NO_INVOICE_DELETE: [string, string] = ['        - { entity: invoice, actions: [delete] }\n', ''];
/** member's task grant, naming `tsak`. */
const TYPO: [string, string] = ['        - { entity: task, actions: [reassign] }\n', '        - { entity: tsak, actions: [reassign] }\n'];

/** The fixture with its config's text edited: what the message says to paste is worked out from the text. */
async function fixtureWith(edits: [string, string][]): Promise<ProjectAccess> {
	const root = mkdtempSync(join(tmpdir(), 'access-golden-'));
	try {
		cpSync(FIXTURE_ROOT, root, { recursive: true });
		const file = join(root, 'codegen.config.yaml');
		const text = edits.reduce((at, [from, to]) => {
			expect(at.split(from)).toHaveLength(2);
			return at.replace(from, to);
		}, readFileSync(file, 'utf8'));
		writeFileSync(file, text);
		return await projectAccessOf(root, file);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** What each printer prints, by the file it is pinned in. */
const PRINTERS = {
	'access.json': (access: ProjectAccess) => `${JSON.stringify(access, null, '\t')}\n`,
	'table.txt': (access: ProjectAccess) => `${formatAccessTable(access).join('\n')}\n`,
	'ACCESS.md': renderAccessMarkdown,
	'permissions.ts': renderPermissionsModule,
} as const;

type PrintedFile = keyof typeof PRINTERS;

const PROJECTS: Record<string, { derive: () => Promise<ProjectAccess>; pins: readonly PrintedFile[]; clean: boolean }> = {
	baseline: { derive: () => projectAccessOf(REPO_ROOT, BASELINE_CONFIG_FILE), pins: ['access.json', 'table.txt'], clean: true },
	fixture: {
		derive: () => projectAccessOf(FIXTURE_ROOT, FIXTURE_CONFIG),
		pins: ['access.json', 'table.txt', 'ACCESS.md', 'permissions.ts'],
		clean: true,
	},
	'fixture-with-problems': { derive: () => fixtureWith([NO_INVOICE_DELETE, TYPO]), pins: ['access.json'], clean: false },
};

async function files(project: (typeof PROJECTS)[string]): Promise<Record<string, string>> {
	const access = await project.derive();
	return Object.fromEntries(project.pins.map((file) => [file, PRINTERS[file](access)]));
}

const current: Record<string, Record<string, string>> = Object.fromEntries(
	await Promise.all(Object.entries(PROJECTS).map(async ([name, project]) => [name, await files(project)] as const)),
);

describe('access golden', () => {
	if (UPDATE) {
		it('regenerates the checked-in snapshots', () => {
			for (const [project, contents] of Object.entries(current)) {
				mkdirSync(join(SNAPSHOT_DIR, project), { recursive: true });
				for (const [file, content] of Object.entries(contents)) writeFileSync(join(SNAPSHOT_DIR, project, file), content);
			}
			expect(readdirSync(SNAPSHOT_DIR).sort()).toEqual(Object.keys(current).sort());
		});
		return;
	}

	it('covers the three projects, and nothing else', () => {
		expect(existsSync(SNAPSHOT_DIR) ? readdirSync(SNAPSHOT_DIR).sort() : []).toEqual(Object.keys(current).sort());
		for (const [project, contents] of Object.entries(current)) {
			expect(readdirSync(join(SNAPSHOT_DIR, project)).sort()).toEqual(Object.keys(contents).sort());
		}
	});

	for (const [project, contents] of Object.entries(current)) {
		for (const [file, content] of Object.entries(contents)) {
			it(`${project}/${file} matches its snapshot`, () => {
				const path = join(SNAPSHOT_DIR, project, file);
				const expected = existsSync(path) ? readFileSync(path, 'utf-8') : null;
				if (expected !== content) {
					throw new Error(
						`access golden: \`${project}/${file}\` differs from ${SNAPSHOT_DIR_REL}/${project}/${file}\n` +
							(expected === null ? '(no snapshot file)' : diffHint(expected, content)),
					);
				}
			});
		}
	}

	it('the clean projects are clean, and the one with problems has exactly its two edits', async () => {
		for (const project of Object.values(PROJECTS)) if (project.clean) expect((await project.derive()).issues).toEqual([]);
		const problems = await PROJECTS['fixture-with-problems']!.derive();
		expect(problems.issues.map((i) => [i.rule, i.at])).toEqual([
			['reference', 'access.roles.member.grants[1]'],
			['coverage', 'invoice'],
			['coverage', 'task'],
		]);
	});

	it('the golden can fail on its own subject: one grant fewer names the permission it stops covering', async () => {
		const without = await fixtureWith([NO_INVOICE_DELETE]);
		expect(without.issues.map((i) => [i.rule, i.at])).toEqual([['coverage', 'invoice']]);
		expect(renderAccessMarkdown(without)).not.toBe(current.fixture!['ACCESS.md']);
	});
});

/** The first differing line, so a red run says where without a full dump. */
function diffHint(expected: string, actual: string): string {
	const a = expected.split('\n');
	const b = actual.split('\n');
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] !== b[i]) return `first difference at line ${i + 1}:\n  snapshot: ${a[i] ?? '<end>'}\n  derived:  ${b[i] ?? '<end>'}`;
	}
	return '';
}
