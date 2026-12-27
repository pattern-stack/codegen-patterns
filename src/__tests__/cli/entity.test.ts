/**
 * Tests for the entity noun — summary, list, validate, dry-run new.
 *
 * Integration-level: these drive the Clipanion Cli with a temp project
 * rooted at test/fixtures so we don't touch the user's cwd.
 */

import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Cli } from 'clipanion';

import entityNoun, {
	EntityNewCommand,
	EntityListCommand,
	EntityValidateCommand,
} from '../../cli/commands/entity.js';
import { grantEverything } from '../../../test/_grant-everything.js';
import { buildNounSummaryCommand } from '../../cli/noun-module.js';
import { setJsonMode } from '../../cli/ui/json.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const CONTACT_FIXTURE = path.join(REPO_ROOT, 'test', 'fixtures', 'entities', 'contact-v2.yaml');

function mkTempProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entity-cli-'));
	fs.mkdirSync(path.join(dir, 'entities'), { recursive: true });
	fs.copyFileSync(CONTACT_FIXTURE, path.join(dir, 'entities', 'contact.yaml'));
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), 'paths:\n  entities: entities\n');
	return dir;
}

/** Project with a self-contained entity (no unresolved cross-refs). */
function mkSelfContainedProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entity-self-'));
	fs.mkdirSync(path.join(dir, 'entities'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, 'entities', 'note.yaml'),
		[
			'entity:',
			'  name: note',
			'  plural: notes',
			'fields:',
			'  id:',
			'    type: uuid',
			'    required: true',
			'  title:',
			'    type: string',
			'    required: true',
			'    max_length: 200',
			'',
		].join('\n')
	);
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), 'paths:\n  entities: entities\n');
	grantEverything(dir);
	return dir;
}

const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) {
		try {
			fs.rmSync(d, { recursive: true, force: true });
		} catch {}
	}
	tempDirs.length = 0;
});

function buildCli() {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of entityNoun.commandClasses) cli.register(Cls);
	cli.register(buildNounSummaryCommand(entityNoun));
	return cli;
}

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');

function captureStdoutWrite<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
	const chunks: string[] = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;

	const origLog = console.log;
	console.log = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};

	// Silence intentional error-path CLI output (stderr + console.error) during
	// tests that assert exit codes for error cases. Assertions are unchanged;
	// this only suppresses the [FAIL] banner noise in test output.
	const origStderrWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = (() => true) as typeof process.stderr.write;
	const origErr = console.error;
	console.error = () => {};

	return (async () => {
		try {
			const result = await fn();
			return { result, out: chunks.join('') };
		} finally {
			process.stdout.write = original;
			console.log = origLog;
			process.stderr.write = origStderrWrite;
			console.error = origErr;
		}
	})();
}

describe('entity noun — summary', () => {
	test('renders pane listing fixture contact entity', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result, out } = await captureStdoutWrite(() => cli.run(['entity', '--cwd', root]));
		expect(result).toBe(0);
		expect(out).toContain('entities');
		expect(out).toContain('contact');
	});

	test('JSON output includes noun + summary + hints', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { out } = await captureStdoutWrite(() =>
			cli.run(['entity', '--cwd', root, '--json'])
		);
		const parsed = JSON.parse(out);
		expect(parsed.noun).toBe('entity');
		expect(parsed.summary.title).toBe('entities');
		expect(Array.isArray(parsed.hints)).toBe(true);
	});

	test('summary is directly callable and reports counts', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const { loadContext } = await import('../../cli/shared/context.js');
		const ctx = await loadContext({ cwd: root, skipDetection: true });
		const pane = await entityNoun.summary(ctx);
		expect(pane.footer).toContain('1 entities');
	});
});

