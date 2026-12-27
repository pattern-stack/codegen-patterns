/**
 * `--json` never fails in silence (CLI-2 §3, #889). The real CLI, one failing command at a time: a non-zero exit under
 * `--json` prints exactly one JSON document, and its `error` is the reason text mode gives.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'json-failures-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let made = 0;
function project(files: Record<string, string> = {}, config = 'runtime: package\n'): string {
	const dir = path.join(temp, `app-${++made}`);
	fs.mkdirSync(dir, { recursive: true });
	for (const [rel, text] of Object.entries({ 'codegen.config.yaml': config, ...files })) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	}
	return dir;
}

function codegen(cwd: string, ...args: string[]): { code: number | null; stdout: string; stderr: string; out: string } {
	return codegenWith({}, cwd, ...args);
}
function codegenWith(env: Record<string, string>, cwd: string, ...args: string[]): ReturnType<typeof codegen> {
	const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env } });
	return { code: status, stdout, stderr, out: stdout + stderr };
}

/** The one document on stdout, whole: a second one, or a line beside it, does not parse. */
const only = (stdout: string) => JSON.parse(stdout) as Record<string, unknown>;

const NOTE = 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n';

/** A command that fails, and a piece of the reason. No project has an entities folder unless it says so. */
const FAILURES: { args: string[]; command: string; why: string; files?: Record<string, string> }[] = [
	{ args: ['project', 'graph'], command: 'project graph', why: 'Entity directory not found' },
	{ args: ['entity', 'list'], command: 'entity list', why: 'Entities directory not found' },
	{ args: ['entity', 'validate'], command: 'entity validate', why: 'Directory not found' },
	{ args: ['project', 'inspect', '--kind', 'manifest'], command: 'project inspect', why: 'Directory not found' },
	{ args: ['project', 'inspect', '--kind', 'stats'], command: 'project inspect', why: 'Directory not found' },
	{ args: ['project', 'inspect', '--kind', 'suggestions', '--accept', 'x'], command: 'project inspect', why: 'Suggestion not found: x' },
	{ args: ['subsystem', 'install', 'nope'], command: 'subsystem install', why: 'nope' },
	{ args: ['subsystem', 'install', 'events', '--backend', 'nope'], command: 'subsystem install', why: 'nope' },
	{ args: ['junction', 'new', '--all'], command: 'junction new', why: 'No junction YAML files found' },
	{ args: ['relationship', 'new', '--all'], command: 'relationship new', why: 'No relationship YAML files found' },
	{ args: ['orchestration', 'gen', '--pattern', 'nope'], command: 'orchestration gen', why: "No orchestration pattern named 'nope'" },
	{ args: ['entity', 'new'], command: 'entity new', why: 'Missing YAML path' },
	{ args: ['nope'], command: 'nope', why: 'Extraneous positional argument' },
	{ args: ['entity', 'nope'], command: 'entity nope', why: 'nope' },
	{ args: ['entity', 'validate', '--nope'], command: 'entity validate', why: '--nope' },
];

describe('a command that fails says so in --json', () => {
	for (const { args, command, why, files } of FAILURES) {
		test(args.join(' '), () => {
			const dir = project(files);
			const text = codegen(dir, ...args);
			expect(text.code).not.toBe(0);
			expect(text.out).toContain(why);

			const json = codegen(dir, ...args, '--json');
			expect(json.code).toBe(text.code);
			expect(only(json.stdout)).toEqual({ command, status: 'error', error: expect.stringContaining(why) });
		}, 30_000);
	}

	test('a config that does not parse: the keys it refuses, no stack and no colour', () => {
		const dir = project({}, 'nonsense: true\n');
		const { code, stdout } = codegen(dir, 'entity', 'validate', '--json');
		expect(code).toBe(1);
		const { error } = only(stdout) as { error: string };
		expect(error).toContain('nonsense');
		expect(error).not.toMatch(/\n\s+at |\u001b/);
	}, 30_000);

	test('--format json is JSON mode too', () => {
		const { code, stdout } = codegen(project(), 'entity', 'list', '--format', 'json');
		expect(code).toBe(1);
		expect(only(stdout)).toMatchObject({ command: 'entity list', status: 'error' });
	}, 30_000);

	test('--help is still help', () => {
		const { code, stdout } = codegen(project(), 'entity', 'validate', '--help', '--json');
		expect(code).toBe(0);
		expect(stdout).toContain('--strict');
	}, 30_000);
});

