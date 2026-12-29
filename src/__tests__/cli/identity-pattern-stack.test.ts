/**
 * Identity under `wiring: pattern-stack` (ID-1): the install (runtime, YAMLs, config block, tenant column, the principal
 * source kept once written) and the composition (the `requester` system, the `workspaces` module, their refusals).
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installIdentity, principalSourceScaffold } from '../../cli/shared/identity-install';
import { patternStackSubsystemRefusal } from '../../cli/shared/pattern-stack-subsystems';
import { loadProjectApiContext } from '../../derived/api/project';
import { planComposition, type CompositionIdentityInput } from '../../emitters/composition/emit-composition';
import type { WayIn } from '../../schema/expose';
import { ROLES } from '../../../runtime/subsystems/identity/names';
import { CodegenConfigSchema } from '../../schema/codegen-config.schema';
import { parse as parseYaml } from 'yaml';

/** The context the CLI passes: the project's config, parsed (defaults filled). */
const contextOf = (cwd: string) =>
	({ cwd, config: CodegenConfigSchema.parse(parseYaml(fs.readFileSync(path.join(cwd, 'codegen.config.yaml'), 'utf8'))) }) as never;

const REPO = path.resolve(import.meta.dir, '../../..');
const ROOT = '/app/src';

const TARGET = 'runtime: vendored\ntarget:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n';

function project(config = TARGET) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-install-'));
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), config);
	return dir;
}

describe('subsystem install identity', () => {
	it('is allowed under pattern-stack', () => {
		expect(patternStackSubsystemRefusal('identity', 'drizzle')).toBeNull();
	});

	it('vendors the runtime and its closure, the three YAMLs, the identity: block, the tenant column and the principal source', async () => {
		const cwd = project();
		const ctx = contextOf(cwd);
		const result = await installIdentity(ctx, { force: false, dryRun: false, configPath: path.join(cwd, 'codegen.config.yaml') });
		for (const f of ['src/shared/subsystems/identity/core.ts', 'src/shared/requester.ts', 'src/shared/subsystems/events/pg-notify.ts']) {
			expect(fs.existsSync(path.join(cwd, f))).toBe(true);
		}
		for (const f of ['user.yaml', 'workspace.yaml', 'membership.yaml']) expect(fs.existsSync(path.join(cwd, 'entities/identity', f))).toBe(true);
		const config = fs.readFileSync(path.join(cwd, 'codegen.config.yaml'), 'utf8');
		expect(config).toContain('identity:\n');
		expect(config).toContain('  workspace_from: header\n');
		expect(config).toContain('    cache: postgres\n');
		expect(config).toContain('tenancy:\n');
		expect(config).toContain('  column: workspace_id\n');
		expect(fs.readFileSync(path.join(cwd, 'src/identity/principal-source.ts'), 'utf8')).toBe(
			principalSourceScaffold('@shared/subsystems/identity/core'),
		);
		expect(result.notes).toEqual([]);
	});

	it('in package mode records identity under subsystems.install and vendors no runtime', async () => {
		const cwd = project(TARGET.replace('runtime: vendored\n', 'runtime: package\n'));
		await installIdentity(contextOf(cwd), { force: false, dryRun: false, configPath: path.join(cwd, 'codegen.config.yaml') });
		expect(fs.readFileSync(path.join(cwd, 'codegen.config.yaml'), 'utf8')).toMatch(/subsystems:\n  install:\n    - identity\n/);
		expect(fs.existsSync(path.join(cwd, 'src/shared/subsystems/identity'))).toBe(false);
		expect(fs.readFileSync(path.join(cwd, 'src/identity/principal-source.ts'), 'utf8')).toContain(
			"from '@pattern-stack/codegen/runtime/subsystems/identity/core'",
		);
	});

	it('re-running adds no second block, and --force never replaces the principal source', async () => {
		const cwd = project();
		const configPath = path.join(cwd, 'codegen.config.yaml');
		const ctx = contextOf(cwd);
		await installIdentity(ctx, { force: false, dryRun: false, configPath });
		const principal = path.join(cwd, 'src/identity/principal-source.ts');
		fs.writeFileSync(principal, '// mine');
		await installIdentity(ctx, { force: true, dryRun: false, configPath });
		expect(fs.readFileSync(principal, 'utf8')).toBe('// mine');
		expect(fs.readFileSync(configPath, 'utf8').match(/^identity:/gm)).toHaveLength(1);
		expect(fs.readFileSync(configPath, 'utf8').match(/^tenancy:/gm)).toHaveLength(1);
	});

	it('leaves the tenant column alone when tenant_scoped entities already use the default one', async () => {
		const cwd = project();
		fs.mkdirSync(path.join(cwd, 'entities'));
		fs.writeFileSync(path.join(cwd, 'entities/invoice.yaml'), 'entity:\n  name: invoice\n  plural: invoices\ntenant_scoped: true\n');
		const result = await installIdentity(contextOf(cwd), { force: false, dryRun: false, configPath: path.join(cwd, 'codegen.config.yaml') });
		expect(fs.readFileSync(path.join(cwd, 'codegen.config.yaml'), 'utf8')).not.toContain('tenancy:');
		expect(result.notes.join()).toContain("tenancy.column is 'tenant_id'");
	});

	it('an entity that says it is no tenant\'s (`tenant_scoped: false`) has no tenant column to keep (TEN-2)', async () => {
		const cwd = project(TARGET);
		fs.mkdirSync(path.join(cwd, 'entities'));
		fs.writeFileSync(path.join(cwd, 'entities/country.yaml'), 'entity:\n  name: country\n  plural: countries\ntenant_scoped: false\n');
		await installIdentity(contextOf(cwd), { force: false, dryRun: false, configPath: path.join(cwd, 'codegen.config.yaml') });
		expect(fs.readFileSync(path.join(cwd, 'codegen.config.yaml'), 'utf8')).toContain('  column: workspace_id\n');
	});

	it("keeps a project's own tenancy column, and says the workspace points through it", async () => {
		const cwd = project(`${TARGET}tenancy:\n  column: org_id\n`);
		const ctx = contextOf(cwd);
		const result = await installIdentity(ctx, { force: false, dryRun: false, configPath: path.join(cwd, 'codegen.config.yaml') });
		expect(result.notes.join()).toContain("tenancy.column is 'org_id'");
		expect(fs.readFileSync(path.join(cwd, 'codegen.config.yaml'), 'utf8')).not.toContain('workspace_id');
	});
});

