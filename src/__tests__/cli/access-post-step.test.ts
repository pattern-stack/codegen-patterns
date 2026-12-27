/**
 * The access step at the command level (ACCESS-1): what `entity new` and `junction new` exit with, print and carry in
 * `--json` when the access declarations are wrong or incomplete, or can't be derived at all: the pre-flight stops the run,
 * and nothing is written (ACCESS-2c-1). Each test runs the real command on a small project and asserts the subject (the
 * grant, the permission), the exit code and the files.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import entityNoun from '../../cli/commands/entity.js';
import junctionNoun from '../../cli/commands/junction.js';
import { setJsonMode } from '../../cli/ui/json.js';
import { applyAccessEdits } from '../../cli/shared/access-edit.js';
import type { AccessStepReport } from '../../cli/shared/project-access.js';
import type { RejectionEntry } from '../../cli/shared/run-rejections.js';

const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

const entityYaml = (name: string, context: string | null) =>
	`entity:\n  name: ${name}\n  plural: ${name}s\n${context ? `  context: ${context}\n` : ''}fields:\n  title:\n    type: string\n    required: true\n`;

/** The grant every test starts from: the `work` context, every built-in action. */
const GRANT = '        - { context: work, actions: [read, create, update, delete] }\n';

/**
 * A project of two entities in `work`, and a junction between them when `withJunction`. `extraGrant` is one more
 * grant line for the one role; `outside` puts `tag` in no context, so its permissions are granted to no role.
 */
function mkProject(opts: { extraGrant?: string; outside?: boolean; withJunction?: boolean; wiring?: 'pattern-stack'; target?: 'sqlite' } = {}): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'access-post-step-'));
	tempDirs.push(root);
	fs.writeFileSync(
		path.join(root, 'codegen.config.yaml'),
		'paths:\n  entities: entities\n' +
			(opts.wiring ? `target:\n  database: postgres\n  orm: drizzle\n  wiring: ${opts.wiring}\n  http: none\n` : '') +
			(opts.target ? `target:\n  database: ${opts.target}\n  orm: drizzle\n` : '') +
			'contexts:\n  work:\n    grant_children_automatically: true\n' +
			'access:\n  roles:\n    member:\n      about: Does the work.\n      grants:\n' +
			GRANT +
			(opts.extraGrant ?? ''),
	);
	fs.mkdirSync(path.join(root, 'entities'));
	fs.writeFileSync(path.join(root, 'entities', 'post.yaml'), entityYaml('post', 'work'));
	fs.writeFileSync(path.join(root, 'entities', 'tag.yaml'), entityYaml('tag', opts.outside ? null : 'work'));
	if (opts.withJunction) {
		fs.mkdirSync(path.join(root, 'junctions'));
		fs.writeFileSync(path.join(root, 'junctions', 'post_tag.yaml'), 'pattern: Junction\nbetween: [post, tag]\n');
	}
	return root;
}

const TYPO = '        - { entity: tsak, actions: [read] }\n';

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of [...entityNoun.commandClasses, ...junctionNoun.commandClasses]) cli.register(Cls);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	const orig = { write: process.stdout.write.bind(process.stdout), log: console.log, warn: console.warn, error: console.error };
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	console.log = push;
	console.warn = push;
	console.error = push;
	try {
		const code = await cli.run(argv);
		return { code, out: chunks.join('') };
	} finally {
		process.stdout.write = orig.write;
		console.log = orig.log;
		console.warn = orig.warn;
		console.error = orig.error;
	}
}

const generated = (root: string) => ({
	permissions: path.join(root, 'src/generated/permissions.ts'),
	doc: path.join(root, 'src/generated/ACCESS.md'),
});
/** Every file of the project, by its path, with its bytes. */
const tree = (root: string) =>
	Object.fromEntries(
		fs
			.readdirSync(root, { recursive: true, encoding: 'utf8' })
			.filter((f) => fs.statSync(path.join(root, f)).isFile())
			.sort()
			.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf-8')]),
	);
const accessOf = (out: string) => (JSON.parse(out) as { access: AccessStepReport }).access;
/** Why the run stopped before it wrote anything, as `--json` carries it. */
const stopOf = (out: string) => {
	const payload = JSON.parse(out) as { stopped: string; failed: RejectionEntry[] };
	expect(payload.stopped).toBe('pre-flight');
	expect(payload.failed).toHaveLength(1);
	return payload.failed[0]!;
};
const refusalOf = (out: string) => stopOf(out).details.join('\n');

