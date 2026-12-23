/**
 * SCOPE-1 (#844): every command that writes the relations manifest stops while the app's own database file builds an
 * unscoped client.
 *
 * `project init` writes that file once and never again, while the manifest it imports loses the helper hand-written
 * reads used to scope themselves with. Deleting those calls to make the app compile, on a client that isn't wrapped,
 * would turn a scoped read into every tenant's rows. So the commands write nothing until the client is wrapped.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import entityNoun from '../../cli/commands/entity.js';
import junctionNoun from '../../cli/commands/junction.js';
import relationshipNoun from '../../cli/commands/relationship.js';
import { loadContext } from '../../cli/shared/context.js';
import { callsScopedClient } from '../../cli/shared/database-file.js';
import { buildInitPlan, writePlan } from '../../cli/shared/init-scaffold.js';
import type { RuntimeMode } from '../../cli/shared/runtime-import.js';
import { setJsonMode } from '../../cli/ui/json.js';
import { TARGET_WIRINGS, type TargetWiring } from '../../targets/apps.js';

const dirs: string[] = [];
afterEach(() => {
	setJsonMode(false);
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const entity = (name: string) => `entity:\n  name: ${name}\n  plural: ${name}s\nfields:\n  body:\n    type: string\n`;
const FILES: Record<TargetWiring, string> = {
	nest: 'src/shared/database/database.module.ts',
	'pattern-stack': 'src/database.ts',
};

/** A project as `project init` leaves it, with two entities, and what joins them. */
async function project(wiring: TargetWiring, runtimeMode: RuntimeMode): Promise<string> {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-client-check-'));
	dirs.push(cwd);
	const ctx = await loadContext({ cwd, skipDetection: true });
	writePlan(await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode, wiring }));
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
		fs.writeFileSync(path.join(cwd, file), text);
	};
	write('entities/note.yaml', entity('note'));
	write('entities/topic.yaml', entity('topic'));
	write('junctions/note_topic.yaml', 'pattern: Junction\nbetween: [note, topic]\n');
	return cwd;
}

const entityNew = (cwd: string, ...flags: string[]) => generate(entityNoun, 'entity', cwd, ...flags);

async function generate(
	noun: { commandClasses: readonly unknown[] },
	name: string,
	cwd: string,
	...flags: string[]
): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Command of noun.commandClasses) cli.register(Command as never);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => void chunks.push(`${args.map(String).join(' ')}\n`);
	const kept = { write: process.stdout.write, log: console.log, warn: console.warn, error: console.error };
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	Object.assign(console, { log: push, warn: push, error: push });
	try {
		return { code: await cli.run([name, 'new', '--all', '--cwd', cwd, ...flags]), out: chunks.join('') };
	} finally {
		process.stdout.write = kept.write;
		Object.assign(console, { log: kept.log, warn: kept.warn, error: kept.error });
	}
}

/** The file as an app written before the scoped client has it. */
function unwrap(cwd: string, wiring: TargetWiring): void {
	const file = path.join(cwd, FILES[wiring]);
	const source = fs.readFileSync(file, 'utf8');
	const unwrapped = source
		.replace('scopedClient(drizzle({ client: pool, relations }), SCOPES)', 'drizzle({ client: pool, relations })')
		.replace(/^import \{ scopedClient \}.*\n/m, '')
		.replace('relations, SCOPES', 'relations');
	expect(unwrapped).not.toBe(source);
	fs.writeFileSync(file, unwrapped);
}

const IMPORTS: Record<TargetWiring, Record<RuntimeMode, string>> = {
	nest: {
		package: '@pattern-stack/codegen/runtime/base-classes/scoped-client',
		vendored: '../base-classes/scoped-client',
	},
	'pattern-stack': {
		package: '@pattern-stack/codegen/runtime/base-classes/scoped-client',
		vendored: './shared/base-classes/scoped-client',
	},
};

describe('the database file each wiring\'s scaffold writes', () => {
	for (const wiring of TARGET_WIRINGS) {
		for (const mode of ['package', 'vendored'] as const) {
			test(`${wiring}, ${mode}: wraps the client, and imports it from the right place`, async () => {
				const cwd = await project(wiring, mode);
				const source = fs.readFileSync(path.join(cwd, FILES[wiring]), 'utf8');
				expect(source).toContain('scopedClient(drizzle({ client: pool, relations }), SCOPES)');
				expect(source).toContain(`import { scopedClient } from '${IMPORTS[wiring][mode]}';`);
				expect(source).toMatch(/import \{ relations, SCOPES \} from '[./]+generated\/relations';/);
				expect(fs.existsSync(path.join(cwd, 'src/shared/base-classes/scoped-client.ts'))).toBe(mode === 'vendored');
			});
		}
	}
});

