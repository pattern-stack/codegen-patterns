/**
 * The access golden (ACCESS-1, ADR-049 §4): what the derivation says, and what each printer prints from it, pinned
 * for two real projects read through the CLI's own loader.
 *
 * - `baseline/`: the baseline fixture set with its config's `access:` block (`test/fixtures/`).
 * - `fixture/`: the access fixture project (`test/fixtures/access/`), which uses every rule: a context a grant
 *   covers and one it does not, a base that grants its kinds and one that does not, a part, a part with its own
 *   action, a read-only entity, declared actions, `includes:`, grant sets, `default_role` and `nobody`.
 *
 * Each has `access.json` (the derivation, with provenance) and `table.txt` (what `codegen project access` prints);
 * the fixture also has `ACCESS.md` and `permissions.ts` (the baseline's are in `test/baseline/`, where `just
 * test-baseline` compares and typechecks them). A change to who can do what, or to why, changes a file here.
 *
 * Regenerate after an intentional change:
 *   UPDATE_ACCESS_GOLDEN=1 bun test src/__tests__/derived/access/access-golden.test.ts
 */

import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadCodegenConfig } from '../../../config/project-config';
import { deriveProjectAccess, type ProjectAccess } from '../../../derived/access';
import { deriveProjectApiSurface, loadProjectApiContext } from '../../../derived/api/project';
import { formatAccessTable, renderAccessMarkdown, renderPermissionsModule } from '../../../emitters/access';
import { BASELINE_CONFIG_FILE, REPO_ROOT } from '../_inputs';

const SNAPSHOT_DIR_REL = 'test/access-golden';
const SNAPSHOT_DIR = join(REPO_ROOT, SNAPSHOT_DIR_REL);
const UPDATE = process.env.UPDATE_ACCESS_GOLDEN === '1';

const FIXTURE_ROOT = join(REPO_ROOT, 'test/fixtures/access');

/** A project as the CLI reads it: its root, its config, no junctions or relationships. */
function projectAccessOf(root: string, configFile: string): ProjectAccess {
	const config = loadCodegenConfig(configFile);
	const api = loadProjectApiContext(root, config, { junctionsDir: join(root, 'junctions'), relationshipsDir: join(root, 'relationships') });
	return deriveProjectAccess({ surface: deriveProjectApiSurface(api), definitions: api.relations.definitions.values(), config });
}

/** What each printer prints, by the file it is pinned in. */
const PRINTERS = {
	'access.json': (access: ProjectAccess) => `${JSON.stringify(access, null, '\t')}\n`,
	'table.txt': (access: ProjectAccess) => `${formatAccessTable(access).join('\n')}\n`,
	'ACCESS.md': renderAccessMarkdown,
	'permissions.ts': renderPermissionsModule,
} as const;

type PrintedFile = keyof typeof PRINTERS;

const PROJECTS: Record<string, { derive: () => ProjectAccess; pins: readonly PrintedFile[] }> = {
	baseline: { derive: () => projectAccessOf(REPO_ROOT, BASELINE_CONFIG_FILE), pins: ['access.json', 'table.txt'] },
	fixture: {
		derive: () => projectAccessOf(FIXTURE_ROOT, join(FIXTURE_ROOT, 'codegen.config.yaml')),
		pins: ['access.json', 'table.txt', 'ACCESS.md', 'permissions.ts'],
	},
};

function files(project: (typeof PROJECTS)[string]): Record<string, string> {
	const access = project.derive();
	return Object.fromEntries(project.pins.map((file) => [file, PRINTERS[file](access)]));
}

describe('access golden', () => {
	const current = Object.fromEntries(Object.entries(PROJECTS).map(([name, project]) => [name, files(project)]));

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

	it('covers the two projects, and nothing else', () => {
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

	it('both projects are clean: every grant resolves and every permission is covered', () => {
		for (const project of Object.values(PROJECTS)) expect(project.derive().issues).toEqual([]);
	});

	it('the golden can fail on its own subject: one grant fewer names the permission it stops covering', () => {
		const config = loadCodegenConfig(join(FIXTURE_ROOT, 'codegen.config.yaml'));
		const api = loadProjectApiContext(FIXTURE_ROOT, config, { junctionsDir: join(FIXTURE_ROOT, 'junctions'), relationshipsDir: join(FIXTURE_ROOT, 'relationships') });
		const access = structuredClone(config.access!);
		// admin's `{ entity: invoice, actions: [delete] }` is the only grant of invoice.delete.
		access.roles.admin!.grants = access.roles.admin!.grants.filter((g) => !(typeof g !== 'string' && 'entity' in g && g.entity === 'invoice'));
		const without = deriveProjectAccess({
			surface: deriveProjectApiSurface(api),
			definitions: api.relations.definitions.values(),
			config: { ...config, access },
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
