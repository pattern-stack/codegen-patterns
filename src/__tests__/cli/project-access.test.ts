/**
 * `codegen project access` and the `entity new` post-step (ACCESS-1, ADR-049 §4), over the access fixture project
 * (`test/fixtures/access/`) copied to a scratch directory so a test can change one declaration.
 *
 * Each failure test asserts the failure's subject (the permission, the grant) and the exit code, so the command and
 * `--check` can fail on what they exist to catch.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';

import projectNoun from '../../cli/commands/project.js';
import { loadContext } from '../../cli/shared/context.js';
import { AccessIssuesError, accessWarningLines, regenerateAccess } from '../../cli/shared/project-access.js';
import { ISSUE_RULES } from '../../derived/access/index.js';
import { setJsonMode } from '../../cli/ui/json.js';
import type { AccessIssue, ProjectAccess } from '../../derived/access/index.js';

const FIXTURE = path.resolve(import.meta.dir, '../../../test/fixtures/access');
const tempDirs: string[] = [];

afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

/** The fixture project, with its config rewritten by `edit` (text in, text out). */
function mkProject(edit: (config: string) => string = (c) => c): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-access-'));
	tempDirs.push(root);
	fs.cpSync(FIXTURE, root, { recursive: true });
	const file = path.join(root, 'codegen.config.yaml');
	const before = fs.readFileSync(file, 'utf-8');
	const after = edit(before);
	fs.writeFileSync(file, after);
	return root;
}

/** Replace exactly one occurrence, or fail the test: an edit that matched nothing would test nothing. */
function swap(text: string, from: string, to: string): string {
	if (text.split(from).length !== 2) throw new Error(`expected exactly one '${from}' in the fixture config`);
	return text.replace(from, to);
}

const withoutInvoiceDelete = (c: string) => swap(c, '        - { entity: invoice, actions: [delete] }\n', '');
const withTypo = (c: string) => swap(c, '{ entity: task, actions: [reassign] }', '{ entity: tsak, actions: [reassign] }');
const withoutAccess = (c: string) => c.slice(0, c.indexOf('\naccess:'));

async function run(argv: string[]): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of projectNoun.commandClasses) cli.register(Cls);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	const orig = { write: process.stdout.write.bind(process.stdout), log: console.log, warn: console.warn, error: console.error };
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

describe('project access', () => {
	test('prints the roles, the table and where each grant comes from; a clean project passes --check', async () => {
		const { code, out } = await run(['project', 'access', '--check', '--cwd', mkProject()]);
		expect(code).toBe(0);
		expect(out).toContain('member (default)');
		expect(out).toContain('Who can do what (3 roles, 43 permissions)');
		expect(out).toContain('admin ← bookkeeper ← send_invoices');
		// A base that does not grant its kinds: its delete checks the kind's delete on a row of that kind.
		expect(out).toContain('asset.DeleteAssetUseCase\n    image.delete on a row whose kind is image');
		expect(out).toMatch(/image\.delete\s+nobody/);
		expect(out).toContain('each is granted to a role or listed under nobody');
	});

	test('--check fails on a permission no role is granted, naming it', async () => {
		const root = mkProject(withoutInvoiceDelete);
		const checked = await run(['project', 'access', '--check', '--cwd', root]);
		expect(checked.code).toBe(1);
		expect(checked.out).toContain('no role is granted these, so nobody could use them:\n\n  invoice.delete\n');
		// Without --check it prints the same line and exits 0: the command is a view.
		const viewed = await run(['project', 'access', '--cwd', root]);
		expect(viewed.code).toBe(0);
		expect(viewed.out).toContain('no role is granted these, so nobody could use them:\n\n  invoice.delete\n');
	});

	test('--check fails on a grant that names an entity that does not exist, naming the grant', async () => {
		const { code, out } = await run(['project', 'access', '--check', '--cwd', mkProject(withTypo)]);
		expect(code).toBe(1);
		expect(out).toContain("access.roles.member.grants[1]: grants on the entity 'tsak', which does not exist");
	});

	test("--check fails when what the app does by itself has no role, or can't tell whose it is (ACCESS-2b-1)", async () => {
		const installed = (events: string) => (c: string) =>
			`${swap(c, 'runtime: vendored', 'runtime: package')}\nsubsystems:\n  install: [events, jobs]\nevents: ${events}\n`;
		const project = (events: string) => {
			const root = mkProject(installed(events));
			fs.appendFileSync(path.join(root, 'entities/task.yaml'), '\ntenant_scoped: true\n');
			return root;
		};
		const { code, out } = await run(['project', 'access', '--check', '--cwd', project('{ multi_tenant: false }')]);
		expect(code).toBe(1);
		expect(out).toContain("jobs and event handlers run as the role 'system', which is not declared, so they hold no permission. Declare it, and grant it what they do.\n");
		expect(out).toContain('    system:\n      about: What jobs, integration runs and event handlers run as. No person has it.\n      grants: [do_the_work]');
		expect(out).toContain('task belongs to a tenant');
		expect(out).toContain('events: { multi_tenant: true }');
		const said = await run(['project', 'access', '--check', '--cwd', project('{ multi_tenant: true }')]);
		expect(said.out).not.toContain('belongs to a tenant');
	});

	test('--json carries the whole derivation and its issues', async () => {
		const { code, out } = await run(['project', 'access', '--json', '--cwd', mkProject(withoutInvoiceDelete)]);
		expect(code).toBe(0);
		const payload = JSON.parse(out) as { command: string; ok: boolean; access: ProjectAccess };
		expect(payload.command).toBe('project access');
		expect(payload.ok).toBe(false);
		expect(payload.access.issues.map((i) => [i.rule, i.at])).toEqual([['coverage', 'invoice']]);
		expect(payload.access.table.roles.map((r) => r.name)).toEqual(['member', 'bookkeeper', 'admin']);
		expect(payload.access.catalog.permissions).toHaveLength(43);
	});

	test('with no `access:` block: the catalog, no roles, and --check fails, since nothing is granted', async () => {
		const root = mkProject(withoutAccess);
		const checked = await run(['project', 'access', '--check', '--cwd', root]);
		expect(checked.code).toBe(1);
		expect(checked.out).toContain('Who can do what (0 roles, 43 permissions)');
		expect(checked.out).toContain('No `access:` block in codegen.config.yaml');
		expect(checked.out).toContain('this app says nowhere who can do what, and its services are about to ask.');
		expect(checked.out).toContain('        - { entity: task, actions: [read, create, update, delete, reassign] }\n');
		// A view still exits 0.
		expect((await run(['project', 'access', '--cwd', root])).code).toBe(0);
	});

	test('a definition that does not validate is an error envelope in --json, never an empty stdout', async () => {
		const root = mkProject();
		fs.writeFileSync(path.join(root, 'entities', 'task.yaml'), 'entity:\n  name: task\n  plural: tasks\nfields: {}\npermissions: [Reassign]\n');
		const { code, out } = await run(['project', 'access', '--json', '--cwd', root]);
		expect(code).toBe(1);
		const payload = JSON.parse(out) as { status: string; error: string };
		expect(payload.status).toBe('error');
		expect(payload.error).toContain('snake_case action name');
	});
});