describe('entity new, on a client that is not wrapped', () => {
	for (const wiring of TARGET_WIRINGS) {
		test(`${wiring}: fails before it writes anything, naming the file and both edits`, async () => {
			const cwd = await project(wiring, 'package');
			unwrap(cwd, wiring);
			const manifest = fs.readFileSync(path.join(cwd, 'src/generated/relations.ts'), 'utf8');
			const { code, out } = await entityNew(cwd);
			expect(code).toBe(1);
			expect(out).toContain(
				`${FILES[wiring]} builds a client with no scope: a db.query read written by hand would return every tenant's rows. ` +
					`Import scopedClient from '${IMPORTS[wiring].package}' and SCOPES beside relations, ` +
					'and wrap the client: scopedClient(drizzle({ … }), SCOPES)',
			);
			expect(fs.existsSync(path.join(cwd, 'src/modules'))).toBe(false);
			expect(fs.readFileSync(path.join(cwd, 'src/generated/relations.ts'), 'utf8')).toBe(manifest);
		});
	}

	test('a dry run fails too, and --json carries the message', async () => {
		const cwd = await project('nest', 'package');
		unwrap(cwd, 'nest');
		expect((await entityNew(cwd, '--dry-run')).code).toBe(1);
		const { code, out } = await entityNew(cwd, '--json');
		expect(code).toBe(1);
		expect(JSON.parse(out)).toMatchObject({ command: 'entity new', stopped: 'pre-flight' });
		expect(JSON.parse(out).failed[0].message).toStartWith(`${FILES.nest} builds a client with no scope`);
	});

	// `junction new` re-renders both its entities and rewrites the manifest, as `entity new` does.
	for (const [name, noun] of [
		['junction', junctionNoun],
		['relationship', relationshipNoun],
	] as const) {
		test(`${name} new refuses too, before it writes anything`, async () => {
			const cwd = await project('nest', 'package');
			if (name === 'relationship') {
				fs.mkdirSync(path.join(cwd, 'relationships'), { recursive: true });
				fs.writeFileSync(
					path.join(cwd, 'relationships', 'note_link.yaml'),
					'relationship:\n  name: note_link\n  from: note\n  to: topic\n',
				);
			}
			unwrap(cwd, 'nest');
			const manifest = fs.readFileSync(path.join(cwd, 'src/generated/relations.ts'), 'utf8');
			const { code, out } = await generate(noun, name, cwd, '--json');
			expect(code).toBe(1);
			expect(JSON.parse(out)).toMatchObject({ command: `${name} new`, stopped: 'pre-flight' });
			expect(JSON.parse(out).failed[0].message).toStartWith(`${FILES.nest} builds a client with no scope`);
			expect(fs.existsSync(path.join(cwd, 'src/modules'))).toBe(false);
			expect(fs.readFileSync(path.join(cwd, 'src/generated/relations.ts'), 'utf8')).toBe(manifest);
		});
	}

	test('a vendored project without the runtime file is told to update first', async () => {
		const cwd = await project('nest', 'vendored');
		unwrap(cwd, 'nest');
		fs.rmSync(path.join(cwd, 'src/shared/base-classes/scoped-client.ts'));
		const { code, out } = await entityNew(cwd);
		expect(code).toBe(1);
		expect(out).toContain("Run codegen project update, then import scopedClient from '../base-classes/scoped-client'");
		// `printError` cuts a long message; the last words are the edit itself.
		expect(out).toContain('scopedClient(drizzle({ … }), SCOPES)');
	});

	test('the wrapped file the scaffold wrote passes; with no file it warns and goes on', async () => {
		const cwd = await project('nest', 'package');
		const wrapped = await entityNew(cwd, '--dry-run');
		expect(wrapped.code).toBe(0);
		expect(wrapped.out).not.toContain('is scoped');
		fs.rmSync(path.join(cwd, FILES.nest));
		const { code, out } = await entityNew(cwd, '--dry-run');
		expect(code).toBe(0);
		const warning = `${FILES.nest} not found, so nothing checked that the app's Drizzle client is scoped.`;
		expect(out).toContain(warning);
		// Printing a warning does nothing under --json, so the payload carries it.
		for (const [name, noun] of [
			['entity', entityNoun],
			['junction', junctionNoun],
		] as const) {
			const payload = JSON.parse((await generate(noun, name, cwd, '--dry-run', '--json')).out);
			expect(payload.warnings).toEqual([expect.stringContaining(warning)]);
		}
	});
});

describe('callsScopedClient reads code, not text', () => {
	test('a call counts; a comment, a string, an import or another name does not', () => {
		expect(callsScopedClient('export const db = scopedClient(drizzle({ client }), SCOPES);')).toBe(true);
		expect(callsScopedClient('const make = () => ({ db: scopedClient(build(), SCOPES) });')).toBe(true);
		expect(callsScopedClient('// scopedClient(drizzle({ client }), SCOPES)\nexport const db = drizzle({ client });')).toBe(false);
		expect(callsScopedClient("import { scopedClient } from './x';\nconst s = 'scopedClient(db)';")).toBe(false);
		expect(callsScopedClient('const db = unscopedClient(raw);')).toBe(false);
	});

	test('an import under another name, and a call on a namespace, count', () => {
		expect(callsScopedClient("import { scopedClient as wrap } from './x';\nexport const db = wrap(raw, SCOPES);")).toBe(true);
		expect(callsScopedClient("import * as scope from './x';\nexport const db = scope.scopedClient(raw, SCOPES);")).toBe(true);
		expect(callsScopedClient("import { scopedClient as wrap } from './x';\nexport const db = raw;")).toBe(false);
	});
});
