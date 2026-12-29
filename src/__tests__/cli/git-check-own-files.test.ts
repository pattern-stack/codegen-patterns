/**
 * GIT-1 (`docs/specs/GIT-1.md`): the git check of `entity new` and `junction new` knows the files
 * codegen itself wrote. Every case runs the real CLI in a temporary repository of its own.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Context } from '../../cli/shared/context';
import { guardOutput, trackWrites } from '../../cli/shared/output-guard';
import { writeRecorded } from '../../utils/written-files';
import { grantEverything } from '../../../test/_grant-everything';

setDefaultTimeout(120_000);

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const PROJECT: Record<string, string> = {
	'codegen.config.yaml': 'paths:\n  entities: entities\n',
	'entities/note.yaml': 'entity:\n  name: note\n  plural: notes\nfields:\n  body:\n    type: string\n',
	'entities/user.yaml': 'entity:\n  name: user\n  plural: users\nfields:\n  email:\n    type: string\n',
	// A link is an entity (PART-3): what it writes is codegen's as any entity's is.
	'entities/authorship.yaml':
		'entity:\n  name: authorship\n  plural: authorships\nfields: {}\nrelationships:\n  note: { type: belongs_to, target: note, foreign_key: note_id }\n  user: { type: belongs_to, target: user, foreign_key: user_id }\n' +
		'unique_indexes:\n  - { fields: [note_id, user_id], natural_key: true }\n',
	'junctions/note_user.yaml': 'pattern: Junction\nbetween: [note, user]\n',
};
const SERVICE = 'src/modules/notes/note.service.ts';
const OWN = '// mine\nexport const mine = 1;\n';

function temp(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-own-'));
	tmpDirs.push(dir);
	return dir;
}

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

function write(root: string, file: string, content: string): void {
	fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
	fs.writeFileSync(path.join(root, file), content);
}
/** Commit all but `file`. */
const commitBut = (repo: string, file: string) => {
	git(repo, 'add', '-A');
	git(repo, 'reset', '-q', '--', file);
	git(repo, 'commit', '-q', '-m', 'save');
};
/** Another config, which decides who may do what again. */
const configure = (app: string, config: string) => {
	write(app, 'codegen.config.yaml', config);
	grantEverything(app);
};
const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const commit = (repo: string) => {
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'save');
};

/** A project with its definitions committed, at `sub` inside a new repository. */
function project(sub = ''): { repo: string; app: string } {
	const repo = temp();
	const app = path.join(repo, sub);
	for (const [file, content] of Object.entries(PROJECT)) write(app, file, content);
	grantEverything(app);
	git(repo, 'init', '-q');
	commit(repo);
	return { repo, app };
}

function codegen(app: string, ...args: string[]): { code: number; out: string; stdout: string } {
	const res = spawnSync('bun', [CLI, ...args, '--cwd', app], { encoding: 'utf8', cwd: app });
	return { code: res.status ?? -1, stdout: res.stdout, out: `${res.stdout}\n${res.stderr}` };
}
const entities = (app: string, ...flags: string[]) => codegen(app, 'entity', 'new', '--all', ...flags);
const junctions = (app: string, ...flags: string[]) => codegen(app, 'junction', 'new', '--all', ...flags);
const passes = (res: { code: number; out: string }) => expect({ code: res.code, out: res.code ? res.out : '' }).toEqual({ code: 0, out: '' });

describe('runs one after another, nothing committed', () => {
	test('entity new, junction new, entity new again', () => {
		const { app } = project();
		passes(entities(app));
		passes(junctions(app));
		passes(entities(app));
	});

	test('a project in a subfolder of the repository', () => {
		const { app } = project('apps/api');
		passes(entities(app));
		passes(junctions(app));
	});

	test('a linked worktree keeps its own record', () => {
		const { repo } = project();
		const tree = path.join(temp(), 'tree');
		git(repo, 'worktree', 'add', '-q', tree);
		passes(entities(tree));
		passes(junctions(tree));
		const gitDir = git(tree, 'rev-parse', '--absolute-git-dir').trim();
		expect(fs.existsSync(path.join(gitDir, 'codegen', 'written.json'))).toBe(true);
		expect(fs.existsSync(path.join(repo, '.git', 'codegen', 'written.json'))).toBe(false);
		expect(git(tree, 'status', '--porcelain')).not.toContain('written.json');
	});

	test('no repository: as before', () => {
		const app = temp();
		for (const [file, content] of Object.entries(PROJECT)) write(app, file, content);
		grantEverything(app);
		passes(entities(app));
		passes(junctions(app));
	});
});

