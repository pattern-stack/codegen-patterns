/**
 * What an install says about the entities it adds (ACCESS-2c-1): no role has their permissions until the author gives
 * them, except what an install's own operation asks for (`grant`), which its roles get. Without it, the next `entity new`
 * would stop on entities the author didn't write.
 */

import fs from 'node:fs';
import path from 'node:path';

import { parseDocument } from 'yaml';

import { INSTALLED_ENTITIES, grantLine, grantedByInstall, type EntityInstall, type InstallGrant, type InstalledEntities, type ProjectAccess } from '../../derived/access/index.js';
import { writeRecorded } from '../../utils/written-files.js';
import { addToAccessList, addToAccessMap, applyAccessEdits, type ItemGroup } from './access-edit.js';
import type { Context } from './context.js';
import { projectAccess } from './project-access.js';

export interface InstallAccessResult {
	/** The permissions now under `access.nobody`. */
	nobody: string[];
	/** What to tell the author; null when there is nothing to say. */
	message: string | null;
}

const NOTHING: InstallAccessResult = { nobody: [], message: null };

const listed = (names: readonly string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/**
 * `source` with `grant` made: its grant set added, and named by each of its roles. Null when nothing can be granted: a role
 * is missing, the app has a set of that name already, or a part of the block is written so that codegen can't edit it.
 */
function withGrant(source: string, grant: InstallGrant): string | null {
	const doc = parseDocument(source);
	if (!grant.roles.every((role) => doc.hasIn(['access', 'roles', role])) || doc.hasIn(['access', 'grant_sets', grant.set])) return null;
	const about = JSON.stringify(grant.about);
	const grants = `[${grantLine({ entity: grant.entity }, grant.actions)}]`;
	const set = doc.hasIn(['access', 'grant_sets'])
		? addToAccessMap(source, ['access', 'grant_sets', grant.set], { about, grants })
		: addToAccessMap(source, ['access', 'grant_sets'], { [grant.set]: `{ about: ${about}, grants: ${grants} }` });
	if (set === null) return null;
	let text = applyAccessEdits(source, [set]);
	for (const role of grant.roles) {
		const edit = addToAccessList(text, ['access', 'roles', role, 'grants'], [{ items: [grant.set] }]);
		if (edit === null) return null;
		text = applyAccessEdits(text, [edit]);
	}
	return text;
}

/**
 * Decide what no role has on `install`'s own entities: its `grant` goes to its roles, and the rest under `access.nobody`.
 * Call it with the entities' YAML written and the config read again. It writes nothing when every one is decided (a second
 * install), when the config has no `access:` block (the next `entity new` prints a whole one, with these in it), or when
 * the project's definitions don't load (that command says why).
 */
export async function keepFromEveryone(ctx: Context, install: EntityInstall, { dryRun }: { dryRun: boolean }): Promise<InstallAccessResult> {
	if (ctx.configPath === null || !ctx.config?.access) return NOTHING;
	const { entities, note, grant } = INSTALLED_ENTITIES[install] as InstalledEntities;
	const file = path.relative(ctx.cwd, ctx.configPath);
	if (dryRun) {
		// The entities aren't written, so which permissions they have can't be derived yet.
		const granting = grant ? `, and would grant ${listed(grantedByInstall(grant))} to ${listed(grant.roles)}` : '';
		return { nobody: [], message: `access: would list the permissions of ${entities.join(', ')} under access.nobody in ${file}${granting}` };
	}
	let access: ProjectAccess;
	try {
		access = await projectAccess(ctx);
	} catch {
		return NOTHING;
	}
	const ungranted = access.table.coverage
		.filter((c) => c.state === 'ungranted' && entities.includes(c.permission.slice(0, c.permission.indexOf('.'))))
		.map((c) => c.permission);
	if (ungranted.length === 0) return NOTHING;

	let source = fs.readFileSync(ctx.configPath, 'utf8');
	const forRoles = grant ? grantedByInstall(grant).filter((p) => ungranted.includes(p)) : [];
	const granted = grant && forRoles.length > 0 ? withGrant(source, grant) : null;
	const said: string[] = [];
	if (granted !== null) {
		source = granted;
		writeRecorded(ctx.configPath, source);
		said.push(`access: ${listed(grant!.roles)} have ${listed(forRoles)} (the grant set ${grant!.set} in ${file}).`);
	}
	const rest = ungranted.filter((p) => granted === null || !forRoles.includes(p));
	const kept = granted === null ? forRoles : [];
	const others = rest.filter((p) => !kept.includes(p));
	const groups: ItemGroup[] = [
		...(others.length > 0 ? [{ items: others, note }] : []),
		...(kept.length > 0 ? [{ items: kept, note: grant!.note }] : []),
	];
	const why = [...(others.length > 0 ? note : []), ...(kept.length > 0 ? grant!.note : [])].join(' ');
	const edit = addToAccessList(source, ['access', 'nobody'], groups);
	if (groups.length === 0) return { nobody: [], message: said.join(' ') };
	if (edit === null) {
		return { nobody: [], message: [...said, `access: list these under access.nobody in ${file}, or grant them: ${rest.join(', ')}. ${why}`].join('\n') };
	}
	writeRecorded(ctx.configPath, applyAccessEdits(source, [edit]));
	return { nobody: rest, message: [...said, `access: no role has these yet (access.nobody in ${file}): ${rest.join(', ')}. ${why}`].join('\n') };
}
