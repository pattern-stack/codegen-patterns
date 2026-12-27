/**
 * GIT-1: codegen remembers what it wrote only if every write into a project goes through `utils/written-files.ts`. A
 * write made some other way would leave the next run stopping on codegen's own file.
 */

import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '../../..');

/** What each of these writes is not a project's output, or is recorded some other way. */
const MAY_WRITE: Record<string, string> = {
	'src/utils/written-files.ts': 'the recorded writes themselves',
	'src/cli/shared/output-guard.ts': 'the record, inside the git directory',
	'src/cli/commands/dev.ts': "the dev server's pid and compose files",
	'src/analyzer/manifest.ts': '`.codegen/manifest.json`, a cache outside the checked folders',
	'src/cli/shared/drizzle-kit.ts': "drizzle-kit's words, in a temporary folder it removes",
	'src/schema/generate-config-json-schema.ts': "this repository's own schema files",
	'src/schema/generate-entity-json-schema.ts': "this repository's own schema files",
};
/** A child process writes where no function here sees it. Hygen's log is read; the others write nothing. */
const MAY_SPAWN: Record<string, string> = {
	'src/cli/shared/hygen.ts': 'its log is read',
	'src/cli/shared/git-safety.ts': 'git, reading',
	'src/cli/shared/render-inputs.ts': 'asks the prompt, renders nothing',
	'src/cli/commands/dev.ts': 'runs the app',
	'src/cli/shared/drizzle-kit.ts': 'drizzle-kit push, which writes a database and no file',
	'src/cli/shared/project-database.ts': "reads the project's drizzle.config.ts",
};
/** Studio's server saves what its user edits, and its demo builds a project of its own. */
const NOT_GENERATION = /^src\/(studio|__tests__)\//;

const NAMES = '(?:writeFile|appendFile|copyFile|cp|rm|rmdir|rename|unlink|truncate|symlink|outputFile)(?:Sync)?';
const WRITE_CALLS = [
	new RegExp(`(?:^|[^\\w])(?:fs|fsp|promises|fs\\.promises)\\.${NAMES}\\s*\\(`),
	new RegExp('\\b(?:writeFileSync|appendFileSync|copyFileSync|cpSync|rmSync|rmdirSync|renameSync|unlinkSync|truncateSync|symlinkSync|writeSync|openSync|createWriteStream|saveSync)\\s*\\('),
	/\bBun\.write\s*\(/,
	/\.save\s*\(\s*\)/,
];
/** By name, a write can be renamed, or look like a function of ours. */
const IMPORTED_BY_NAME = new RegExp(
	`import\\s*\\{[^}]*(?<![\\w])(?:${NAMES}\\s+as\\s|(?:writeFile|appendFile|copyFile|cp|rm|rename|unlink)\\b)[^}]*\\}\\s*from\\s*['"](?:node:)?fs(?:/promises)?['"]`,
	'g',
);
const SPAWNS = /['"](?:node:)?child_process['"]|\bBun\.(?:spawn|spawnSync|\$)/;

/** Where a source breaks the rule, as `file:line: text`. */
export function unrecorded(file: string, source: string): string[] {
	const lines = source.split('\n');
	const code = lines.map((line) => (/^\s*(\*|\/\/|\/\*)/.test(line) ? '' : line));
	const found: string[] = [];
	const at = (i: number) => found.push(`${file}:${i + 1}: ${lines[i]!.trim()}`);
	code.forEach((line, i) => {
		if (!MAY_SPAWN[file] && SPAWNS.test(line)) at(i);
		if (MAY_WRITE[file]) return;
		// An append is noted by hand, on the line after it.
		if (/\bappendFileSync\(/.test(line) && /\bnoteWritten\(/.test(code[i + 1] ?? '')) return;
		if (WRITE_CALLS.some((call) => call.test(line))) at(i);
	});
	if (!MAY_WRITE[file]) {
		const text = code.join('\n');
		for (const match of text.matchAll(IMPORTED_BY_NAME)) at(text.slice(0, match.index).split('\n').length - 1);
	}
	return found;
}

const sources = (dir: string): string[] =>
	fs
		.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
		.map((f) => `${dir}/${f.split(path.sep).join('/')}`)
		.filter((f) => /\.(ts|mjs|js)$/.test(f) && !NOT_GENERATION.test(f));
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('every write into a project is recorded', () => {
	it('no source writes, copies, removes or spawns on its own', () => {
		expect([...sources('src'), ...sources('templates')].flatMap((file) => unrecorded(file, read(file)))).toEqual([]);
	});

	it('no template runs a shell command, whose writes hygen does not log', () => {
		const templates = fs
			.readdirSync(path.join(ROOT, 'templates'), { recursive: true, encoding: 'utf8' })
			.filter((f) => f.endsWith('.ejs.t'));
		expect(templates.length).toBeGreaterThan(0);
		expect(templates.filter((f) => /^sh:/m.test(read(`templates/${f}`)))).toEqual([]);
	});

	it.each([
		"fs.writeFileSync(file, text);",
		"await fs.promises.writeFile(file, text);",
		"fs.appendFileSync(file, text);",
		"await Bun.write(file, text);",
		"source.saveSync();",
		"fs.cpSync(from, to, { recursive: true });",
		"const out = fs.createWriteStream(file);",
		"import { writeFile } from 'node:fs/promises';",
		"import { writeFileSync as put } from 'node:fs';",
		"import { rm } from 'fs/promises';",
		"import { execSync } from 'node:child_process';",
		"Bun.spawn(['cp', from, to]);",
	])('sees %s', (line) => {
		expect(unrecorded('src/cli/shared/new.ts', line)).not.toEqual([]);
	});
});
