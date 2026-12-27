/**
 * What an install says about the entities it adds (ACCESS-2c-1): no role has their permissions until the author gives
 * them. Without it, the next `entity new` would stop on entities the author didn't write.
 */

import fs from 'node:fs';
import path from 'node:path';

import { INSTALLED_ENTITIES, type EntityInstall, type ProjectAccess } from '../../derived/access/index.js';
import { writeRecorded } from '../../utils/written-files.js';
import { addToAccessList, applyAccessEdits } from './access-edit.js';
import type { Context } from './context.js';
import { projectAccess } from './project-access.js';

export interface InstallAccessResult {
	/** The permissions now under `access.nobody`. */
	nobody: string[];
	/** What to tell the author; null when there is nothing to say. */
	message: string | null;
}

const NOTHING: InstallAccessResult = { nobody: [], message: null };

/**
 * Put what no role is granted on `install`'s own entities under `access.nobody`. Call it with the entities' YAML written
 * and the config read again. It writes nothing when every one is decided (a second install), when the config has no
 * `access:` block (the next `entity new` prints a whole one, with these in it), or when the project's definitions don't
 * load (that command says why).
 */
export async function keepFromEveryone(ctx: Context, install: EntityInstall, { dryRun }: { dryRun: boolean }): Promise<InstallAccessResult> {
	if (ctx.configPath === null || !ctx.config?.access) return NOTHING;
	if (dryRun) {
		// The entities aren't written, so which permissions they have can't be derived yet.
		const file = path.relative(ctx.cwd, ctx.configPath);
		return { nobody: [], message: `access: would list the permissions of ${INSTALLED_ENTITIES[install].entities.join(', ')} under access.nobody in ${file}` };
	}
	let access: ProjectAccess;
	try {
		access = await projectAccess(ctx);
	} catch {
		return NOTHING;
	}
	const { entities, note } = INSTALLED_ENTITIES[install] as { entities: readonly string[]; note: readonly string[] };
	const nobody = access.table.coverage
		.filter((c) => c.state === 'ungranted' && entities.includes(c.permission.slice(0, c.permission.indexOf('.'))))
		.map((c) => c.permission);
	if (nobody.length === 0) return NOTHING;

	const source = fs.readFileSync(ctx.configPath, 'utf8');
	const file = path.relative(ctx.cwd, ctx.configPath);
	const edit = addToAccessList(source, ['access', 'nobody'], [{ items: nobody, note }]);
	const said = `${nobody.join(', ')}. ${note.join(' ')}`;
	if (edit === null) return { nobody: [], message: `access: list these under access.nobody in ${file}, or grant them: ${said}` };
	writeRecorded(ctx.configPath, applyAccessEdits(source, [edit]));
	return { nobody, message: `access: no role has these yet (access.nobody in ${file}): ${said}` };
}
