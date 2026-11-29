/**
 * Subsystem barrel generator — writes `<generated>/subsystems.ts`, the
 * AppModule-facing barrel of `forRoot()` dynamic-module calls for every
 * subsystem listed in `codegen.config.yaml`'s `subsystems.install` block.
 *
 * The consumer wires the barrel exactly once:
 *
 *   // app.module.ts
 *   import { SUBSYSTEM_MODULES } from './generated/subsystems';
 *   @Module({ imports: [DatabaseModule, ...SUBSYSTEM_MODULES, ...GENERATED_MODULES] })
 *
 * Every `entity new` / `subsystem install` invocation fully regenerates the
 * file from `codegen.config.yaml` + the detected install set. Deterministic.
 *
 * Today's coverage: events, jobs (`JobsEngineModule`, JOBS-3), bridge,
 * integration, observability (#473 — the combiner, ordered last).
 * Auth / auth-integrations are still out of scope; their AppModule wiring goes
 * by hand (each has init-time options — e.g. Auth's env `redirectUriBase` — the
 * generator can't synthesize from config alone). Add a composer entry below
 * when ready to include them.
 */

import { configOrDefaults } from '../../config/project-config.js';
import { isPatternStackWiring } from '../../targets/apps.js';
import fs from 'node:fs';
import path from 'node:path';

import type { Context } from './context.js';
import {
	detectInstalledSubsystems,
	configuredInstalledSubsystems,
	type InstalledSubsystem,
	type SubsystemName,
} from './subsystem-detect.js';
import { writeAppConfig } from './app-config-generator.js';
import { generateJobRegistry, JOB_REGISTRY_FILE } from './job-registry-generator.js';
import { JobsConfigSchema } from '../../schema/codegen-config.schema.js';
import { JOBS_MAX_USD_PER_RUN_ENV, jobsAgentSettings, jobsModelRateEnv } from '../../derived/settings/index.js';
import { GeneratedFileError, generating } from '../../utils/generated-file.js';
import { projectLayout } from './project-layout.js';
import { resolveRuntimeMode, type RuntimeMode } from './runtime-import.js';
import {
	buildBridgeRegistryContent,
	PACKAGE_BRIDGE_TYPE_IMPORT,
} from './bridge-registry-generator.js';
import { buildEventCodegenContents } from './event-codegen-generator.js';

// ---------------------------------------------------------------------------
// Options + result types
// ---------------------------------------------------------------------------

export interface SubsystemBarrelOptions {
	ctx: Context;
	/** Defaults to `<projectLayout(ctx.cwd, ctx.config).generated>`. */
	generatedDir?: string;
	dryRun?: boolean;
}

export interface SubsystemBarrelResult {
	/** Absolute path to the written file (or where it would be written). */
	subsystemBarrel: string;
	/** Names actually emitted into the barrel. */
	emitted: SubsystemName[];
	/** Names in install list but skipped (e.g. composer not implemented). */
	skipped: SubsystemName[];
	content: string;
	written: boolean;
}

// ---------------------------------------------------------------------------
// Per-subsystem composers
// ---------------------------------------------------------------------------

interface ComposerInput {
	/**
	 * Resolved import specifier for a subsystem's `forRoot`-bearing module(s).
	 * Mode-aware (ADR-037):
	 *   - `vendored` → `<subsystemsRel>/<name>/<moduleFile>` (relative path into
	 *     the consumer's vendored tree).
	 *   - `package`  → the published `@pattern-stack/codegen` subpath that
	 *     re-exports the module (`/subsystems` for events; `/runtime/subsystems/
	 *     <name>/index` for jobs/bridge/integration, which the single barrel
	 *     doesn't re-export).
	 *
	 * `moduleBasename` is the vendored file's basename WITHOUT extension (e.g.
	 * `events.module`, `jobs-engine.module`); only consulted in vendored mode.
	 */
	moduleImport: (subsystem: SubsystemName, moduleBasename: string) => string;
	/** Per-subsystem config block from codegen.config.yaml (snake_case keys). */
	cfg: Record<string, unknown> | undefined;
	/** Resolved runtime mode (ADR-037). The `bridge` composer threads the
	 * consumer's generated registry only in `package` mode. */
	mode: RuntimeMode;
}

