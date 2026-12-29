/**
 * EAV-1 and EAV-2, through the CLI: a tenant's custom fields in an open value table, or their definitions open for writing,
 * stop `entity validate` and `entity new` alike, on every target, and nothing is written. Closed, or with a tenant, the same
 * project generates.
 *
 * The rule has two callers. `entity validate` runs both, so with either one gone it still stops: `entity new` holds the
 * one in `entity-render.ts`, and `project inspect` the one in `analyzeDomain`.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';
import type { CommandClass } from 'clipanion';

import entityNoun from '../../cli/commands/entity.js';
import projectNoun from '../../cli/commands/project.js';
import { setJsonMode } from '../../cli/ui/json.js';
import { eavIsRemovedNext } from '../../parser/validate-custom-fields.js';
import { grantEverything } from '../../../test/_grant-everything';
import { exampleDefinitions } from '../_custom-fields';

const dirs: string[] = [];
afterEach(() => {
	setJsonMode(false);
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const TARGETS: Record<string, string> = {
	nest: '',
	'pattern-stack': 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: hono\n',
	sqlite: 'target:\n  database: sqlite\n  orm: drizzle\n',
};
const FIELD = (name: string, type: string) => `  ${name}:\n    type: ${type}\n    required: true\n`;
const yamlOf = (name: string, head: string, fields: string) => `entity:\n  name: ${name}\n  plural: ${name}s\n${head}fields:\n${fields}`;
const LEAD = yamlOf('lead', '  pattern: Integrated\ntenant_scoped: true\neav: true\n', FIELD('name', 'string') + FIELD('user_id', 'uuid'));
const definition = (lines: string) => yamlOf('field_definition', lines, FIELD('entity_type', 'string') + FIELD('key', 'string'));
const NO_WRITES = 'generate:\n  writes: false\n';
const CLOSED = 'api: false\ngenerate:\n  commands: false\n';
const valueTable = (lines: string) =>
	yamlOf(
		'field_value',
		`  pattern: Metadata\neav_value_table: true\neav_definition_table: field_definition\n${lines}`,
		FIELD('entity_type', 'string') + FIELD('entity_id', 'uuid') + FIELD('field_definition_id', 'uuid') + FIELD('user_id', 'uuid') + FIELD('value', 'json'),
	);

function project(target: string, values: string, definitions: string): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-fields-'));
	dirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: vendored\n${TARGETS[target]}paths:\n  entities: entities\n`);
	fs.mkdirSync(path.join(root, 'entities'));
	for (const [name, text] of [['lead', LEAD], ['field_definition', definition(definitions)], ['field_value', valueTable(values)]] as const) {
		fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), text);
	}
	grantEverything(root);
	return root;
}
const filesIn = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).sort();

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of [...entityNoun.commandClasses, ...projectNoun.commandClasses] as CommandClass[]) cli.register(Cls);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => void chunks.push(`${args.map(String).join(' ')}\n`);
	const orig = { write: process.stdout.write.bind(process.stdout), log: console.log, warn: console.warn, error: console.error };
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	Object.assign(console, { log: push, warn: push, error: push });
	try {
		return { code: await cli.run(argv), out: chunks.join('') };
	} finally {
		process.stdout.write = orig.write;
		Object.assign(console, { log: orig.log, warn: orig.warn, error: orig.error });
	}
}

/** Each thing the value entity may say, and whether the project generates. */
const WAYS: Record<string, { lines: string; generates: boolean }> = {
	'it says nothing': { lines: '', generates: false },
	'only `api: false`': { lines: 'api: false\n', generates: false },
	'only `commands: false`': { lines: 'generate:\n  commands: false\n', generates: false },
	closed: { lines: CLOSED, generates: true },
	'`tenant_scoped`': { lines: 'tenant_scoped: true\n', generates: true },
};

/** Both commands over one project: stopped by `file` with `says` and nothing written, or through. */
async function both(root: string, about: string, stop: { file: string; says: string } | null): Promise<void> {
	const before = filesIn(root);
	const validated = await run(['entity', 'validate', '--json', '--cwd', root]);
	const payload = JSON.parse(validated.out);
	const issues = payload.errors.filter((e: { message: string }) => e.message.includes(about));
	expect([validated.code, payload.valid, issues.length]).toEqual(stop === null ? [0, true, 0] : [1, false, 1]);

	const generated = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
	if (stop === null) {
		expect(generated.code).toBe(0);
		expect(filesIn(root).some((f) => /lead\.(repository|entity)\.ts$/.test(f))).toBe(true);
	} else {
		expect(generated.code).not.toBe(0);
		expect(generated.out).toContain(stop.says);
		expect(generated.out).toContain(stop.file);
		expect(filesIn(root)).toEqual(before);
	}
}

