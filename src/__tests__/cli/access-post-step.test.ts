/**
 * The access post-step at the command level (ACCESS-1): what `entity new` and `junction new` exit with, print and
 * carry in `--json` when the access declarations are wrong (an error: neither file is written) or incomplete (a
 * warning: both are written). Each test runs the real command on a small project and asserts the subject (the grant,
 * the permission), the exit code and the files, so deleting the step's `ok` from an exit code fails one of them.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import entityNoun from '../../cli/commands/entity.js';
import junctionNoun from '../../cli/commands/junction.js';
import { setJsonMode } from '../../cli/ui/json.js';
import type { AccessStepReport } from '../../cli/shared/project-access.js';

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
function mkProject(opts: { extraGrant?: string; outside?: boolean; withJunction?: boolean; wiring?: 'pattern-stack' } = {}): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'access-post-step-'));
	tempDirs.push(root);
	fs.writeFileSync(
		path.join(root, 'codegen.config.yaml'),
		'paths:\n  entities: entities\n' +
			(opts.wiring ? `target:\n  database: postgres\n  orm: drizzle\n  wiring: ${opts.wiring}\n  http: none\n` : '') +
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
const accessOf = (out: string) => (JSON.parse(out) as { access: AccessStepReport }).access;

describe('entity new', () => {
	test('a grant that names nothing fails the run, says why in --json, and writes neither file', async () => {
		const root = mkProject({ extraGrant: TYPO });
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		const access = accessOf(out);
		expect(access.error).toContain("access.roles.member.grants[1]: grants on the entity 'tsak', which does not exist");
		expect(access.files).toEqual([]);
		expect(fs.existsSync(generated(root).permissions)).toBe(false);
		expect(fs.existsSync(generated(root).doc)).toBe(false);
	}, 120_000);

	test('a permission no role is granted is one warning line; the run passes and writes both files', async () => {
		const root = mkProject({ outside: true });
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(0);
		expect(out).toContain('access: 4 warnings (tag.read, tag.create, tag.update, tag.delete)');
		expect(fs.readFileSync(generated(root).permissions, 'utf-8')).toContain("'tag.delete',");
		expect(fs.existsSync(generated(root).doc)).toBe(true);
	}, 120_000);

	test('--json carries the warnings and the files written', async () => {
		const root = mkProject({ outside: true });
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(0);
		const access = accessOf(out);
		expect(access.error).toBeNull();
		expect(access.files).toEqual([generated(root).permissions, generated(root).doc]);
		expect(access.warnings.map((w) => [w.severity, w.rule, w.at])).toEqual([
			['warning', 'coverage', 'tag.read'],
			['warning', 'coverage', 'tag.create'],
			['warning', 'coverage', 'tag.update'],
			['warning', 'coverage', 'tag.delete'],
		]);
	}, 120_000);

	test('a dry run predicts the exit code and says why in --json, writing nothing', async () => {
		const root = mkProject({ extraGrant: TYPO });
		const { code, out } = await run(['entity', 'new', '--all', '--dry-run', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(accessOf(out).error).toContain("the entity 'tsak'");
		expect(fs.existsSync(generated(root).permissions)).toBe(false);
	}, 120_000);

	test('under pattern-stack wiring, a dry run that fails on access still prints its payload', async () => {
		const root = mkProject({ extraGrant: TYPO, wiring: 'pattern-stack' });
		const { code, out } = await run(['entity', 'new', '--all', '--dry-run', '--json', '--cwd', root]);
		expect(code).toBe(1);
		const payload = JSON.parse(out) as { wiring: string; access: AccessStepReport };
		expect(payload.wiring).toBe('pattern-stack');
		expect(payload.access.error).toContain("the entity 'tsak'");
	}, 120_000);
});

describe('junction new', () => {
	test("a grant that names nothing fails the run and says why in --json; a dry run predicts it", async () => {
		const root = mkProject({ withJunction: true });
		expect((await run(['entity', 'new', '--all', '--force', '--cwd', root])).code).toBe(0);
		// The access declarations go wrong after the entities were generated.
		fs.appendFileSync(path.join(root, 'codegen.config.yaml'), TYPO);
		const planned = await run(['junction', 'new', '--all', '--dry-run', '--json', '--cwd', root]);
		expect(planned.code).toBe(1);
		expect(accessOf(planned.out).error).toContain("the entity 'tsak'");
		const real = await run(['junction', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(real.code).toBe(1);
		expect(accessOf(real.out).error).toContain("the entity 'tsak'");
	}, 180_000);

	test("the junction's methods on its parents are gated by their permissions, so its run passes clean", async () => {
		const root = mkProject({ withJunction: true });
		expect((await run(['entity', 'new', '--all', '--force', '--cwd', root])).code).toBe(0);
		const { code, out } = await run(['junction', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(0);
		expect(accessOf(out)).toMatchObject({ error: null, warnings: [] });
	}, 180_000);
});