/** The pattern-stack smoke's fixtures plus identity's three YAMLs (optionally changed), in a temp entities dir. */
function entities(mutate: (name: string, yaml: string) => string = (_n, y) => y, without: string[] = []): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-ps-'));
	const fixtures = path.join(REPO, 'test/smoke/fixtures-pattern-stack');
	for (const f of fs.readdirSync(fixtures)) fs.copyFileSync(path.join(fixtures, f), path.join(dir, f));
	fs.mkdirSync(path.join(dir, 'identity'));
	for (const f of ['user', 'workspace', 'membership'].filter((n) => !without.includes(n))) {
		const yaml = fs.readFileSync(path.join(REPO, 'examples/identity/definitions/entities/identity', `${f}.yaml`), 'utf8');
		fs.writeFileSync(path.join(dir, 'identity', `${f}.yaml`), mutate(f, yaml));
	}
	return dir;
}

function compose(
	entitiesDir: string,
	principalSourceFile = path.join(REPO, 'test/smoke/fixtures-pattern-stack-usage/principal-source.ts'),
	waysIn: readonly WayIn[] = ['rest'],
	// The tenant column the install writes: it says that the workspace is the tenant, which a person's scope is asked by (PEOPLE-1).
	config: { tenancy: { column: string } } | null = { tenancy: { column: 'workspace_id' } },
) {
	const identity: CompositionIdentityInput = {
		coreImport: '@shared/subsystems/identity/core',
		workspaceFrom: 'path',
		resolver: 'lookup',
		cache: 'memory',
		principalSourceFile,
		roles: ROLES,
	};
	const files = planComposition({
		relations: loadProjectApiContext(ROOT, config, {
			entitiesDir,
			junctionsDir: '/nonexistent/junctions',
		}).relations,
		modulesDir: `${ROOT}/modules`,
		generatedDir: `${ROOT}/generated`,
		drizzleTypeImport: '@shared/types/drizzle',
		commandsImport: '@shared/commands',
		runtimeImport: (module: string) => `@shared/${module}`,
		waysIn,
		openApiImport: '@shared/openapi',
		banner: '// @generated',
		access: { source: 'config', coreImport: '@shared/access/index' },
		events: {
			backend: 'drizzle',
			multiTenant: false,
			listenNotify: false,
			backendImport: '@shared/subsystems/events/event-bus.drizzle-backend',
			coreImport: '@shared/subsystems/events/core',
			generatedEventsDir: `${ROOT}/shared/subsystems/events/generated`,
		},
		identity,
		http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
		dryRun: true,
	});
	return (suffix: string) => files.find((f) => f.path.endsWith(suffix))?.content ?? null;
}