describe("a warning's one line", () => {
	test('says what goes wrong, for every rule that warns', () => {
		const line = (rule: AccessIssue['rule'], at: string) => accessWarningLines([{ rule, at, message: '', severity: 'warning' }]).join('\n');
		expect(line('unused', 'contexts.work')).toBe(
			'access: 1 warning: contexts.work (a declaration that reaches nothing). `codegen project access` says how to fix each; `--check` fails on them.',
		);
		for (const [rule, { severity }] of Object.entries(ISSUE_RULES)) {
			if (severity === 'warning') expect(line(rule as AccessIssue['rule'], 'here')).not.toContain(rule);
		}
	});

	test('the tables every tenant reads have a line of their own, the last, however many there are', () => {
		const open = (entity: string): AccessIssue => ({ rule: 'tenant_unsaid', at: `entity ${entity}: tenant_scoped`, message: '', severity: 'warning' });
		const lines = accessWarningLines([open('household'), { rule: 'unused', at: 'contexts.work', message: '', severity: 'warning' }, open('task')]);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toStartWith('access: 1 warning: contexts.work (');
		expect(lines[1]).toBe(
			"access: every tenant reads every row of 'household', 'task', and nothing says that is meant. Write 'tenant_scoped: true' or 'tenant_scoped: false' on each. " +
				'`codegen project access` says more of each; `--check` fails until then.',
		);
	});
});

describe('the `entity new` post-step', () => {
	const files = (root: string) => ({
		permissions: path.join(root, 'src/generated/permissions.ts'),
		doc: path.join(root, 'src/generated/ACCESS.md'),
	});

	test('writes permissions.ts and ACCESS.md for a clean project', async () => {
		const root = mkProject();
		const result = await regenerateAccess({ ctx: await loadContext({ cwd: root, skipDetection: true }) });
		expect(result.warnings).toEqual([]);
		expect(result.permissionsFile).toBe(files(root).permissions);
		expect(fs.readFileSync(files(root).permissions, 'utf-8')).toContain("'invoice_note.delete',");
		expect(fs.readFileSync(files(root).doc, 'utf-8')).toContain('| invoice.delete |  |  | yes |  |');
	});

	test('a grant that names nothing stops both files, and the error names the grant', async () => {
		const root = mkProject(withTypo);
		const ctx = await loadContext({ cwd: root, skipDetection: true });
		let thrown: unknown;
		try {
			await regenerateAccess({ ctx });
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(AccessIssuesError);
		expect((thrown as Error).message).toContain("access.roles.member.grants[1]: grants on the entity 'tsak', which does not exist");
		expect(fs.existsSync(files(root).permissions)).toBe(false);
		expect(fs.existsSync(files(root).doc)).toBe(false);
	});

	test('a permission no role is granted stops both files, and the error has the lines to paste', async () => {
		expect(ISSUE_RULES).toEqual({ reference: { severity: 'error' }, coverage: { severity: 'error' }, unnamed_tenant: { severity: 'error' }, kind_unasked: { severity: 'error' }, synced_fields: { severity: 'warning' }, tenant_unsaid: { severity: 'warning' }, unused: { severity: 'warning' } });
		const root = mkProject(withoutInvoiceDelete);
		const ctx = await loadContext({ cwd: root, skipDetection: true });
		const refused = await regenerateAccess({ ctx }).catch((err: unknown) => err as AccessIssuesError);
		expect(refused).toBeInstanceOf(AccessIssuesError);
		expect((refused as AccessIssuesError).issues.map((i) => i.at)).toEqual(['invoice']);
		expect((refused as AccessIssuesError).message).toContain('        - { entity: invoice, actions: [delete] }');
		expect(fs.existsSync(files(root).permissions)).toBe(false);
	});

	test('a dry run writes nothing', async () => {
		const root = mkProject();
		const result = await regenerateAccess({ ctx: await loadContext({ cwd: root, skipDetection: true }), dryRun: true });
		expect(result.permissionsContent).toContain('export const PERMISSIONS = [');
		expect(fs.existsSync(files(root).permissions)).toBe(false);
	});
});
