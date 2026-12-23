/**
 * EAV-1, through the CLI: a tenant's custom fields in an open value table stop `entity validate` and `entity new` alike, on
 * both wirings, and nothing is written. Closed, or with a tenant, the same project generates.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';
import type { CommandClass } from 'clipanion';

import entityNoun from '../../cli/commands/entity.js';
import { setJsonMode } from '../../cli/ui/json.js';

const dirs: string[] = [];
afterEach(() => {
	setJsonMode(false);
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const TARGETS: Record<string, string> = {
	nest: '',
	'pattern-stack': 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: hono\n',
};
const FIELD = (name: string, type: string) => `  ${name}:\n    type: ${type}\n    required: true\n`;
const yamlOf = (name: string, head: string, fields: string) => `entity:\n  name: ${name}\n  plural: ${name}s\n${head}fields:\n${fields}`;
const LEAD = yamlOf('lead', '  pattern: Integrated\ntenant_scoped: true\neav: true\n', FIELD('name', 'string') + FIELD('user_id', 'uuid'));
const DEFINITION = yamlOf('field_definition', '', FIELD('entity_type', 'string') + FIELD('key', 'string'));
const valueTable = (lines: string) =>
	yamlOf(
		'field_value',
		`  pattern: Metadata\neav_value_table: true\neav_definition_table: field_definition\n${lines}`,
		FIELD('entity_type', 'string') + FIELD('entity_id', 'uuid') + FIELD('field_definition_id', 'uuid') + FIELD('user_id', 'uuid') + FIELD('value', 'json'),
	);

function project(target: string, lines: string): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-fields-'));
	dirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: vendored\n${TARGETS[target]}paths:\n  entities: entities\n`);
	fs.mkdirSync(path.join(root, 'entities'));
	for (const [name, text] of [['lead', LEAD], ['field_definition', DEFINITION], ['field_value', valueTable(lines)]] as const) {
		fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), text);
	}
	return root;
}
const filesIn = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).sort();

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of entityNoun.commandClasses as CommandClass[]) cli.register(Cls);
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
	closed: { lines: 'api: false\ngenerate:\n  commands: false\n', generates: true },
	'`tenant_scoped`': { lines: 'tenant_scoped: true\n', generates: true },
};

describe("a tenant's custom fields, through the CLI (EAV-1)", () => {
	for (const target of Object.keys(TARGETS)) {
		for (const [way, { lines, generates }] of Object.entries(WAYS)) {
			it(`${target}, ${way}: ${generates ? 'validates and generates' : 'both commands stop, and nothing is written'}`, async () => {
				const root = project(target, lines);
				const before = filesIn(root);

				const validated = await run(['entity', 'validate', '--json', '--cwd', root]);
				const payload = JSON.parse(validated.out);
				const about = payload.errors.filter((e: { message: string }) => e.message.includes("every tenant's custom fields"));
				expect([validated.code, payload.valid, about.length]).toEqual(generates ? [0, true, 0] : [1, false, 1]);

				const generated = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
				if (generates) {
					expect(generated.code).toBe(0);
					expect(filesIn(root).some((f) => f.endsWith('lead.repository.ts'))).toBe(true);
				} else {
					expect(generated.code).not.toBe(0);
					expect(generated.out).toContain("custom fields: 'lead' belongs to a tenant");
					expect(generated.out).toContain('field_value.yaml');
					expect(filesIn(root)).toEqual(before);
				}
			}, 60_000);
		}
	}
});
