/**
 * What a harness does before it generates a project (ACCESS-2c-1): `entity new` stops on a permission no role is granted,
 * and a fixture's entities say nothing about who may use them. This asks the CLI what to write (`project access --json`)
 * and writes it. So every harness also proves that what the message prints is what makes a project generate.
 *
 * A project that has nothing to grant is left alone. So is one whose definitions don't load, and one whose `access:` names
 * what isn't there (`fix.first`: no list is chosen until that is right). The command under test says what is wrong with it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { applyAccessEdits } from '../src/cli/shared/access-edit';
import type { ProjectAccess } from '../src/derived/access/types';

const CLI = `bun ${path.join(import.meta.dirname, '..', 'src', 'cli', 'index.ts')}`;

/** The project's access table; undefined when its definitions don't load. */
function accessOf(dir: string, cli: string): ProjectAccess | undefined {
	const { stdout, stderr } = spawnSync('sh', ['-c', `${cli} project access --json`], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
	const start = stdout.indexOf('{');
	if (start === -1) throw new Error(`grantEverything: \`project access --json\` printed no payload in ${dir}:\n${stdout}${stderr}`);
	return (JSON.parse(stdout.slice(start)) as { access?: ProjectAccess }).access;
}

/**
 * Decide every permission of the project in `dir` that nobody has, one of the message's two ways: grant it to the roles
 * the message names, or list it under `nobody`. What the app's own work lacks is settled either way: the `system` role,
 * `events.multi_tenant` and the events' table. `cli` is the CLI under test, as a shell command.
 */
export function grantEverything(dir: string, cli: string = CLI, way: 'grant' | 'nobody' = 'grant'): void {
	const access = accessOf(dir, cli);
	if (access?.fix && access.fix.first === undefined) {
		const { fix } = access;
		const file = path.join(dir, fix.file);
		const edits = fix[way].map((addition) => {
			if (addition.edit === null) throw new Error(`grantEverything: ${fix.file} can't be edited at ${addition.under}`);
			return addition.edit;
		});
		fs.writeFileSync(file, applyAccessEdits(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', edits));
		// What the message says to run after: `codegen …`, with the CLI under test.
		for (const command of fix.then) {
			const { status, stdout, stderr } = spawnSync('sh', ['-c', command.replace(/^codegen /, `${cli} `)], { cwd: dir, encoding: 'utf8' });
			if (status !== 0) throw new Error(`grantEverything: \`${command}\` failed in ${dir}:\n${stdout}${stderr}`);
		}
	}
}
