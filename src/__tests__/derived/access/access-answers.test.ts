/**
 * The running app answers what the table says (ACCESS-2a). For real projects, every role × permission: the emitted
 * `permissions.ts`, imported as an app imports it and run through the app's own edge step, gives exactly the levels the
 * derivation ticked, and nothing it did not. So a grant cannot change between `ACCESS.md` and the request.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGrantResolver, grantedLevels } from '../../../../runtime/access';
import { SYSTEM_ROLE } from '../../../../runtime/access/names';
import { systemActor } from '../../../../runtime/base-classes/tenant-context';
import type { RoleGrants } from '../../../../runtime/access/role-sources';
import { loadContext } from '../../../cli/shared/context';
import { projectAccess } from '../../../cli/shared/project-access';
import { renderPermissionsModule } from '../../../emitters/access';
import { BASELINE_CONFIG_FILE, REPO_ROOT } from '../_inputs';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const PROJECTS: [name: string, root: string, config: string][] = [
	['baseline', REPO_ROOT, BASELINE_CONFIG_FILE],
	['access fixture', join(REPO_ROOT, 'test/fixtures/access'), join(REPO_ROOT, 'test/fixtures/access/codegen.config.yaml')],
];

describe('the app answers what the access table says', () => {
	it.each(PROJECTS)('%s: every role and permission', async (_name, root, configPath) => {
		const access = await projectAccess(await loadContext({ cwd: root, configPath, skipDetection: true }));
		const dir = mkdtempSync(join(tmpdir(), 'access-answers-'));
		dirs.push(dir);
		const file = join(dir, 'permissions.ts');
		writeFileSync(file, renderPermissionsModule(access));
		const generated = (await import(file)) as { ROLES: string[]; PERMISSIONS: string[]; ROLE_GRANTS: RoleGrants; DEFAULT_ROLE: string | null };
		const { withGrants } = createGrantResolver({ source: access.table.source, grants: generated.ROLE_GRANTS, defaultRole: generated.DEFAULT_ROLE, tenants: false });

		const cells = (levelsOf: (role: string, permission: string) => Iterable<string>) =>
			Object.fromEntries(generated.ROLES.flatMap((r) => generated.PERMISSIONS.map((p) => [`${r}: ${p}`, [...levelsOf(r, p)].sort()])));
		const asked = Object.fromEntries(
			await Promise.all(generated.ROLES.map(async (role) => [role, await withGrants(role === SYSTEM_ROLE ? systemActor(undefined) : { userId: 'u', roles: [role] })] as const)),
		);
		const answered = cells((role, permission) => grantedLevels(asked[role]!, permission));
		const derived = cells((role, permission) => access.table.ticks.find((t) => t.role === role && t.permission === permission)?.levels ?? []);

		expect(Object.keys(answered)).toHaveLength(access.table.roles.length * access.catalog.permissions.length);
		expect(Object.values(answered).some((levels) => levels.length > 0)).toBe(true);
		expect(Object.values(answered).some((levels) => levels.length === 0)).toBe(true);
		expect(answered).toEqual(derived);

		// And the way in that names no role is answered as the default one.
		expect((await withGrants({ userId: 'u' })).grants).toEqual(asked[access.table.defaultRole!]!.grants);
	});
});
