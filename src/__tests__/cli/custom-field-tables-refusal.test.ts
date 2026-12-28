/**
 * FIELDS-1, through the CLI: what is wrong over the set stops `entity validate` and `entity new` alike, with the refusal
 * and never a render's own error, and nothing is written. SQLite is refused by `entity new`, which alone reads the
 * target. The example generates on both wirings.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';
import type { CommandClass } from 'clipanion';
import { stringify } from 'yaml';

import entityNoun from '../../cli/commands/entity.js';
import { setJsonMode } from '../../cli/ui/json.js';
import { exampleDocuments } from '../_custom-fields';
import { grantEverything } from '../../../test/_grant-everything';

const dirs: string[] = [];
afterEach(() => {
	setJsonMode(false);
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const TARGETS = {
	nest: '',
	'pattern-stack': 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: hono\n',
	sqlite: 'target:\n  database: sqlite\n  orm: drizzle\n',
} as const;

function project(target: keyof typeof TARGETS, edit?: (docs: Record<string, any>) => void): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-field-tables-'));
	dirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: vendored\n${TARGETS[target]}paths:\n  entities: entities\n`);
	fs.mkdirSync(path.join(root, 'entities'));
	for (const [name, doc] of Object.entries(exampleDocuments(edit))) {
		fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), stringify(doc));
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

/** Definitions and options that are no tenant's, each with `over`. */
const sharedDefinitions = (d: Record<string, any>, over: object = {}) => {
	for (const doc of [d.field_definition, d.field_option]) {
		delete doc.tenant_scoped;
		delete doc.fields.tenant_id;
		Object.assign(doc, over);
	}
};

const REFUSED: Record<string, { edit: (d: Record<string, any>) => void; message: string }> = {
	'a shared entity with a tenant\'s definitions': {
		edit: (d) => {
			delete d.customer.tenant_scoped;
			delete d.customer.fields.tenant_id;
			delete d.customer.custom_fields.references;
		},
		message: "'customer' is shared by every tenant, and 'field_definition' is a tenant's",
	},
	"a tenant's entity with shared definitions that a way in writes": {
		edit: (d) => sharedDefinitions(d),
		message: "'customer' belongs to a tenant, and 'field_definition', which defines its custom fields, doesn't: every tenant reads and changes everybody's definitions.",
	},
	'a reference that is not there': {
		edit: (d) => delete d.warehouse,
		message: "custom_fields.references names 'warehouse', and there is no such entity.",
	},
	'an options entity that is not there': {
		edit: (d) => delete d.field_option,
		message: "defines_custom_fields.options names 'field_option', and there is no such entity.",
	},
};

describe('custom fields through the CLI (FIELDS-1)', () => {
	for (const target of ['nest', 'pattern-stack'] as const) {
		for (const [what, { edit, message }] of Object.entries(REFUSED)) {
			it(`${target}, ${what}: both commands stop with the refusal, and nothing is written`, async () => {
				const root = project(target, edit);
				const before = filesIn(root);

				const validated = await run(['entity', 'validate', '--json', '--cwd', root]);
				expect(validated.code).toBe(1);
				const errors: Array<{ message: string }> = JSON.parse(validated.out).errors;
				expect(errors.filter((e) => e.message.includes(message))).toHaveLength(1);

				const generated = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
				expect(generated.code).toBe(1);
				expect(generated.out).toContain(message);
				expect(generated.out).not.toContain('[codegen] custom fields:');
				expect(filesIn(root)).toEqual(before);
			}, 60_000);
		}

		// The two ways out, each as the refusal says to write it.
		for (const [way, over] of Object.entries({ 'tenant_scoped: true': { tenant_scoped: true }, 'generate: { writes: false }': { generate: { writes: false } } })) {
			it(`${target}, shared definitions with '${way}': validates and generates`, async () => {
				const root = project(target, (d) => sharedDefinitions(d, over));
				grantEverything(root);
				const validated = await run(['entity', 'validate', '--json', '--cwd', root]);
				expect([validated.code, JSON.parse(validated.out).errors]).toEqual([0, []]);
				const generated = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
				expect([generated.code, generated.code === 0 ? '' : generated.out]).toEqual([0, '']);
				expect(filesIn(root).filter((f) => f.endsWith('.custom-fields.ts'))).toHaveLength(1);
			}, 60_000);
		}

		it(`${target}: the example generates, its value tables in the schema barrel`, async () => {
			const root = project(target);
			grantEverything(root);
			const generated = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
			expect([generated.code, generated.code === 0 ? '' : generated.out]).toEqual([0, '']);
			const files = filesIn(root);
			expect(files.filter((f) => f.endsWith('.custom-fields.ts'))).toEqual([expect.stringMatching(/customers\/customer\.custom-fields\.ts$/)]);
			const barrel = files.find((f) => f.endsWith('entities-schema.ts'))!;
			expect(fs.readFileSync(path.join(root, barrel), 'utf-8')).toContain('/customer.custom-fields');
		}, 60_000);
	}

	it('sqlite: entity new stops, and nothing is written', async () => {
		const root = project('sqlite');
		const before = filesIn(root);
		const generated = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(generated.code).toBe(1);
		expect(generated.out).toContain("custom fields need Postgres (its checks and partial indexes hold the rules); this project's database is SQLite.");
		expect(filesIn(root)).toEqual(before);
	}, 60_000);
});
