/**
 * A Hono app's connect routes (AUTH-2, `docs/specs/AUTH-2.md`), the generator's half: which providers are connected, when an
 * app has the routes (`connectsOf`), what `<generated>/http.ts` says, the vendored runtime file, and that a strategy
 * without a method a connect calls is a compile error that names it.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

import { loadContext } from '../../cli/shared/context';
import { loadRuntimeFile, VENDORED_RUNTIME_FILES, vendoredRuntimeFiles } from '../../cli/shared/init-scaffold';
import { connectsOf, writePatternStackComposition } from '../../cli/shared/pattern-stack-composition';
import { planPatternStackIntegrations } from '../../cli/shared/pattern-stack-integrations';
import { syncVendoredRuntime } from '../../cli/commands/project-update';
import { loadProjectApiContext } from '../../derived/api/project';
import { planComposition } from '../../emitters/composition/emit-composition';
import { HTTP_RENDERERS, type HttpAppConnect } from '../../emitters/http/index';
import { safeValidateProviderDefinition } from '../../schema/provider-definition.schema';
import { HTTP_LAYERS } from '../../targets/http';
import { findYamlFiles } from '../../utils/find-yaml-files';
import { loadEntitiesFromYaml, loadProvidersFromYaml } from '../../utils/yaml-loader';

const REPO = path.resolve(import.meta.dir, '../../..');
const FIXTURE = path.join(REPO, 'test/fixtures/integration-patterns/definitions');
const ROOT = '/app/src';
const made: string[] = [];
afterAll(() => {
	for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (name: string): string => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `connect-${name}-`));
	made.push(dir);
	return dir;
};

const providers = loadProvidersFromYaml(findYamlFiles(path.join(FIXTURE, 'providers'))).successes.map((p) => ({
	definition: p.definition,
	filePath: p.filePath,
}));
const entities = loadEntitiesFromYaml(findYamlFiles(path.join(FIXTURE, 'entities'))).successes.map((e) => e.definition);
const planFor = (set: typeof providers) =>
	planPatternStackIntegrations({ providers: set, entities, outputRoot: `${ROOT}/integrations`, backendSrcAbs: ROOT, modulesAbs: `${ROOT}/modules`, mode: 'package' });
const withAuth = (slug: string, auth: object) =>
	providers.map((p) => (p.definition.slug === slug ? { ...p, definition: { ...p.definition, auth: { ...p.definition.auth!, ...auth } } as typeof p.definition } : p));

describe('which providers a person connects', () => {
	it('the oauth2 ones that serve a surface, in slug order, each with its system', () => {
		expect(planFor([...providers].reverse()).connects).toEqual([
			{ slug: 'google', system: 'googleProvider' },
			{ slug: 'salesforce', system: 'salesforceProvider' },
		]);
	});
	it('not one with auth.connect: false, nor one with no page to send anybody to', () => {
		expect(planFor(withAuth('google', { connect: false })).connects.map((c) => c.slug)).toEqual(['salesforce']);
		expect(planFor(withAuth('salesforce', { type: 'api-key' })).connects.map((c) => c.slug)).toEqual(['google']);
		expect(planFor(withAuth('google', { connect: true })).connects).toHaveLength(2);
	});
	it('auth.connect is for oauth2 alone', () => {
		const google = providers.find((p) => p.definition.slug === 'google')!.definition;
		expect(safeValidateProviderDefinition({ ...google, auth: { ...google.auth, connect: false } }).success).toBe(true);
		for (const type of ['api-key', 'app-password']) {
			const refused = safeValidateProviderDefinition({ ...google, auth: { type, strategy: google.auth!.strategy, connect: false } });
			expect(refused.error!.issues.map((i) => `${i.path.join('.')}: ${i.message}`)).toEqual([expect.stringMatching(/^auth\.connect: auth\.connect is only for auth\.type 'oauth2'/)]);
		}
	});
});

interface Project {
	runtime?: 'package' | 'vendored';
	http?: 'hono' | 'none';
	auth?: boolean;
	connections?: boolean;
	/** What every provider's YAML says of `auth.connect`. */
	connect?: false;
}

