/**
 * An install that adds entities also says who has their permissions: no role, until the author gives them (ACCESS-2c-1).
 * So a project generates straight after it, and nobody can read every workspace's people or every account's tokens by
 * an oversight.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { addToAccessList, applyAccessEdits } from '../../cli/shared/access-edit';
import { loadContext } from '../../cli/shared/context';
import { installIdentity } from '../../cli/shared/identity-install';
import { DEFAULT_ACCESS_YAML } from '../../cli/shared/init-scaffold';
import { keepFromEveryone } from '../../cli/shared/install-access';
import { projectAccess, regenerateAccess } from '../../cli/shared/project-access';

const REPO = path.resolve(import.meta.dir, '../../..');
const TARGET = 'runtime: vendored\npaths:\n  entities: entities\ntarget:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n';
const OF_IDENTITY = ['membership.read', 'user.read', 'user.create', 'user.update', 'user.delete', 'workspace.read'];
/** What the identity install grants: what its member list asks for. */
const GRANTED = 'membership.list_members';
const OF_CONNECTION = ['connection.read', 'connection.disconnect'];

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function project(config: string): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'install-access-'));
	dirs.push(cwd);
	fs.mkdirSync(path.join(cwd, 'entities'));
	fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), config);
	return cwd;
}
const contextOf = (cwd: string) => loadContext({ cwd, skipDetection: true });
/** Why `entity new` would stop on the access table, or null: its step's dry run, which the pre-flight asks. */
const refusal = (ctx: Awaited<ReturnType<typeof contextOf>>) => regenerateAccess({ ctx, dryRun: true }).then(() => null, (err: Error) => err.message);
const configOf = (cwd: string) => fs.readFileSync(path.join(cwd, 'codegen.config.yaml'), 'utf8');

/** Each install as its command runs it: the entities, then what it says of them. */
const INSTALLS = {
	identity: async (cwd: string) => {
		await installIdentity(await contextOf(cwd), { force: false, dryRun: false, configPath: path.join(cwd, 'codegen.config.yaml') });
		return keepFromEveryone(await contextOf(cwd), 'identity', { dryRun: false });
	},
	'auth-integrations': async (cwd: string) => {
		fs.copyFileSync(path.join(REPO, 'examples/auth-integrations/definitions/entities/connection.yaml'), path.join(cwd, 'entities/connection.yaml'));
		return keepFromEveryone(await contextOf(cwd), 'auth-integrations', { dryRun: false });
	},
};

