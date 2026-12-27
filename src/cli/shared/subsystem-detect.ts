/**
 * Detect which subsystems (events/jobs/cache/storage) are already installed
 * in the user's project.
 *
 * Detection keys on the subsystem's **module file** (`<name>.module.ts`, e.g.
 * `events.module.ts`; jobs uses `jobs-engine.module.ts`), NOT merely on the
 * subsystem directory or a `*.protocol.ts` stub. This matters because
 * installing one subsystem can vendor *protocol/token/schema stubs* of another
 * (e.g. an events install drops `bridge/bridge.protocol.ts` +
 * `bridge.tokens.ts` because the events drizzle backend imports them) WITHOUT
 * vendoring that subsystem's module. Such a directory is "incomplete": the
 * stubs exist but the `forRoot()`-bearing module does not.
 *
 * An install whose schema file was never written (a template step that failed) is incomplete too (SCHEMA-1, #348): its own
 * backend imports that file, and the schema barrel would name it. A memory install may have none (`backendFileFilter`
 * leaves it out), so only a drizzle install is held to it.
 *
 * `detectInstalledSubsystems` returns only **fully-installed** subsystems
 * (module file present) — this is what the barrel generator, install
 * idempotency check, and `codegen update` act on. `detectSubsystemStates`
 * returns every *present* subsystem (installed + incomplete) for the reporting
 * surface (`subsystem list`).
 */

import { configOrDefaults } from '../../config/project-config.js';
import { targetWiring, type TargetWiring } from '../../targets/apps.js';
import { rowFor } from '../../utils/keyed-row.js';
import { patternStackSubsystem } from './pattern-stack-subsystems.js';
import { vendoredLeafFile } from './subsystem-tables.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from './context.js';
import { resolveRuntimeMode } from './runtime-import.js';
import { projectLayout } from './project-layout.js';

export type SubsystemName =
	| 'events'
	| 'jobs'
	| 'cache'
	| 'storage'
	| 'integration'
	| 'bridge'
	| 'openapi-config'
	| 'observability'
	| 'auth'
	| 'auth-integrations'
	| 'identity';

export type SubsystemBackend =
	| 'drizzle'
	| 'memory'
	| 'local'
	| 'redis'
	| 'bullmq'
	| 'config-only'
	| 'combiner'
	| 'unknown';

/**
 * Install state of a subsystem directory:
 * - `installed` — the `<name>.module.ts` module file is present (the subsystem
 *   is wired and `forRoot()`-able), and so is the schema file its tables are in.
 * - `incomplete` — the directory carries subsystem source (a `*.protocol.ts`
 *   or token/schema stub vendored as another subsystem's dependency) but the
 *   module file, or the schema file, is absent. The barrel must NOT emit a `forRoot()` for it.
 */
export type SubsystemStatus = 'installed' | 'incomplete';

export interface InstalledSubsystem {
	name: SubsystemName;
	path: string;
	backend: SubsystemBackend;
	status: SubsystemStatus;
}

export interface SubsystemDescriptor {
	name: SubsystemName;
	description: string;
	backends: SubsystemBackend[];
	defaultBackend: SubsystemBackend;
}

