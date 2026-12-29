/**
 * Frontend emitter — config + registry → emit context (ADR-038, FE-4).
 *
 * `loadFrontendEmitContext` is the single place the CLI (`entity new` post-step
 * + `gen-all`) calls to turn a loaded `codegen.config.yaml` into a ready-to-emit
 * {@link FrontendEmitContext} + output directory. It:
 *
 *  1. loads the cross-entity naming registry (`loadEntityRegistry`) — the only
 *     NAMING source, so FK targets resolve against the target's own YAML;
 *  2. loads the parsed entity map (`loadEntities`, keyed by name) — fields,
 *     relationships, behaviors;
 *  3. maps the validated `frontend:` block + the `locations.*` path/import
 *     pairs into a {@link FrontendEmitConfig}.
 *
 * Zero entities ⇒ `{ skip }` with a human-readable reason (nothing to emit). The
 * caller surfaces the reason like the sibling post-steps do.
 *
 * Locations are read straight off the passed `config` object, against the
 * defaults this module declares. They used to live in a `LOCATIONS` singleton
 * (`src/config/locations.mjs`, deleted by ARCH-1) that bound `process.cwd()` at
 * import time, which is wrong under the CLI's `--cwd`. Reading from the in-hand
 * config keeps the emitter cwd-correct and free of the `.mjs` layer.
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { loadEntityRegistry } from '../../parser/entity-registry';
import { assertNoInvalidDefinitions } from '../../utils/definition-invariant';
import { loadEntities } from '../../parser/load-entities';
import {
	loadEntityDefinitions,
	loadJunctionDefinitions,
} from '../relations/load-context';
import type { ParsedEntity } from '../../analyzer/types';
import { browserReads } from '../../derived/sync/browser';
import { inBrowser, projectSyncMode } from '../../derived/sync/mode';
import {
	FrontendConfigSchema,
	TablesConfigSchema,
	BehaviorsConfigSchema,
	IdentityConfigSchema,
	TenancyConfigSchema,
	ResolvedPathsSchema,
} from '../../schema/codegen-config.schema';
import { findYamlFiles } from '../../utils/find-yaml-files';
import { projectLayout } from '../../cli/shared/project-layout';
import { loadProvidersFromYaml } from '../../utils/yaml-loader';
import type {
	EntityRegistryEntry,
	FrontendEmitConfig,
	FrontendEmitContext,
	ProviderCatalogInput,
} from './types';
import { sortEntities } from './types';

/** The junctions directory name — not a `paths.*` key (PATH-0, #642). */
const JUNCTIONS_DIR = 'junctions';

// ---------------------------------------------------------------------------
// Location defaults — the only copy (ARCH-1, #682 deleted src/config/locations.mjs)
// ---------------------------------------------------------------------------

/** Default `locations.frontendGenerated` — the whole-set output root. */
const DEFAULT_FRONTEND_GENERATED = {
	path: 'apps/frontend/src/generated',
	import: '@/generated',
} as const;

