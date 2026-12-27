/**
 * A partial answer is reported as one (CLI-2 §4, #671). A definition that doesn't load, or a pattern file that can't be
 * registered, used to drop out of `project graph`, the manifest and `orchestration list` without a word, exit 0.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeEntityFilesHash } from '../../analyzer/manifest';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'partial-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const NOTE = 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n';
const BAD = 'entity:\n  name: tag\n  plural: tags\nfields:\n  title: { type: nonsense }\n';
const BROKEN_PATTERN = "throw new Error('exploded at import');\nexport {};\n";

let made = 0;
function project(files: Record<string, string> = {}): string {
	const dir = path.join(temp, `app-${++made}`);
	for (const [rel, text] of Object.entries({ 'codegen.config.yaml': 'runtime: package\n', 'entities/note.yaml': NOTE, ...files })) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	}
	return dir;
}
function codegen(cwd: string, ...args: string[]): { code: number | null; stdout: string; out: string } {
	const { status, stdout, stderr } = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
	return { code: status, stdout, out: stdout + stderr };
}

describe('project graph', () => {
	test('over a file that does not load: the graph of the rest, the file and its reason, exit 1', () => {
		const dir = project({ 'entities/tag.yaml': BAD });
		const { code, stdout } = codegen(dir, 'project', 'graph', '--json');
		const payload = JSON.parse(stdout) as { entities: number; graph: { entities: object }; errors: { path?: string; message: string }[] };
		expect(payload.entities).toBe(1);
		expect(JSON.stringify(payload.graph)).toContain('note');
		expect(payload.errors.every((e) => e.path === path.join(dir, 'entities/tag.yaml'))).toBe(true);
		expect(payload.errors.map((e) => e.message).join()).toContain("at 'fields.title.type'");
		expect(code).toBe(1);

		const file = path.join(dir, 'graph.json');
		const text = codegen(dir, 'project', 'graph', '--output', file);
		expect(text.out).toContain('tag.yaml');
		expect(text.out).toContain("at 'fields.title.type'");
		expect(text.code).toBe(1);
		expect(fs.existsSync(file)).toBe(true);
	}, 30_000);

	test('a pattern file that throws, and what the analysis finds, are errors too', () => {
		const dir = project({
			'src/patterns/broken.pattern.ts': BROKEN_PATTERN,
			'entities/tag.yaml': 'entity:\n  name: tag\n  plural: tags\nfields:\n  note_id: { type: uuid }\nrelationships:\n  ghost: { type: belongs_to, target: ghost, foreign_key: note_id }\n',
		});
		const { code, stdout } = codegen(dir, 'project', 'graph', '--json');
		const messages = (JSON.parse(stdout) as { errors: { message: string }[] }).errors.map((e) => e.message).join('\n');
		expect(messages).toContain('exploded at import');
		expect(messages).toContain("unknown entity 'ghost'");
		expect(code).toBe(1);
	}, 30_000);

	test('a whole project: no errors, exit 0', () => {
		const { code, stdout } = codegen(project(), 'project', 'graph', '--json');
		expect(JSON.parse(stdout)).toMatchObject({ entities: 1, errors: [] });
		expect(code).toBe(0);
	}, 30_000);
});

describe('project inspect --kind manifest', () => {
	const manifest = (dir: string) => path.join(dir, '.codegen/manifest.json');
	const run = (dir: string, ...args: string[]) => codegen(dir, 'project', 'inspect', '--kind', 'manifest', ...args);

	test('over a file that does not load: refused, by name, and nothing is written', () => {
		const dir = project({ 'entities/tag.yaml': BAD });
		const json = run(dir, '--json');
		expect(json.code).toBe(1);
		expect(JSON.parse(json.stdout)).toMatchObject({ command: 'project inspect', stopped: 'pre-flight', failed: [{ name: 'tag.yaml' }] });
		const text = run(dir);
		expect(text.code).toBe(1);
		expect(text.out).toContain("at 'fields.title.type'");
		expect(fs.existsSync(manifest(dir))).toBe(false);
	}, 30_000);

	test('one an older version wrote over a partial set is not vouched for', async () => {
		const dir = project();
		expect(run(dir).code).toBe(0);
		fs.writeFileSync(path.join(dir, 'entities/tag.yaml'), BAD);
		// As that version left it: the hash is of every file, the content of the ones that loaded.
		const written = { ...JSON.parse(fs.readFileSync(manifest(dir), 'utf8')), entityFilesHash: await computeEntityFilesHash(path.join(dir, 'entities')) };
		fs.writeFileSync(manifest(dir), JSON.stringify(written));
		const { code, out } = run(dir);
		expect(code).toBe(1);
		expect(out).toContain('tag.yaml');
		expect(out).not.toContain('up to date');
		expect(JSON.parse(fs.readFileSync(manifest(dir), 'utf8'))).toEqual(written);
	}, 30_000);

	test("a pattern file that throws is not its business: nothing in the manifest comes from one", () => {
		const whole = project();
		const broken = project({ 'src/patterns/broken.pattern.ts': BROKEN_PATTERN });
		expect(run(whole).code).toBe(0);
		const { code, out } = run(broken);
		expect(code).toBe(0);
		expect(out).not.toContain('exploded');
		const content = (dir: string) => {
			const { statistics, suggestions } = JSON.parse(fs.readFileSync(manifest(dir), 'utf8')) as Record<string, unknown>;
			return { statistics, suggestions };
		};
		expect(content(broken)).toEqual(content(whole));
	}, 30_000);
});

describe('orchestration list', () => {
	test('a pattern file that throws: what loaded, the file and its reason, exit 1', () => {
		const dir = project({ 'src/patterns/broken.pattern.ts': BROKEN_PATTERN });
		const json = codegen(dir, 'orchestration', 'list', '--json');
		expect(JSON.parse(json.stdout)).toMatchObject({
			command: 'orchestration list',
			patterns: [],
			loaderErrors: [{ file: 'src/patterns/broken.pattern.ts', message: expect.stringContaining('exploded at import') }],
		});
		expect(json.code).toBe(1);
		const text = codegen(dir, 'orchestration', 'list');
		expect(text.out).toContain('exploded at import');
		expect(text.code).toBe(1);
		expect(JSON.parse(codegen(project(), 'orchestration', 'list', '--json').stdout)).toMatchObject({ patterns: [], loaderErrors: [] });
	}, 30_000);
});