describe('an install brings its entities’ lines', () => {
	it.each([
		['identity', ['identity'], OF_IDENTITY],
		['auth-integrations', ['auth-integrations'], OF_CONNECTION],
		['both', ['identity', 'auth-integrations'], [...OF_IDENTITY, ...OF_CONNECTION]],
	] as [string, (keyof typeof INSTALLS)[], string[]][])('%s: the project generates straight after, and no role has them', async (_name, installs, expected) => {
		const cwd = project(TARGET + DEFAULT_ACCESS_YAML);
		for (const name of installs) await INSTALLS[name](cwd);
		const ctx = await contextOf(cwd);
		expect(await refusal(ctx)).toBeNull();
		const { table } = await projectAccess(ctx);
		expect(table.nobody).toEqual(expected);
		const identity = installs.includes('identity');
		expect(table.ticks.map((t) => `${t.role} ${t.permission}`).sort()).toEqual(identity ? [`admin ${GRANTED}`, `member ${GRANTED}`, `owner ${GRANTED}`] : []);
		if (identity) expect(configOf(cwd)).toContain('    see_members:\n');
	});

	it('says what to move, and to whom', async () => {
		const cwd = project(TARGET + DEFAULT_ACCESS_YAML);
		const { message } = await INSTALLS.identity(cwd);
		expect(message).toStartWith(`access: owner, admin and member have ${GRANTED} (the grant set see_members in codegen.config.yaml).\naccess: no role has these yet (access.nobody in codegen.config.yaml): ${OF_IDENTITY.join(', ')}. Identity's own`);
		expect(message).toContain('take those two out of this list, and grant them to the role system.');
		expect(configOf(cwd)).toContain('    # looks them up first) and user.create: take those two out of this list, and grant them to the role system.\n    - membership.read\n');
	});

	it('a dry run says what it would add, and adds nothing', async () => {
		const cwd = project(TARGET + DEFAULT_ACCESS_YAML);
		const before = configOf(cwd);
		expect(await keepFromEveryone(await contextOf(cwd), 'identity', { dryRun: true })).toEqual({
			nobody: [],
			message: `access: would list the permissions of user, workspace, membership under access.nobody in codegen.config.yaml, and would grant ${GRANTED} to owner, admin and member`,
		});
		expect(configOf(cwd)).toBe(before);
	});

	it('the note, followed to the letter, generates', async () => {
		const cwd = project(TARGET + DEFAULT_ACCESS_YAML);
		await INSTALLS.identity(cwd);
		const without = configOf(cwd).replace('    - user.read\n', '').replace('    - user.create\n', '');
		const grant = addToAccessList(without, ['access', 'roles', 'system', 'grants'], [{ items: ['{ entity: user, actions: [read, create] }'] }])!;
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), applyAccessEdits(without, [grant]));
		expect(await refusal(await contextOf(cwd))).toBeNull();
	});

	it('a second install adds nothing, and one into a config that has decided leaves the decision alone', async () => {
		const cwd = project(TARGET + DEFAULT_ACCESS_YAML);
		const configured = configOf(cwd);
		const grant = addToAccessList(configured, ['access', 'roles', 'system', 'grants'], [{ items: ['{ entity: user, actions: [read, create] }'] }])!;
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), applyAccessEdits(configured, [grant]));
		// The grant names an entity that is about to exist: the install is what makes it true.
		const first = await INSTALLS.identity(cwd);
		expect(first.nobody).toEqual(['membership.read', 'user.update', 'user.delete', 'workspace.read']);
		const once = configOf(cwd);
		expect(once).toContain('# The role of an actor whose way in names none.');
		expect(await INSTALLS.identity(cwd)).toEqual({ nobody: [], message: null });
		expect(configOf(cwd)).toBe(once);
	});

	it('an app with no role of one of those names grants nothing, keeps the list from everyone and says so', async () => {
		const cwd = project(TARGET + DEFAULT_ACCESS_YAML.replace('    owner:\n', '    keeper:\n'));
		const { nobody, message } = await INSTALLS.identity(cwd);
		expect(nobody).toContain(GRANTED);
		expect(message).toContain('Nobody can list who is in a workspace until some role is granted this.');
		expect(configOf(cwd)).not.toContain('see_members');
		expect((await projectAccess(await contextOf(cwd))).table.ticks).toEqual([]);
	});

	it('writes the set into a config with no `grant_sets:`, and one an app took away is not given back', async () => {
		const bare = `access:\n  default_role: member\n  roles:\n    member:\n      about: m\n    admin:\n      about: a\n    owner: { about: o, grants: [] }\n`;
		const cwd = project(TARGET + bare);
		await INSTALLS.identity(cwd);
		const { table } = await projectAccess(await contextOf(cwd));
		expect(table.ticks.map((t) => t.role).sort()).toEqual(['admin', 'member', 'owner']);
		// Taken away: moved under `nobody` by the app. A second install leaves that decision alone.
		const without = configOf(cwd).replace(/^ +grants:\n +- see_members\n/gm, '').replaceAll('[see_members]', '[]');
		expect(without).not.toMatch(/(\[|- )see_members/);
		const decided = without.replace('    - membership.read\n', `    - membership.read\n    - ${GRANTED}\n`);
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), decided);
		expect(await INSTALLS.identity(cwd)).toEqual({ nobody: [], message: null });
		expect(configOf(cwd)).toBe(decided);
	});

	it('an older `membership.yaml`, with no `list_members`: `entity new` says nothing and no role can have the list', async () => {
		const cwd = project(TARGET + DEFAULT_ACCESS_YAML);
		await installIdentity(await contextOf(cwd), { force: false, dryRun: false, configPath: path.join(cwd, 'codegen.config.yaml') });
		const file = path.join(cwd, 'entities/identity/membership.yaml');
		const vendored = fs.readFileSync(file, 'utf8');
		const older = vendored.replace(/^permissions: \[list_members\]\n/m, '');
		expect(older).not.toBe(vendored);
		fs.writeFileSync(file, older);
		// An app from before has the built-in permissions decided, as its install left them.
		const config = configOf(cwd);
		const decided = addToAccessList(config, ['access', 'nobody'], [{ items: OF_IDENTITY }])!;
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), applyAccessEdits(config, [decided]));
		expect(await refusal(await contextOf(cwd))).toBeNull();
		const { table } = await projectAccess(await contextOf(cwd));
		expect(JSON.stringify(table)).not.toContain('list_members');

		// With the line added back, `entity new` stops until somebody is granted it, or nobody is, and prints the line for each.
		fs.writeFileSync(file, vendored);
		const refused = (await refusal(await contextOf(cwd)))!;
		const [grant, nobody] = refused.split('\nOr say that no role has them.\n') as [string, string];
		expect(grant).toContain(`  ${GRANTED}\n\nGrant them.\n`);
		expect(grant).toContain('- { entity: membership, actions: [list_members] }');
		expect(nobody).toContain(`- ${GRANTED}`);
		expect(nobody).not.toContain('{ entity: membership');
	});

	it('with no `access:` block it writes none: the next `entity new` prints a whole one, with these under `nobody`', async () => {
		const cwd = project(TARGET);
		expect(await INSTALLS.identity(cwd)).toEqual({ nobody: [], message: null });
		expect(configOf(cwd)).not.toContain('access:');
		const refused = await refusal(await contextOf(cwd));
		expect(refused).toContain('Paste this at the end of codegen.config.yaml.');
		expect(refused).toContain('  nobody:\n    # Identity');
		// The block it prints grants what the install would have.
		expect(refused).toContain('- { entity: membership, actions: [list_members] }');
	});

	it('the starter’s connection has no route: its output would carry every account’s token ciphertexts', async () => {
		const yaml = fs.readFileSync(path.join(REPO, 'examples/auth-integrations/definitions/entities/connection.yaml'), 'utf8');
		expect(yaml).toMatch(/^api: false$/m);
		expect(yaml).toMatch(/^generate:\n(?: {2}.*\n)* {2}commands: false$/m);
	});
});