/** A pattern-stack project on disk: the integration fixtures, the starter's connection entity, auth and the store. */
function project({ runtime = 'package', http = 'hono', auth = true, connections = true, connect }: Project = {}, cwd = tmp('project')): string {
	fs.cpSync(FIXTURE, path.join(cwd, 'definitions'), { recursive: true });
	fs.copyFileSync(path.join(REPO, 'examples/auth-integrations/definitions/entities/connection.yaml'), path.join(cwd, 'definitions/entities/connection.yaml'));
	if (connect === false) {
		for (const file of findYamlFiles(path.join(cwd, 'definitions/providers'))) {
			fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('  type: oauth2\n', '  type: oauth2\n  connect: false\n'));
		}
	}
	const subsystems = auth ? '  install: [auth, integration, events]\n' : '  install: [integration, events]\n';
	fs.writeFileSync(
		path.join(cwd, 'codegen.config.yaml'),
		`runtime: ${runtime}\ntarget:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: ${http}\npaths:\n  entities: definitions/entities\n  providers: definitions/providers\nsubsystems:\n${subsystems}`,
	);
	if (runtime === 'vendored') {
		for (const name of ['integration', 'events', ...(auth ? ['auth'] : [])]) {
			fs.cpSync(path.join(REPO, 'runtime/subsystems', name), path.join(cwd, 'src/shared/subsystems', name), { recursive: true });
		}
	}
	const store = path.join(cwd, 'src/modules/connections/connection-store.ts');
	fs.rmSync(store, { force: true });
	if (connections) {
		fs.mkdirSync(path.dirname(store), { recursive: true });
		fs.writeFileSync(store, 'export const store = 1;\n');
	}
	return cwd;
}
const context = (cwd: string) => loadContext({ cwd, skipDetection: true });
const connects = async (options: Project) => connectsOf(await context(project(options)));

describe('connectsOf: when an app has the routes', () => {
	it('an HTTP layer, auth, the connection store and a provider a person connects', async () => {
		expect(await connects({})).toEqual({
			layer: HTTP_LAYERS.hono.connect,
			providers: [
				{ slug: 'google', system: 'googleProvider' },
				{ slug: 'salesforce', system: 'salesforceProvider' },
			],
		});
	});
	for (const [without, options] of [
		['an HTTP layer', { http: 'none' }],
		['auth', { auth: false }],
		['the connection store', { connections: false }],
		['a provider a person connects', { connect: false }],
	] as const) {
		it(`none without ${without}`, async () => expect(await connects(options)).toBeNull());
	}
});

function httpFile(connect: boolean, entitiesDir: string, identity = false): string {
	const files = planComposition({
		relations: loadProjectApiContext(ROOT, null, { entitiesDir, junctionsDir: '/nonexistent/junctions' }).relations,
		modulesDir: `${ROOT}/modules`,
		generatedDir: `${ROOT}/generated`,
		drizzleTypeImport: '@shared/types/drizzle',
		commandsImport: '@shared/commands',
		runtimeImport: (module: string) => `@shared/${module}`,
		waysIn: ['rest'],
		openApiImport: '@shared/openapi',
		banner: '// @generated',
		access: { source: 'config', coreImport: '@shared/access/index' },
		http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
		auth: { coreImport: '@shared/subsystems/auth/core' },
		connect: connect ? { routesImport: '@shared/http/connect', providers: [{ slug: 'google', system: 'googleProvider' }, { slug: 'my-crm', system: 'myCrmProvider' }] } : null,
		sync: identity ? null : { routesImport: '@shared/sync/hono', customFields: false },
		dryRun: true,
	});
	return files.find((f) => f.path.endsWith('/generated/http.ts'))!.content;
}

/** Entity YAMLs in a temp dir: `[name, routed]`. */
function yamls(...set: readonly (readonly [string, boolean])[]): string {
	const dir = tmp('entities');
	for (const [name, routed] of set) {
		fs.writeFileSync(path.join(dir, `${name}.yaml`), `entity:\n  name: ${name}\n  plural: ${name}s\n${routed ? '' : 'api: false\n'}fields:\n  title:\n    type: string\n`);
	}
	return dir;
}