describe("a tenant's custom fields, through the CLI (EAV-1)", () => {
	for (const target of Object.keys(TARGETS)) {
		for (const [way, { lines, generates }] of Object.entries(WAYS)) {
			it(`${target}, ${way}: ${generates ? 'validates and generates' : 'both commands stop, and nothing is written'}`, async () => {
				const stop = generates ? null : { file: 'field_value.yaml', says: "'lead' belongs to a tenant" };
				await both(project(target, lines, NO_WRITES), "every tenant's custom fields", stop);
			}, 60_000);
		}
	}
});

/** Each thing the definition entity may say. */
const DEFINITIONS: Record<string, { lines: string; generates: boolean }> = {
	'they say nothing': { lines: '', generates: false },
	'only `api: false`': { lines: 'api: false\n', generates: false },
	'`writes: false`': { lines: NO_WRITES, generates: true },
	'`tenant_scoped`': { lines: 'tenant_scoped: true\n', generates: true },
};

describe("the definitions of a tenant's custom fields, through the CLI (EAV-2)", () => {
	for (const target of Object.keys(TARGETS)) {
		for (const [way, { lines, generates }] of Object.entries(DEFINITIONS)) {
			it(`${target}, ${way}: ${generates ? 'validates and generates' : 'both commands stop, and nothing is written'}`, async () => {
				const stop = generates ? null : { file: 'field_definition.yaml', says: "'lead' belongs to a tenant" };
				await both(project(target, CLOSED, lines), "everybody's definitions", stop);
			}, 60_000);
		}
	}
});

describe('`project inspect --kind analyze`, which runs no other check of `entity new`', () => {
	const cases: Record<string, { values: string; definitions: string; says: string | null }> = {
		'an open value table': { values: '', definitions: NO_WRITES, says: 'custom_fields_open_value_entity' },
		'open definitions': { values: CLOSED, definitions: '', says: 'custom_fields_open_definition_entity' },
		'both closed': { values: CLOSED, definitions: NO_WRITES, says: null },
	};
	for (const target of Object.keys(TARGETS)) {
		for (const [what, { values, definitions, says }] of Object.entries(cases)) {
			it(`${target}, ${what}: ${says === null ? 'valid' : 'an error'}`, async () => {
				const { code, out } = await run(['project', 'inspect', '--kind', 'analyze', '--json', '--cwd', project(target, values, definitions)]);
				const { isValid, issues } = JSON.parse(out);
				expect([code, isValid]).toEqual(says === null ? [0, true] : [1, false]);
				expect(issues.filter((i: { type: string }) => i.type.startsWith('custom_fields_')).map((i: { type: string }) => i.type)).toEqual(says === null ? [] : [says]);
			}, 60_000);
		}
	}
});

/** One line for the whole project, and only from the command that generates: `--strict` in an app's CI goes on passing. */
describe('`eav:` is removed in the next release', () => {
	const SAYS = "'eav:' is removed in the next release, and 'field_value' and 'lead' use it. Write new custom fields with 'custom_fields:'. ";
	const lineIn = (out: string) => out.split(SAYS).length - 1;

	it('`entity new` says it once, in its text and in `--json`, and generates', async () => {
		const root = project('pattern-stack', CLOSED, NO_WRITES);
		const json = await run(['entity', 'new', '--all', '--dry-run', '--json', '--cwd', root]);
		expect((JSON.parse(json.out).warnings as string[]).filter((w) => w.startsWith(SAYS))).toHaveLength(1);
		setJsonMode(false);
		const text = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect([json.code, text.code, lineIn(text.out.replace(/\s+/g, ' '))]).toEqual([0, 0, 1]);
	}, 60_000);

	it('`entity validate` does not', async () => {
		const { out } = await run(['entity', 'validate', '--json', '--cwd', project('pattern-stack', CLOSED, NO_WRITES)]);
		expect([JSON.parse(out).valid, lineIn(out)]).toEqual([true, 0]);
	}, 60_000);

	it('a project with `custom_fields:` hears nothing of it', () => {
		expect(eavIsRemovedNext(exampleDefinitions().map((d) => ({ definition: d })))).toEqual([]);
	});
});