describe('a file that is not as codegen left it', () => {
	test('a generated file edited by hand stops the run, named, and --force writes over it', () => {
		const { app } = project();
		passes(entities(app));
		const edited = `${read(app, SERVICE)}\n// by hand\n`;
		write(app, SERVICE, edited);
		const res = junctions(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain(SERVICE);
		expect(res.out).toContain('Commit them');
		expect(read(app, SERVICE)).toBe(edited);
		passes(entities(app, '--force'));
		expect(read(app, SERVICE)).not.toContain('// by hand');
	});

	test('the first ten are named, all of them in --json', () => {
		const { app } = project();
		const files = Array.from({ length: 12 }, (_, i) => `src/own/file-${String(i).padStart(2, '0')}.ts`);
		for (const f of files) write(app, f, OWN);
		const text = entities(app);
		expect(text.code).toBe(1);
		expect(text.out).toContain(files[9]!);
		expect(text.out).not.toContain(files[10]!);
		expect(text.out).toContain('and 2 more');
		const json = entities(app, '--json');
		expect(json.code).toBe(1);
		expect(JSON.parse(json.stdout).files).toEqual(files);
	});

	test('--force never writes over an own file at a path a template writes', () => {
		const { app } = project();
		write(app, SERVICE, OWN);
		for (const run of [entities, junctions]) {
			const res = run(app, '--force');
			expect(res.code).toBe(1);
			expect(res.out).toContain(SERVICE);
			expect(res.out).toContain('Move or commit');
			expect(read(app, SERVICE)).toBe(OWN);
		}
		expect(fs.existsSync(path.join(app, 'src/generated'))).toBe(false);
		commit(app);
		passes(entities(app, '--force'));
		expect(read(app, SERVICE)).not.toBe(OWN);
	});

	test('nor at a path a whole-set step writes, in both commands', () => {
		const { app } = project();
		write(app, 'src/generated/relations.ts', OWN);
		for (const run of [entities, junctions]) {
			const res = run(app, '--force');
			expect(res.code).toBe(1);
			expect(res.out).toContain('src/generated/relations.ts');
			expect(read(app, 'src/generated/relations.ts')).toBe(OWN);
		}
	});

	test('nor one git ignores', () => {
		const { app } = project();
		write(app, '.gitignore', 'src/generated/\n');
		commit(app);
		write(app, 'src/generated/relations.ts', OWN);
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(read(app, 'src/generated/relations.ts')).toBe(OWN);
	});

	test('--force writes a deleted generated file again', () => {
		const { app } = project();
		passes(entities(app));
		commit(app);
		fs.rmSync(path.join(app, SERVICE));
		passes(entities(app, '--force'));
		expect(fs.existsSync(path.join(app, SERVICE))).toBe(true);
	});

	test('a file the run did not write is not remembered for it', () => {
		const { app } = project();
		write(app, 'src/own.ts', OWN);
		passes(entities(app, '--force'));
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain('src/own.ts');
	});

	test('a generated folder git ignores: a file without a banner is still remembered', () => {
		const { app } = project();
		write(app, '.gitignore', 'src/generated/\n');
		commit(app);
		passes(entities(app));
		passes(entities(app));
	});

	test('what is committed is forgotten, and a dry run remembers nothing', () => {
		const { repo, app } = project();
		const record = path.join(repo, '.git/codegen/written.json');
		passes(entities(app, '--dry-run'));
		passes(junctions(app, '--dry-run'));
		expect(fs.existsSync(record)).toBe(false);
		passes(entities(app));
		expect(Object.keys(JSON.parse(fs.readFileSync(record, 'utf8')))).toContain(SERVICE);
		commit(repo);
		passes(entities(app));
		expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toEqual({});
	});

	test('a file codegen removed is its own doing', () => {
		const { app } = project();
		passes(entities(app));
		commit(app);
		write(app, 'entities/note.yaml', `${read(app, 'entities/note.yaml')}queries:\n  - by: [body]\n`);
		passes(entities(app));
		passes(entities(app));
	});

	test('a run that fails half way remembers what it did write', () => {
		const { app } = project();
		fs.mkdirSync(path.join(app, 'src/generated/permissions.ts'), { recursive: true });
		expect(entities(app).code).toBe(1);
		fs.rmSync(path.join(app, 'src/generated/permissions.ts'), { recursive: true });
		passes(entities(app));
	});
});

describe('a file that is only deleted', () => {
	test('a deleted old folder does not stop a run', () => {
		const { app } = project();
		write(app, 'src/old/a.ts', OWN);
		write(app, 'src/modules/gone/b.ts', OWN);
		commit(app);
		fs.rmSync(path.join(app, 'src/old'), { recursive: true });
		fs.rmSync(path.join(app, 'src/modules/gone'), { recursive: true });
		passes(entities(app));
		passes(junctions(app));
	});

	test('a deleted file the run would write stops it, as before, by template and by step', () => {
		const { app } = project();
		passes(entities(app));
		commit(app);
		for (const file of [SERVICE, 'src/generated/relations.ts']) {
			fs.rmSync(path.join(app, file));
			const res = entities(app);
			expect(res.code).toBe(1);
			expect(res.out).toContain(file);
			expect(fs.existsSync(path.join(app, file))).toBe(false);
			git(app, 'checkout', '-q', '.');
		}
	});
});

describe('after the commands that bring the runtime in', () => {
	const VENDORED = 'runtime: vendored\npaths:\n  entities: entities\n';
	const vendored = () => {
		const { app } = project();
		configure(app, VENDORED);
		commit(app);
		return app;
	};

	test('subsystem install, then entity new', () => {
		const app = vendored();
		passes(codegen(app, 'subsystem', 'install', 'events'));
		expect(git(app, 'status', '--porcelain', '--', 'src')).not.toBe('');
		passes(entities(app));
	});

	test('project update, then entity new', () => {
		const app = vendored();
		passes(codegen(app, 'subsystem', 'install', 'events'));
		commit(app);
		const stale = 'src/shared/subsystems/events/index.ts';
		write(app, stale, '// an older version\n');
		commit(app);
		passes(codegen(app, 'project', 'update', '--skip-skills'));
		expect(git(app, 'status', '--porcelain', '--', stale)).not.toBe('');
		passes(entities(app));
	});

	test('an edit of the owner\'s in a file an install adds to is still theirs', () => {
		const app = vendored();
		write(app, 'src/app.module.ts', "import { Module } from '@nestjs/common';\n\n@Module({ imports: [] })\nexport class AppModule {}\n");
		commit(app);
		write(app, 'src/app.module.ts', `${read(app, 'src/app.module.ts')}// mine\n`);
		const before = read(app, 'src/app.module.ts');
		passes(codegen(app, 'subsystem', 'install', 'events'));
		commitBut(app, 'src/app.module.ts');
		passes(codegen(app, 'subsystem', 'install', 'auth'));
		expect(read(app, 'src/app.module.ts')).not.toBe(before);
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain('src/app.module.ts');
	});

	test('project init, then entity new', () => {
		const app = temp();
		for (const [file, content] of Object.entries(PROJECT)) {
			if (file !== 'codegen.config.yaml') write(app, file, content);
		}
		git(app, 'init', '-q');
		commit(app);
		passes(codegen(app, 'project', 'init', '--yes', '--runtime', 'vendored'));
		expect(git(app, 'status', '--porcelain', '--', 'src')).not.toBe('');
		grantEverything(app);
		passes(entities(app));
	});
});

/** What somebody does while a run is going: `act` as soon as `file` is there. Resolves with the run's exit code. */
async function during(app: string, args: readonly string[], file: string, act: () => void): Promise<number> {
	const run = spawn('bun', [CLI, ...args, '--cwd', app], { cwd: app, stdio: 'ignore' });
	const ended = new Promise<number>((done) => run.on('exit', (code) => done(code ?? -1)));
	while (!fs.existsSync(path.join(app, file))) {
		if (run.exitCode !== null) throw new Error(`the run ended without writing ${file}`);
		await new Promise((wake) => setTimeout(wake, 20));
	}
	act();
	expect(run.exitCode).toBeNull();
	return ended;
}

describe('what somebody saves while a run is going stays theirs', () => {
	const USER_SERVICE = 'src/modules/users/user.service.ts';
	const OWN_NEW = 'src/modules/tags/tag.service.ts';
	const ALL = ['entity', 'new', '--all'];

	test('an edit of a generated file, right after the run wrote it', async () => {
		const { app } = project();
		const edit = () => fs.appendFileSync(path.join(app, SERVICE), '// saved meanwhile\n');
		expect(await during(app, ALL, USER_SERVICE, edit)).toBe(0);
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain(SERVICE);
		expect(read(app, SERVICE)).toContain('// saved meanwhile');
	});

	test('a file of their own at a path the run does not write', async () => {
		const { app } = project();
		expect(await during(app, ALL, USER_SERVICE, () => write(app, OWN_NEW, OWN))).toBe(0);
		write(app, 'entities/tag.yaml', 'entity:\n  name: tag\n  plural: tags\nfields:\n  label:\n    type: string\n');
		grantEverything(app);
		for (const flags of [[], ['--force']]) {
			expect(entities(app, ...flags).code).toBe(1);
			expect(read(app, OWN_NEW)).toBe(OWN);
		}
	});

	/** The command, its first new file, and what has run and been committed before it. */
	const COMMANDS: [string[], string, boolean][] = [
		[['junction', 'new', '--all'], 'src/modules/note-users', true],
		[['subsystem', 'install', 'events'], 'src/shared/subsystems/events', false],
	];
	for (const [args, first, generated] of COMMANDS) {
		test(`${args.slice(0, 2).join(' ')}`, async () => {
			const { app } = project();
			if (args[0] === 'subsystem') {
				configure(app, 'runtime: vendored\npaths:\n  entities: entities\n');
				commit(app);
			}
			if (generated) {
				passes(entities(app));
				commit(app);
			}
			expect(await during(app, args, first, () => write(app, OWN_NEW, OWN))).toBe(0);
			const res = entities(app);
			expect(res.code).toBe(1);
			expect(res.out).toContain(OWN_NEW);
		});
	}
});

describe('an edited file outside the backend folders', () => {
	const FRONTEND = 'codegen.config.yaml';
	const withFrontend = () => {
		const made = project();
		configure(made.app, 'paths:\n  entities: entities\ngenerate:\n  frontend: true\n');
		commit(made.repo);
		return made;
	};
	const client = (repo: string) => {
		const record = JSON.parse(read(repo, '.git/codegen/written.json')) as Record<string, string>;
		const found = Object.keys(record).find((f) => f.endsWith('generated/request.ts'));
		expect(found).toBeDefined();
		return found!;
	};

	test('a generated frontend file edited by hand stops the run, and --force writes over it', () => {
		const { repo, app } = withFrontend();
		passes(entities(app));
		passes(entities(app));
		const file = client(repo);
		fs.appendFileSync(path.join(app, file), '// by hand\n');
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain(file);
		expect(read(app, file)).toContain('// by hand');
		passes(entities(app, '--force'));
		expect(read(app, file)).not.toContain('// by hand');
	});

	test('one git ignores does not stop a run on its banner', () => {
		const { repo, app } = withFrontend();
		passes(entities(app));
		write(app, '.gitignore', `${path.dirname(path.dirname(client(repo)))}/\n`);
		commit(app);
		fs.rmSync(path.join(repo, '.git/codegen'), { recursive: true, force: true });
		passes(entities(app));
	});
});

describe('the codemods, then entity new', () => {
	for (const codemod of ['upgrade-auth', 'upgrade-openapi']) {
		test(`project ${codemod}`, () => {
			const { app } = project();
			write(app, 'src/app.module.ts', "import { Module } from '@nestjs/common';\n\n@Module({ imports: [] })\nexport class AppModule {}\n");
			write(app, 'src/main.ts', "import { NestFactory } from '@nestjs/core';\nimport { AppModule } from './app.module';\n\nasync function bootstrap() {\n\tconst app = await NestFactory.create(AppModule);\n\tawait app.listen(3000);\n}\nbootstrap();\n");
			commit(app);
			const before = read(app, 'src/app.module.ts') + read(app, 'src/main.ts');
			const res = spawnSync('bun', [CLI, 'project', codemod, '--path', app], { encoding: 'utf8', cwd: app });
			passes({ code: res.status ?? -1, out: `${res.stdout}\n${res.stderr}` });
			expect(read(app, 'src/app.module.ts') + read(app, 'src/main.ts')).not.toBe(before);
			passes(entities(app));
		});
	}
});

describe('a file of theirs that a command puts back as it was', () => {
	test('is not recorded, banner or not', () => {
		const { app } = project();
		const file = path.join(app, 'src/generated/relations.ts');
		passes(entities(app));
		commit(app);
		fs.appendFileSync(file, '// by hand\n');
		const ctx = { cwd: app, config: { paths: { entities: 'entities' } } } as unknown as Context;
		const run = trackWrites(ctx);
		writeRecorded(file, fs.readFileSync(file, 'utf8'));
		run.remember();
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain('src/generated/relations.ts');
		expect(read(app, 'src/generated/relations.ts')).toContain('// by hand');
	});
});

describe('ACCESS.md has a banner too', () => {
	const DOC = 'src/generated/ACCESS.md';

	test('a generated folder git ignores, on the first run with no record', () => {
		const { repo, app } = project();
		write(app, '.gitignore', 'src/generated/\n');
		commit(app);
		passes(entities(app));
		commit(app);
		fs.rmSync(path.join(repo, '.git/codegen'), { recursive: true });
		passes(entities(app));
	});

	test('--force writes over an edited one', () => {
		const { app } = project();
		passes(entities(app));
		fs.appendFileSync(path.join(app, DOC), 'by hand\n');
		passes(entities(app, '--force'));
		expect(read(app, DOC)).not.toContain('by hand');
	});
});

describe('codegen knows a git-ignored file of its own by its banner, on the first run with no record', () => {
	const PATTERN_STACK = 'paths:\n  entities: entities\ntarget: { database: postgres, orm: drizzle, wiring: pattern-stack }\n';
	const SQLITE = 'paths:\n  entities: entities\ntarget: { database: sqlite, orm: drizzle }\n';

	/** A project of one entity on `config`, with `ignore` in its `.gitignore`. */
	const ignoring = (config: string, ignore: string) => {
		const { repo, app } = project();
		for (const f of ['junctions', 'entities/user.yaml', 'entities/authorship.yaml']) fs.rmSync(path.join(app, f), { recursive: true });
		write(app, 'codegen.config.yaml', config);
		grantEverything(app);
		write(app, '.gitignore', `${ignore}\n`);
		commit(repo);
		return { repo, app };
	};
	const forget = (repo: string) => fs.rmSync(path.join(repo, '.git/codegen'), { recursive: true });

	test.each([
		['.env.example', PATTERN_STACK, '.env.example', '# from an earlier run\n'],
		['the DDL of a SQLite table', SQLITE, 'src/modules/notes/note.sql', '-- from an earlier run\n'],
	])('%s', (_what, config, file, line) => {
		const { repo, app } = ignoring(config, file);
		passes(entities(app));
		commit(repo);
		forget(repo);
		fs.appendFileSync(path.join(app, file), line);
		passes(entities(app));
		expect(read(app, file)).not.toContain('from an earlier run');
	});

	test('the barrels `project init` writes', () => {
		const { repo, app } = ignoring(PROJECT['codegen.config.yaml'] ?? '', 'src/generated/');
		fs.rmSync(path.join(app, 'codegen.config.yaml'));
		commit(repo);
		passes(codegen(app, 'project', 'init', '--yes', '--runtime', 'vendored'));
		grantEverything(app);
		commit(repo);
		forget(repo);
		passes(entities(app));
	});

	test('a `.env.example` the project wrote is left as it is', () => {
		const { app } = ignoring(PATTERN_STACK, '.env.example');
		write(app, '.env.example', 'MINE=1\n');
		passes(entities(app));
		expect(read(app, '.env.example')).toBe('MINE=1\n');
	});
});

describe('a .git folder and no git to run', () => {
	/** A PATH with what a run needs, and no git. */
	const without = (app: string, ...flags: string[]) => {
		const bin = temp();
		fs.symlinkSync(process.execPath, path.join(bin, 'bun'));
		fs.symlinkSync(process.execPath, path.join(bin, 'bunx'));
		const res = spawnSync(process.execPath, [CLI, 'entity', 'new', '--all', ...flags, '--cwd', app], {
			encoding: 'utf8',
			cwd: app,
			env: { ...process.env, PATH: bin },
		});
		return { code: res.status ?? -1, out: `${res.stdout}\n${res.stderr}` };
	};

	test('stops, and says so', () => {
		const { app } = project();
		const res = without(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain('git could not be run');
		expect(res.out).toContain('--force');
		expect(fs.existsSync(path.join(app, 'src'))).toBe(false);
	});

	test('subsystem install stops the same way, and --force goes on', () => {
		const { app } = project();
		write(app, 'codegen.config.yaml', 'runtime: vendored\npaths:\n  entities: entities\n');
		const bin = temp();
		fs.symlinkSync(process.execPath, path.join(bin, 'bun'));
		fs.symlinkSync(process.execPath, path.join(bin, 'bunx'));
		const install = (...flags: string[]) => {
			const res = spawnSync(process.execPath, [CLI, 'subsystem', 'install', 'events', ...flags, '--cwd', app], {
				encoding: 'utf8',
				cwd: app,
				env: { ...process.env, PATH: bin },
			});
			return { code: res.status ?? -1, out: `${res.stdout}\n${res.stderr}` };
		};
		const res = install();
		expect(res.code).toBe(1);
		expect(res.out).toContain('git could not be run');
		expect(res.out).toContain('--force');
		expect(res.out).not.toContain('Internal Error');
		expect(fs.existsSync(path.join(app, 'src'))).toBe(false);
		passes(install('--force'));
	});

	test('--force goes on, and says nothing could be checked', () => {
		const { app } = project();
		const res = without(app, '--force');
		expect({ code: res.code, out: res.code ? res.out : '' }).toEqual({ code: 0, out: '' });
		expect(res.out).toContain('nothing could be checked');
	});
});

describe('a repository inside the app', () => {
	/** `src/modules` as a submodule, with one committed file of its own. */
	const withSubmodule = () => {
		const origin = temp();
		write(origin, 'README.md', 'modules\n');
		git(origin, 'init', '-q');
		commit(origin);
		const { app } = project();
		git(app, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', origin, 'src/modules');
		commit(app);
		return app;
	};

	test('an own file in a submodule is never written over', () => {
		const app = withSubmodule();
		write(app, SERVICE, OWN);
		for (const flags of [[], ['--force']]) {
			const res = entities(app, ...flags);
			expect(res.code).toBe(1);
			expect(res.out).toContain(SERVICE);
			expect(read(app, SERVICE)).toBe(OWN);
		}
	});

	test('what codegen wrote in a submodule is its own', () => {
		const app = withSubmodule();
		passes(entities(app));
		passes(junctions(app));
	});
});

describe('when git or the record cannot be read', () => {
	test('a failing git status stops the run', () => {
		const { repo, app } = project();
		fs.writeFileSync(path.join(repo, '.git', 'index'), 'broken');
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain('git status');
		expect(fs.existsSync(path.join(app, 'src'))).toBe(false);
	});

	test('a repository git cannot open stops the run', () => {
		const { app } = project();
		fs.rmSync(path.join(app, '.git'), { recursive: true });
		write(app, '.git', 'gitdir: /nowhere\n');
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain('git rev-parse failed');
		expect(fs.existsSync(path.join(app, 'src'))).toBe(false);
	});

	test('templates that cannot be rendered dry stop the run, with something to protect', async () => {
		const { app } = project();
		write(app, SERVICE, OWN);
		const ctx = { cwd: app, config: null, configPath: null } as unknown as Context;
		const planned = { files: [], renders: [{ generator: 'no-such', action: 'new', cwd: app }] };
		expect(guardOutput(ctx, 'entity new', { force: true, planned })).toBeNull();
	});

	test('a broken record passes no file, and says so', () => {
		const { repo, app } = project();
		passes(entities(app));
		write(repo, '.git/codegen/written.json', '{ not json');
		const res = entities(app);
		expect(res.code).toBe(1);
		expect(res.out).toContain('written.json');
		expect(res.out).toContain('Uncommitted changes');
	});

	test('a record that cannot be written is said, and the run goes on', () => {
		const { repo, app } = project();
		write(repo, '.git/codegen', 'a file where the folder goes');
		const res = entities(app);
		passes(res);
	});
});