describe('the workspace commands as tRPC procedures (ADR-051)', () => {
	it('each is offered under the name it gives itself, a read as a query, on the workspaces module', () => {
		const text = compose(entities(), undefined, ['rest', 'trpc'])('/generated/trpc.ts')!;
		expect(text).toContain("import { workspaceOperations, type App } from './commands';");
		const on = "(app: App) => app.module('workspaces')";
		expect(text).toContain(
			`  workspaces: router({\n    create: mutation('workspace create', workspaceOperations[0], ${on}),\n    listMine: query('workspace list-mine', workspaceOperations[1], ${on}),\n  }),\n`,
		);
		expect(text).toContain(
			`  memberships: router({\n    add: mutation('membership add', workspaceOperations[2], ${on}),\n    changeRole: mutation('membership change-role', workspaceOperations[3], ${on}),\n    remove: mutation('membership remove', workspaceOperations[4], ${on}),\n    list: query('membership list', workspaceOperations[5], ${on}),\n  }),\n`,
		);
		expect(text).toContain(`  users: router({\n    me: query('user me', workspaceOperations[6], ${on}),\n  }),\n`);
		// Identity's own entities have no way in, so none of their generic operations is there.
		expect(text).not.toContain('userCommands');
	});
});

describe("the workspace commands' routes can't collide with an entity's", () => {
	/** The fixtures plus one routed entity of the given plural, at the entities root. */
	const withEntity = (plural: string) => {
		const dir = entities();
		fs.writeFileSync(
			path.join(dir, 'club.yaml'),
			`entity:\n  name: club_membership\n  plural: ${plural}\n\nfields:\n  label:\n    type: string\n    required: true\n`,
		);
		return dir;
	};

	it("a project's own `members` entity composes beside them (identity's are under /memberships)", () => {
		expect(() => compose(withEntity('members'))).not.toThrow();
	});

	it("an entity taking one of identity's plurals is refused by name, before any route is mounted", () => {
		expect(() => compose(withEntity('memberships'))).toThrow(/emitted by both entity club_membership and entity membership/);
		expect(() => compose(withEntity('workspaces'))).toThrow(/emitted by both entity club_membership and entity workspace/);
	});
});

