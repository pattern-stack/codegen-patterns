import fs from 'node:fs';

import { addToAccessList, applyAccessEdits } from '../../src/cli/shared/access-edit';

function fail(message: string): never {
	throw new Error(message);
}

/**
 * Does what identity's note in the config tells the author to do, read from the note itself: takes the permissions it names
 * out of `access.nobody`, and grants them to the role it names. Returns them, in the note's order.
 */
export function followIdentityNote(configPath: string): string[] {
	const config = fs.readFileSync(configPath, 'utf8');
	const note = /^ {4}# Identity's own operations.*\n(?: {4}# .*\n)*/m.exec(config)?.[0].replace(/\s*# /g, ' ') ?? fail(`identity's install left no note in the config:\n${config}`);
	const permissions = [...new Set(note.match(/\b[a-z_]+\.[a-z_]+\b/g))];
	const role = /grant them to the role (\w+)/.exec(note)?.[1];
	if (permissions.length === 0 || role === undefined) fail(`identity's note should name permissions and the role to grant them to: ${note}`);
	let left = config;
	for (const permission of permissions) {
		if (left.split(`    - ${permission}\n`).length !== 2) fail(`the note says to take ${permission} out of a list it is not in:\n${config}`);
		left = left.replace(`    - ${permission}\n`, '');
	}
	const lines = permissions.map((p) => p.split('.')).map(([entity, action]) => `{ entity: ${entity}, actions: [${action}] }`);
	const grant = addToAccessList(left, ['access', 'roles', role!, 'grants'], [{ items: lines }]) ?? fail(`the config has no list of what ${role} is granted:\n${left}`);
	fs.writeFileSync(configPath, applyAccessEdits(left, [grant]));
	return permissions;
}