describe('<generated>/http.ts', () => {
	const routed = yamls(['note', true]);
	const file = httpFile(true, routed);

	it('mounts them over the systems and each strategy, by slug, after the look-up and before the commands', () => {
		expect(file).toContain("import { connectRoutes } from '@shared/http/connect';\nimport type { ConnectStrategy } from '@shared/subsystems/auth/core';\n");
		expect(file).toContain(
			"const strategies: globalThis.Record<'google' | 'my-crm', ConnectStrategy> = {\n    'google': app.system('googleProvider').auth,\n    'my-crm': app.system('myCrmProvider').auth,\n  };",
		);
		for (const port of [
			'strategies: new globalThis.Map(globalThis.Object.entries(strategies)),',
			"oauthState: app.system('auth').oauthState,",
			"callbackUrl: app.system('auth').callbackUrl,",
			"grantSink: app.system('connections').grantSink,",
			"access: app.system('access'),",
			'{ prefix, step },',
		]) {
			expect(file).toContain(port);
		}
		expect(file).toContain('auth.connect: false');
		const at = (text: string) => file.indexOf(text);
		expect(at('feedRoutes({')).toBeGreaterThan(-1);
		expect(at('connectRoutes(\n')).toBeGreaterThan(at("http.use('*', whoIsAsking("));
		expect(at('connectRoutes(\n')).toBeGreaterThan(at('noteRoutes(app.module'));
		expect(at('connectRoutes(\n')).toBeLessThan(at('commandRoutes(COMMANDS'));
	});

	it('the start-up check counts them', () => {
		expect(file).toContain("assertSignIn(options?.requester, { routed: ['note'], feeds: globalThis.Object.keys(FEEDS), connect: true });");
	});

	it('an app with no routed entity and no feed still has a prefix and a check', () => {
		const alone = httpFile(true, yamls(['secret', false]), true);
		expect(alone).toContain("const prefix = '';");
		expect(alone).toContain('assertSignIn(options?.requester, { routed: [], connect: true });');
		expect(httpFile(false, yamls(['secret', false]), true)).not.toContain('const prefix');
	});

	it('with identity, `connect` sits under the workspace prefix as the entity routes do', () => {
		const input = { banner: '// @generated', entities: [], runtimeImport: '@shared/http/hono', openApiImport: '@shared/openapi', waysIn: [], sync: null };
		const withIdentity = HTTP_RENDERERS.hono.appFile({ ...input, requester: { from: 'system' }, connect: { routesImport: '@shared/http/connect', coreImport: '@shared/subsystems/auth/core', providers: [{ slug: 'google', system: 'googleProvider' }] } });
		expect(withIdentity).toContain("const prefix = app.system('requester').workspaces.routePrefix;");
		expect(withIdentity).toContain('{ prefix, step },');
		expect(withIdentity).not.toContain('assertSignIn');
	});

	it('says nothing of them in an app without them', () => {
		const none = httpFile(false, routed);
		// "connection" is what a request comes on, which every app's file says.
		expect(none).not.toMatch(/connect(?!ion\b)|strateg/i);
		expect(file).toMatch(/connect(?!ion\b)/i);
	});
});

describe('the vendored runtime file', () => {
	const connectFile = (cwd: string) => path.join(cwd, 'src/shared/http/connect.ts');

	it('comes only with the routes', () => {
		const files = (connect: boolean) => vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { connect: connect ? HTTP_LAYERS.hono.connect : null }).map((v) => v.runtime);
		expect(files(true).filter((f) => !files(false).includes(f))).toEqual(['http/connect.ts']);
		expect(vendoredRuntimeFiles('nest').map((v) => v.runtime)).not.toContain('http/connect.ts');
	});

	it('generating writes it (a dry run only plans it), and `project update` removes it once the app connects nobody', async () => {
		const cwd = project({ runtime: 'vendored' });
		const dry = writePatternStackComposition(await context(cwd), { dryRun: true });
		expect(dry.files.map((f) => f.path)).toContain(connectFile(cwd));
		expect(fs.existsSync(connectFile(cwd))).toBe(false);
		writePatternStackComposition(await context(cwd));
		expect(fs.readFileSync(connectFile(cwd), 'utf8')).toContain('export function connectRoutes(');
		expect(fs.readFileSync(path.join(cwd, 'src/generated/http.ts'), 'utf8')).toContain('connectRoutes(');

		project({ runtime: 'vendored', connect: false }, cwd);
		const changes = syncVendoredRuntime(await context(cwd), true);
		expect(changes.filter((c) => c.path === 'src/shared/http/connect.ts')).toEqual([{ path: 'src/shared/http/connect.ts', action: 'removed' }]);
		expect(fs.existsSync(connectFile(cwd))).toBe(false);
		// And back: `project update` writes it for an app that connects somebody again.
		project({ runtime: 'vendored' }, cwd);
		syncVendoredRuntime(await context(cwd), true);
		expect(fs.existsSync(connectFile(cwd))).toBe(true);
	});

	it("what the routes reach outside auth's own folder is vendored with them", () => {
		const targets = new Set(vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { connect: HTTP_LAYERS.hono.connect }).map((v) => v.target));
		const seen = new Set<string>();
		const missing: string[] = [];
		const visit = (file: string) => {
			if (seen.has(file)) return;
			seen.add(file);
			for (const { fileName } of ts.preProcessFile(fs.readFileSync(path.join(REPO, 'runtime', file), 'utf8'), true, true).importedFiles) {
				if (!fileName.startsWith('.')) continue;
				const base = path.posix.join(path.posix.dirname(file), fileName);
				const found = [`${base}.ts`, `${base}/index.ts`].find((c) => fs.existsSync(path.join(REPO, 'runtime', c)))!;
				if (!found.startsWith('subsystems/') && !targets.has(VENDORED_RUNTIME_FILES.find((v) => v.runtime === found)?.target ?? '')) missing.push(`${file} -> ${found}`);
				else visit(found);
			}
		};
		visit('http/connect.ts');
		expect(missing).toEqual([]);
		expect(seen.has('subsystems/auth/runtime/connect-account.ts')).toBe(true);
		expect(loadRuntimeFile('http/connect.ts')).toContain('connectRoutes');
	});
});