interface ComposerOutput {
	/** Lines like `import { EventsModule } from '<path>/events/events.module';` */
	imports: string[];
	/** Lines emitted into the `SUBSYSTEM_MODULES` array body, indented. */
	calls: string[];
}

type Composer = (input: ComposerInput) => ComposerOutput;

function quoteOpts(opts: Record<string, unknown>): string {
	const entries = Object.entries(opts).filter(([, v]) => v !== undefined);
	if (entries.length === 0) return '';
	return (
		'{ ' +
		entries
			.map(([k, v]) => `${k}: ${typeof v === 'string' ? `'${v}'` : String(v)}`)
			.join(', ') +
		' }'
	);
}

/**
 * Serialise a plain config object to a TS object literal (single-quoted
 * strings). Used to inline the BullMQ extension block into the generated
 * barrel. Only handles the value shapes that appear under
 * `jobs.extensions.bullmq` (strings, numbers, booleans, nested objects).
 */
export function jsonToTs(value: unknown): string {
	if (value === null || value === undefined) return 'undefined';
	if (typeof value === 'string') return `'${value.replace(/'/g, "\\'")}'`;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (Array.isArray(value)) return `[${value.map(jsonToTs).join(', ')}]`;
	if (typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>).filter(
			([, v]) => v !== undefined
		);
		return `{ ${entries.map(([k, v]) => `${k}: ${jsonToTs(v)}`).join(', ')} }`;
	}
	return 'undefined';
}

