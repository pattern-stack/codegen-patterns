/**
 * JOBS-2 (#664) — `entity new` rejects the run on an input every entity's
 * output depends on: an invalid `definitions/jobs/*.yaml`, or an app-pattern
 * file the loader cannot register. Each joins the CLI-0 (#627) rejection list —
 * printed in every mode, carried in `--json` — and stops the run before hygen
 * whatever `--continue-on-error` says (it is not one entity's problem). Nothing
 * is written: no barrel, no event / bridge registry, no orchestration barrel
 * from a partial pattern set. A stale `<type>.job.generated.ts` is left on disk
 * and named.
 *
 * CLI-1 (#666): a provider YAML with a blocking issue is the same kind of input
 * — its module, change sources and assemblies feed every integrated entity's
 * wiring — and is rejected the same way.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import { grantEverything } from '../../../test/_grant-everything.js';
import entityNoun from '../../cli/commands/entity.js';
import { setJsonMode } from '../../cli/ui/json.js';

const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

const VALID_ENTITY =
	'entity:\n  name: note\n  plural: notes\nfields:\n  body:\n    type: string\n';

const VALID_JOB = [
	'type: note_poll',
	'pool: integration',
	'triggers:',
	'  - schedule: { every: 15m, align: true }',
	'arms:',
	'  - kind: poll',
	'    domain: note',
	'    read:',
	'      mode: poll',
	'      poll:',
	'        cursor: { kind: timestamp, field: updated_at }',
	'      mapping:',
	'        - { source: id, target: external_id }',
	'',
].join('\n');

/**
 * A package-mode project with one valid entity. `integration` is on the install
 * list because every job arm's `read:` block types against it (#745); the #745
 * tests below build a project without it.
 */
function mkProject(config = 'paths:\n  entities: entities\nsubsystems:\n  install: [integration]\n'): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-reject-'));
	tempDirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), config);
	fs.mkdirSync(path.join(root, 'entities'));
	fs.writeFileSync(path.join(root, 'entities', 'note.yaml'), VALID_ENTITY);
	return root;
}

function writeJob(root: string, name: string, body: string): string {
	const file = path.join(root, 'definitions/jobs', name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, body);
	return file;
}

function writeBrokenPattern(root: string): string {
	const file = path.join(root, 'src/patterns/broken.pattern.ts');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "throw new Error('pattern file exploded at import');\nexport {};\n");
	return file;
}

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	if (argv[0] === 'entity' && argv[1] === 'new') grantEverything(argv[argv.indexOf('--cwd') + 1]!);
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of entityNoun.commandClasses) cli.register(Cls);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	const orig = {
		write: process.stdout.write.bind(process.stdout),
		log: console.log,
		warn: console.warn,
		error: console.error,
	};
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	console.log = push;
	console.warn = push;
	console.error = push;
	try {
		const code = await cli.run(argv);
		return { code, out: chunks.join('') };
	} finally {
		process.stdout.write = orig.write;
		console.log = orig.log;
		console.warn = orig.warn;
		console.error = orig.error;
	}
}

const modulesBarrel = (root: string) => path.join(root, 'src/generated/modules.ts');
/** A file hygen writes for the `note` entity — absent means hygen never ran. */
const noteEntity = (root: string) => path.join(root, 'src/modules/notes/note.entity.ts');

