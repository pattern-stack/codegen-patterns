/**
 * What an endpoint makes of the CLI's answer (CLI-2 §3, #889): the payload, or the CLI's own reason as the 502's
 * detail. The CLI is a stub that prints what the test gives it; `GET /api/graph` is asked of the real one too.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CliFailureError } from '../../studio/server/cli-answer';
import { getAccess } from '../../studio/server/access';
import { getGraph, validateProject } from '../../studio/server/graph';
import { getSurface } from '../../studio/server/surface';

const dirs: string[] = [];
afterEach(() => {
	delete process.env.CODEGEN_STUDIO_CLI;
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cli-answer-'));
	dirs.push(dir);
	return dir;
}

/** From here on the CLI prints `stdout` and `stderr` and exits `code`. */
function stub(stdout: string, { stderr = '', code = 0 } = {}): string {
	const dir = tmp();
	const file = path.join(dir, 'stub.ts');
	fs.writeFileSync(file, `console.log(${JSON.stringify(stdout)});\nconsole.error(${JSON.stringify(stderr)});\nprocess.exit(${code});\n`);
	process.env.CODEGEN_STUDIO_CLI = `bun ${file}`;
	return dir;
}

const refusal = (run: Promise<unknown>) =>
	run.then(
		() => null,
		(err: unknown) => (err instanceof CliFailureError ? { message: err.message, detail: err.detail } : err),
	);

const READERS = [
	['project graph', getGraph],
	['project surface', getSurface],
	['project access', getAccess],
	['entity validate', validateProject],
] as const;

describe('every endpoint that shells the CLI', () => {
	for (const [command, read] of READERS) {
		test(`${command}: a failure's reason is the detail`, async () => {
			const dir = stub(JSON.stringify({ command, status: 'error', error: 'the reason' }), { code: 1 });
			expect(await refusal(read(dir))).toEqual({ message: `${command} failed`, detail: 'the reason' });
		});

		test(`${command}: an answer without what was asked is a failure, never an empty one`, async () => {
			expect(await refusal(read(stub('{}', { stderr: 'on stderr' })))).toEqual({ message: `${command} failed`, detail: 'on stderr\n' });
			expect(await refusal(read(stub('no document at all', { code: 1 })))).toMatchObject({ message: `${command} failed` });
		});
	}

	test('problems in an answer are an answer, whatever the exit code', async () => {
		const answer = { command: 'entity validate', valid: false, errors: [{ message: 'no' }], warnings: [] };
		expect(await validateProject(stub(JSON.stringify(answer), { code: 1 }))).toEqual({ valid: false, errors: [{ message: 'no' }], warnings: [] });
	});

	test('the real CLI, over a project with no entities folder', async () => {
		const dir = tmp();
		fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), 'runtime: package\n');
		expect(await refusal(getGraph(dir))).toEqual({
			message: 'project graph failed',
			detail: `Entity directory not found: ${path.join(dir, 'entities')}`,
		});
	}, 30_000);

	test('the graph of what loads, and each file that did not, with its reasons', async () => {
		const dir = tmp();
		const write = (rel: string, text: string) => {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), text);
		};
		write('codegen.config.yaml', 'runtime: package\n');
		write('entities/note.yaml', 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n');
		// What the analysis finds in a file that loads is not a missing file: its card is on the canvas.
		write('entities/visit.yaml', 'entity:\n  name: visit\n  plural: visits\nfields:\n  note_id: { type: uuid }\nrelationships:\n  ghost: { type: belongs_to, target: ghost, foreign_key: note_id }\n');
		write('entities/tag.yaml', 'entity:\n  name: tag\n  plural: 3\nfields:\n  title: { type: nonsense }\n');
		write('entities/cut.yaml', 'entity: [\n');
		write('src/patterns/broken.pattern.ts', "throw new Error('exploded at import');\nexport {};\n");
		// A leftover of the deleted kind (PART-3): the link it means is on no card, and its reason says what to write.
		write('relationships/note_tag.yaml', 'relationship:\n  name: note_tag\n  from: note\n  to: tag\n');
		const { graph, entities, unread } = await getGraph(dir);
		expect(entities).toBe(2);
		expect(Object.keys(graph.entities).sort()).toEqual(['note', 'visit']);
		expect(Object.fromEntries(unread.map((u) => [u.file, u.reason]))).toEqual({
			'src/patterns/broken.pattern.ts': expect.stringContaining('exploded at import'),
			'entities/cut.yaml': expect.stringContaining('at line 2'),
			'relationships/note_tag.yaml': expect.stringContaining('a link is an entity. Write it under `entities/`'),
			'entities/tag.yaml': expect.stringMatching(/^(?!Validation failed).*at 'entity\.plural'; .*at 'fields\.title\.type'$/),
		});
	}, 30_000);

	test('two files that declare one entity share a card, and that is said, with both files', async () => {
		const dir = tmp();
		fs.mkdirSync(path.join(dir, 'entities/old'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), 'runtime: package\n');
		for (const file of ['entities/note.yaml', 'entities/old/other.yaml']) {
			fs.writeFileSync(path.join(dir, file), 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n');
		}
		const { graph, unread } = await getGraph(dir);
		expect(Object.keys(graph.entities)).toEqual(['note']);
		expect(unread).toEqual([{ file: 'entities/old/other.yaml', reason: 'Duplicate entity name: note, declared in note.yaml and old/other.yaml' }]);
	}, 30_000);
});