/** Default `locations.frontendCollectionsAuth` — the auth-fn import module. */
const DEFAULT_FRONTEND_COLLECTIONS_AUTH = {
	path: 'apps/frontend/src/lib/collections/auth',
	import: '@/lib/collections/auth',
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The slice of the loaded config `loadFrontendEmitContext` reads. The full
 * `frontend` block is always populated by the config loader (defaults applied),
 * but typed optional here so callers can pass a partially-shaped config.
 */
export interface FrontendConfigInput {
	frontend?: unknown;
	locations?: Record<string, { path?: string; import?: string } | undefined>;
	paths?: { providers?: string } & Record<string, unknown>;
	[key: string]: unknown;
}

export type LoadFrontendEmitContextResult =
	| { skip: undefined; ctx: FrontendEmitContext; outDir: string }
	| { skip: string; ctx?: undefined; outDir?: undefined };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a `locations.<key>` entry from config, falling back to the bundled
 * default (shallow per-key merge).
 */
function resolveLocation(
	config: FrontendConfigInput,
	key: string,
	fallback: { path: string; import: string },
): { path: string; import: string } {
	const override = config.locations?.[key];
	return {
		path: override?.path ?? fallback.path,
		import: override?.import ?? fallback.import,
	};
}

/**
 * Map the validated `frontend:` block + locations into the flat
 * {@link FrontendEmitConfig} the string builders consume.
 *
 * The `frontend` value is parsed through {@link FrontendConfigSchema} so
 * defaults are applied uniformly whether the caller passed a fully-loaded config
 * (the CLI path — already validated and defaulted by `project-config.ts`) or a
 * partial object (tests). Parsing is idempotent on already-valid data, and an
 * invalid block throws rather than falling back to the defaults (CFG-0). An explicit `auth.function: null` survives
 * (Zod `.default()` only fires on `undefined`), preserving the "present-but-null
 * disables" semantics; an absent block defaults to `'getAuthorizationHeader'`.
 */
export function mapFrontendEmitConfig(config: FrontendConfigInput): FrontendEmitConfig {
	const fe = FrontendConfigSchema.parse(config.frontend ?? {});
	const tenancy = TenancyConfigSchema.parse(config.tenancy ?? {});
	const tables = TablesConfigSchema.parse(config.tables ?? {});

	const behaviors = BehaviorsConfigSchema.parse(config.behaviors ?? {});
	const collectionsAuth = resolveLocation(
		config,
		'frontendCollectionsAuth',
		DEFAULT_FRONTEND_COLLECTIONS_AUTH,
	);

	return {
		// This emitter is the frontend, so the project's mode is the one a project that generates one has.
		globalSyncMode: projectSyncMode({ generate: { frontend: true }, frontend: fe }),
		// auth.function: absent → 'getAuthorizationHeader' (schema default), explicit
		// null → disabled (no header lines emitted).
		authFunction: fe.auth.function,
		authImport: collectionsAuth.import,
		workspaceFrom: IdentityConfigSchema.optional().parse(config.identity)?.workspace_from ?? null,
		apiUrl: fe.sync.apiUrl,
		apiBaseUrlImport: fe.sync.apiBaseUrlImport,
		behaviorsTimezone: behaviors.timezone,
		catalogCategories: fe.catalog.categories,
		textareaThreshold: fe.fields.textareaThreshold,
		tenancyColumn: tenancy.column,
		tablePrefix: tables.prefix,
	};
}

/**
 * Load provider definitions for the catalog emission. Resolves the providers
 * dir the same way the Track D CLI step does (`paths.providers`); a missing dir or zero loadable files ⇒ `[]` (no
 * catalog emitted). Load FAILURES are ignored here by design — the provider
 * codegen step owns reporting them; the catalog just emits from whatever
 * parses.
 */
export function loadProviderCatalogInputs(
	cwd: string,
	config: FrontendConfigInput,
): ProviderCatalogInput[] {
	// `paths.providers`, its one default applied by the schema (PATH-0).
	const providersDir = path.resolve(cwd, ResolvedPathsSchema.parse(config.paths ?? {}).providers);
	if (!existsSync(providersDir) || !statSync(providersDir).isDirectory()) {
		return [];
	}
	const files = findYamlFiles(providersDir);
	if (files.length === 0) return [];

	return loadProvidersFromYaml(files).successes.map((s) => ({
		slug: s.definition.slug,
		displayName: s.definition.display_name,
		surfaces: s.definition.surfaces,
		status: s.definition.status,
		display: s.definition.display,
	}));
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Build the frontend emit context from a project root + loaded config.
 *
 * @param cwd     Project root (the CLI's `--cwd`, NOT `process.cwd()`).
 * @param config  The loaded `codegen.config.yaml` (frontend block fully
 *                defaulted by the config loader).
 * @param opts.entitiesDir  The entities directory, already resolved by the
 *                caller (the CLI's `projectLayout(...).entities`, `paths.entities`).
 *                Required: the emitter has no rule of its own (#634).
 * @param opts.junctionsDir Override the junctions directory (default
 *                `<cwd>/junctions`) — the graph emitter's second input.
 * @returns `{ ctx, outDir }` ready for `emitFrontendSet`, or `{ skip }` when
 *          there are no entities to emit.
 */
export function loadFrontendEmitContext(
	cwd: string,
	config: FrontendConfigInput,
	opts: { entitiesDir: string; junctionsDir?: string },
): LoadFrontendEmitContextResult {
	const { entitiesDir } = opts;
	const junctionsDir = opts.junctionsDir ?? path.resolve(cwd, JUNCTIONS_DIR);

	const emitConfig = mapFrontendEmitConfig(config);
	const { tablePrefix } = emitConfig;
	const { nonEntityDirs } = projectLayout(cwd, config);
	const { registry, issues: registryIssues } = loadEntityRegistry(entitiesDir, { tablePrefix, nonEntityDirs });
	assertNoInvalidDefinitions(registryIssues);
	const registered: EntityRegistryEntry[] = sortEntities([...registry.values()]);

	if (registered.length === 0) {
		return {
			skip: `no entities found in ${path.relative(cwd, entitiesDir) || entitiesDir}`,
		};
	}

	const loadedEntities = loadEntities(entitiesDir, { tablePrefix, nonEntityDirs });
	assertNoInvalidDefinitions(loadedEntities.issues);
	const parsedList = loadedEntities.entities;
	const parsed: Map<string, ParsedEntity> = new Map(
		parsedList.map((p) => [p.name, p]),
	);

	const providers = loadProviderCatalogInputs(cwd, config);
	const generated = resolveLocation(
		config,
		'frontendGenerated',
		DEFAULT_FRONTEND_GENERATED,
	);
	const outDir = path.resolve(cwd, generated.path);

	// The graph emitter's inputs (FE-REL §3): the RAW definitions + the junction
	// set, fed to REL-1's own builder. Loaded through the relations emitter's
	// loaders — the same functions `relations.ts` is built from — so the client
	// descriptor and the Drizzle manifest cannot read the YAML differently.
	const definitions = loadEntityDefinitions(entitiesDir, nonEntityDirs);
	const junctions = loadJunctionDefinitions(junctionsDir);

	// An entity with no way for its rows to reach the browser (`api: false`, or no REST for one that loads over it):
	// a collection for it would load nothing, for ever. So the frontend does not have it, and an edge to it is dropped
	// with a warning (`buildClientGraph`).
	const projectMode = projectSyncMode(config);
	const reads = browserReads(definitions.values(), projectMode);
	const project = registered.map((e) => (reads.get(e.name)!.onDemand.length > 0 ? { ...e, sync: reads.get(e.name)!.mode } : e));
	const entities = project.filter((e) => inBrowser(definitions.get(e.name)!, reads.get(e.name)!.mode));
	if (entities.length === 0) return { skip: 'no entity has a way for its rows to reach the browser (api: false, or no rest in expose:), so there is nothing to load' };

	return {
		skip: undefined,
		ctx: { entities, project, parsed, config: emitConfig, providers, definitions, junctions },
		outDir,
	};
}