export const SUBSYSTEMS: SubsystemDescriptor[] = [
	{
		name: 'events',
		description: 'Domain event bus (transactional outbox)',
		backends: ['drizzle', 'memory'],
		defaultBackend: 'drizzle',
	},
	{
		name: 'jobs',
		description: 'Durable jobs on @pattern-stack/jobs (Postgres)',
		backends: ['drizzle'],
		defaultBackend: 'drizzle',
	},
	{
		name: 'cache',
		description: 'Key-value cache with TTL',
		backends: ['drizzle', 'memory'],
		defaultBackend: 'drizzle',
	},
	{
		name: 'storage',
		description: 'File/object storage',
		backends: ['local', 'memory'],
		defaultBackend: 'local',
	},
	{
		name: 'integration',
		description: 'External-system integration engine (IChangeSource<T> + orchestrator + audit log)',
		backends: ['drizzle', 'memory'],
		defaultBackend: 'drizzle',
	},
	{
		name: 'bridge',
		description: 'Event-to-job bridge (durable async fanout via jobTriggers)',
		backends: ['drizzle', 'memory'],
		defaultBackend: 'drizzle',
	},
	{
		// OPENAPI-4. "Config-only" pseudo-subsystem — the runtime helpers
		// (OpenApiRegistry, ErrorResponseDto) are already vendored by
		// `codegen project init`. Installing this subsystem just injects the
		// `openapi:` block into codegen.config.yaml.
		name: 'openapi-config',
		description: 'OpenAPI/Swagger config block (registry is vendored at init)',
		backends: ['config-only'],
		defaultBackend: 'config-only',
	},
	{
		// OBS-7 / ADR-025. Combiner subsystem — no schema, no worker, no
		// generated/ dir. `ObservabilityModule` composes sibling read ports
		// (events/jobs/bridge/integration) via @Optional() DI. The `combiner`
		// pseudo-backend is parallel to `openapi-config`'s `config-only`.
		name: 'observability',
		description:
			'Observability combiner — composes sibling read ports via @Optional() DI (ADR-025)',
		backends: ['combiner'],
		defaultBackend: 'combiner',
	},
	{
		// #287. Auth subsystem (PR #289) — AuthModule + ports + OAuth state
		// store + AuthController. Backends: drizzle (prod, persists OAuth
		// state in `auth_oauth_state`) or memory (dev/tests). Detection in
		// `detectInstalledSubsystems` is a special case: auth's protocols
		// live under `protocols/`, not at the subsystem root, so we look
		// for `auth.module.ts` instead of `*.protocol.ts`.
		name: 'auth',
		description:
			'OAuth integration auth (AuthModule + ports + state store)',
		backends: ['drizzle', 'memory'],
		defaultBackend: 'drizzle',
	},
	{
		// #287. Auth-integrations starter (PR #290) — vendored from
		// `examples/auth-integrations/`, NOT from `runtime/subsystems/`.
		// Bundles a canonical `connection` entity yaml + the three
		// connection-store-port adapters + the `ConnectionsService`
		// facade. Single-backend (drizzle); the runtime adapters call
		// directly into the codegen-emitted `ConnectionRepository` from the
		// entity layer. Detection: presence of
		// `<vendorRoot>/connections/connections-auth.module.ts`.
		name: 'auth-integrations',
		description:
			'Vendored connection entity + adapters (consumes auth subsystem)',
		backends: ['drizzle'],
		defaultBackend: 'drizzle',
	},
	{
		// ID-1. Identity: workspaces, membership, the requester resolver and its cache. Pattern-stack wiring only; its
		// requester cache picks its backend from the `identity:` block (a registry row), not from `--backend`.
		// Detection: `core.ts` (no Nest module).
		name: 'identity',
		description: 'Workspaces, membership and the requester (pattern-stack wiring)',
		backends: ['drizzle'],
		defaultBackend: 'drizzle',
	},
];

const KNOWN_NAMES = SUBSYSTEMS.map((s) => s.name);

/** The auth-integrations starter's Nest module (`ConnectionsAuthModule`), which marks a Nest install of it. */
export const CONNECTIONS_AUTH_MODULE_FILE = 'connections-auth.module.ts';

/**
 * The module file that signals a subsystem is fully installed (carries the
 * `forRoot()` dynamic module). Most subsystems use `<name>.module.ts`; `jobs`
 * is the exception — its module is `jobs-engine.module.ts` (JOBS-3). Subsystems
 * detected by other means (`openapi-config` via config key, `auth-integrations`
 * via vendored module elsewhere) are absent from this map.
 */
const SUBSYSTEM_MODULE_FILE: Partial<Record<SubsystemName, string>> = {
	events: 'events.module.ts',
	jobs: 'jobs-engine.module.ts',
	cache: 'cache.module.ts',
	storage: 'storage.module.ts',
	integration: 'integration.module.ts',
	bridge: 'bridge.module.ts',
	observability: 'observability.module.ts',
	auth: 'auth.module.ts',
};

/** Module file whose presence marks `name` fully installed, or null. */
export function subsystemModuleFile(name: SubsystemName): string | null {
	return SUBSYSTEM_MODULE_FILE[name] ?? null;
}

/**
 * The file that marks a vendored install, by `target.wiring`: the Nest module, or under pattern-stack the Nest-free
 * entry its row names (the Nest module isn't vendored there).
 */
const INSTALL_MARKER: Readonly<Record<TargetWiring, (name: SubsystemName) => string | null>> = {
	nest: subsystemModuleFile,
	'pattern-stack': (name) => patternStackSubsystem(name)?.entryFile ?? subsystemModuleFile(name),
};