const COMPOSERS: Partial<Record<SubsystemName, Composer>> = {
	events: ({ moduleImport, cfg, mode }) => {
		const backend = (cfg?.backend as string | undefined) ?? 'drizzle';
		const multiTenant = Boolean(cfg?.multi_tenant);
		// LISTEN-NOTIFY-1: opt-in `events.extensions.drizzle.listen_notify` →
		// `EventsModule.forRoot({ listenNotify })`. Drizzle backend only; omitted
		// (off-by-default) when the key is absent. Emit the fragment only when set
		// so the no-extension barrel byte-shape is unchanged.
		const listenNotify =
			backend === 'drizzle' &&
			(cfg?.extensions as { drizzle?: { listen_notify?: unknown } } | undefined)?.drizzle
				?.listen_notify === true;
		const listenNotifyClause = listenNotify ? `, listenNotify: true` : '';
		const imports = [
			`import { EventsModule } from '${moduleImport('events', 'events.module')}';`,
		];
		// ADR-039 — thread the consumer's generated `eventRegistry` into
		// `forRoot({ eventRegistry })`. `EventSchedulerLifecycle` reads it (and
		// ONLY it — there's no bundled fallback) to spawn the `EventScheduler`
		// for events that declare a `schedule:` block. WITHOUT this, scheduled
		// events silently never tick (the original 0.20.0 dogfood gap).
		//
		// The registry sits next to the typed bus:
		//   - package mode → `./events/registry` (the consumer's generated set,
		//     co-located with the barrel; the bundled package registry is empty/
		//     fixtures, same reason `typedBus` is threaded — see below).
		//   - vendored mode → `<subsystemsRel>/events/generated/registry` (the
		//     vendored runtime's own generated file, which IS the consumer's).
		// Both files are emitted by `entity new --all`; the stub guard in the
		// writer below drops an empty set if a bare `subsystem install events`
		// regenerated this barrel before codegen ran, so the import never dangles.
		const registrySpecifier =
			mode === 'package'
				? './events/registry'
				: moduleImport('events', 'generated/registry');
		imports.push(`import { eventRegistry } from '${registrySpecifier}';`);
		const registryClause = `, eventRegistry`;
		// Package mode (ADR-037): the consumer's `events/*.yaml` are scanned into
		// `src/generated/events/bus.ts` (a `TypedEventBus` typed to THEIR event
		// union, reading THEIR registry). Thread it through `forRoot({ typedBus })`
		// or the bundled empty-union bus wins and typed publishes resolve against
		// `never`. Vendored mode omits it — the runtime's own `./generated/bus` IS
		// the consumer's generated file there.
		if (mode === 'package') {
			imports.push(`import { TypedEventBus } from './events/bus';`);
			return {
				imports,
				calls: [
					`\tEventsModule.forRoot({ backend: '${backend}', multiTenant: ${multiTenant}, typedBus: TypedEventBus${registryClause}${listenNotifyClause} }),`,
				],
			};
		}
		if (listenNotify) {
			return {
				imports,
				calls: [
					`\tEventsModule.forRoot({ backend: '${backend}', multiTenant: ${multiTenant}${registryClause}, listenNotify: true }),`,
				],
			};
		}
		return {
			imports,
			calls: [
				`\tEventsModule.forRoot({ backend: '${backend}', multiTenant: ${multiTenant}${registryClause} }),`,
			],
		};
	},

	jobs: ({ moduleImport, cfg }) => {
		// JOBS-3: @pattern-stack/jobs, in process. `worker_mode: embedded` (the default; the schema owns it) starts the
		// executor in this process; `standalone` leaves it to `src/worker.ts`, whose sweep finds the runs this one starts.
		const parsed = JobsConfigSchema.parse(cfg ?? {});
		const workerMode = parsed.worker_mode;
		// J-3 §1.7: each model provider is a limiter rated by its setting, and the spend ceiling caps every run. Under
		// Nest the env is read here, each name and default from the derived settings (never re-listed).
		const agentRows = jobsAgentSettings(parsed.providers ?? []);
		const envOf = (env: string) => {
			const row = agentRows.find((r) => r.env === env);
			return `process.env.${env} ?? ${JSON.stringify(row?.default ?? '')}`;
		};
		const providers = parsed.providers ?? [];
		const limiters = providers.length
			? `{ ...jobLimiters, ...modelLimiters({ ${providers.map((p) => `${JSON.stringify(p)}: ${envOf(jobsModelRateEnv(p))}`).join(', ')} }) }`
			: 'jobLimiters';
		const ceiling = providers.length ? `, maxUsdPerRun: Number(${envOf(JOBS_MAX_USD_PER_RUN_ENV)})` : '';
		return {
			imports: [
				`import { JobsEngineModule } from '${moduleImport('jobs', 'jobs-engine.module')}';`,
				...(providers.length ? [`import { modelLimiters } from '${moduleImport('jobs', 'model-limiters')}';`] : []),
				// The pools as limiters and the executor's knobs, regenerated from the YAML (CFG-1), and every job the
				// app defines (the generated job registry).
				`import { jobLimiters, jobsInProcessOptions } from './app-config';`,
				`import { jobDefinitions } from './jobs';`,
			],
			calls: [
				`\tJobsEngineModule.forRoot({ definitions: jobDefinitions, worker: ${workerMode === 'embedded'}, limiters: ${limiters}, inProcess: jobsInProcessOptions${ceiling} }),`,
			],
		};
	},

	bridge: ({ moduleImport, cfg, mode }) => {
		const backend = (cfg?.backend as string | undefined) ?? 'drizzle';
		const multiTenant = Boolean(cfg?.multi_tenant);
		const imports = [
			`import { BridgeModule } from '${moduleImport('bridge', 'bridge.module')}';`,
		];
		// Package mode (ADR-037): the consumer's `jobTriggers(...)` declarations are
		// scanned into `<generated>/bridge-registry.ts` (co-located with this
		// barrel), since the bundled `./generated/registry` inside the package is
		// a frozen empty placeholder. Thread it through `forRoot({ registry })`
		// or the triggers never bind. Vendored mode omits it — the runtime's own
		// `./generated/registry` IS the consumer's generated file there.
		if (mode === 'package') {
			imports.push(`import { bridgeRegistry } from './bridge-registry';`);
			return {
				imports,
				calls: [
					`\tBridgeModule.forRoot({ backend: '${backend}', multiTenant: ${multiTenant}, registry: bridgeRegistry }),`,
				],
			};
		}
		return {
			imports,
			calls: [
				`\tBridgeModule.forRoot(${quoteOpts({ backend, multiTenant })}),`,
			],
		};
	},

	integration: ({ moduleImport, cfg }) => {
		const backend = (cfg?.backend as string | undefined) ?? 'drizzle';
		const multiTenant = Boolean(cfg?.multi_tenant);
		// DIFFER-UNIGNORE (0.17.1): opt-in `integration.differ.{ignore,unignore}`
		// → `IntegrationModule.forRoot({ differ: { … } })`. Emitted only when the
		// block carries a non-empty list, so the no-differ barrel byte-shape is
		// unchanged (off-by-default, mirrors the listen_notify threading).
		const differClause = integrationDifferClause(cfg);
		if (!differClause) {
			return {
				imports: [
					`import { IntegrationModule } from '${moduleImport('integration', 'integration.module')}';`,
				],
				calls: [
					`\tIntegrationModule.forRoot(${quoteOpts({ backend, multiTenant })}),`,
				],
			};
		}
		// Assemble piecewise so the `differ: {...}` block sits alongside
		// backend/multiTenant (quoteOpts can't serialise a nested object).
		const parts = [`backend: '${backend}'`, `multiTenant: ${multiTenant}`, differClause];
		return {
			imports: [
				`import { IntegrationModule } from '${moduleImport('integration', 'integration.module')}';`,
			],
			calls: [`\tIntegrationModule.forRoot({ ${parts.join(', ')} }),`],
		};
	},

	// #473 — observability combiner (ADR-025). NO `backend` / `multiTenant`:
	// it owns no durable state — portability is inherited from whichever
	// backends the composed siblings run (see `ObservabilityModule` docblock).
	// The only `forRoot` option is `reporters` (OBS-6); thread the config
	// block's `reporters:` when a reporter is enabled, else emit a bare
	// `forRoot()`. Ordered LAST in `COMPOSABLE_ORDER` so it registers after the
	// read ports it composes via `@Optional()` DI.
	observability: ({ moduleImport, cfg }) => {
		const reportersClause = observabilityReportersClause(cfg);
		const opts = reportersClause ? `{ ${reportersClause} }` : '';
		return {
			imports: [
				`import { ObservabilityModule } from '${moduleImport('observability', 'observability.module')}';`,
			],
			calls: [`\tObservabilityModule.forRoot(${opts}),`],
		};
	},
};

