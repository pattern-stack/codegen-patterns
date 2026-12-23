/**
 * PART-3: the `relationship:` kind is gone, and a project that still has one is told, by file, what to write instead.
 *
 * The check is one of the definition-set checks, so no command that generates from the entities or checks them can pass over a
 * leftover file: `entity validate` used to exit 0 without reading the directory. Each case also asserts that nothing was
 * written.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import entityNoun from '../../cli/commands/entity.js';
import junctionNoun from '../../cli/commands/junction.js';
import projectNoun from '../../cli/commands/project.js';
import { setJsonMode } from '../../cli/ui/json.js';

const REPO = path.resolve(import.meta.dir, '../../..');
const tempDirs: string[] = [];
afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

const NOTE = 'entity:\n  name: note\n  plural: notes\nfields:\n  body:\n    type: string\n';
const USER = 'entity:\n  name: user\n  plural: users\nfields:\n  email:\n    type: string\n';
const LEFTOVER = '# who follows a note\nrelationship:\n  name: note_user\n  from: note\n  to: user\n';
/** A tab where YAML allows none: the file doesn't parse, and is still a leftover. */
const UNPARSEABLE = 'relationship:\n\tname: [note_user\n';

function mkProject(relationships: Record<string, string>): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'removed-kind-'));
	tempDirs.push(root);
	const write = (rel: string, body: string) => {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), body);
	};
	write('codegen.config.yaml', 'paths:\n  entities: entities\n');
	write('entities/note.yaml', NOTE);
	write('entities/user.yaml', USER);
	write('junctions/note_user_seen.yaml', 'pattern: Junction\nbetween: [note, user]\n');
	for (const [rel, body] of Object.entries(relationships)) write(path.join('relationships', rel), body);
	return root;
}

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const noun of [entityNoun, junctionNoun, projectNoun]) {
		for (const Cls of noun.commandClasses) cli.register(Cls);
	}
	const chunks: string[] = [];
	const push = (...args: unknown[]) => chunks.push(args.map(String).join(' ') + '\n');
	const orig = {
		write: process.stdout.write.bind(process.stdout),
		ewrite: process.stderr.write.bind(process.stderr),
		log: console.log,
		warn: console.warn,
		error: console.error,
	};
	const sink = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	process.stdout.write = sink;
	process.stderr.write = sink;
	console.log = push;
	console.warn = push;
	console.error = push;
	try {
		return { code: await cli.run(argv), out: chunks.join('') };
	} finally {
		process.stdout.write = orig.write;
		process.stderr.write = orig.ewrite;
		console.log = orig.log;
		console.warn = orig.warn;
		console.error = orig.error;
	}
}

const COMMANDS: string[][] = [
	['entity', 'new', '--all', '--dry-run'],
	['entity', 'new', '--all', '--force'],
	['junction', 'new', '--all', '--force'],
	['entity', 'validate'],
	['project', 'graph', '--json'],
	['project', 'surface', '--json'],
	['project', 'access', '--json'],
	['project', 'sync', '--json'],
	['project', 'inspect', '--kind', 'analyze', '--json'],
	['project', 'inspect', '--kind', 'manifest', '--json'],
];

