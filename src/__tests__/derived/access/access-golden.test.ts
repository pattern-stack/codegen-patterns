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
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadContext } from '../../../cli/shared/context';
import { projectAccess } from '../../../cli/shared/project-access';
import type { CodegenConfig } from '../../../config/project-config';
import type { ProjectAccess } from '../../../derived/access';
import { formatAccessTable, renderAccessMarkdown, renderPermissionsModule } from '../../../emitters/access';
import { BASELINE_CONFIG_FILE, REPO_ROOT } from '../_inputs';

const SNAPSHOT_DIR_REL = 'test/access-golden';
const SNAPSHOT_DIR = join(REPO_ROOT, SNAPSHOT_DIR_REL);
const UPDATE = process.env.UPDATE_ACCESS_GOLDEN === '1';

const FIXTURE_ROOT = join(REPO_ROOT, 'test/fixtures/access');
const FIXTURE_CONFIG = join(FIXTURE_ROOT, 'codegen.config.yaml');

/** A project as `codegen project access` reads it: the CLI's context, its loader, its config (or `config`). */
async function projectAccessOf(root: string, configFile: string, edit?: (config: CodegenConfig) => CodegenConfig): Promise<ProjectAccess> {
	const ctx = await loadContext({ cwd: root, configPath: configFile, skipDetection: true });
	return projectAccess(edit ? { ...ctx, config: edit(ctx.config!) } : ctx);
}

/** The fixture's config without admin's invoice delete, and with member's task grant naming `tsak`. */
function withProblems(config: CodegenConfig): CodegenConfig {
	const access = structuredClone(config.access!);
	const isLine = (g: unknown, entity: string) => typeof g !== 'string' && g !== null && typeof g === 'object' && 'entity' in g && g.entity === entity;
	access.roles.admin!.grants = access.roles.admin!.grants.filter((g) => !isLine(g, 'invoice'));
	access.roles.member!.grants = access.roles.member!.grants.map((g) => (isLine(g, 'task') ? { ...(g as { actions: string[] }), entity: 'tsak' } : g));
	return { ...config, access };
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
	'fixture-with-problems': { derive: () => projectAccessOf(FIXTURE_ROOT, FIXTURE_CONFIG, withProblems), pins: ['access.json'], clean: false },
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
			['coverage', 'invoice.delete'],
			['coverage', 'task.reassign'],
		]);
	});

	it('the golden can fail on its own subject: one grant fewer names the permission it stops covering', async () => {
		const without = await projectAccessOf(FIXTURE_ROOT, FIXTURE_CONFIG, (config) => {
			const access = structuredClone(config.access!);
			// admin's `{ entity: invoice, actions: [delete] }` is the only grant of invoice.delete.
			access.roles.admin!.grants = access.roles.admin!.grants.filter((g) => !(typeof g !== 'string' && 'entity' in g && g.entity === 'invoice'));
			return { ...config, access };
		});
		expect(without.issues.map((i) => [i.rule, i.at])).toEqual([['coverage', 'invoice.delete']]);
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