/**
 * Whether `SUBSYSTEM_MODULES` composes `name`. A composed subsystem reaches
 * `AppModule` through the barrel alone — the consumer registers nothing by
 * hand, and a hand registration would be a second `forRoot` (#663).
 */
export function composesSubsystem(name: SubsystemName): boolean {
	return COMPOSERS[name] !== undefined;
}

/**
 * DIFFER-UNIGNORE (0.17.1): extract `integration.differ.{ignore,unignore}` and
 * serialise to a `differ: { ignore: [...], unignore: [...] }` fragment, or `''`
 * when neither list is present/non-empty. Each is a string array (field names);
 * only string entries survive, so a malformed config can't emit garbage. Mirrors
 * `DeepEqualDifferOptions` — `unignore` removes a default-ignored field (e.g.
 * `deletedAt`) so it registers as a domain field change.
 */
function integrationDifferClause(cfg: Record<string, unknown> | undefined): string {
	const differ = cfg?.differ as
		| { ignore?: unknown; unignore?: unknown }
		| undefined;
	if (!differ) return '';
	const toStrings = (v: unknown): string[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
	const ignore = toStrings(differ.ignore);
	const unignore = toStrings(differ.unignore);
	const inner: Record<string, string[]> = {};
	if (ignore.length > 0) inner.ignore = ignore;
	if (unignore.length > 0) inner.unignore = unignore;
	if (Object.keys(inner).length === 0) return '';
	return `differ: ${jsonToTs(inner)}`;
}

/**
 * #473 / OBS-6 — resolve the `reporters: {...}` clause for
 * `ObservabilityModule.forRoot(...)` from the `observability:` config block, or
 * `''` when no reporter is meaningfully enabled. Off-by-default, mirroring the
 * `listen_notify` / `differ` clauses: a fresh install scaffolds
 * `reporters.bridgeMetrics.enabled: false`, so the default barrel stays a bare
 * `ObservabilityModule.forRoot()` (the issue's expected shape) and the config is
 * threaded only once an operator flips a reporter on. The config keys are
 * already camelCase (`bridgeMetrics`, `intervalMs`, `windowHours`) and map 1:1
 * to `ObservabilityModuleOptions.reporters`, so the block passes through verbatim.
 */
function observabilityReportersClause(
	cfg: Record<string, unknown> | undefined,
): string {
	const reporters = cfg?.reporters as Record<string, unknown> | undefined;
	if (!reporters || typeof reporters !== 'object') return '';
	const enabled: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(reporters)) {
		if (value && typeof value === 'object' && (value as { enabled?: unknown }).enabled === true) {
			enabled[key] = value;
		}
	}
	if (Object.keys(enabled).length === 0) return '';
	return `reporters: ${jsonToTs(enabled)}`;
}