function inferBackend(dir: string, name: SubsystemName): SubsystemBackend {
	// OBS-7: observability is a combiner subsystem (ADR-025) — no
	// drizzle/memory split, no backend files beyond the service itself.
	// Short-circuit so we never mis-report it as 'unknown'.
	if (name === 'observability') return 'combiner';
	// #287: auth + auth-integrations don't follow the *-bus.drizzle-backend.ts
	// shape. Auth's drizzle backend lives at
	// `backends/state-store.drizzle-backend.ts`; the memory variant is
	// always installed alongside (for tests) so we always report 'drizzle'
	// for the listing. auth-integrations is single-backend (drizzle only).
	if (name === 'auth') return fs.existsSync(path.join(dir, 'backends', 'state-store.drizzle-backend.ts')) ? 'drizzle' : 'memory';
	if (name === 'auth-integrations') return 'drizzle';
	if (name === 'identity') return 'drizzle';
	const hasDrizzle = fs.existsSync(path.join(dir, `${name.replace(/s$/, '')}-bus.drizzle-backend.ts`))
		|| fs.readdirSync(dir).some((f) => f.endsWith('.drizzle-backend.ts'));
	const hasMemory = fs.readdirSync(dir).some((f) => f.endsWith('.memory-backend.ts'));
	const hasLocal = fs.readdirSync(dir).some((f) => f.includes('local'));
	if (hasDrizzle && hasMemory) return 'drizzle'; // both present → drizzle is the active one
	if (hasDrizzle) return 'drizzle';
	if (hasLocal) return 'local';
	if (hasMemory) return 'memory';
	return 'unknown';
}

/**
 * Core scan: returns every *present* subsystem under the candidate roots,
 * tagged `installed` or `incomplete`. A directory is "present" when it carries
 * subsystem source (any `*.protocol.ts`, or — for `auth`, whose protocols live
 * under `protocols/` — its module file). It is `installed` when the module file
 * (`subsystemModuleFile(name)`) exists, else `incomplete`.
 *
 * `openapi-config` (config-only) and `auth-integrations` (vendored elsewhere)
 * are detected separately and always reported `installed` when found.
 */
