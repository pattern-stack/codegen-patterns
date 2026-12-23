/**
 * The pre-flight's question to the templates (CLI-2 §2): would the entity prompt take these YAMLs? Asked of the prompt
 * itself, in one Bun process (`templates/_shared/render-inputs.mjs`), so no rule of its is copied here.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { CONFIG_PATH_ENV } from '../../config/project-config.js';
import type { Context } from './context.js';
import { templateRoot } from './hygen.js';
import { textRejection, type RunRejection } from './run-rejections.js';

/** The answer's line, as `render-inputs.mjs` prints it (a test holds the two equal). */
export const RENDER_INPUTS_MARK = '@@codegen-render-inputs ';

/** A rejection per file the prompt refuses, or one for all of them when it could not be asked: that is never a pass. */
export function renderInputRejections(ctx: Context, files: readonly string[]): RunRejection[] {
	if (files.length === 0) return [];
	const { error, status, stdout, stderr } = spawnSync(
		'bun',
		[path.join(templateRoot(), '_shared', 'render-inputs.mjs'), ...files],
		{
			cwd: ctx.cwd,
			env: { ...process.env, ...(ctx.configPath ? { [CONFIG_PATH_ENV]: ctx.configPath } : {}) },
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	const answer = (stdout ?? '').split('\n').reverse().find((line) => line.startsWith(RENDER_INPUTS_MARK));
	if (status !== 0 || answer === undefined) {
		const why = error?.message ?? ((stderr ?? '').trim() || `it exited ${status} and said nothing`);
		return [{ file: null, message: "the entity templates could not be asked whether they take these YAMLs", details: why.split('\n').slice(-8) }];
	}
	const refusals = JSON.parse(answer.slice(RENDER_INPUTS_MARK.length)) as { file: string; message: string }[];
	return refusals.map((r) => textRejection(r.file, r.message));
}