const PACKAGE = '@pattern-stack/codegen';

/**
 * Build the `moduleImport` resolver for a runtime mode (ADR-037).
 *
 * Vendored mode reproduces the legacy relative-path emission exactly:
 * `<subsystemsRel>/<name>/<moduleBasename>`.
 *
 * Package mode resolves each subsystem's `forRoot`-bearing module to a
 * published `@pattern-stack/codegen` subpath. The single `/subsystems` barrel
 * re-exports ONLY `EventsModule`; the others (`JobsEngineModule`,
 * `BridgeModule`, `IntegrationModule`) are reached via the
 * per-subsystem `./runtime/subsystems/<name>/index` barrel, which the package's
 * `exports['./runtime/*']` entry maps to `dist/runtime/subsystems/<name>/index`.
 */
function makeModuleImport(
	mode: RuntimeMode,
	subsystemsRel: string,
): (subsystem: SubsystemName, moduleBasename: string) => string {
	if (mode === 'vendored') {
		return (subsystem, moduleBasename) =>
			`${subsystemsRel}/${subsystem}/${moduleBasename}`;
	}
	// Package mode. `EventsModule` is on the single top-level barrel; everything
	// else resolves through the per-subsystem runtime index.
	return (subsystem) =>
		subsystem === 'events'
			? `${PACKAGE}/subsystems`
			: `${PACKAGE}/runtime/subsystems/${subsystem}/index`;
}

// #473 — `observability` is LAST: it is a combiner (ADR-025) that composes the
// jobs / bridge / integration read ports via `@Optional()` DI, so its module
// must register AFTER them in `SUBSYSTEM_MODULES` (matches the consumer-wiring
// order documented on `ObservabilityModule`). It owns no durable state / no
// generated registry, so there is no schema-barrel or stub-guard concern.
const COMPOSABLE_ORDER: SubsystemName[] = [
	'events',
	'jobs',
	'bridge',
	'integration',
	'observability',
];

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const HEADER = `// AUTO-GENERATED by @pattern-stack/codegen. DO NOT EDIT.
// Subsystem composition barrel — reflects \`subsystems.install\` in
// codegen.config.yaml and the per-subsystem option blocks
// (\`events:\`, \`jobs:\`, \`bridge:\`, \`integration:\`).
//
// Wire into AppModule once:
//
//   import { SUBSYSTEM_MODULES } from './generated/subsystems';
//   @Module({ imports: [DatabaseModule, ...SUBSYSTEM_MODULES, ...GENERATED_MODULES] })
//
// Regenerated by every \`codegen entity new\` / \`codegen subsystem install\`.

`;

/**
 * Build the subsystem barrel content from a detected install set + config.
 * Pure — no fs side effects, no DI. Useful for unit tests.
 */