describe('entity noun — validate', () => {
	test('passes for a self-contained entity set', async () => {
		const root = mkSelfContainedProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await captureStdoutWrite(() =>
			cli.run(['entity', 'validate', '--cwd', root])
		);
		expect(result).toBe(0);
	});

	test('fails when cross-refs are missing', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await captureStdoutWrite(() =>
			cli.run(['entity', 'validate', '--cwd', root])
		);
		expect(result).toBe(1);
	});

	test('--json: exits 1 with valid:false on a schema-invalid entity, 0 with valid:true on a clean set', async () => {
		const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'entity-validate-bad-'));
		tempDirs.push(bad);
		fs.writeFileSync(path.join(bad, 'codegen.config.yaml'), 'paths:\n  entities: entities\n');
		fs.mkdirSync(path.join(bad, 'entities'));
		fs.writeFileSync(
			path.join(bad, 'entities', 'note.yaml'),
			'entity:\n  name: note\n  plural: notes\nfields:\n  body:\n    type: bogus_type\n'
		);
		const good = mkSelfContainedProject();
		tempDirs.push(good);

		for (const [root, code, valid] of [
			[bad, 1, false],
			[good, 0, true],
		] as const) {
			const cli = buildCli();
			const { result, out } = await captureStdoutWrite(() =>
				cli.run(['entity', 'validate', '--json', '--cwd', root])
			);
			setJsonMode(false);
			expect(result).toBe(code);
			expect(JSON.parse(out.slice(out.indexOf('{'))).valid).toBe(valid);
		}
	});

	test('fails when the entities directory does not exist, and takes no other: generation would not read it', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entity-invalid-'));
		tempDirs.push(root);
		for (const [argv, why] of [
			[['--cwd', root], `Directory not found: ${path.join(root, 'entities')}`],
			[['entities', '--cwd', mkSelfContainedProject()], 'Extraneous positional argument ("entities")'],
		] as const) {
			tempDirs.push(argv.at(-1)!);
			// The real command: what it refuses with is on stderr, which the capture above silences.
			const { status, stdout, stderr } = spawnSync('bun', [CLI, 'entity', 'validate', ...argv], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
			expect(stdout + stderr).toContain(why);
			expect(status).toBe(1);
		}
	});

	test('two files that declare one entity: the text names both', () => {
		const root = mkSelfContainedProject();
		tempDirs.push(root);
		const twin = 'entity:\n  name: twin\n  plural: twins\nfields:\n  title: { type: string }\n';
		fs.mkdirSync(path.join(root, 'entities/old'));
		fs.writeFileSync(path.join(root, 'entities/twin.yaml'), twin);
		fs.writeFileSync(path.join(root, 'entities/old/other.yaml'), twin);
		const { status, stdout, stderr } = spawnSync('bun', [CLI, 'entity', 'validate', '--cwd', root], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
		expect(stdout + stderr).toMatch(/Duplicate entity name: twin, declared in .*other\.yaml/);
		expect(stdout + stderr).toMatch(/Duplicate entity name: twin, declared in .*twin\.yaml/);
		expect(status).toBe(1);
	});
});

describe('entity noun — list', () => {
	test('prints table with the fixture entity', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result, out } = await captureStdoutWrite(() =>
			cli.run(['entity', 'list', '--cwd', root])
		);
		expect(result).toBe(0);
		expect(out).toContain('NAME');
		expect(out).toContain('contact');
	});

	test('json format emits structured payload', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { out } = await captureStdoutWrite(() =>
			cli.run(['entity', 'list', '--format', 'json', '--cwd', root])
		);
		const parsed = JSON.parse(out);
		expect(parsed.command).toBe('entity list');
		expect(parsed.entities[0].name).toBe('contact');
	});
});