describe('a command that prints its own payload prints no other', () => {
	const invalid = { 'entities/note.yaml': NOTE, 'entities/bad.yaml': 'entity:\n  name: bad\n' };

	test('project inspect analyze and stats: their document, exit 1', () => {
		const dir = project(invalid);
		for (const kind of ['analyze', 'stats']) {
			const { code, stdout } = codegen(dir, 'project', 'inspect', '--kind', kind, '--json');
			expect(code).toBe(1);
			expect(only(stdout)).toMatchObject({ isValid: false });
		}
	}, 30_000);

	test('project inspect doc: the markdown in a payload, or the file it went to', () => {
		const dir = project(invalid);
		const { code, stdout } = codegen(dir, 'project', 'inspect', '--kind', 'doc', '--json');
		expect(code).toBe(1);
		expect(only(stdout)).toMatchObject({ command: 'project inspect', kind: 'doc', isValid: false, markdown: expect.stringContaining('note') });

		const file = path.join(dir, 'domain.md');
		const written = codegen(dir, 'project', 'inspect', '--kind', 'doc', '--json', '--output', file);
		expect(written.code).toBe(1);
		expect(only(written.stdout)).toMatchObject({ command: 'project inspect', kind: 'doc', isValid: false, output: file });
		expect(fs.readFileSync(file, 'utf8')).toContain('note');
	}, 30_000);

	test('a refused entity new: the reasons are on stderr too', () => {
		const { code, stdout, stderr } = codegen(project(invalid), 'entity', 'new', '--all', '--json');
		expect(code).toBe(1);
		expect(only(stdout)).toMatchObject({ command: 'entity new', stopped: 'pre-flight' });
		expect(stderr).toContain('bad.yaml — ');
	}, 30_000);

	test('an error its payload leaves out is on stderr, never dropped', () => {
		const dir = project();
		const script = path.join(dir, 'said.ts');
		const src = path.resolve(import.meta.dir, '../../cli');
		fs.writeFileSync(
			script,
			`import { createRequire } from 'node:module';
const { Cli, Command, Option } = createRequire('${src}/')('clipanion');
const { runCli } = await import('${src}/run-cli.ts');
const { printJson } = await import('${src}/ui/json.ts');
const { printError } = await import('${src}/ui/output.ts');
class Half extends Command {
	static paths = [['half']];
	json = Option.Boolean('--json', false);
	async execute() { printError('the other half is missing'); printJson({ command: 'half' }); return 1; }
}
const cli = new Cli();
cli.register(Half);
process.exitCode = await runCli(cli, ['half', '--json']);
`,
		);
		const { status, stdout, stderr } = spawnSync('bun', [script], { cwd: dir, encoding: 'utf8' });
		expect(status).toBe(1);
		expect(only(stdout)).toEqual({ command: 'half' });
		expect(stderr).toBe('the other half is missing\n');
	}, 30_000);

	test('relationship new, when the relations manifest cannot be written: the reason, and no success', () => {
		const dir = project({
			// `tags` twice on note: its own, and the junction's.
			'entities/note.yaml': `${NOTE}relationships:\n  tags: { type: has_many, target: tag, foreign_key: note_id }\n`,
			'entities/tag.yaml':
				'entity:\n  name: tag\n  plural: tags\nfields:\n  note_id: { type: uuid, foreign_key: notes.id }\n' +
				'relationships:\n  note: { type: belongs_to, target: note, foreign_key: note_id }\n',
			'junctions/note_tag.yaml': 'pattern: Junction\nbetween: [note, tag]\n',
			'relationships/note_link.yaml': 'relationship:\n  name: note_link\n  from: note\n  to: note\n',
		});
		const { code, stdout } = codegen(dir, 'relationship', 'new', '--all', '--json');
		expect(code).toBe(1);
		expect(only(stdout)).toEqual({
			command: 'relationship new',
			status: 'error',
			file: null,
			error: expect.stringContaining('relation key collision'),
		});
	}, 60_000);

	test("a render that fails: Hygen's reason in the payload, and none of its lines before it", () => {
		// A folder where the entity's file goes.
		const dir = project({ 'entities/note.yaml': NOTE, 'src/modules/notes/note.entity.ts/x': '' });
		const { code, stdout } = codegen(dir, 'entity', 'new', '--all', '--json');
		expect(code).toBe(1);
		expect(only(stdout)).toMatchObject({
			command: 'entity new',
			failed: [{ name: 'note', message: expect.stringMatching(/^EISDIR.*note\.entity\.ts/) }],
		});
	}, 60_000);
});