export function buildSubsystemBarrel(
	installed: InstalledSubsystem[],
	config: Record<string, unknown> | null | undefined,
	subsystemsRel: string,
	/**
	 * Runtime mode (ADR-037). `vendored` (default) keeps the legacy
	 * relative-path imports off `subsystemsRel`; `package` emits imports off the
	 * published `@pattern-stack/codegen` subpaths. Defaulted so the many
	 * existing pure-builder test callers stay on the legacy shape.
	 */
	mode: RuntimeMode = 'vendored'
): { content: string; emitted: SubsystemName[]; skipped: SubsystemName[] } {
	const moduleImport = makeModuleImport(mode, subsystemsRel);
	// #4: only fully-installed subsystems (module file present) may emit a
	// `forRoot()` import. An `incomplete` entry — e.g. the `bridge/` protocol
	// stubs an events install vendors because the events drizzle backend imports
	// them — has no `<name>.module.ts`, so importing `BridgeModule` from it would
	// break the consumer's `tsc`. `detectInstalledSubsystems` already filters
	// these out; this guard also protects direct (test) callers of the pure
	// builder.
	const actable = installed.filter((i) => i.status !== 'incomplete');
	const installedNames = new Set(actable.map((i) => i.name));
	const emitted: SubsystemName[] = [];
	const skipped: SubsystemName[] = [];

	const allImports: string[] = [`import type { DynamicModule } from '@nestjs/common';`];
	const allCalls: string[] = [];

	for (const name of COMPOSABLE_ORDER) {
		if (!installedNames.has(name)) continue;
		const composer = COMPOSERS[name];
		if (!composer) {
			skipped.push(name);
			continue;
		}
		const cfg = (config?.[name] as Record<string, unknown> | undefined) ?? undefined;
		const out = composer({ moduleImport, cfg, mode });
		allImports.push(...out.imports);
		allCalls.push(...out.calls);
		emitted.push(name);
	}

	// Names in install order that have no composer yet — log for visibility.
	for (const inst of actable) {
		if (!COMPOSABLE_ORDER.includes(inst.name) && !COMPOSERS[inst.name]) {
			skipped.push(inst.name);
		}
	}

	// Single emit shape — imports always include the `DynamicModule` type
	// (allImports is seeded with it on init), even when no composer fired.
	// A previous two-branch shape elided the imports in the empty-`allCalls`
	// case and produced `export const SUBSYSTEM_MODULES: DynamicModule[] = [];`
	// with no preceding import → `TS2304: Cannot find name 'DynamicModule'`
	// for projects whose installed set contains only non-composer subsystems
	// (e.g. observability + auth + auth-integrations).
	const exportLine =
		allCalls.length === 0
			? `export const SUBSYSTEM_MODULES: DynamicModule[] = [];\n`
			: `export const SUBSYSTEM_MODULES: DynamicModule[] = [\n${allCalls.join('\n')}\n];\n`;
	const body = allImports.join('\n') + '\n\n' + exportLine;
	return { content: HEADER + body, emitted, skipped };
}

/**
 * Detect installed subsystems + load config, then write
 * `<generated>/subsystems.ts`. Returns the result + a written flag.
 */