describe('entity new rejects the run on an invalid job YAML (#664)', () => {
	test('text mode — names the YAML and its reason, exit 1, nothing generated (default --continue-on-error)', async () => {
		const root = mkProject();
		writeJob(root, 'note_poll.yaml', VALID_JOB);
		writeJob(root, 'broken_poll.yaml', 'type: broken_poll\npool: 42\n');
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('broken_poll.yaml — ');
		expect(out).toContain("Invalid input: expected string, received number at 'pool'");
		expect(out).not.toContain('generating note');
		expect(fs.existsSync(modulesBarrel(root))).toBe(false);
		expect(fs.existsSync(noteEntity(root))).toBe(false);
		expect(fs.existsSync(path.join(root, 'src/jobs/note_poll.job.generated.ts'))).toBe(false);
	});

	test('JSON mode — the rejection is in failed[], stopped at pre-flight', async () => {
		const root = mkProject();
		const file = writeJob(root, 'mismatch.yaml', VALID_JOB);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		const payload = JSON.parse(out);
		expect(payload).toMatchObject({
			command: 'entity new',
			stopped: 'pre-flight',
			totals: { succeeded: 0, failed: 1 },
			failed: [
				{
					name: 'mismatch.yaml',
					file,
					message: "Job file 'mismatch' must contain 'type: mismatch' (found 'type: note_poll')",
				},
			],
		});
		expect(fs.existsSync(modulesBarrel(root))).toBe(false);
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});

	test('a previously emitted base is left on disk and named as stale', async () => {
		const root = mkProject();
		writeJob(root, 'note_poll.yaml', 'type: note_poll\npool: 42\n');
		const stale = path.join(root, 'src/jobs/note_poll.job.generated.ts');
		fs.mkdirSync(path.dirname(stale), { recursive: true });
		fs.writeFileSync(stale, '// @generated — from the last valid note_poll.yaml\n');
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		const [rejection] = JSON.parse(out).failed;
		expect(fs.existsSync(noteEntity(root))).toBe(false);
		expect(rejection.details).toContain(
			`${stale} is stale: emitted from this job's last valid definition, it is left on disk until the YAML loads again`,
		);
		expect(fs.readFileSync(stale, 'utf-8')).toBe('// @generated — from the last valid note_poll.yaml\n');
	});

	test('a valid job — the run is unchanged: exit 0, handler base emitted', async () => {
		const root = mkProject();
		writeJob(root, 'note_poll.yaml', VALID_JOB);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(out).not.toContain('note_poll.yaml —');
		expect(code).toBe(0);
		expect(fs.existsSync(path.join(root, 'src/jobs/note_poll.job.generated.ts'))).toBe(true);
		expect(fs.existsSync(noteEntity(root))).toBe(true);
	}, 60_000);
});

const INTEGRATION_MISSING =
	"job 'note_poll' arm 'note' (kind: poll) has a `read:` block, which types against the integration subsystem — not installed. Run `codegen subsystem install integration`.";

describe('entity new rejects the run on a job whose arm reads through an uninstalled integration subsystem (#745)', () => {
	test('package mode, integration not in subsystems.install — names the job, the arm and the install command; exit 1, nothing written', async () => {
		const root = mkProject('paths:\n  entities: entities\nsubsystems:\n  install: [events, jobs, bridge]\n');
		writeJob(root, 'note_poll.yaml', VALID_JOB);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain(`note_poll.yaml — ${INTEGRATION_MISSING}`);
		expect(out).not.toContain('generating note');
		expect(fs.existsSync(path.join(root, 'src/jobs/note_poll.job.generated.ts'))).toBe(false);
		expect(fs.existsSync(modulesBarrel(root))).toBe(false);
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});

	test('JSON mode — the refusal is in failed[], stopped at pre-flight', async () => {
		const root = mkProject('paths:\n  entities: entities\n');
		const file = writeJob(root, 'note_poll.yaml', VALID_JOB);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(JSON.parse(out)).toMatchObject({
			command: 'entity new',
			stopped: 'pre-flight',
			totals: { succeeded: 0, failed: 1 },
			failed: [{ name: 'note_poll.yaml', file, message: INTEGRATION_MISSING, details: [] }],
		});
	});

	test('vendored mode — "installed" is the vendored integration.module.ts, not a stub directory', async () => {
		const root = mkProject('runtime: vendored\npaths:\n  entities: entities\nsubsystems:\n  install: [integration]\n');
		writeJob(root, 'note_poll.yaml', VALID_JOB);
		// A protocol stub without the module file is `incomplete`, not installed.
		const dir = path.join(root, 'src/shared/subsystems/integration');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'integration.protocol.ts'), 'export {};\n');
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(JSON.parse(out).failed).toMatchObject([{ name: 'note_poll.yaml', message: INTEGRATION_MISSING }]);
	});
});

