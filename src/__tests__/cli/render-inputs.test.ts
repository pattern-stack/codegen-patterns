/**
 * The pre-flight's question to the entity templates (CLI-2 §2): asked in one Bun process, answered on one marked line.
 * What the templates refuse is `entity-validate-verdict.test.ts`'s; this is the asking.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadContext, type Context } from '../../cli/shared/context';
import { RENDER_INPUTS_MARK, renderInputRejections } from '../../cli/shared/render-inputs';
import { RENDER_INPUTS_MARK as PRINTED_MARK } from '../../../templates/_shared/render-inputs.mjs';

const dirs: string[] = [];
const PATH = process.env.PATH;
afterEach(() => {
	process.env.PATH = PATH;
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function project(files: Record<string, string>): Promise<{ ctx: Context; file: (rel: string) => string }> {
	const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'render-inputs-'));
	dirs.push(cwd);
	const file = (rel: string) => path.join(cwd, rel);
	for (const [rel, text] of Object.entries({ 'codegen.config.yaml': 'runtime: package\n', ...files })) {
		fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
		fs.writeFileSync(file(rel), text);
	}
	return { ctx: await loadContext({ cwd, skipDetection: true }), file };
}

const NOTE = 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n';
const BAD = 'entity:\n  name: tag\n  plural: tags\nfields:\n  title: { type: string }\nunique_indexes:\n  - fields: [nope]\n';

describe('renderInputRejections', () => {
	test('names each file the prompt refuses, passes the rest, and writes nothing', async () => {
		const { ctx, file } = await project({ 'entities/note.yaml': NOTE, 'entities/tag.yaml': BAD });
		const before = fs.readdirSync(ctx.cwd, { recursive: true }).sort();
		expect(renderInputRejections(ctx, [file('entities/note.yaml'), file('entities/tag.yaml')])).toEqual([
			{ file: file('entities/tag.yaml'), message: expect.stringContaining("'nope' is not a column of 'tags'"), details: [] },
		]);
		expect(fs.readdirSync(ctx.cwd, { recursive: true }).sort()).toEqual(before);
	});

	test("reads its own line, whatever the project's patterns print", async () => {
		expect(RENDER_INPUTS_MARK).toBe(PRINTED_MARK);
		const { ctx, file } = await project({
			'entities/note.yaml': NOTE,
			'src/patterns/loud.pattern.ts': "console.log('[]');\nprocess.on('exit', () => console.log('goodbye'));\nexport {};\n",
		});
		expect(renderInputRejections(ctx, [file('entities/note.yaml')])).toEqual([]);
	});

	test('when it can’t be asked, that is a refusal, never a pass', async () => {
		const { ctx, file } = await project({ 'entities/note.yaml': NOTE });
		process.env.PATH = '';
		const rejections = renderInputRejections(ctx, [file('entities/note.yaml')]);
		expect(rejections).toHaveLength(1);
		expect(rejections[0]!.message).toContain('could not be asked');
		expect(rejections[0]!.details!.join('\n')).toContain('bun');
	});

	test('a process that dies halfway is one too', async () => {
		const { ctx, file } = await project({
			'entities/note.yaml': NOTE,
			'src/patterns/dying.pattern.ts': "console.error('dying here');\nprocess.exit(3);\nexport {};\n",
		});
		const rejections = renderInputRejections(ctx, [file('entities/note.yaml')]);
		expect(rejections).toMatchObject([{ file: null, details: ['dying here'] }]);
	});
});