/**
 * `http.ts` as generated, over a hand-written app of the systems it reads, type-checked against the runtime. `strategy` is the
 * body of the class the author's factory returns for `google`.
 */
function diagnostics(strategy: string): string[] {
	const dir = tmp('typecheck');
	fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
	const runtime = (module: string) => path.join(REPO, 'runtime', module);
	const connect: HttpAppConnect = {
		routesImport: runtime('http/connect'),
		coreImport: runtime('subsystems/auth/core'),
		providers: [{ slug: 'google', system: 'googleProvider' }],
	};
	const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
	write(
		'http.ts',
		HTTP_RENDERERS.hono.appFile({
			banner: '// @generated',
			entities: [],
			runtimeImport: runtime('http/hono'),
			openApiImport: runtime('shared/openapi'),
			requester: { from: 'option', portImport: runtime('requester'), routed: [] },
			waysIn: [],
			sync: null,
			connect,
		}),
	);
	write(
		'commands.ts',
		`import type { GrantResolver } from '${runtime('access/grant-resolver')}';
import type { IConnectionGrantSink, IOAuthStateStore } from '${runtime('subsystems/auth/core')}';
import type { useAddressCheck } from '${runtime('http/hono')}';
export class GoogleStrategy {
${strategy}
}
export interface App {
  system(name: 'auth'): { oauthState: IOAuthStateStore; callbackUrl(provider: string): string };
  system(name: 'connections'): { grantSink: IConnectionGrantSink };
  system(name: 'access'): GrantResolver;
  system(name: 'googleProvider'): { auth: GoogleStrategy };
  system(name: 'settings'): { http: Parameters<typeof useAddressCheck>[1]['settings'] };
}
export const COMMANDS: readonly never[] = [];
`,
	);
	write('app-config.ts', "export const openapiConfig = { enabled: false, path: '', title: '', version: '', auth: 'none' };\n");
	write('openapi.ts', 'export function registerOpenApiSchemas(_openApi: unknown): void {}\n');
	write('openapi-groups.ts', 'export const OPENAPI_GROUPS = { tags: [], groups: [] };\n');
	const program = ts.createProgram([path.join(dir, 'http.ts')], {
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		experimentalDecorators: true,
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		types: ['node'],
		typeRoots: [path.join(REPO, 'node_modules/@types')],
	});
	return ts.getPreEmitDiagnostics(program).map((d) => `${d.file ? path.basename(d.file.fileName) : ''}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
}

const AUTHORIZE = '  buildAuthorizeUrl(input: { state: string; redirectUri: string }): string { return input.redirectUri + input.state; }';
const EXCHANGE = `  async exchangeCodeForTokens(_input: { code: string; redirectUri: string }): Promise<{ accessToken: string; refreshToken: string }> {
    return { accessToken: 'a', refreshToken: 'r' };
  }`;

describe('the generated file compiles', () => {
	it('with a strategy that has both methods', () => {
		expect(diagnostics(`${AUTHORIZE}\n${EXCHANGE}`)).toEqual([]);
	}, 120_000);
	it('and one that lacks a method is an error that names it', () => {
		expect(diagnostics(AUTHORIZE)).toEqual([expect.stringMatching(/^http\.ts: Property 'exchangeCodeForTokens' is missing in type 'GoogleStrategy'/)]);
		expect(diagnostics(EXCHANGE)).toEqual([expect.stringMatching(/^http\.ts: Property 'buildAuthorizeUrl' is missing in type 'GoogleStrategy'/)]);
	}, 120_000);
});