describe('a leftover `relationships/*.yaml` stops every command that generates from the entities or checks them, by file', () => {
	for (const argv of COMMANDS) {
		test(argv.join(' '), async () => {
			const root = mkProject({ 'note_user.yaml': LEFTOVER, 'crm/broken.yml': UNPARSEABLE });
			const { code, out } = await run([...argv, '--cwd', root]);
			expect(code).toBe(1);
			expect(out).toContain('relationships/note_user.yaml');
			expect(out).toContain('relationships/crm/broken.yml');
			expect(out).toContain('a link is an entity');
			expect(out).toContain('write `tenant_scoped` and `user_tracking` as its ends have them');
			expect(out).toContain('consumer-skills/entities/links.md');
			expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
		});
	}

	test('`project graph` still has the graph of the rest, and an error for each file', async () => {
		const root = mkProject({ 'note_user.yaml': LEFTOVER, 'crm/broken.yml': UNPARSEABLE });
		const { out } = await run(['project', 'graph', '--json', '--cwd', root]);
		const payload = JSON.parse(out) as { graph: { entities: object }; errors: { type: string; path: string }[] };
		expect(Object.keys(payload.graph.entities).sort()).toEqual(['note', 'user']);
		expect(payload.errors.map((e) => [e.type, path.relative(root, e.path)]).sort()).toEqual([
			['removed_relationship_file', 'relationships/crm/broken.yml'],
			['removed_relationship_file', 'relationships/note_user.yaml'],
		]);
	});

	test('one reason, and every file under it, beside what else is wrong', async () => {
		const root = mkProject({ 'note_user.yaml': LEFTOVER, 'crm/broken.yml': UNPARSEABLE });
		fs.writeFileSync(path.join(root, 'entities', 'tag.yaml'), 'entity:\n  name: tag\n  plural: 3\nfields: {}\n');
		const { out } = await run(['entity', 'new', '--all', '--json', '--cwd', root]);
		const { stopped, failed } = JSON.parse(out.slice(out.indexOf('{'))) as { stopped: string; failed: { name: string | null; message: string; details: string[] }[] };
		expect(stopped).toBe('pre-flight');
		expect(failed.map((f) => f.name)).toEqual(['tag.yaml', null]);
		expect(failed[1]!.message).toContain('a link is an entity');
		expect(failed[1]!.details).toEqual(['relationships/crm/broken.yml', 'relationships/note_user.yaml']);
	});

	test('a command that reads no entity runs', async () => {
		const { code, out } = await run(['project', 'settings', '--json', '--cwd', mkProject({ 'note_user.yaml': LEFTOVER })]);
		expect(out).not.toContain('a link is an entity');
		expect(code).toBe(0);
	});

	// The kind's own reader looked at the parsed root key, however it was written.
	const SPELLINGS: Record<string, string> = {
		'a quoted key': '"relationship":\n  name: note_user\n  from: note\n  to: user\n',
		'a flow mapping': '{ relationship: { name: note_user, from: note, to: user } }\n',
		'an indented root': '  relationship:\n    name: note_user\n    from: note\n    to: user\n',
		'a byte order mark': `\uFEFF${LEFTOVER.replace(/^#.*\n/, '')}`,
		'a quoted key in a file that does not parse': "'relationship':\n\tname: [note_user\n",
		'a flow mapping with a brace missing': '{ relationship: { name: note_user, from: note, to: user }\n',
		'a second document of its file': 'owner: docs\n---\nrelationship:\n  name: note_user\n  from: note\n  to: user\n',
	};
	for (const [how, text] of Object.entries(SPELLINGS)) {
		test(`however it is spelled: ${how}`, async () => {
			const { code, out } = await run(['entity', 'validate', '--cwd', mkProject({ 'note_user.yaml': text })]);
			expect(code).toBe(1);
			expect(out).toContain('relationships/note_user.yaml');
			expect(out).toContain('a link is an entity');
		});
	}

	test('what is no file is passed over: a dangling link, and a link to a folder named like one', async () => {
		const root = mkProject({ 'notes.yaml': 'owner: docs\n' });
		fs.symlinkSync(path.join(root, 'gone.yaml'), path.join(root, 'relationships', 'gone.yaml'));
		fs.mkdirSync(path.join(root, 'folder.yaml'));
		fs.symlinkSync(path.join(root, 'folder.yaml'), path.join(root, 'relationships', 'folder.yaml'));
		const { code, out } = await run(['entity', 'validate', '--cwd', root]);
		expect(out).not.toMatch(/Internal Error|ENOENT|EISDIR/);
		expect(code).toBe(0);
	});

	test.skipIf(process.getuid?.() === 0)('one that can’t be read stops the command with a sentence, not a stack', async () => {
		const root = mkProject({ 'locked.yaml': LEFTOVER });
		fs.chmodSync(path.join(root, 'relationships', 'locked.yaml'), 0o000);
		const { code, out } = await run(['entity', 'validate', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain("relationships/locked.yaml can't be read");
		expect(out).not.toMatch(/Internal Error|\n\s+at /);
	});

	for (const folder of ['relationships', 'relationships/crm']) {
		test.skipIf(process.getuid?.() === 0)(`a folder that can’t be read stops the command with a sentence too: ${folder}`, async () => {
			const root = mkProject({ 'crm/note_user.yaml': LEFTOVER });
			fs.chmodSync(path.join(root, folder), 0o000);
			const { code, out } = await run(['entity', 'validate', '--cwd', root]);
			fs.chmodSync(path.join(root, folder), 0o755);
			expect(code).toBe(1);
			expect(out).toContain(`${folder} can't be read (EACCES)`);
			expect(out).not.toMatch(/Internal Error|\n\s+at /);
		});
	}

	test('a YAML there that is not a relationship stops nothing', async () => {
		const root = mkProject({ 'notes.yaml': 'owner: docs\nabout: |\n  relationship: is a word\nnested:\n  relationship: { name: x }\n' });
		const { code, out } = await run(['entity', 'validate', '--cwd', root]);
		expect(out).not.toContain('a link is an entity');
		expect(code).toBe(0);
	});
});

test('no page an app gets still names the kind as one it could write', () => {
	const pages = path.join(REPO, 'consumer-skills');
	const named = (fs.readdirSync(pages, { recursive: true }) as string[])
		.filter((file) => file.endsWith('.md') && /first-class relationship/i.test(fs.readFileSync(path.join(pages, file), 'utf8')));
	expect(named).toEqual([]);
});

describe('a `relationship:` root key in an entity file', () => {
	test('is refused with the same text, whatever else the file says', async () => {
		const root = mkProject({});
		fs.writeFileSync(path.join(root, 'entities', 'note_user.yaml'), LEFTOVER);
		const { code, out } = await run(['entity', 'validate', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('note_user.yaml');
		expect(out).toContain('a link is an entity');
		expect(out).toContain('consumer-skills/entities/links.md');
	});

	test('`relationships/` inside the entities root is an ordinary folder', async () => {
		const root = mkProject({});
		fs.rmSync(path.join(root, 'entities'), { recursive: true });
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'paths:\n  entities: .\n');
		fs.rmSync(path.join(root, 'junctions'), { recursive: true });
		fs.mkdirSync(path.join(root, 'relationships'));
		fs.writeFileSync(path.join(root, 'relationships', 'note.yaml'), NOTE);
		const { out } = await run(['project', 'graph', '--json', '--cwd', root]);
		expect(Object.keys(JSON.parse(out).graph.entities)).toEqual(['note']);
	});
});

test('the page the refusal points at ships in the package', () => {
	expect(fs.existsSync(path.join(REPO, 'consumer-skills/entities/links.md'))).toBe(true);
	const files = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).files as string[];
	expect(files.some((f) => f.startsWith('consumer-skills'))).toBe(true);
});