describe('what Hygen says, under --json', () => {
	test('one that dies without a word of its own still leaves a reason, how it ended', () => {
		for (const [body, ended] of [
			['exit 3', /\(exit 3\)/],
			['kill -9 $$', /\((SIGKILL|exit 137)\)/],
			// What Linux's `sh` says of the one above, on stderr. It is said too, and is not the whole reason.
			['echo Killed >&2\nexit 137', /Killed[^]*\(exit 137\)/],
		] as const) {
			const dir = project({ 'entities/note.yaml': NOTE });
			const bin = path.join(dir, 'bin');
			fs.mkdirSync(bin);
			fs.writeFileSync(path.join(bin, 'bunx'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			const { code, stdout } = codegenWith({ PATH: `${bin}:${process.env.PATH}` }, dir, 'entity', 'new', '--all', '--json');
			expect(code).toBe(1);
			const { failed } = only(stdout) as { failed: { name: string; message: string }[] };
			expect(failed.map((f) => f.name)).toEqual(['note']);
			expect(failed[0]!.message).toMatch(ended);
			expect(failed[0]!.message).toContain('bunx --bun hygen entity new');
		}
	}, 60_000);

	test("a template's warning is on stderr, and the payload is alone on stdout", () => {
		const dir = project({
			'entities/owner.yaml': NOTE.replaceAll('note', 'owner'),
			'entities/note.yaml': `${NOTE}  owner_id: { type: uuid, foreign_key: owners.id }\nbehaviors: [soft_delete]\nrelationships:\n  owner: { type: belongs_to, target: owner, foreign_key: owner_id, on_delete: cascade }\n`,
		});
		const text = codegen(dir, 'entity', 'new', '--all');
		const warning = text.out.split('\n').find((line) => line.includes('soft_delete'));
		expect(warning).toBeDefined();
		const { code, stdout, stderr } = codegen(dir, 'entity', 'new', '--all', '--json');
		expect(code).toBe(0);
		expect(only(stdout)).toMatchObject({ command: 'entity new', failed: [] });
		expect(stderr).toContain(warning!);
	}, 60_000);
});

describe('uncommitted changes stop a command in JSON mode as in text mode', () => {
	const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });

	test("files an earlier install wrote stop the next one: it says they are codegen's, and what gets past it", () => {
		const dir = project({}, 'runtime: vendored\n');
		git(dir, 'init', '-q');
		git(dir, 'add', '-A');
		git(dir, 'commit', '-qm', 'empty');
		expect(codegen(dir, 'subsystem', 'install', 'events', '--json')).toMatchObject({ code: 0 });
		const stopped = codegen(dir, 'subsystem', 'install', 'bridge', '--json');
		expect(stopped.code).toBe(1);
		expect((only(stopped.stdout) as { error: string }).error).toMatch(/Uncommitted changes under .*subsystems\/bridge\. Codegen wrote the files.*Commit them, or pass --force/);
		git(dir, 'add', '-A');
		git(dir, 'commit', '-qm', 'events');
		expect(codegen(dir, 'subsystem', 'install', 'bridge', '--json')).toMatchObject({ code: 0 });
	}, 60_000);
	const EDIT = '\n// edited by hand\n';

	/** `setup` in a fresh repository, committed; then `file` edited; then `args`, which would overwrite or delete it. */
	const STOPS: { name: string; files: Record<string, string>; config?: string; setup: string[][]; file: string; args: string[] }[] = [
		{
			name: 'junction new',
			files: { 'entities/note.yaml': NOTE, 'entities/tag.yaml': NOTE.replaceAll('note', 'tag'), 'junctions/note_tag.yaml': 'pattern: Junction\nbetween: [note, tag]\n' },
			setup: [['entity', 'new', '--all']],
			file: 'src/generated/schema.ts',
			args: ['junction', 'new', '--all'],
		},
		{
			name: 'relationship new',
			files: { 'entities/note.yaml': NOTE, 'relationships/note_link.yaml': 'relationship:\n  name: note_link\n  from: note\n  to: note\n' },
			setup: [['entity', 'new', '--all']],
			file: 'src/generated/schema.ts',
			args: ['relationship', 'new', '--all'],
		},
		{ name: 'skills install', files: {}, setup: [['skills', 'install']], file: '.claude/skills/codegen/SKILL.md', args: ['skills', 'install'] },
		{
			name: 'subsystem install',
			files: {},
			config: 'runtime: vendored\n',
			setup: [['subsystem', 'install', 'cache']],
			file: 'src/shared/subsystems/cache/cache.protocol.ts',
			// Not whole any more, so a plain install finishes it: over the edit, but for the stop.
			args: ['subsystem', 'install', 'cache'],
		},
		{
			name: 'subsystem remove',
			files: {},
			config: 'runtime: vendored\n',
			setup: [['subsystem', 'install', 'cache']],
			file: 'src/shared/subsystems/cache/cache.protocol.ts',
			args: ['subsystem', 'remove', 'cache', '--yes'],
		},
	];

	for (const { name, files, config, setup, file, args } of STOPS) {
		test(name, () => {
			const dir = project(files, config);
			for (const s of setup) expect(codegen(dir, ...s)).toMatchObject({ code: 0 });
			git(dir, 'init', '-q');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'as generated');
			if (name === 'subsystem install') fs.rmSync(path.join(dir, 'src/shared/subsystems/cache/cache.module.ts'));
			fs.appendFileSync(path.join(dir, file), EDIT);

			const text = codegen(dir, ...args);
			expect(text.out).toContain('Uncommitted changes');
			expect(text.code).toBe(1);

			const json = codegen(dir, ...args, '--json');
			expect(json.code).toBe(1);
			// A render's stop lists every file (GIT-1); the other commands name them in the message only.
			const listed = name === 'junction new' || name === 'relationship new' ? { files: [file] } : {};
			expect(only(json.stdout)).toEqual({ command: name, status: 'error', error: expect.stringContaining('--force'), ...listed });
			expect(fs.readFileSync(path.join(dir, file), 'utf8')).toEndWith(EDIT);
		}, 120_000);
	}
});