describe('entity new rejects the run on an app-pattern file it cannot load (JOBS-2, from the #660 audit)', () => {
	test('text mode — names the file, exit 1, the orchestration barrel is not rewritten', async () => {
		const root = mkProject();
		writeBrokenPattern(root);
		const barrel = path.join(root, 'src/orchestration/index.ts');
		fs.mkdirSync(path.dirname(barrel), { recursive: true });
		fs.writeFileSync(barrel, '// previous orchestration barrel\n');
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('broken.pattern.ts — app pattern file could not be loaded');
		expect(out).toContain('pattern file exploded at import');
		expect(fs.readFileSync(barrel, 'utf-8')).toBe('// previous orchestration barrel\n');
		expect(fs.existsSync(modulesBarrel(root))).toBe(false);
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});

	test('JSON mode — the rejection is in failed[]', async () => {
		const root = mkProject();
		const file = writeBrokenPattern(root);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		const payload = JSON.parse(out);
		expect(payload).toMatchObject({
			command: 'entity new',
			stopped: 'pre-flight',
			failed: [{ name: 'broken.pattern.ts', file, message: 'app pattern file could not be loaded' }],
		});
		expect(payload.failed[0].details[0]).toContain('pattern file exploded at import');
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});
});

describe("entity new rejects the run on an entity over an installed subsystem's table (SCHEMA-1)", () => {
	test('the migration would declare the table twice: both owners named, nothing written', async () => {
		const root = mkProject('paths:\n  entities: entities\nsubsystems:\n  install: [events]\n');
		const file = path.join(root, 'entities', 'note.yaml');
		fs.writeFileSync(file, VALID_ENTITY.replace('  plural: notes\n', '  plural: notes\n  table: domain_events\n'));
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(JSON.parse(out).failed).toMatchObject([
			{ file, message: expect.stringContaining("entity 'note' and subsystem 'events' resolve to the same SQL table 'domain_events'") },
		]);
		// Renaming its `table:` would rename the subsystem's own in the next migration.
		expect(JSON.parse(out).failed[0].message).toContain("subsystem 'events' declares this table: delete entity 'note'");
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});
});

const PROVIDER = (surface: string) =>
	[
		'slug: hubspot',
		'display_name: HubSpot',
		'auth:',
		'  type: oauth2',
		"  strategy: '@app/integrations/providers/hubspot/hubspot-oauth.strategy#HubspotOAuthStrategy'",
		'  scopes: [crm.objects.contacts.read]',
		'client:',
		"  class: '@app/integrations/providers/hubspot/hubspot.client#HubspotClient'",
		'  base_url: https://api.hubapi.com',
		`surfaces: [${surface}]`,
		'',
	].join('\n');

/** The project's `note` entity declares `surface: crm`; no tsconfig, so the import check is skipped. */
function mkSurfaceProject(): string {
	const root = mkProject();
	fs.writeFileSync(
		path.join(root, 'entities', 'note.yaml'),
		VALID_ENTITY.replace('  plural: notes\n', '  plural: notes\n  surface: crm\n'),
	);
	return root;
}

function writeProvider(root: string, name: string, body: string): string {
	const file = path.join(root, 'definitions/providers', name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, body);
	return file;
}

const providerModule = (root: string) =>
	path.join(root, 'src/integrations/providers/hubspot/hubspot.provider.module.ts');