describe('the requester system and the workspaces module', () => {
	const file = compose(entities());

	it('requester: each port is its registry row for the config value; it builds its own membership repository', () => {
		const r = file('/generated/requester-system.ts')!;
		expect(r).toContain("REQUESTER_CACHES['memory']({");
		// The source is built once, exported: the requester resolves through it, the commands table routes under it.
		expect(r).toContain("export const workspaceSource: WorkspaceSource = WORKSPACE_SOURCES['path']();");
		expect(r).toContain('const workspaces = workspaceSource;');
		expect(r).toContain("REQUESTER_RESOLVERS['lookup']({ access, principals: principalSource, workspaces, cache })");
		expect(r).toContain("import { createMembershipRepository } from '../modules/identity/memberships/membership.wiring';");
		expect(r).toMatch(/name: 'requester',\n  uses: \['access', 'database'\],/);
		expect(r).toContain('start: ({ cache }) => cache.start(),');
		expect(r).toContain('runAs: (who, fn) => resolver.runAs(who, fn),');
		// The selection is a lookup, never a branch on the value.
		expect(r).not.toMatch(/switch|if \(| \? [^:]+ : /);
	});

	it("workspaces: WorkspaceService over the identity module's repositories and the requester cache", () => {
		const w = file('/generated/workspaces-module.ts')!;
		expect(w).toContain("dependsOn: ['identity'],\n  uses: ['database', 'requester'],");
		expect(w).toContain('memberships: deps.identity.repositories.membership,');
		expect(w).toContain('cache: deps.requester.cache,');
		expect(w).toContain("import { memberships } from '../modules/identity/memberships/membership.entity';");
		expect(w).toContain(".where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, 'owner')))\n            .for('update')");
		expect(w).toContain(".where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)))\n            .for('update')");
		expect(w).toContain('workspaceSource: deps.requester.workspaces,');
		expect(w).not.toContain('as DrizzleClient');
	});

	it("identity's entities have no generated commands: no entry in the commands table (generate.commands: false)", () => {
		const commands = file('/generated/commands.ts')!;
		expect(commands).not.toMatch(/\b(userCommands|workspaceCommands|membershipCommands)\b/);
		expect(commands).toContain('accountCommands');
	});

	it('the member list and your own row are one read each, through the shape user.yaml declares', () => {
		const module = file('/generated/workspaces-module.ts')!;
		expect(module).toContain("import { UserReference } from '../modules/identity/users/user.reference';");
		expect(module).toContain('repositories.membership.list({');
		expect(module).toContain('with: { user: UserReference },');
		expect(module).toContain("{ column: 'createdAt', direction: 'asc' },\n            { column: 'id', direction: 'asc' },");
		expect(module).toContain('findById(userId, { columns: { ...UserReference.columns, email: true } })');
		// Nothing of the columns is written here: a user.yaml with no `shapes.reference` answers the id alone.
		expect(module).not.toContain('displayName');
	});

	it('the workspace operations are in the commands table, hand-written, on the workspaces module (ID-1b)', () => {
		const commands = file('/generated/commands.ts')!;
		expect(commands).toContain("import { workspaceCommandsFor } from '@shared/subsystems/identity/core';");
		// Exported with each command's own types: a typed way in (tRPC) names them one by one.
		expect(commands).toContain("export const workspaceOperations = workspaceCommandsFor<ModuleApis['workspaces']['service']>({ source: workspaceSource, limits: { name: 255, slug: 64 } });");
		expect(commands).toContain("import { workspaceSource } from './requester-system';");
		// The limits are the project's workspace.yaml's; the source is the requester system's.
		expect(commands).toContain(
			"  ...allOnApis(workspaceOperations, (app: App) => app.module('workspaces')),\n];",
		);
		// The table is typed with each command's HTTP binding, so a reader needn't cast.
		expect(commands).toContain("import type { CommandExpose, CommandHttp } from '@shared/commands';");
		expect(commands).toContain('export type AppCommand = Command<App> & { readonly http?: CommandHttp; readonly expose?: CommandExpose };');
		expect(commands).toContain('export const COMMANDS: readonly AppCommand[] = [');
		expect(commands).toContain('export function commandNamed(name: string): AppCommand | undefined {');
	});

	it("the HTTP layer asks the requester system who is asking, and mounts the entities under its source's prefix (WAYS-1)", () => {
		const http = file('/generated/http.ts')!;
		expect(http).toContain("const step = requesterStep(app.system('requester'), app.system('access'));");
		expect(http).toContain("const prefix = app.system('requester').workspaces.routePrefix;");
		expect(http).toContain("http.route(prefix, accountRoutes(app.module('crm').account.useCases, step));");
		expect(http).toContain("http.route('/', commandRoutes(COMMANDS, app, step));");
		// Identity's own entities have no generated route: only the workspace commands reach them.
		expect(http).not.toMatch(/(user|workspace|membership)Routes\(/);
	});

	it("the limits follow the project's own workspace.yaml: an edited max_length is the one checked", () => {
		const edited = compose(entities((n, y) => (n === 'workspace' ? y.replace('max_length: 64', 'max_length: 32') : y)));
		expect(edited('/generated/commands.ts')).toContain('limits: { name: 255, slug: 32 }');
	});

	it('both are registered: SystemApis, ModuleApis, SYSTEMS, MODULES', () => {
		expect(file('/generated/wiring.ts')).toContain('  requester: RequesterApi;\n');
		expect(file('/generated/wiring.ts')).toContain('  workspaces: WorkspacesModule;\n');
		expect(file('/generated/composition.ts')).toMatch(/SYSTEMS = \[[^\]]*requesterSystem/);
		expect(file('/generated/composition.ts')).toMatch(/MODULES = \[[^\]]*workspacesModule\] as const/);
	});

	it('refuses: a missing entity, one outside the identity context, other role choices, no principal source', () => {
		// With nobody seen through it, or the scope of a person stops the run first, and names it too.
		const unseen = entities((n, y) => (n === 'user' ? y.replace('seen_through: membership\n', '') : y), ['membership']);
		expect(() => compose(unseen, undefined, undefined, null)).toThrow(/no 'membership' entity/);
		expect(() => compose(entities(undefined, ['membership']), undefined, undefined, null)).toThrow(/seen_through: 'membership'.* is not in the entity set/);
		expect(() => compose(entities((n, y) => (n === 'user' ? y.replace('context: identity', 'context: people') : y)))).toThrow(
			/must be in the 'identity' context/,
		);
		expect(() =>
			compose(entities((n, y) => (n === 'membership' ? y.replace('[owner, admin, member]', '[owner, guest]') : y))),
		).toThrow(/role choices \(owner, guest\) must be identity's roles/);
		expect(() => compose(entities(), '/nonexistent/principal-source.ts')).toThrow(/re-run `codegen subsystem install identity`/);
		// A workspace field with no max_length: `workspace create` couldn't check what its column holds.
		expect(() => compose(entities((n, y) => (n === 'workspace' ? y.replace('    max_length: 64\n', '') : y)))).toThrow(
			/workspace.yaml's 'slug' needs a max_length/,
		);
	});
});