describe('entity new', () => {
	test('a grant that names nothing stops the run, says why in --json, and writes nothing', async () => {
		const root = mkProject({ extraGrant: TYPO });
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(refusalOf(out)).toContain("access.roles.member.grants[1]: grants on the entity 'tsak', which does not exist");
		expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
	}, 120_000);

	test('a permission no role is granted stops the run before a file is written, and says what to paste', async () => {
		const root = mkProject({ outside: true });
		const before = tree(root);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('access: no role is granted these, so nobody could use them:\n\n  tag.read, tag.create, tag.update, tag.delete\n');
		expect(out).toContain('nothing was written.');
		expect(out).toContain('        - { entity: tag, actions: [read, create, update, delete] }\n');
		expect(tree(root)).toEqual(before);
	}, 120_000);

	test('it is over the whole set: one entity that is fine is not generated beside one that is not', async () => {
		const root = mkProject({ outside: true });
		const before = tree(root);
		const { code, out } = await run(['entity', 'new', 'entities/post.yaml', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('  tag.read, tag.create, tag.update, tag.delete\n');
		expect(tree(root)).toEqual(before);
	}, 120_000);

	test('--json carries the edit, and the project generates with it made', async () => {
		const root = mkProject({ outside: true });
		const stopped = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(stopped.code).toBe(1);
		const { fix } = stopOf(stopped.out);
		expect(fix!.grant.map((a) => [a.under, a.roles])).toEqual([['access.roles.member.grants', ['member']]]);
		const config = path.join(root, 'codegen.config.yaml');
		fs.writeFileSync(config, applyAccessEdits(fs.readFileSync(config, 'utf-8'), fix!.grant.map((a) => a.edit!)));
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(0);
		expect(accessOf(out)).toEqual({ warnings: [], files: [generated(root).permissions, generated(root).doc] });
		expect(fs.readFileSync(generated(root).permissions, 'utf-8')).toContain("'tag.delete': ['tenant'],");
	}, 240_000);

	test('a definition that does not load is said, not the access table that cannot be derived without it', async () => {
		const root = mkProject({ outside: true });
		fs.writeFileSync(path.join(root, 'entities', 'broken.yaml'), 'entity:\n  name: Broken Name\n');
		const before = tree(root);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('broken.yaml');
		expect(out).not.toContain('no role is granted');
		expect(tree(root)).toEqual(before);
	}, 120_000);

	// The table can't be derived over these, so what is ungranted can't be either: going on would write services that nobody
	// has decided anything about.
	const FAMILY = {
		'asset.yaml': entityYaml('asset', 'work').replace('fields:\n', 'discriminator: kind\naccess: { grant_children_automatically: false }\napi: { includes: { find_by_id: { max_depth: 1, paths: [image] } } }\nfields:\n  kind: { type: enum, choices: [image, upload], required: true }\n'),
		'image.yaml': entityYaml('image', 'work').replace('fields:\n', 'inherits: asset\nfields:\n').replace('  title:', '  caption:'),
	};
	test.each([
		['an include that names no relation', { 'note.yaml': `${entityYaml('note', 'work')}relationships: { post: { type: belongs_to, target: post, foreign_key: post_id } }\napi: { includes: { find_by_id: { max_depth: 1, paths: [invoce] } } }\n` }, "'invoce' names no relation"],
		['an include from a base to a kind it keeps apart', FAMILY, 'reads the image itself'],
		["a pattern that isn't there", { 'note.yaml': entityYaml('note', 'work').replace('  plural: notes\n', '  plural: notes\n  pattern: Nope\n') }, 'Nope'],
	] as [string, Record<string, string>, string][])('%s stops the run before a file is written, and is named', async (_what, files, says) => {
		const root = mkProject({ outside: true });
		for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'entities', name), text);
		const before = tree(root);
		for (const flags of [[], ['--dry-run']]) {
			const { code, out } = await run(['entity', 'new', '--all', '--force', ...flags, '--cwd', root]);
			expect(code).toBe(1);
			expect(out).toContain(says);
			expect(tree(root)).toEqual(before);
		}
	}, 240_000);

	test('a file outside the entities folder is refused: it would have a service and be in no table', async () => {
		const root = mkProject();
		fs.mkdirSync(path.join(root, 'drafts'));
		fs.writeFileSync(path.join(root, 'drafts', 'secret.yaml'), entityYaml('secret', 'work'));
		const before = tree(root);
		const { code, out } = await run(['entity', 'new', path.join(root, 'drafts', 'secret.yaml'), '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('drafts/secret.yaml is not an entity file under entities/');
		expect(tree(root)).toEqual(before);
	}, 120_000);

	test('a storage-only target has no services, so no table: a permission nobody has does not stop it', async () => {
		const root = mkProject({ outside: true, target: 'sqlite' });
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(out).not.toContain('no role is granted');
		expect(code).toBe(0);
	}, 120_000);

	test('a dry run predicts the exit code and says why in --json, writing nothing', async () => {
		const root = mkProject({ extraGrant: TYPO });
		const { code, out } = await run(['entity', 'new', '--all', '--dry-run', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(refusalOf(out)).toContain("the entity 'tsak'");
		expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
	}, 120_000);

	test('under pattern-stack wiring too', async () => {
		const root = mkProject({ extraGrant: TYPO, wiring: 'pattern-stack' });
		const { code, out } = await run(['entity', 'new', '--all', '--dry-run', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(refusalOf(out)).toContain("the entity 'tsak'");
	}, 120_000);
});

describe('junction new', () => {
	test("a grant that names nothing fails the run and says why in --json; a dry run predicts it", async () => {
		const root = mkProject({ withJunction: true });
		expect((await run(['entity', 'new', '--all', '--force', '--cwd', root])).code).toBe(0);
		// The access declarations go wrong after the entities were generated.
		fs.appendFileSync(path.join(root, 'codegen.config.yaml'), TYPO);
		const before = tree(root);
		const planned = await run(['junction', 'new', '--all', '--dry-run', '--json', '--cwd', root]);
		expect(planned.code).toBe(1);
		expect(refusalOf(planned.out)).toContain("the entity 'tsak'");
		const real = await run(['junction', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(real.code).toBe(1);
		expect(refusalOf(real.out)).toContain("the entity 'tsak'");
		expect(tree(root)).toEqual(before);
	}, 180_000);

	test("the junction's methods on its parents are gated by their permissions, so its run passes clean", async () => {
		const root = mkProject({ withJunction: true });
		expect((await run(['entity', 'new', '--all', '--force', '--cwd', root])).code).toBe(0);
		const { code, out } = await run(['junction', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(0);
		expect(accessOf(out)).toMatchObject({ warnings: [] });
	}, 180_000);
});
