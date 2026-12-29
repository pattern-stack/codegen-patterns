/**
 * `entity new --all` names what it generated from a definition that is gone, or whose files moved, and deletes nothing
 * (`src/cli/shared/leftover-files.ts`). Every case runs the real CLI in a temporary repository of its own, copied from
 * one that was generated once and committed, and every run is held to that: each file there before it is there after.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { grantEverything } from '../../../test/_grant-everything';

setDefaultTimeout(180_000);

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const tmpDirs: string[] = [];
function temp(): string {
	// The real path: a banner names its YAML from the folder the templates run in, which the system gives by it.
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leftover-')));
	tmpDirs.push(dir);
	return dir;
}

const entity = (name: string, plural: string, more = '') =>
	`entity:\n  name: ${name}\n  plural: ${plural}\n${more}fields:\n  title:\n    type: string\n`;
const PROJECT: Record<string, string> = {
	'codegen.config.yaml': 'paths:\n  entities: entities\n',
	'entities/note.yaml': entity('note', 'notes'),
	'entities/user.yaml': entity('user', 'users'),
	'entities/household.yaml': entity('household', 'households', '  context: home\n'),
	'junctions/note_user.yaml': 'pattern: Junction\nbetween: [note, user]\n',
};

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
const commit = (app: string) => {
	git(app, 'add', '-A');
	git(app, 'commit', '-q', '--allow-empty', '-m', 'save');
};
const at = (app: string, file: string) => path.join(app, file);
const has = (app: string, file: string) => fs.existsSync(at(app, file));
const read = (app: string, file: string) => fs.readFileSync(at(app, file), 'utf8');
function write(app: string, file: string, content: string): void {
	fs.mkdirSync(path.dirname(at(app, file)), { recursive: true });
	fs.writeFileSync(at(app, file), content);
}
/** Who may do what, decided again for the definitions as they are: a grant that names a deleted one is refused. */
function regrant(app: string): void {
	write(app, 'codegen.config.yaml', PROJECT['codegen.config.yaml']!);
	grantEverything(app);
}
/** Delete definitions, and what `access:` says about them. */
function drop(app: string, ...definitions: string[]): void {
	for (const file of definitions) fs.rmSync(at(app, file));
	regrant(app);
}

/** Every file under the app's folder, git's own apart. */
const tree = (app: string) =>
	fs
		.readdirSync(app, { recursive: true, withFileTypes: true })
		.filter((e) => !e.isDirectory())
		.map((e) => path.relative(app, path.join(e.parentPath, e.name)))
		.filter((f) => !f.split(path.sep).includes('.git'))
		.sort();

/** Run the CLI, and hold it to deleting and moving nothing, anywhere under `root`. */
function codegen(app: string, args: string[], root = app, env = process.env) {
	const before = tree(root);
	const res = spawnSync('bun', [CLI, ...args, '--cwd', app], { encoding: 'utf8', cwd: app, env });
	const after = new Set(tree(root));
	expect(before.filter((f) => !after.has(f))).toEqual([]);
	const out = `${res.stdout}\n${res.stderr}`;
	return { code: res.status ?? -1, out, json: args.includes('--json') ? JSON.parse(res.stdout) : null };
}
const all = (app: string, ...flags: string[]) => codegen(app, ['entity', 'new', '--all', ...flags]);
function passes(res: ReturnType<typeof codegen>) {
	expect({ code: res.code, out: res.code ? res.out : '' }).toEqual({ code: 0, out: '' });
	return res;
}

/** The files under a folder of the app, from the app's root. */
function files(app: string, folder: string): string[] {
	if (!has(app, folder)) return [];
	return fs
		.readdirSync(at(app, folder), { recursive: true, encoding: 'utf8' })
		.map((f) => `${folder}/${f}`)
		.filter((f) => fs.statSync(at(app, f)).isFile())
		.sort();
}

const HOUSEHOLDS = 'src/modules/home/households';
const NOTES = 'src/modules/notes';
const LINKS = 'src/modules/note-users';
const JUNCTION_HINT = "run 'codegen junction new --all'";
const WONT = "The app won't compile until they are gone.";
const MAY_NOT = 'The app may not compile until they are gone.';
const COMPILES = 'The app still compiles with them there.';