function detectSubsystemStatesImpl(
	ctx: Pick<Context, 'cwd' | 'config'>,
): InstalledSubsystem[] {
	// The one subsystems root, `<backend_src>/shared/subsystems` — where
	// `subsystem install` writes.
	const roots = [projectLayout(ctx.cwd, ctx.config).subsystems];

	const found: InstalledSubsystem[] = [];
	const seen = new Set<SubsystemName>();

	for (const root of roots) {
		if (!fs.existsSync(root)) continue;
		for (const name of KNOWN_NAMES) {
			if (seen.has(name)) continue;
			// OPENAPI-4: `openapi-config` is config-only — no runtime dir,
			// no *.protocol.ts. Detection happens via the `openapi:` block
			// in codegen.config.yaml (see below).
			if (name === 'openapi-config') continue;
			// #287: auth-integrations does NOT live under <root>/<name>/ —
			// its files vendor into <root>/../integrations/ (sibling of
			// `subsystems/`). Detect it separately below.
			if (name === 'auth-integrations') continue;
			const dir = path.join(root, name);
			if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
			const files = fs.readdirSync(dir);
			// The file that marks an install, by wiring: under pattern-stack a subsystem's row names its Nest-free entry
			// (the Nest module isn't vendored).
			const moduleFile = rowFor('target.wiring', INSTALL_MARKER, targetWiring(configOrDefaults(ctx.config).target))(name);
			const hasModule = moduleFile ? files.includes(moduleFile) : false;
			// "Present" gate. #287: auth's protocols live under
			// `<dir>/protocols/`, not at the subsystem root — its module file
			// is the only at-root marker, so presence == hasModule.
			// #4/#2: every other subsystem is present if it has a *.protocol.ts
			// (covers stub-only dirs vendored as another subsystem's dep) OR
			// the module file.
			const present =
				name === 'auth'
					? hasModule
					: files.some((f) => f.endsWith('.protocol.ts')) || hasModule;
			if (!present) continue;
			seen.add(name);
			const backend = inferBackend(dir, name);
			const leaf = vendoredLeafFile(name);
			const hasTables = leaf === null || backend !== 'drizzle' || fs.existsSync(path.join(root, leaf));
			found.push({
				name,
				path: dir,
				backend,
				status: hasModule && hasTables ? 'installed' : 'incomplete',
			});
		}
	}

	// OPENAPI-4: detect `openapi-config` by presence of the `openapi:` key
	// in codegen.config.yaml. Runtime files were vendored at `project init`.
	if (!seen.has('openapi-config')) {
		const configPath = path.resolve(
			ctx.cwd,
			ctx.config ? 'codegen.config.yaml' : 'codegen.config.yaml',
		);
		if (fs.existsSync(configPath)) {
			try {
				const source = fs.readFileSync(configPath, 'utf-8');
				// Lightweight top-level-key check; full parse-aware detection
				// lives in `config-block-detect.ts` but we don't need its
				// error surface here — a false negative just means the CLI
				// offers to install it again, which is idempotent.
				if (/^openapi\s*:/m.test(source)) {
					found.push({
						name: 'openapi-config',
						path: configPath,
						backend: 'config-only',
						status: 'installed',
					});
				}
			} catch {
				// Ignore read errors — detection is best-effort.
			}
		}
	}

	// #287 / #303 fix #5: detect `auth-integrations` by presence of the
	// vendored `connections-auth.module.ts`. The vendor target is
	// `<vendorRoot>/connections/` (default `<paths.backend_src>/modules/connections/`,
	// override via `paths.modules_dir`). Resolution mirrors
	// `auth-integrations-scaffold-locals.ts`.
	if (!seen.has('auth-integrations')) {
		const vendorRoot = projectLayout(ctx.cwd, ctx.config).modules;

		// S-2: a pattern-stack project vendors no Nest module; the store it composes marks the starter (its row's entry).
		const candidates = [
			path.join(
				vendorRoot,
				'connections',
				rowFor('target.wiring', INSTALL_MARKER, targetWiring(configOrDefaults(ctx.config).target))('auth-integrations') ??
					CONNECTIONS_AUTH_MODULE_FILE,
			),
		];
		for (const moduleFile of candidates) {
			if (fs.existsSync(moduleFile)) {
				found.push({
					name: 'auth-integrations',
					path: path.dirname(moduleFile),
					backend: 'drizzle',
					status: 'installed',
				});
				break;
			}
		}
	}

	return found;
}

/**
 * Every *present* subsystem (installed + incomplete) under the candidate
 * roots. Use for the reporting surface (`subsystem list`), where incomplete
 * stub directories must be surfaced distinctly from fully-installed ones.
 */
export async function detectSubsystemStates(
	ctx: Context,
): Promise<InstalledSubsystem[]> {
	return detectSubsystemStatesImpl(ctx);
}

/**
 * Fully-installed subsystems only (module file present). Use everywhere a
 * subsystem must actually be *actable* — barrel composition, install
 * idempotency, `codegen update` re-vendoring. An incomplete stub directory
 * (e.g. the `bridge/` protocol stubs an events install drops) is excluded so
 * the barrel never emits a `forRoot()` for a module that doesn't exist.
 */
export async function detectInstalledSubsystems(
	ctx: Context,
): Promise<InstalledSubsystem[]> {
	return detectSubsystemStatesImpl(ctx).filter((s) => s.status === 'installed');
}

// ---------------------------------------------------------------------------
// ADR-037 — package-mode "installed" set (config-driven)
// ---------------------------------------------------------------------------

/**
 * The names listed under `subsystems.install` in `codegen.config.yaml`,
 * filtered to the KNOWN subsystem set and de-duplicated in declaration order.
 *
 * In `runtime: package` mode nothing is vendored into `src/shared/subsystems/`,
 * so the vendored-file scan (`detectInstalledSubsystems`) finds nothing. The
 * authoritative "installed" signal in package mode is therefore the config
 * list — exactly the contract the barrel docstring always advertised but the
 * detector never honored.
 */
export function configuredSubsystemNames(
	config: Record<string, unknown> | null | undefined,
): SubsystemName[] {
	const subsystems = (config as { subsystems?: { install?: unknown } } | null | undefined)
		?.subsystems;
	const raw = subsystems?.install;
	if (!Array.isArray(raw)) return [];
	const known = new Set<string>(KNOWN_NAMES);
	const seen = new Set<SubsystemName>();
	const out: SubsystemName[] = [];
	for (const entry of raw) {
		if (typeof entry !== 'string') continue;
		if (!known.has(entry)) continue;
		const name = entry as SubsystemName;
		if (seen.has(name)) continue;
		seen.add(name);
		out.push(name);
	}
	return out;
}