describe('entity noun — new --dry-run', () => {
	test('a relation-key collision fails the dry run cleanly, not with a stack trace', async () => {
		// REL-1 §3: a collision is an authoring error. The real run reports it
		// and exits 1; the dry run must do the same instead of throwing out of
		// the command.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entity-collide-'));
		tempDirs.push(root);
		fs.mkdirSync(path.join(root, 'entities'), { recursive: true });
		fs.mkdirSync(path.join(root, 'junctions'), { recursive: true });
		const entityYaml = (name: string, plural: string, extra: string[] = []) =>
			[
				'entity:',
				`  name: ${name}`,
				`  plural: ${plural}`,
				'fields:',
				'  title:',
				'    type: string',
				...extra,
				'',
			].join('\n');
		fs.writeFileSync(
			path.join(root, 'entities', 'opportunity.yaml'),
			entityYaml('opportunity', 'opportunities', [
				'relationships:',
				// The key the junction below derives for its many-to-many hop.
				'  contacts:',
				'    type: has_many',
				'    target: contact',
				'    foreign_key: opportunity_id',
			]),
		);
		fs.writeFileSync(path.join(root, 'entities', 'contact.yaml'), entityYaml('contact', 'contacts'));
		fs.writeFileSync(
			path.join(root, 'junctions', 'opportunity_contact.yaml'),
			['pattern: Junction', 'between: [opportunity, contact]', ''].join('\n'),
		);
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'paths:\n  entities: entities\n');

		setJsonMode(true);
		const cli = buildCli();
		const { result, out } = await captureStdoutWrite(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'contact.yaml'),
				'--dry-run',
				'--force',
				'--json',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
		const json = JSON.parse(out.slice(out.indexOf('{')));
		expect(json.stopped).toBe('pre-flight');
		expect(json.failed.map((f: { message: string }) => f.message).join()).toContain("'contacts' is declared by");
	});

	test('reports plan without invoking hygen', async () => {
		const root = mkSelfContainedProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result, out } = await captureStdoutWrite(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'note.yaml'),
				'--dry-run',
				'--force',
				'--cwd',
				root,
			])
		);
		expect(result).toBe(0);
		expect(out).toContain('Dry run');
		expect(out).toContain('note');
		expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
	});

	test('predicts the refusal of an entity that refers to one with no YAML', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const { result, out } = await captureStdoutWrite(() => buildCli().run(['entity', 'new', '--all', '--dry-run', '--json', '--cwd', root]));
		expect(result).toBe(1);
		expect(JSON.parse(out).failed[0]).toMatchObject({ name: 'contact.yaml', message: expect.stringContaining("references 'account', which has no entity YAML") });
	});

	test('honors paths.events_dir for custom events source directory', async () => {
		const root = mkSelfContainedProject();
		tempDirs.push(root);
		// Overwrite config to point at a custom events dir and drop a
		// uniquely-named event YAML there. The generated `registry.ts` /
		// `types.ts` payload will reference the event type by name only if
		// codegen reads from the custom dir — so grepping JSON output for
		// the type name proves the resolver honored `paths.events_dir`.
		fs.writeFileSync(
			path.join(root, 'codegen.config.yaml'),
			'paths:\n  entities: entities\n  events_dir: custom-events\n',
		);
		fs.mkdirSync(path.join(root, 'custom-events'), { recursive: true });
		fs.writeFileSync(
			path.join(root, 'custom-events', 'marker_event_f4.yaml'),
			[
				'type: marker_event_f4',
				'direction: inbound',
				'source: test',
				'version: 1',
				'payload:',
				'  value:',
				'    type: string',
				'',
			].join('\n'),
		);
		grantEverything(root);
		const cli = buildCli();
		const { result, out } = await captureStdoutWrite(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'note.yaml'),
				'--dry-run',
				'--force',
				'--cwd',
				root,
				'--json',
			])
		);
		expect(result).toBe(0);
		expect(out).toContain('marker_event_f4');
	});

	test('rejects both --all and positional yaml', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await captureStdoutWrite(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'contact.yaml'),
				'--all',
				'--cwd',
				root,
			])
		);
		expect(result).toBe(2);
	});

	test('fails when no yaml and no --all', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		const cli = buildCli();
		const { result } = await captureStdoutWrite(() =>
			cli.run(['entity', 'new', '--cwd', root])
		);
		expect(result).toBe(2);
	});

	test('--all stops on an invalid YAML alongside a valid one, by name (#915)', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		// A file with no `entity:` key next to the valid contact fixture. The
		// whole-set post-steps would otherwise skip it silently, so it is a
		// run-level rejection: nothing is planned. (`codegen init` seeds no such
		// file — its `entities/README.md` is not YAML.)
		fs.writeFileSync(
			path.join(root, 'entities', 'broken.yaml'),
			'not_an_entity:\n  name: broken\n',
		);
		const cli = buildCli();
		const { result, out } = await captureStdoutWrite(() =>
			cli.run([
				'entity',
				'new',
				'--all',
				'--dry-run',
				'--force',
				'--json',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
		const parsed = JSON.parse(out);
		expect(parsed.command).toBe('entity new');
		expect(parsed.stopped).toBe('pre-flight');
		expect(parsed.failed).toHaveLength(1);
		expect(parsed.failed[0].name).toBe('broken.yaml');
		expect(parsed.failed[0].message.length).toBeGreaterThan(0);
	});

	test('--all --no-continue-on-error restores fatal exit for invalid YAML', async () => {
		const root = mkTempProject();
		tempDirs.push(root);
		fs.writeFileSync(
			path.join(root, 'entities', 'broken.yaml'),
			'not_an_entity:\n  name: broken\n',
		);
		const cli = buildCli();
		const { result } = await captureStdoutWrite(() =>
			cli.run([
				'entity',
				'new',
				'--all',
				'--dry-run',
				'--force',
				'--no-continue-on-error',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
	});
});

/** Run the CLI capturing stdout and stderr separately (text mode). */
function captureStreams<T>(
	fn: () => Promise<T>,
): Promise<{ result: T; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const decode = (d: string | Uint8Array) =>
		typeof d === 'string' ? d : new TextDecoder().decode(d);
	const origOut = process.stdout.write.bind(process.stdout);
	const origErrWrite = process.stderr.write.bind(process.stderr);
	const origLog = console.log;
	const origError = console.error;
	const origWarn = console.warn;
	process.stdout.write = ((d: string | Uint8Array) => {
		out.push(decode(d));
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((d: string | Uint8Array) => {
		err.push(decode(d));
		return true;
	}) as typeof process.stderr.write;
	console.log = (...a: unknown[]) => void out.push(a.map(String).join(' ') + '\n');
	console.error = (...a: unknown[]) => void err.push(a.map(String).join(' ') + '\n');
	console.warn = (...a: unknown[]) => void err.push(a.map(String).join(' ') + '\n');
	return (async () => {
		try {
			const result = await fn();
			return { result, out: out.join(''), err: err.join('') };
		} finally {
			process.stdout.write = origOut;
			process.stderr.write = origErrWrite;
			console.log = origLog;
			console.error = origError;
			console.warn = origWarn;
		}
	})();
}

// #627: the reason a target was rejected is printed in every mode.
// `--continue-on-error` (the default) decides whether the run stops, never
// whether the reason is shown.
describe('entity noun — new reports every pre-flight rejection', () => {
	function mkInvalidProject(): string {
		const root = mkSelfContainedProject();
		tempDirs.push(root);
		// `config:` at the YAML root instead of inside `entity:` — the CAP-1 miss.
		fs.writeFileSync(
			path.join(root, 'entities', 'bad.yaml'),
			[
				'entity:',
				'  name: bad',
				'  plural: bads',
				'config:',
				'  x: 1',
				'fields:',
				'  title:',
				'    type: string',
				'',
			].join('\n'),
		);
		return root;
	}

	test('default mode: one invalid YAML prints its reason and exits 1', async () => {
		const root = mkInvalidProject();
		const cli = buildCli();
		const { result, err } = await captureStreams(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'bad.yaml'),
				'--force',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
		expect(err).toContain('bad.yaml');
		expect(err).toContain('Unrecognized key: "config"');
	});

	test('JSON mode: the rejection and its details are in the payload', async () => {
		const root = mkInvalidProject();
		const cli = buildCli();
		const { result, out } = await captureStreams(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'bad.yaml'),
				'--force',
				'--json',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
		const parsed = JSON.parse(out);
		expect(parsed.totals.failed).toBe(1);
		expect(parsed.failed[0].name).toBe('bad.yaml');
		expect(parsed.failed[0].details.join('\n')).toContain('Unrecognized key: "config"');
	});

	test('--no-continue-on-error --json stops before generating and says why', async () => {
		const root = mkInvalidProject();
		const cli = buildCli();
		const { result, out } = await captureStreams(() =>
			cli.run([
				'entity',
				'new',
				'--all',
				'--force',
				'--json',
				'--no-continue-on-error',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
		const parsed = JSON.parse(out);
		expect(parsed.stopped).toBe('pre-flight');
		expect(parsed.failed.map((f: { name: string }) => f.name)).toEqual(['bad.yaml']);
		expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
	});

	test('an invalid emits: rejects the entity with its reason in default mode', async () => {
		const root = mkSelfContainedProject();
		tempDirs.push(root);
		fs.appendFileSync(
			path.join(root, 'entities', 'note.yaml'),
			'emits:\n  - no_such_event\n',
		);
		const cli = buildCli();
		const { result, err } = await captureStreams(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'note.yaml'),
				'--dry-run',
				'--force',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
		expect(err).toContain('note.yaml — emits: validation failed');
		expect(err).toContain("emits 'no_such_event' has no matching");
	});

	test('an entity with emits: and roles: errors reports both', async () => {
		const root = mkSelfContainedProject();
		tempDirs.push(root);
		fs.appendFileSync(
			path.join(root, 'entities', 'note.yaml'),
			[
				'emits:',
				'  - no_such_event',
				'roles:',
				'  author:',
				'    target: nobody',
				'    cardinality: one',
				'',
			].join('\n'),
		);
		const cli = buildCli();
		const { result, out } = await captureStreams(() =>
			cli.run([
				'entity',
				'new',
				path.join(root, 'entities', 'note.yaml'),
				'--dry-run',
				'--force',
				'--json',
				'--cwd',
				root,
			]),
		);
		expect(result).toBe(1);
		const parsed = JSON.parse(out);
		expect(parsed.invalid).toHaveLength(1);
		expect(parsed.invalid[0].message).toBe('emits: and roles: validation failed');
		const details = parsed.invalid[0].details.join('\n');
		expect(details).toContain("emits 'no_such_event'");
		expect(details).toContain('nobody');
	});
});

describe('entity noun — module shape', () => {
	test('exports canonical command classes', () => {
		expect(entityNoun.name).toBe('entity');
		expect(entityNoun.commandClasses).toContain(EntityNewCommand);
		expect(entityNoun.commandClasses).toContain(EntityListCommand);
		expect(entityNoun.commandClasses).toContain(EntityValidateCommand);
	});
});

// PATH-0 review: `paths.entities` has ONE value. A configured directory that
// does not exist is reported as that directory — a stale `entities/` next to it
// is never read in its place.
describe('entity noun — a missing paths.entities is reported, never replaced by entities/', () => {
	function mkStaleProject(): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'path0-'));
		tempDirs.push(root);
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'paths:\n  entities: definitions/entities\n');
		fs.mkdirSync(path.join(root, 'entities'));
		fs.writeFileSync(
			path.join(root, 'entities', 'leftover.yaml'),
			'entity:\n  name: leftover\n  plural: leftovers\nfields:\n  name:\n    type: string\n',
		);
		return root;
	}

	for (const argv of [
		['entity', 'new', '--all', '--dry-run'],
		['entity', 'list'],
		['entity', 'validate'],
	]) {
		test(argv.join(' '), async () => {
			const root = mkStaleProject();
			const { result, out, err } = await captureStreams(() =>
				buildCli().run([...argv, '--cwd', root]),
			);
			expect(result).toBe(1);
			expect(out + err).toContain(path.join(root, 'definitions', 'entities'));
			expect(out + err).not.toContain('leftover');
		});
	}
});