let base = '';
beforeAll(() => {
	base = temp();
	for (const [file, content] of Object.entries(PROJECT)) write(base, file, content);
	grantEverything(base);
	git(base, 'init', '-q');
	commit(base);
	passes(codegen(base, ['entity', 'new', '--all']));
	passes(codegen(base, ['junction', 'new', '--all']));
	commit(base);
});
afterAll(() => {
	for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** The generated project, committed, in a repository of the test's own. */
function project(): string {
	const app = temp();
	fs.cpSync(base, app, { recursive: true });
	// The copy's index knows the originals' inodes: have git read the files again.
	git(app, 'update-index', '-q', '--refresh');
	return app;
}

interface Leftover {
	from: string;
	folder: string;
	files: string[];
	own: string[];
	writesTo?: string;
}

/** A dry run, then the run: both name the same. Then the run's own words. */
function look(app: string): { left: Leftover[]; out: string } {
	const planned = passes(all(app, '--dry-run', '--json')).json.leftovers as Leftover[];
	const left = passes(all(app, '--json')).json.leftovers as Leftover[];
	expect(left).toEqual(planned);
	return { left, out: passes(all(app)).out };
}

/** The commands the output gives to copy. */
const commands = (out: string) => out.split('\n').flatMap((line) => /(?:^|\s)((?:git )?rm .*)$/.exec(line)?.[1] ?? []);
const paste = (app: string, command: string) => execFileSync('sh', ['-c', command], { cwd: app, encoding: 'utf8' });

describe('a definition that is gone', () => {
	test('a deleted entity: the folder, its files, and a command that removes it', () => {
		const app = project();
		drop(app, 'entities/household.yaml');
		const made = files(app, HOUSEHOLDS);
		expect(made.length).toBeGreaterThan(10);
		const { left, out } = look(app);
		expect(left).toEqual([{ from: 'entities/household.yaml', folder: HOUSEHOLDS, files: made, own: [] }]);
		expect(out).toContain(`Nothing was deleted. ${WONT}`);
		// Leftovers never change the exit code.
		for (const flags of [['--dry-run'], []]) {
			const run = all(app, ...flags, '--json');
			expect([run.code, run.json.leftovers.length]).toEqual([0, 1]);
		}
		expect(out).toContain('Git refuses a file with an uncommitted change.');
		expect(out).toContain(`${HOUSEHOLDS}: ${made.length} generated file(s) from entities/household.yaml`);
		expect(out).not.toContain(JUNCTION_HINT);
		expect(commands(out)).toEqual([`git rm -r ${HOUSEHOLDS}`]);
		paste(app, commands(out)[0]!);
		expect(has(app, HOUSEHOLDS)).toBe(false);
		expect(passes(all(app, '--json')).json.leftovers).toEqual([]);
	});

	test('a deleted junction', () => {
		const app = project();
		drop(app, 'junctions/note_user.yaml');
		const made = files(app, LINKS);
		const { left, out } = look(app);
		expect(left).toEqual([{ from: 'junctions/note_user.yaml', folder: LINKS, files: made, own: [] }]);
		expect(commands(out)).toEqual([`git rm -r ${LINKS}`]);
		expect(out).toContain(WONT);
	});

	test('a link and a `node_modules` in the folder are named too: `rm -r` would take them', () => {
		const app = project();
		drop(app, 'entities/household.yaml');
		write(app, `${HOUSEHOLDS}/node_modules/mine/index.js`, '');
		fs.symlinkSync('../../../generated', at(app, `${HOUSEHOLDS}/linked`));
		git(app, 'add', '-f', '-A');
		git(app, 'commit', '-q', '-m', 'own');
		expect(look(app).left[0]!.own).toEqual([`${HOUSEHOLDS}/linked`, `${HOUSEHOLDS}/node_modules`]);
	});

	test('a file of the author’s own in the folder is named, to be moved first', () => {
		const app = project();
		drop(app, 'entities/household.yaml');
		write(app, `${HOUSEHOLDS}/dto/mine.ts`, 'export const mine = 1;\n');
		write(app, `${HOUSEHOLDS}/.DS_Store`, '');
		commit(app);
		const { left, out } = look(app);
		expect(left[0]!.own).toEqual([`${HOUSEHOLDS}/dto/mine.ts`]);
		expect(out).toContain('Yours, in that folder. Move them first:');
		expect(out).toContain(`${HOUSEHOLDS}/dto/mine.ts`);
	});
});

describe('files that go to another folder now', () => {
	test('a changed plural, which a junction names', () => {
		const app = project();
		write(app, 'entities/note.yaml', entity('note', 'memos'));
		regrant(app);
		const made = files(app, NOTES);
		// The dry run is before the new folder is there.
		const { left, out } = look(app);
		expect(left).toEqual([{ from: 'entities/note.yaml', folder: NOTES, files: made, own: [], writesTo: 'src/modules/memos' }]);
		expect(out).toContain('which now writes to src/modules/memos');
		expect(out).toContain(JUNCTION_HINT);
		expect(out).toContain(WONT);
	});

	test('a changed context, which no junction names', () => {
		const app = project();
		write(app, 'entities/household.yaml', entity('household', 'households'));
		regrant(app);
		const { left, out } = look(app);
		expect(left.map((l) => [l.folder, l.writesTo])).toEqual([[HOUSEHOLDS, 'src/modules/households']]);
		expect(out).not.toContain(JUNCTION_HINT);
		expect(out).toContain(MAY_NOT);
	});

	test('a folder that holds the new one is never given whole: the files are named', () => {
		const app = project();
		write(app, 'entities/note.yaml', entity('note', 'notes', '  context: notes\n'));
		regrant(app);
		const made = files(app, NOTES);
		const { left, out } = look(app);
		expect(left).toEqual([{ from: 'entities/note.yaml', folder: NOTES, files: made, own: [], writesTo: 'src/modules/notes/notes' }]);
		expect(commands(out)).toEqual([`git rm ${made.join(' ')}`]);
		expect(out).toContain(MAY_NOT);
	});

	test('a folder that lies in a live one is never given whole either', () => {
		const app = project();
		write(app, 'entities/dto.yaml', entity('dto', 'dto', '  context: notes\n'));
		regrant(app);
		commit(app);
		passes(all(app, '--force'));
		commit(app);
		drop(app, 'entities/dto.yaml');
		const { left, out } = look(app);
		expect(left.map((l) => l.folder)).toContain(`${NOTES}/dto`);
		expect(commands(out).filter((c) => c.includes(' -r '))).toEqual([]);
	});

	test('two YAMLs that left files in one folder: its command once', () => {
		const app = project();
		fs.copyFileSync(at(app, `${HOUSEHOLDS}/household.repository.ts`), at(app, `${LINKS}/household.repository.ts`));
		commit(app);
		drop(app, 'entities/household.yaml', 'junctions/note_user.yaml');
		const { left, out } = look(app);
		expect(left.filter((l) => l.folder === LINKS).length).toBe(2);
		expect(commands(out).filter((c) => c.endsWith(LINKS))).toEqual([`git rm -r ${LINKS}`]);
	});

	test('two entities that swap plurals: the files each left in the other’s folder, by name', () => {
		const app = project();
		write(app, 'entities/note.yaml', entity('note', 'users'));
		write(app, 'entities/user.yaml', entity('user', 'notes'));
		regrant(app);
		const { left, out } = look(app);
		expect(left.map((l) => [l.folder, l.from])).toEqual([
			[NOTES, 'entities/note.yaml'],
			['src/modules/users', 'entities/user.yaml'],
		]);
		expect(commands(out).map((c) => c.split(' ').slice(0, 3).join(' '))).toEqual([
			`git rm ${left[0]!.files[0]}`,
			`git rm ${left[1]!.files[0]}`,
		]);
		expect(out).toContain(MAY_NOT);
		for (const command of commands(out)) paste(app, command);
		for (const file of [`${NOTES}/user.service.ts`, `${NOTES}/notes.module.ts`, 'src/modules/users/note.service.ts']) {
			expect(has(app, file)).toBe(true);
		}
		expect(passes(all(app, '--json')).json.leftovers).toEqual([]);
	});

	test('a YAML that only moved writes the same files: nothing is named', () => {
		const app = project();
		fs.renameSync(at(app, 'entities/note.yaml'), at(app, 'entities/memo.yaml'));
		fs.renameSync(at(app, 'junctions/note_user.yaml'), at(app, 'junctions/links.yaml'));
		expect(look(app).left).toEqual([]);
	});
});

describe('what another step of the run removes', () => {
	test('a switched wiring and a deleted entity: the dry run names what the run does', () => {
		const app = project();
		drop(app, 'entities/household.yaml', 'junctions/note_user.yaml');
		write(app, 'codegen.config.yaml', 'paths:\n  entities: entities\ntarget:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: hono\n');
		grantEverything(app);
		// The switch removes files itself, so only the definitions are held here.
		const run = (...flags: string[]) =>
			passes(codegen(app, ['entity', 'new', '--all', ...flags, '--json'], at(app, 'entities'))).json;
		const planned = run('--dry-run');
		const done = run();
		expect(planned.removed.length).toBeGreaterThan(0);
		expect(done.leftovers).toEqual(planned.leftovers);
	});
});

describe('a target with storage only', () => {
	test('a deleted entity’s tables stand alone', () => {
		const app = temp();
		write(app, 'codegen.config.yaml', 'paths:\n  entities: entities\ntarget:\n  database: sqlite\n  orm: drizzle\n');
		write(app, 'entities/note.yaml', entity('note', 'notes'));
		write(app, 'entities/tag.yaml', entity('tag', 'tags'));
		git(app, 'init', '-q');
		commit(app);
		passes(all(app));
		commit(app);
		fs.rmSync(at(app, 'entities/tag.yaml'));
		expect(look(app).out).toContain(COMPILES);
	});
});

describe('what is never named', () => {
	test('a starter, vendored code, the app’s own folders, another config’s module', () => {
		const app = project();
		drop(app, 'entities/household.yaml');
		const own: Record<string, string> = {
			'src/modules/connections/connection.service.ts': 'export class ConnectionService {}\n',
			'src/modules/health/health.ts': 'export const health = 1;\n',
			'src/modules/vendored/thing.ts': '// @generated by @pattern-stack/codegen from subsystem: events — DO NOT EDIT.\n',
			'src/modules/things/thing.ts': '// @generated by @pattern-stack/codegen from elsewhere/thing.yaml — DO NOT EDIT.\n',
			'src/shared/subsystems/events/events.ts': '// @generated by @pattern-stack/codegen from entities/household.yaml — DO NOT EDIT.\n',
		};
		for (const [file, content] of Object.entries(own)) write(app, file, content);
		commit(app);
		expect(look(app).left.map((l) => l.folder)).toEqual([HOUSEHOLDS]);
	});

	test('two apps with one modules folder outside both: nothing', () => {
		const root = temp();
		git(root, 'init', '-q');
		const config = 'paths:\n  entities: entities\n  modules_dir: ../modules\n';
		for (const [app, name] of [['one', 'note'], ['two', 'tag']] as const) {
			write(path.join(root, app), 'codegen.config.yaml', config);
			write(path.join(root, app), `entities/${name}.yaml`, entity(name, `${name}s`));
			grantEverything(path.join(root, app));
		}
		for (const app of ['one', 'two']) passes(codegen(path.join(root, app), ['entity', 'new', '--all', '--force'], root));
		expect(has(root, 'modules/notes/note.service.ts')).toBe(true);
		// Each app's YAML is one the other never had, and a changed plural leaves a folder behind: neither is said.
		const one = path.join(root, 'one');
		write(one, 'entities/note.yaml', entity('note', 'memos'));
		write(one, 'codegen.config.yaml', config);
		grantEverything(one);
		for (const flags of [['--dry-run'], []]) {
			const run = passes(codegen(one, ['entity', 'new', '--all', '--force', ...flags, '--json'], root));
			expect(run.json.leftovers).toEqual([]);
		}
	});

	test('another app inside, with the modules folder in it: nothing', () => {
		const app = temp();
		const inner = 'packages/api';
		const config = `paths:\n  entities: entities\n  modules_dir: ${inner}/src/modules\n`;
		write(app, 'codegen.config.yaml', config);
		write(app, 'entities/note.yaml', entity('note', 'notes'));
		grantEverything(app);
		write(app, `${inner}/codegen.config.yaml`, 'paths:\n  entities: entities\n');
		write(app, `${inner}/entities/tag.yaml`, entity('tag', 'tags'));
		grantEverything(at(app, inner));
		git(app, 'init', '-q');
		commit(app);
		passes(codegen(at(app, inner), ['entity', 'new', '--all'], app));
		commit(app);
		// The outer app writes into the same folder, and has no `tag`.
		expect(passes(all(app, '--force', '--json')).json.leftovers).toEqual([]);
	});

	test('a run for one target, a refused one and a failed one', () => {
		const app = project();
		drop(app, 'entities/household.yaml');
		const one = passes(codegen(app, ['entity', 'new', 'entities/note.yaml', '--json']));
		expect(one.json.leftovers).toBeUndefined();
		const note = read(app, 'entities/note.yaml');
		write(app, 'entities/note.yaml', `${note}emits: [nothing_of_the_kind]\n`);
		commit(app);
		for (const flags of [[], ['--dry-run']]) {
			const run = all(app, ...flags, '--json');
			expect([run.code, run.json.leftovers]).toEqual([1, undefined]);
		}
		write(app, 'entities/note.yaml', note);
		// A template that could not write its file.
		fs.rmSync(at(app, `${NOTES}/note.service.ts`));
		write(app, `${NOTES}/note.service.ts/in-the-way`, '');
		commit(app);
		const failed = all(app, '--force', '--json');
		expect([failed.code, failed.json.failed.length, failed.json.leftovers]).toEqual([1, 1, undefined]);
	});
});

describe('the command to copy', () => {
	// Hygen writes a quote in `modules_dir` as `&#39;`, so no app has one in a generated path.
	test('a path with a space runs as printed', () => {
		const app = temp();
		const modules = 'src/the (app) modules';
		const config = `paths:\n  entities: entities\n  modules_dir: "${modules}"\n`;
		write(app, 'codegen.config.yaml', config);
		write(app, 'entities/note.yaml', entity('note', 'notes'));
		write(app, 'entities/tag.yaml', entity('tag', 'tags'));
		grantEverything(app);
		git(app, 'init', '-q');
		commit(app);
		passes(all(app));
		commit(app);
		fs.rmSync(at(app, 'entities/tag.yaml'));
		write(app, 'codegen.config.yaml', config);
		grantEverything(app);
		const { out } = look(app);
		expect(commands(out).length).toBe(1);
		paste(app, commands(out)[0]!);
		expect(has(app, `${modules}/tags`)).toBe(false);
		expect(has(app, `${modules}/notes`)).toBe(true);
	});

	const gone = () => {
		const app = project();
		drop(app, 'entities/household.yaml');
		return app;
	};

	test('with no repository, and for files git ignores: rm', () => {
		const bare = gone();
		fs.rmSync(at(bare, '.git'), { recursive: true });
		const ignored = gone();
		git(ignored, 'rm', '-r', '-q', '--cached', 'src/modules');
		write(ignored, '.gitignore', 'src/modules/\n');
		commit(ignored);
		for (const app of [bare, ignored]) {
			const { left, out } = look(app);
			expect(left.length).toBe(1);
			expect(out).not.toContain('Git refuses');
			expect(commands(out)).toEqual([`rm -r ${HOUSEHOLDS}`]);
			paste(app, commands(out)[0]!);
			expect(has(app, HOUSEHOLDS)).toBe(false);
		}
	});

	test('git is asked for each folder, so a tracked one is never given `rm`', () => {
		const app = project();
		write(app, 'entities/alpha.yaml', entity('alpha', 'alphas'));
		regrant(app);
		passes(all(app));
		// `alphas` is in no commit; `households` is, and somebody edited it.
		const service = `${HOUSEHOLDS}/household.service.ts`;
		write(app, service, `${read(app, service)}\n// by hand\n`);
		drop(app, 'entities/alpha.yaml', 'entities/household.yaml');
		const out = passes(all(app, '--force')).out;
		expect(commands(out)).toEqual(['rm -r src/modules/alphas', `git rm -r ${HOUSEHOLDS}`]);
		expect(out).toContain('Git refuses a file with an uncommitted change.');
	});

	test('when git can’t answer: the list, and no command', () => {
		const app = gone();
		// A git that fails only where the finder asks it.
		const bin = temp();
		const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
		write(bin, 'git', `#!/bin/sh\ncase "$*" in *ls-files*) exit 128 ;; esac\nexec '${real}' "$@"\n`);
		fs.chmodSync(at(bin, 'git'), 0o755);
		const run = passes(codegen(app, ['entity', 'new', '--all'], app, { ...process.env, PATH: `${bin}:${process.env.PATH}` }));
		expect(run.out).toContain(`${HOUSEHOLDS}: `);
		expect(commands(run.out)).toEqual([]);
	});
});