/**
 * The config blocks that declare a `backend:` key (`CodegenConfigSchema`). The
 * other subsystems have a single backend and no such key (CFG-0).
 */
const BACKEND_BLOCKS = ['events', 'jobs', 'cache', 'storage', 'integration', 'bridge'] as const;

/** `<name>.backend` from the parsed config, for a subsystem whose block declares one. */
function configuredBackend(
	config: Record<string, unknown> | null | undefined,
	name: SubsystemName,
): SubsystemBackend | undefined {
	if (!(BACKEND_BLOCKS as readonly string[]).includes(name)) return undefined;
	const block = (config as { [K in (typeof BACKEND_BLOCKS)[number]]?: { backend?: string } } | null | undefined)?.[
		name as (typeof BACKEND_BLOCKS)[number]
	];
	return block?.backend as SubsystemBackend | undefined;
}

/**
 * The backend this app has for `name`: what its block says, else (cache, auth and storage keep none) what its vendored
 * files are. Undefined for an app that says nothing and has nothing.
 */
export function appBackend(ctx: Context, name: SubsystemName): SubsystemBackend | undefined {
	return (
		configuredBackend(ctx.config, name) ??
		detectSubsystemStatesImpl(ctx).find((s) => s.name === name && s.status === 'installed')?.backend
	);
}

/**
 * Synthesize an `InstalledSubsystem[]` from `subsystems.install` for package
 * mode. There's no on-disk directory to point at (the runtime lives in the
 * package), so `path` is the logical `@pattern-stack/codegen` subpath and
 * `backend` comes from the per-subsystem config block (defaulting to the
 * descriptor's default backend). Always `installed` — a name in the install
 * list is, by definition, installed in package mode.
 */
export function configuredInstalledSubsystems(
	config: Record<string, unknown> | null | undefined,
): InstalledSubsystem[] {
	return configuredSubsystemNames(config).map((name) => {
		const desc = SUBSYSTEMS.find((s) => s.name === name);
		const backend = configuredBackend(config, name) ?? desc?.defaultBackend ?? 'drizzle';
		return {
			name,
			path: `@pattern-stack/codegen/subsystems#${name}`,
			backend,
			status: 'installed' as const,
		};
	});
}

/**
 * Mode-aware "installed" resolver — the single entry point callers should use
 * when they need the actable install set in a way that's correct for BOTH
 * runtime modes (ADR-037):
 *
 *   - `package`  → driven by `subsystems.install` (nothing is vendored), and the connections starter by its files: they are
 *     the app's own in this mode too, and its install lists nothing.
 *   - `vendored` → driven by the vendored module-file scan (legacy).
 *
 * Vendored mode is byte-for-byte the pre-ADR-037 behavior.
 */
export async function resolveInstalledSubsystems(
	ctx: Context,
): Promise<InstalledSubsystem[]> {
	return resolveInstalledSubsystemsSync(ctx);
}

/**
 * `resolveInstalledSubsystems`, synchronously, for the generation steps that ask whether one subsystem is installed
 * (the pattern-stack composition's systems). One rule for both: the config's list in package mode, with the connections
 * starter where its files are, and the vendored scan otherwise.
 */
export function resolveInstalledSubsystemsSync(ctx: Pick<Context, 'cwd' | 'config'>): InstalledSubsystem[] {
	const onDisk = detectSubsystemStatesImpl(ctx).filter((s) => s.status === 'installed');
	if (resolveRuntimeMode(ctx.config) === 'vendored') return onDisk;
	const listed = configuredInstalledSubsystems(ctx.config as Record<string, unknown> | null | undefined);
	return [...listed, ...onDisk.filter((s) => s.name === 'auth-integrations' && !listed.some((l) => l.name === s.name))];
}

/** Is `name` installed (`resolveInstalledSubsystemsSync`)? */
export function isSubsystemInstalled(ctx: Pick<Context, 'cwd' | 'config'>, name: SubsystemName): boolean {
	return resolveInstalledSubsystemsSync(ctx).some((s) => s.name === name);
}