describe('entity new rejects the run on a provider YAML with a blocking issue (CLI-1, #666)', () => {
	test('text mode — an unknown surface: names the YAML, exit 1, nothing generated (default --continue-on-error)', async () => {
		const root = mkSurfaceProject();
		writeProvider(root, 'hubspot.yaml', PROVIDER('mail'));
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain(
			"hubspot.yaml — provider hubspot: surface 'mail' is not declared by any entity (known surfaces: crm)",
		);
		expect(out).not.toContain('generating note');
		expect(fs.existsSync(modulesBarrel(root))).toBe(false);
		expect(fs.existsSync(noteEntity(root))).toBe(false);
		expect(fs.existsSync(providerModule(root))).toBe(false);
	});

	test('JSON mode — the rejection is in failed[], stopped at pre-flight', async () => {
		const root = mkSurfaceProject();
		const file = writeProvider(root, 'hubspot.yaml', PROVIDER('mail'));
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		expect(JSON.parse(out)).toMatchObject({
			command: 'entity new',
			stopped: 'pre-flight',
			totals: { succeeded: 0, failed: 1 },
			failed: [
				{
					name: 'hubspot.yaml',
					file,
					message: "provider hubspot: surface 'mail' is not declared by any entity (known surfaces: crm)",
					details: [],
				},
			],
		});
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});

	test('JSON mode — a provider YAML that does not load (schema), whatever --continue-on-error says', async () => {
		const root = mkSurfaceProject();
		const file = writeProvider(root, 'broken.yaml', 'slug: broken\n');
		const { code, out } = await run([
			'entity', 'new', '--all', '--force', '--continue-on-error', '--json', '--cwd', root,
		]);
		expect(code).toBe(1);
		const payload = JSON.parse(out);
		expect(payload).toMatchObject({
			command: 'entity new',
			stopped: 'pre-flight',
			failed: [{ name: 'broken.yaml', file }],
		});
		expect(payload.failed[0].message).toContain("Invalid input: expected array, received undefined at 'surfaces'");
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});

	test('a valid provider — the run is unchanged: exit 0, provider module emitted', async () => {
		const root = mkSurfaceProject();
		writeProvider(root, 'hubspot.yaml', PROVIDER('crm'));
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(out).not.toContain('hubspot.yaml —');
		expect(code).toBe(0);
		expect(fs.existsSync(providerModule(root))).toBe(true);
		expect(fs.existsSync(noteEntity(root))).toBe(true);
	}, 60_000);
});

// ---------------------------------------------------------------------------
// JUNC-0 (#678) — the junction set is a run-level input
// ---------------------------------------------------------------------------
// Every junction is mirrored onto both parents' service + module, rendered by
// the parents' own templates from the junction YAMLs. A junction file the
// pre-flight skipped would silently drop that fan-out, so every YAML under
// junctions/ is a junction or a rejection (unparseable, or not
// `pattern: Junction`) — and so is a junction naming an entity with no YAML
// (its fan-out would import a module that is never generated).

function writeJunction(root: string, name: string, body: string): string {
	const file = path.join(root, 'junctions', name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, body);
	return file;
}

describe('entity new rejects the run on a bad junction YAML (JUNC-0, #678)', () => {
	test('a junction file that fails the schema — named, exit 1, nothing generated', async () => {
		const root = mkProject();
		writeJunction(root, 'broken.yaml', 'pattern: Junction\nbetween: [note, note]\n');
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain('broken.yaml — ');
		expect(fs.existsSync(noteEntity(root))).toBe(false);
		expect(fs.existsSync(modulesBarrel(root))).toBe(false);
	});

	test('a junction naming an entity with no YAML — named, exit 1, nothing generated', async () => {
		const root = mkProject();
		writeJunction(root, 'note_ghost.yaml', 'pattern: Junction\nbetween: [note, ghost]\n');
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain("note_ghost.yaml — junction 'note_ghost' names 'ghost', which no entity YAML declares");
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});

	test('--json carries the rejection in the pre-flight payload', async () => {
		const root = mkProject();
		writeJunction(root, 'note_ghost.yaml', 'pattern: Junction\nbetween: [note, ghost]\n');
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--json', '--cwd', root]);
		expect(code).toBe(1);
		const payload = JSON.parse(out.slice(out.indexOf('{')));
		expect(payload.stopped).toBe('pre-flight');
		expect(payload.failed.map((f: { name: string }) => f.name)).toContain('note_ghost.yaml');
	});

	test.each([
		['unparseable YAML', 'broken.yaml', 'pattern: Junction\nbetween: [note, \n', 'Invalid YAML syntax'],
		['lowercase pattern', 'typo.yaml', 'pattern: junction\nbetween: [note, user]\n', 'not a junction definition'],
		['some other YAML', 'README.yaml', 'notes: [this is not a junction]\n', 'not a junction definition'],
	])('every YAML under junctions/ is a junction or a rejection — %s', async (_label, name, body, reason) => {
		const root = mkProject();
		writeJunction(root, name, body);
		const { code, out } = await run(['entity', 'new', '--all', '--force', '--cwd', root]);
		expect(code).toBe(1);
		expect(out).toContain(`${name} — `);
		expect(out).toContain(reason);
		expect(fs.existsSync(noteEntity(root))).toBe(false);
	});
});