export async function regenerateSubsystemBarrel(
	opts: SubsystemBarrelOptions
): Promise<SubsystemBarrelResult> {
	const { ctx, dryRun = false } = opts;
	const generatedDir = opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated;

	const mode = resolveRuntimeMode(ctx.config);

	// S-1: under pattern-stack wiring there is no Nest subsystem barrel: the `events` system is the composition's
	// (`<generated>/events-system.ts`, written by `entity new`). Only `app-config.ts` is refreshed.
	if (isPatternStackWiring(configOrDefaults(ctx.config).target)) {
		if (!dryRun) writeAppConfig(generatedDir, ctx.config);
		return {
			subsystemBarrel: path.resolve(generatedDir, 'subsystems.ts'),
			emitted: [],
			skipped: [],
			content: '',
			written: false,
		};
	}

	// Subsystems root → barrel can import via a relative path that works
	// wherever the generated barrel ends up. `projectLayout(...).subsystems` is
	// an absolute path: `<paths.backend_src>/shared/subsystems`.
	const subsystemsAbs = projectLayout(ctx.cwd, ctx.config).subsystems;
	const barrelAbs = path.resolve(generatedDir, 'subsystems.ts');
	let subsystemsRel = path
		.relative(path.dirname(barrelAbs), subsystemsAbs)
		.split(path.sep)
		.join('/');
	if (!subsystemsRel.startsWith('.')) subsystemsRel = './' + subsystemsRel;

	// ADR-037: "installed" is mode-dependent. Package mode reads
	// `subsystems.install` from config (nothing is vendored on disk); vendored
	// mode scans for the vendored `<name>.module.ts` files exactly as before.
	// JOBS-0 (#655): every file below is imported by the app — a failure throws
	// a `GeneratedFileError` naming it, and the command fails.
	let installed: InstalledSubsystem[];
	try {
		installed =
			mode === 'package'
				? configuredInstalledSubsystems(
						ctx.config as Record<string, unknown> | null | undefined,
					)
				: await detectInstalledSubsystems(ctx);
	} catch (err: unknown) {
		throw new GeneratedFileError(barrelAbs, err);
	}

	const { content, emitted, skipped } = generating(barrelAbs, () =>
		buildSubsystemBarrel(
			installed,
			ctx.config as Record<string, unknown> | null | undefined,
			subsystemsRel,
			mode
		)
	);

	let written = false;
	if (!dryRun) {
		generating(barrelAbs, () => {
			fs.mkdirSync(path.dirname(barrelAbs), { recursive: true });
			fs.writeFileSync(barrelAbs, content);
		});
		written = true;

		// CFG-1: the jobs composer imports `jobLimiters` / `jobsInProcessOptions` from `./app-config`, and
		// main.ts imports the rest of it — regenerated from the same config.
		writeAppConfig(generatedDir, ctx.config);
		// JOBS-3: the barrel's jobs line imports the job registry next to it; write it with the barrel, so it is
		// there from the install on (every `entity new` regenerates it too).
		if (emitted.includes('jobs')) {
			const registryPath = path.resolve(generatedDir, JOB_REGISTRY_FILE);
			generating(registryPath, () =>
				generateJobRegistry({ jobsDir: projectLayout(ctx.cwd, ctx.config).jobHandlers, outputDir: generatedDir }),
			);
		}

		// Package mode: the bridge composer imports `./bridge-registry`. The real
		// registry is emitted by `entity new --all` (which scans handlers); but
		// `subsystem install bridge` regenerates this barrel WITHOUT running that
		// scan, which would dangle the import until the next `entity new`. Drop an
		// empty-registry stub iff the file is absent — never clobber a
		// previously-generated registry (idempotent: byte-identical to the
		// generator's own empty-case output, so no churn).
		if (mode === 'package' && emitted.includes('bridge')) {
			const registryPath = path.resolve(generatedDir, 'bridge-registry.ts');
			if (!fs.existsSync(registryPath)) {
				generating(registryPath, () =>
					fs.writeFileSync(
						registryPath,
						buildBridgeRegistryContent([], PACKAGE_BRIDGE_TYPE_IMPORT),
					),
				);
			}
		}

		// Same guard for the events composer: package mode imports
		// `./events/bus`. The real 5-file set is emitted by `entity new --all`
		// (which scans events/*.yaml); `subsystem install events` regenerates the
		// barrel without that scan, so drop an empty-set stub iff the dir is
		// absent — never clobber a previously-generated set (byte-identical to the
		// generator's own empty-case output, so no churn).
		if (mode === 'package' && emitted.includes('events')) {
			const eventsDir = path.resolve(generatedDir, 'events');
			if (!fs.existsSync(path.resolve(eventsDir, 'bus.ts'))) {
				for (const { name, content } of buildEventCodegenContents([], 'package')) {
					const file = path.resolve(eventsDir, name);
					generating(file, () => {
						fs.mkdirSync(eventsDir, { recursive: true });
						fs.writeFileSync(file, content);
					});
				}
			}
		}

		// ADR-039 — vendored counterpart. The events composer now imports
		// `eventRegistry` from the vendored `<subsystemsRoot>/events/generated/
		// registry`. `subsystem install events` (vendored) drops only a
		// `generated/.gitkeep`; the real 5-file set lands on the next
		// `entity new --all`. If that scan hasn't run yet, drop the empty-set
		// stub so the barrel's registry import (and the vendored events module's
		// own `./generated/bus` import) resolve — never clobbering a previously
		// generated set (byte-identical to the generator's empty-case output).
		if (mode === 'vendored' && emitted.includes('events')) {
			const eventsGenDir = path.resolve(subsystemsAbs, 'events', 'generated');
			if (!fs.existsSync(path.resolve(eventsGenDir, 'registry.ts'))) {
				for (const { name, content } of buildEventCodegenContents([], 'vendored')) {
					const file = path.resolve(eventsGenDir, name);
					generating(file, () => {
						fs.mkdirSync(eventsGenDir, { recursive: true });
						fs.writeFileSync(file, content);
					});
				}
			}
		}
	}

	return {
		subsystemBarrel: barrelAbs,
		emitted,
		skipped,
		content,
		written,
	};
}
