/**
 * Init scaffold — compute and (optionally) apply the file set `codegen
 * project init` writes. Pure planning functions + a `writePlan()` actor so
 * unit tests can inspect the plan without hitting the filesystem.
 *
 * Every scaffolded file matches the skeleton in docs/CONSUMER-SETUP.md. The
 * shim files use a computed relative path back to the codegen-patterns
 * runtime so consumers in sibling/workspace/installed layouts all work.
 */

import { writeRecorded } from '../../utils/written-files.js';
import fs from 'node:fs';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { CONSUMER_SETUP_URL } from '../../../runtime/errors.js';

import { APP_CONFIG_FILE, buildAppConfigContent } from './app-config-generator.js';
import type { Context } from './context.js';
import { scanProject, generateConfig } from '../../scanner/index.js';
import { openApiImport, runtimeImport, type RuntimeMode } from './runtime-import.js';
import { scopedClientImport, settingsLoaderImport } from './database-file.js';
import {
	FRONTEND_DEP_OVERRIDES,
	FRONTEND_EMITTED_DEPS,
	FRONTEND_LOCKSTEP_DEPS,
} from '../../emitters/frontend/deps.js';
import { DATABASE_STEPS_FILE, renderDatabaseStepsModule } from '../../emitters/database/index.js';
import { buildApiIncludes, emptyRelationsManifest, RELATIONS_MANIFEST_FILE } from '../../emitters/relations/index.js';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../config/drizzle-version.js';
import { DEFAULT_CODEGEN_CONFIG, parseCodegenConfigText } from '../../config/project-config.js';
import { PERMISSIONS_FILE, renderPermissionsModule } from '../../emitters/access/index.js';
import { OPENAPI_GROUPS_FILE, renderOpenApiGroups } from '../../emitters/openapi-groups.js';
import { AccessIssuesError, projectAccess } from './project-access.js';
import { DEFAULT_TARGET_PAIR } from '../../targets/pairs.js';
import { DEFAULT_TARGET_APP, TARGET_WIRINGS, targetApp, targetWiring, type TargetApp, type TargetHttp, type TargetWiring } from '../../targets/apps.js';
import { rowFor } from '../../utils/keyed-row.js';
import { allSyncRuntimeFiles, type SyncLayer } from '../../targets/sync.js';
import { allLayerRuntimeFiles, HTTP_LAYERS, patternStackHttpLayer, patternStackHttpName, type PatternStackHttp, type ConnectLayer, type PatternStackHttpLayer } from '../../targets/http.js';
import { allWayInRuntimeFiles, projectWaysIn, wayInRow } from '../../targets/ways-in.js';
import type { WayIn } from '../../schema/expose.js';
import { HTTP_APP_FILE, HTTP_RENDERERS } from '../../emitters/http/index.js';
import { configOrDefaults } from '../../config/project-config.js';
import { buildEntitiesSchemaBarrel, buildModulesBarrel, SCHEMA_BARREL_CONTENT } from './barrel-generator.js';
import { buildSubsystemSchemaBarrel } from './subsystem-schema-generator.js';
import { ENTITIES_SCHEMA_MODULE, SCHEMA_MODULE, SUBSYSTEMS_SCHEMA_MODULE } from '../../config/schema-modules.js';
import { emptyPatternStackComposition } from './pattern-stack-composition.js';
import { DATABASE_SYSTEM } from '../../emitters/composition/emit-composition.js';
import { ACTION_NAMES } from '../../access/actions.js';
import { SCAFFOLD_CONTEXT, accessBlockYaml, grantLine, issuesOfSeverity, roleSourceOf } from '../../derived/access/index.js';
import { DATABASE_URL_ENV, deriveProjectSettings } from '../../derived/settings/index.js';
import { databaseUrlExpression, envExampleContent } from '../../emitters/settings/emit-settings.js';
import {
	importSpecifier,
	projectLayout,
	tsconfigAliases,
	tsconfigIncludes,
	type ProjectLayout,
} from './project-layout.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PlanAction = 'create' | 'skip' | 'merge' | 'overwrite';

export interface PlanEntry {
	/** Absolute path of the target file or directory. */
	path: string;
	/** Relative path, for display. */
	relPath: string;
	/** What we plan to do. */
	action: PlanAction;
	/** File contents to write (undefined for directory-only entries). */
	content?: string;
	/** Human-readable reason the entry resolved this way. */
	reason?: string;
	/** True if this entry represents a directory (mkdir), not a file. */
	directory?: boolean;
}

export interface InitPlan {
	entries: PlanEntry[];
	/** High-level summary for the user (config snapshot, detected framework). */
	summary: {
		cwd: string;
		framework: string;
		orm: string;
		frontend: boolean;
		runtimePath: string;
		/** `target.wiring` the plan was built for (PW-4). */
		wiring: TargetWiring;
		/** What the HTTP layer and the ways in need installed (H-1b, ADR-051): their rows' `packages`; none without one. */
		httpPackages: readonly string[];
		/** What the HTTP layer's author does before a generated route answers (its row's `signInStep`); null without a layer. */
		httpSignInStep: string | null;
	};
}

export interface InitOptions {
	cwd: string;
	/** Pass --force — overwrite non-directory files that already exist. */
	force?: boolean;
	/** Create tsconfig.json if it doesn't exist. */
	withTsconfig?: boolean;
	/** Override the detected runtime path (for tests). */
	runtimePath?: string;
	/** Skip running the scanner (use when the caller already has a context). */
	skipScan?: boolean;
	/**
	 * Runtime mode (ADR-037). `package` (default) ⇒ generated code imports
	 * `@pattern-stack/codegen/*` and NOTHING is vendored. `vendored` ⇒ the
	 * runtime closure is vendored into `src/shared/**` and generated code imports
	 * via `@shared/*`. Written into the emitted `codegen.config.yaml`.
	 */
	runtimeMode?: 'package' | 'vendored';
	/**
	 * `target.wiring` (PW-4). `pattern-stack` ⇒ no Nest scaffold: a `database` system, `compose.ts` and a `main.ts`
	 * that starts and stops the composition. Absent ⇒ the existing config's, else `nest`.
	 */
	wiring?: TargetWiring;
	/**
	 * `target.http` (H-1b), under pattern-stack wiring: `hono` ⇒ each entity's routes, `<generated>/http.ts` and a
	 * `main.ts` that serves them. Absent ⇒ the existing config's, else `none`.
	 */
	http?: TargetHttp;
}

// ---------------------------------------------------------------------------
// Runtime path resolution
// ---------------------------------------------------------------------------

/**
 * Absolute path to the codegen runtime source tree (bundled with the CLI).
 *
 * Exported so `codegen update` can re-sync the vendored runtime closure
 * (VENDORED_RUNTIME_FILES) from the freshly-installed package version.
 */
export function runtimeRoot(): string {
	// Dev: src/cli/shared/ → ../../../runtime. Published npm tarball ships
	// runtime at dist/runtime/; dist/src/cli/index.js → ../../../runtime
	// doesn't exist, so fall back to dist/runtime/.
	const pkgRoot = path.resolve(import.meta.dirname, '..', '..', '..');
	const topLevel = path.join(pkgRoot, 'runtime');
	if (fs.existsSync(topLevel)) return topLevel;
	return path.join(pkgRoot, 'dist', 'runtime');
}

/**
 * Display-only relative path from the vendored `<shared>/base-classes/` back to
 * the codegen runtime, for the init summary (the scaffold entries vendor
 * content verbatim — see loadRuntimeFile).
 */
export function resolveRuntimePath(layout: ProjectLayout): string {
	return path.relative(path.join(layout.shared, 'base-classes'), runtimeRoot());
}

/**
 * Load the contents of a runtime file (path relative to the runtime root).
 * Used to vendor runtime files into consumer projects — see ADR note below.
 *
 * Exported for reuse by `codegen update` (re-syncs the same files).
 */
export function loadRuntimeFile(relPath: string): string {
	return fs.readFileSync(path.join(runtimeRoot(), relPath), 'utf-8');
}

// ---------------------------------------------------------------------------
// Content builders
// ---------------------------------------------------------------------------

/**
 * Runtime files vendored into `<backend_src>/shared/...` by `codegen project init`.
 *
 * Why vendor instead of re-export? TypeScript treats identical types coming
 * from different `node_modules` trees as distinct (e.g. two `PgTable<...>`
 * values fail to unify even at identical drizzle-orm versions — the private
 * `shouldInlineParams` field is the giveaway). When shims re-export from
 * `<monorepo>/codegen-patterns/runtime/...`, the consumer ends up compiling
 * against two separate drizzle type graphs: its own `node_modules/drizzle-orm`
 * and the runtime repo's. Vendoring bakes the runtime into the consumer's
 * own module graph, so only one drizzle-orm identity exists.
 *
 * The list is intentionally exhaustive of the transitive closure reachable
 * from `@shared/*` imports in the generated templates — if a generated file
 * imports it (directly or transitively), it's here.
 *
 * Exported as the canonical package-owned vendored closure: `project init`
 * writes it, `project update` re-syncs it. Any file added here is picked up
 * by both flows automatically.
 */
export interface VendoredRuntimeFile {
	/** Path relative to the runtime root (source of truth). */
	runtime: string;
	/**
	 * Destination relative to the vendored runtime root `<backend_src>/shared`
	 * (`ProjectLayout.shared`, the `@shared/*` alias target).
	 */
	target: string;
	/**
	 * The wirings the file is vendored under; absent, every wiring. A file that imports `@nestjs/*` is `['nest']`
	 * (PW-4).
	 */
	wirings?: readonly TargetWiring[];
}

export const VENDORED_RUNTIME_FILES: VendoredRuntimeFile[] = [
	// base-classes — consumer-facing inheritance targets
	{ runtime: 'base-classes/base-repository.ts', target: 'base-classes/base-repository.ts' },
	// Ambient tenant scope — imported by base-repository.ts (scopePredicate)
	{ runtime: 'base-classes/tenant-context.ts', target: 'base-classes/tenant-context.ts' },
	// The scope predicate for ONE table (REL-2 §3) + its column accessor. Three
	// consumers in a generated project: `base-repository.ts` (root), the generated
	// repository's RQBv2 root filter, and `<generated>/relations.ts` — the emitted
	// manifest imports `hopScope` so every hop of an include tree carries the same
	// guards. Missing either file breaks the manifest, not just the base class.
	{ runtime: 'base-classes/scope-filters.ts', target: 'base-classes/scope-filters.ts' },
	// The scoped Drizzle client (SCOPE-1) — what the app's own database file wraps its client with.
	{ runtime: 'base-classes/scoped-client.ts', target: 'base-classes/scoped-client.ts' },
	// Imported by scoped-client.ts: a cut database connection is logged, not fatal.
	{ runtime: 'base-classes/pool-errors.ts', target: 'base-classes/pool-errors.ts' },
	{ runtime: 'base-classes/table-columns.ts', target: 'base-classes/table-columns.ts' },
	// The words of a range ("over 100"), which the values, the store and the schema read.
	{ runtime: 'base-classes/filter-ranges.ts', target: 'base-classes/filter-ranges.ts' },
	// The condition of a filter on a column, exact or range: a search with such a filter, and the custom fields' ranges.
	{ runtime: 'base-classes/column-filter.ts', target: 'base-classes/column-filter.ts' },
	// FIELDS-2: what a custom field's value is, and every statement on the two tables of an entity that has some.
	{ runtime: 'base-classes/custom-field-values.ts', target: 'base-classes/custom-field-values.ts' },
	{ runtime: 'base-classes/custom-fields.ts', target: 'base-classes/custom-fields.ts' },
	// USER-1: what an encrypted column is; table-columns.ts asks it for a write's events.
	{ runtime: 'base-classes/encrypted.ts', target: 'base-classes/encrypted.ts' },
	// Joined-table inheritance (RFC-0006, #875) — `flattenBase` / `asKind` / `OrphanBaseError`, imported by a
	// generated family's repositories.
	{ runtime: 'base-classes/inheritance.ts', target: 'base-classes/inheritance.ts' },
	// Versions of an entity (VERSION-1) — base-repository.ts guards its writes with it, and the relations manifest
	// imports the live edge's predicate and the tree's type.
	{ runtime: 'base-classes/versions.ts', target: 'base-classes/versions.ts' },
	{ runtime: 'base-classes/version-states.ts', target: 'base-classes/version-states.ts' },
	{ runtime: 'base-classes/base-service.ts', target: 'base-classes/base-service.ts' },
	// The rows a create made, by transaction (PART-4) — imported by base-service.ts.
	{ runtime: 'base-classes/made-rows.ts', target: 'base-classes/made-rows.ts' },
	// The generated read surface's ownership check — imported by base-repository.ts and base-service.ts (READ-1 §3.4)
	{ runtime: 'base-classes/read-surface.ts', target: 'base-classes/read-surface.ts' },
	{ runtime: 'base-classes/integrated-entity-repository.ts', target: 'base-classes/integrated-entity-repository.ts' },
	{ runtime: 'base-classes/integrated-entity-service.ts', target: 'base-classes/integrated-entity-service.ts' },
	// Inbound-integration write surface (#374) — deps of integrated/junction repos
	// What a delete at the source does (SYNC-DELETE-1), and the lookup its table is read through.
	{ runtime: 'base-classes/sink-delete.ts', target: 'base-classes/sink-delete.ts' },
	{ runtime: 'keyed-row.ts', target: 'keyed-row.ts' },
	{ runtime: 'base-classes/integration-upsert-config.ts', target: 'base-classes/integration-upsert-config.ts' },
	{ runtime: 'base-classes/junction-integration-repository.ts', target: 'base-classes/junction-integration-repository.ts' },
	{ runtime: 'base-classes/activity-entity-repository.ts', target: 'base-classes/activity-entity-repository.ts' },
	{ runtime: 'base-classes/activity-entity-service.ts', target: 'base-classes/activity-entity-service.ts' },
	{ runtime: 'base-classes/metadata-entity-repository.ts', target: 'base-classes/metadata-entity-repository.ts' },
	{ runtime: 'base-classes/metadata-entity-service.ts', target: 'base-classes/metadata-entity-service.ts' },
	{ runtime: 'base-classes/knowledge-entity-repository.ts', target: 'base-classes/knowledge-entity-repository.ts' },
	{ runtime: 'base-classes/knowledge-entity-service.ts', target: 'base-classes/knowledge-entity-service.ts' },
	{ runtime: 'base-classes/with-analytics.ts', target: 'base-classes/with-analytics.ts' },
	// Capability mixin contract (ADR-041) — the types a `kind: 'capability'`
	// pattern's repository mixin is written against. A vendored consumer whose
	// entity declares a capability imports this from
	// `@shared/base-classes/capability-mixin`; package mode resolves the same
	// source through `@pattern-stack/codegen/runtime/base-classes/capability-mixin`.
	{ runtime: 'base-classes/capability-mixin.ts', target: 'base-classes/capability-mixin.ts' },
	// Library capability mixins (ADR-041.1) — the `mixinImport`s of the library
	// `Actor` / `Communication` patterns, `@shared/base-classes/with-*` here and
	// rewritten to the package path in package mode.
	{ runtime: 'base-classes/with-actor.ts', target: 'base-classes/with-actor.ts' },
	{ runtime: 'base-classes/with-communication.ts', target: 'base-classes/with-communication.ts' },
	// base-classes — transitive deps of base-service
	{ runtime: 'base-classes/lifecycle-events.ts', target: 'base-classes/lifecycle-events.ts' },
	// The runtime's logger port (PW-0) — imported by lifecycle-events.ts, the event scheduler and the jobs
	// listener; and its Nest binding, which the vendored events / jobs modules call when they load.
	{ runtime: 'logger.ts', target: 'logger.ts' },
	{ runtime: 'nest-logger.ts', target: 'nest-logger.ts', wirings: ['nest'] },
	// The plain errors (PW-0) — the error-body owner db-constraint-errors.ts and known-errors.ts import, and what a pattern-stack
	// wiring project's use cases throw (PW-3).
	{ runtime: 'errors.ts', target: 'errors.ts' },
	// ENUM-1: the CHECK of a shipped subsystem table's choices. The schema a template writes imports it, so no runtime copy follows it there.
	{ runtime: 'choice-check.ts', target: 'choice-check.ts' },
	// The one camelCase rule, for what names a property from a column: db-constraint-errors.ts and the Activity base class.
	{ runtime: 'camel-case.ts', target: 'camel-case.ts' },
	// The settings loader (SET-1) — what a pattern-stack project's `<generated>/settings.ts`, a Nest project's database
	// module and every project's drizzle.config.ts call.
	{ runtime: 'settings.ts', target: 'settings.ts' },
	// SYNC-2: the rules two of the feeds' settings are held to. The settings loader reads it, so it comes with the loader.
	{ runtime: 'sync/setting-checks.ts', target: 'sync/setting-checks.ts' },
	// H-1: the generated commands' runtime (pattern-stack), and the bad-input body both targets answer with.
	{ runtime: 'commands.ts', target: 'commands.ts', wirings: ['pattern-stack'] },
	// ACCESS-2a: every error the runtime knows and its answer, which the commands' refusals and Nest's filter both read.
	{ runtime: 'known-errors.ts', target: 'known-errors.ts' },
	// PART-4: a list of rows saved one by one, and where a failing one was. known-errors.ts and a generated create of an
	// owner with its parts import it.
	{ runtime: 'each-at.ts', target: 'each-at.ts' },
	// ACCESS-2a: what an actor may do (`Access`), and the step that resolves it. `names.ts` is in tenant-context's closure.
	{ runtime: 'access/names.ts', target: 'access/names.ts' },
	{ runtime: 'access/access.ts', target: 'access/access.ts' },
	{ runtime: 'access/role-sources.ts', target: 'access/role-sources.ts' },
	{ runtime: 'access/grant-resolver.ts', target: 'access/grant-resolver.ts' },
	{ runtime: 'access/index.ts', target: 'access/index.ts' },
	// What an app's own tests build a bus or a runner with. No app code imports it.
	{ runtime: 'access/testing.ts', target: 'access/testing.ts' },
	// ACCESS-2b-2: the port an app's own sign-in is written against, whether or not the auth subsystem is installed.
	{ runtime: 'user-context.ts', target: 'user-context.ts' },
	{ runtime: 'nest-access.module.ts', target: 'nest-access.module.ts', wirings: ['nest'] },
	// On every generated controller: its routes need somebody signed in, auth subsystem or not.
	{ runtime: 'nest-signed-in.guard.ts', target: 'nest-signed-in.guard.ts', wirings: ['nest'] },
	// ID-1, WAYS-1: who a request is from. Every way in reads it, identity installed or not; under Nest, `known-errors.ts`.
	{ runtime: 'requester.ts', target: 'requester.ts' },
	{ runtime: 'validation-error.ts', target: 'validation-error.ts' },
	// H-1b: the Hono view of the commands; vendored only with `http: hono` (its HTTP_LAYERS row).
	{ runtime: 'http/hono.ts', target: 'http/hono.ts', wirings: ['pattern-stack'] },
	// HONO-2: and the API document's page, which `http/hono.ts` hands on.
	{ runtime: 'http/api-page.ts', target: 'http/api-page.ts', wirings: ['pattern-stack'] },
	// AUTH-2: the routes that connect an outside account, only in an app that has them (`connectsOf`).
	{ runtime: 'http/connect.ts', target: 'http/connect.ts', wirings: ['pattern-stack'] },
	// TRPC-1: the tRPC view of the commands; vendored only with `generate.trpc` (its WAYS_IN row).
	{ runtime: 'trpc.ts', target: 'trpc.ts', wirings: ['pattern-stack'] },
	// MCP-1: and the MCP view, only with `generate.mcp`.
	{ runtime: 'mcp.ts', target: 'mcp.ts', wirings: ['pattern-stack'] },
	{ runtime: 'base-classes/base-read-use-cases.ts', target: 'base-classes/base-read-use-cases.ts' },
	// Types + constants reached via `@shared/types/*` and `@shared/constants/*`
	{ runtime: 'types/drizzle.ts', target: 'types/drizzle.ts' },
	{ runtime: 'constants/tokens.ts', target: 'constants/tokens.ts' },
	// Events protocol — imported transitively by base-service + lifecycle-events
	{ runtime: 'subsystems/events/event-bus.protocol.ts', target: 'subsystems/events/event-bus.protocol.ts' },
	// The generated typed bus facade (`subsystems/events/generated/bus.ts`,
	// emitted by the event codegen post-step) imports exactly four vendored
	// siblings (`BUS_BODY` in event-codegen-generator.ts):
	// `../event-bus.protocol` (above), `../events.tokens`, `../events-errors`
	// and `../event-tenant`, which reads the requester. Only the protocol was vendored, so every
	// vendored-runtime project shipped a `generated/bus.ts` that could not
	// compile (#575 for the errors module; the tokens module had the same gap).
	// `events-errors.ts` and `event-tenant.ts` read the requester (`base-classes/tenant-context.ts`); `known-errors.ts` reads
	// the errors too. `events.tokens.ts` imports
	// `../token-key`, which is why that file is here too. If the generated bus
	// ever grows another `../` import, it belongs in this block.
	{ runtime: 'subsystems/events/events-errors.ts', target: 'subsystems/events/events-errors.ts' },
	{ runtime: 'subsystems/events/event-tenant.ts', target: 'subsystems/events/event-tenant.ts' },
	{ runtime: 'subsystems/events/events.tokens.ts', target: 'subsystems/events/events.tokens.ts' },
	{ runtime: 'subsystems/token-key.ts', target: 'subsystems/token-key.ts' },
	// Pipes — ZodValidationPipe is wired on every generated controller
	// @Body() to give runtime Zod validation at the controller boundary.
	{ runtime: 'pipes/zod-validation.pipe.ts', target: 'pipes/zod-validation.pipe.ts', wirings: ['nest'] },
	// Pagination-by-default (Page<T> envelope, listQuerySchema, resolveListQuery,
	// buildPage, opaque cursor codec) — imported by EVERY generated list
	// controller/dto/use-case, and by the search controller/use-case, which page
	// through the list (#744). Vendored to `src/shared/http/page.ts` (alias
	// `@shared/http/page`). Package mode resolves the same source via
	// `@pattern-stack/codegen/runtime/http/pagination`.
	{ runtime: 'http/pagination.ts', target: 'http/page.ts' },
	// HTTP-1: what a request may hold. Every generated controller and command reads it, and the pagination above.
	{ runtime: 'http/request.ts', target: 'http/request.ts' },
	// HONO-2: the groups' headings on the API document's page: Nest's `main.ts` and the Hono page both use it.
	{ runtime: 'http/tag-group-headings.ts', target: 'http/tag-group-headings.ts' },
	{ runtime: 'http/output.ts', target: 'http/output.ts' },
	{ runtime: 'http/custom-fields.ts', target: 'http/custom-fields.ts' },
	{ runtime: 'http/query-fields.ts', target: 'http/query-fields.ts' },
	{ runtime: 'http/ranged.ts', target: 'http/ranged.ts' },
	{ runtime: 'http/json-body.guard.ts', target: 'http/json-body.guard.ts', wirings: ['nest'] },
	// The HTTP include allowlist resolver (REL-2 §5) — imported by EVERY generated
	// controller, because the `?include=` parameter is validated on every read
	// route whether or not the entity exposes an allowlist (closed by default).
	{ runtime: 'http/includes.ts', target: 'http/includes.ts' },
	// SYNC-2: which web pages may read what the app answers. The settings loader reads it, so it comes with the loader.
	{ runtime: 'http/origin.ts', target: 'http/origin.ts' },
	// H-1, SYNC-2: a refused body ends its connection, on every route of a Hono app and on Nest's feeds.
	{ runtime: 'http/unread-body.ts', target: 'http/unread-body.ts' },
	// SYNC-0: an entity's scope printed for Electric. Reads the scope and the requester context above, which are vendored
	// too.
	{ runtime: 'sync/feed-rule.ts', target: 'sync/feed-rule.ts' },
	// SYNC-2: what a person may read of a feed, the gateway, and each target's route. They come only with feeds (their target's
	// SYNC_LAYERS row).
	{ runtime: 'sync/open-feed.ts', target: 'sync/open-feed.ts' },
	{ runtime: 'sync/subset.ts', target: 'sync/subset.ts' },
	{ runtime: 'sync/gateway.ts', target: 'sync/gateway.ts' },
	{ runtime: 'sync/feed-fields.ts', target: 'sync/feed-fields.ts' },
	{ runtime: 'sync/feed-server.ts', target: 'sync/feed-server.ts' },
	{ runtime: 'sync/hono.ts', target: 'sync/hono.ts', wirings: ['pattern-stack'] },
	{ runtime: 'sync/nest.ts', target: 'sync/nest.ts', wirings: ['nest'] },
	// EAV helpers — referenced by generated services on `eav_value_table` entities
	{ runtime: 'eav-helpers.ts', target: 'eav-helpers.ts' },
	// OpenAPI registry (OPENAPI-1/2) — generated modules register Zod DTOs
	// here as Nest constructs them; OPENAPI-4 mounts Swagger UI off the same registry.
	// Components come from Zod 4's own `z.toJSONSchema`; no peer dependency (ZOD-1).
	{ runtime: 'shared/openapi/registry.ts', target: 'openapi/registry.ts' },
	{ runtime: 'shared/openapi/registry.tokens.ts', target: 'openapi/registry.tokens.ts' },
	{ runtime: 'shared/openapi/errors.ts', target: 'openapi/errors.ts' },
	{ runtime: 'shared/openapi/examples.ts', target: 'openapi/examples.ts' },
	{ runtime: 'shared/openapi/tag-groups.ts', target: 'openapi/tag-groups.ts' },
	// The 4xx for a foreign-key / unique violation, and Nest's filter for every known error (the modules barrel lists it
	// first).
	{ runtime: 'db-constraint-errors.ts', target: 'db-constraint-errors.ts' },
	{ runtime: 'nest-error-filter.ts', target: 'nest-error-filter.ts', wirings: ['nest'] },
	// DATABASE-1: what the app asks of its database at boot (the modules barrel lists the module; the `databaseSteps`
	// system calls the function).
	{ runtime: 'database-steps.ts', target: 'database-steps.ts' },
	// A thrown value as text: the line a crash is logged with (database-steps.ts) and the event bus's both read it.
	{ runtime: 'failure-reason.ts', target: 'failure-reason.ts' },
	// RETRY-1: the one owner of a write Postgres gave up. The base classes, the ladders, identity and known-errors.ts read it.
	{ runtime: 'given-up.ts', target: 'given-up.ts' },
	{ runtime: 'nest-database-steps.ts', target: 'nest-database-steps.ts', wirings: ['nest'] },
	// OPENAPI-3: shared error response schema referenced by every generated
	// controller's 4xx `@ApiResponse` `$ref`. Auto-registered in the registry
	// constructor so consumer projects expose `ErrorResponseDto` on
	// `/docs-json` without per-entity duplication.
	{
		runtime: 'shared/openapi/error-response.dto.ts',
		target: 'openapi/error-response.dto.ts',
	},
	{ runtime: 'shared/openapi/index.ts', target: 'openapi/index.ts' },
];

/** What a project has beside its wiring and its HTTP layer, each with runtime files of its own. Left out: it has none. */
export interface OptionalRuntime {
	/** The ways in it generates (`projectWaysIn`). */
	readonly waysIn?: readonly WayIn[];
	/** What it serves feeds with (`syncLayerOf`). */
	readonly sync?: SyncLayer | null;
	/** What it connects outside accounts with (`connectsOf`). */
	readonly connect?: ConnectLayer | null;
}

/**
 * The vendored closure for a wiring: every file under `nest`, and the ones that don't import `@nestjs/*` under
 * `pattern-stack` (PW-4). `project init` writes it and `project update` re-syncs it.
 */
export function vendoredRuntimeFiles(
	wiring: TargetWiring,
	httpLayer: PatternStackHttpLayer | null = null,
	{ waysIn = [], sync = null, connect = null }: OptionalRuntime = {},
): VendoredRuntimeFile[] {
	// A layer's runtime files come only with that layer: the HTTP layer's (H-1b, its `HTTP_LAYERS` row), a way in's
	// (ADR-051, its `WAYS_IN` row) and the feeds' (SYNC-2, their `SYNC_LAYERS` row).
	const layerFiles = new Set([...allLayerRuntimeFiles(), ...allWayInRuntimeFiles(), ...allSyncRuntimeFiles()]);
	const layered = new Set<string>([
		...(httpLayer?.runtimeFiles ?? []),
		...waysIn.flatMap((way) => wayInRow(way).runtimeFiles),
		...(sync?.runtimeFiles ?? []),
		...(connect?.runtimeFiles ?? []),
	]);
	return VENDORED_RUNTIME_FILES.filter(
		(v) => layered.has(v.runtime) || ((v.wirings ?? TARGET_WIRINGS).includes(wiring) && !layerFiles.has(v.runtime)),
	);
}

/**
 * The vendored files another wiring (or another HTTP layer, a way in turned off, or a project that serves feeds) has and
 * this one doesn't: `project update` removes them (PW-4, H-1b, ADR-051, SYNC-2).
 */
export function otherWiringVendoredFiles(
	wiring: TargetWiring,
	httpLayer: PatternStackHttpLayer | null = null,
	layers: OptionalRuntime = {},
): VendoredRuntimeFile[] {
	const own = new Set(vendoredRuntimeFiles(wiring, httpLayer, layers));
	return VENDORED_RUNTIME_FILES.filter((v) => !own.has(v));
}

/** What both wirings' database files say above the call that scopes the client (SCOPE-1). */
const SCOPED_CLIENT_COMMENT = [
	"`scopedClient` adds each table's scope (tenant, user, soft delete) to every `db.query.<table>` read,",
	'in a transaction too. `db.select()`, `db.execute()` and writes are as you write them: AND',
	'`inScope.<table>(table, owner)` into those.',
];

function databaseModuleContent(mode: RuntimeMode, layout: ProjectLayout): string {
	const from = layout.databaseModule;
	// In vendored mode DRIZZLE comes from the vendored shim (`../constants/tokens`);
	// in package mode from the package runtime (ADR-037).
	const drizzleTokenImport =
		mode === 'vendored' ? '../constants/tokens' : runtimeImport(mode, 'constants/tokens');
	return `import { Module, Global } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { DRIZZLE } from '${drizzleTokenImport}';
import { scopedClient } from '${scopedClientImport(mode, layout, from)}';
import { loadSettings } from '${settingsLoaderImport(mode, layout, from)}';
import { relations, SCOPES } from '${importSpecifier(from, path.join(layout.generated, RELATIONS_MANIFEST_FILE))}';

export { DRIZZLE };

/**
 * The Drizzle client type this project injects under DRIZZLE.
 *
 * Drizzle 1.0's generic slot on NodePgDatabase is the relations manifest
 * (\`defineRelations()\`), not the table schema — so this type carries the
 * project's own relation graph, and \`db.query.<table>.findMany({ with: … })\`
 * is typed end to end. Codegen owns \`<paths.generated>/relations.ts\`; it is
 * regenerated from the entity YAML on every \`codegen entity new\` (REL-1,
 * ADR-044).
 */
export type DrizzleDB = NodePgDatabase<typeof relations>;

/**
 * DatabaseModule — provides the DRIZZLE injection token globally.
 * Import once in AppModule, before any generated module.
 */
@Global()
@Module({
  providers: [
    {
      provide: DRIZZLE,
      useFactory: () => {
        // From the environment, then .env and .env.config. Unset, the app refuses to start, naming the setting.
        const pool = new Pool({
          connectionString: ${databaseUrlExpression()},
        });
        // Drizzle 1.0 takes a config object; \`schema\` was removed from it.
        // \`relations\` is the generated manifest — what makes RQBv2's nested
        // \`with:\` includes resolvable (REL-1, ADR-044).
${SCOPED_CLIENT_COMMENT.map((line) => `        // ${line}`).join('\n')}
        return scopedClient(drizzle({ client: pool, relations }), SCOPES);
      },
    },
  ],
  exports: [DRIZZLE],
})
export class DatabaseModule {}
`;
}

// Deprecated — kept only for backwards compatibility with `resolveRuntimePath`
// consumers/tests. Vendored files replace these in the scaffold output.
//
// The tokens/drizzle shims used to be thin re-exports from
// `codegen-patterns/runtime`. That triggered the dual-drizzle type clash
// (see VENDORED_RUNTIME_FILES comment). Vendored files are now the source
// of truth; no runtime re-export shim is emitted.

/** Where one of the app's own files imports the OpenAPI registry from: the package, or the vendored copy relative to it. */
export const openApiImportFrom = (mode: RuntimeMode, layout: ProjectLayout, fromFile: string): string =>
	mode === 'vendored' ? importSpecifier(fromFile, path.join(layout.shared, 'openapi')) : openApiImport(mode);

/** Where `main.ts` (`fromFile`) imports the Swagger UI plugin of the tag groups' headings from. */
export const tagGroupHeadingsImportFrom = (mode: RuntimeMode, layout: ProjectLayout, fromFile: string): string =>
	mode === 'vendored' ? importSpecifier(fromFile, path.join(layout.shared, 'http', 'tag-group-headings')) : runtimeImport(mode, 'http/tag-group-headings');

function appModuleContent(mode: RuntimeMode, layout: ProjectLayout): string {
	// OpenAPI registry: vendored shim (`<shared>/openapi`) in vendored mode; the
	// package runtime barrel in package mode (ADR-037). Every relative specifier
	// is computed from app.module.ts's own location (#612).
	const from = layout.appModule;
	const openApiFrom = openApiImportFrom(mode, layout, from);
	return `import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '${importSpecifier(from, layout.databaseModule)}';
import { GENERATED_MODULES } from '${importSpecifier(from, path.join(layout.generated, 'modules'))}';
import { OPENAPI_REGISTRY, OpenApiRegistry } from '${openApiFrom}';

/**
 * OpenApiModule — @Global() wrapper around the OPENAPI_REGISTRY singleton.
 *
 * OPENAPI-4: every generated entity module \`@Inject(OPENAPI_REGISTRY)\` to
 * register its Zod DTOs in its constructor (OPENAPI-2). NestJS's DI scoping
 * means providers declared in AppModule are NOT automatically visible
 * inside imported feature modules — exports from AppModule only flow to
 * modules that explicitly import AppModule, which feature modules don't.
 * Making the provider module \`@Global()\` broadcasts the token to every
 * module in the application graph; each generated module picks it up
 * without needing to import anything extra.
 *
 * \`useValue: new OpenApiRegistry()\` locks the instance to one per
 * process. Never instantiate \`new OpenApiRegistry()\` elsewhere — a
 * forked registry forks the schema table and produces a partial
 * /docs-json at boot.
 */
@Global()
@Module({
  providers: [{ provide: OPENAPI_REGISTRY, useValue: new OpenApiRegistry() }],
  exports: [OPENAPI_REGISTRY],
})
class OpenApiModule {}

/**
 * AppModule — wires DatabaseModule (global) + the OpenApiModule (global)
 * + the GENERATED_MODULES barrel.
 *
 * DatabaseModule must come first — it provides the DRIZZLE token that every
 * generated repository depends on. OpenApiModule follows so the registry
 * is in the global injector before any generated module is constructed
 * (that is when each registers its schemas). main.ts reads the built registry at boot to produce the Swagger
 * document (OPENAPI-4).
 */
@Module({
  imports: [DatabaseModule, OpenApiModule, ...GENERATED_MODULES],
})
export class AppModule {}
`;
}

/**
 * Default `src/main.ts` — NestFactory bootstrap + conditional Swagger setup.
 *
 * OPENAPI-4: the Swagger block is gated on `openapiConfig.enabled`, imported
 * from the generated `<generated>/app-config.ts` (CFG-1 — the app never parses
 * `codegen.config.yaml`). Disabled mode skips the
 * entire SwaggerModule.setup call so no `/docs` or `/docs-json` routes are
 * registered; the registry still exists (it's a singleton provider) but is
 * never built.
 *
 * Emitted only when `src/main.ts` is missing — never clobbers an existing
 * bootstrap file. Consumers with a pre-authored main.ts should copy the
 * Swagger block verbatim (see CONSUMER-SETUP §OpenAPI).
 */
export function mainTsContent(mode: RuntimeMode, layout: ProjectLayout): string {
	const openApiFrom = openApiImportFrom(mode, layout, layout.mainTs);
	return `import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { openapiConfig } from '${importSpecifier(layout.mainTs, path.join(layout.generated, 'app-config'))}';
import { OPENAPI_REGISTRY, OpenApiRegistry, withTagGroups } from '${openApiFrom}';
import { OPENAPI_GROUPS } from '${importSpecifier(layout.mainTs, path.join(layout.generated, 'openapi-groups'))}';
import { NEST_SWAGGER_PLUGINS } from '${tagGroupHeadingsImportFrom(mode, layout, layout.mainTs)}';

async function bootstrap(): Promise<void> {
  // \`abortOnError: false\`: a failure surfaces as a thrown error (logged by
  // the catch below) instead of Nest's own process.exit(1). Who each request is
  // from is set inside it, by the generated AccessModule: a handler or a step you
  // add below (\`app.use\`) runs as whoever signed in, or as nobody.
  const app = await NestFactory.create(AppModule, { abortOnError: false });
  app.enableShutdownHooks();

  // \`openapiConfig\` is the \`openapi:\` block of codegen.config.yaml, validated and
  // written into <generated>/app-config.ts by the generator (CFG-1).
  if (openapiConfig.enabled) {
    // OPENAPI-4: build the document in two passes.
    //
    //   1. Our vendored \`OpenApiRegistry\` owns the component schemas
    //      (Zod-derived DTOs registered by every generated module when
    //      \`NestFactory.create\` constructs it — OPENAPI-2). Build here,
    //      before the server starts: \`init()\` installs the router's
    //      not-found handler, and a Swagger route mounted after it 404s.
    //   2. \`SwaggerModule.createDocument\` scans controller decorators
    //      (@Api* — OPENAPI-3) and produces the \`paths\` map. Our
    //      schemas then get merged into the \`components.schemas\` it
    //      emits by reference.
    //
    // Both passes are needed: Nest's scanner is the source of truth for
    // paths (it knows the routes); the registry is the source of truth
    // for schemas (Zod can't be inferred from reflection metadata).
    const registry = app.get<OpenApiRegistry>(OPENAPI_REGISTRY);
    const registryDocument = await registry.build({
      title: openapiConfig.title,
      version: openapiConfig.version,
      description: openapiConfig.description,
    });

    const docBuilder = new DocumentBuilder()
      .setTitle(openapiConfig.title)
      .setVersion(openapiConfig.version);
    if (openapiConfig.description) docBuilder.setDescription(openapiConfig.description);
    if (openapiConfig.auth === 'bearer') docBuilder.addBearerAuth();

    const nestDocument = SwaggerModule.createDocument(app, docBuilder.build());

    // Merge registry-owned component schemas on top of whatever Nest's
    // decorator scanner produced. Controllers reference schemas by
    // \`$ref\` (OPENAPI-3), so this merge is what actually resolves the
    // refs consumers see in /docs-json.
    // Registry schemas are typed Record<string, unknown> locally
    // (avoids depending on openapi3-ts); the runtime shape matches Nest's
    // SchemaObject — generateSchema(zodRef, false, '3.0') emits valid
    // OpenAPI 3.0 schema objects. Cast to satisfy Nest's stricter typing.
    nestDocument.components = {
      ...nestDocument.components,
      schemas: {
        ...(nestDocument.components?.schemas ?? {}),
        ...registryDocument.components.schemas,
      } as NonNullable<typeof nestDocument.components>['schemas'],
    };

    // The tags, grouped by bounded context (\`x-tagGroups\`). A route of your own lands in the \`Other\` group.
    const document = withTagGroups(nestDocument, OPENAPI_GROUPS);

    // \`persistAuthorization\` keeps the "Authorize" bearer token across page
    // reloads, so the token pasted in Swagger UI keeps flowing as the
    // \`Authorization\` header, which your IUserContext reads on every request.
    // The plugins draw a heading above each group of tags.
    SwaggerModule.setup(openapiConfig.path, app, document, {
      swaggerOptions: { persistAuthorization: true, plugins: NEST_SWAGGER_PLUGINS },
    });
  }

  // Once an entity has routes this refuses until you bind your sign-in, an IUserContext under AUTH_USER_CONTEXT in app.module.ts:
  // with none, every one of them would answer 401. See "An app nobody can sign in to" in
  // ${CONSUMER_SETUP_URL}
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(\`Application listening on http://localhost:\${port}\`);
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Failed to start application:', err);
  process.exit(1);
});
`;
}

// ---------------------------------------------------------------------------
// wiring: pattern-stack (PW-4) — the app's own files, in place of the Nest scaffold
// ---------------------------------------------------------------------------

/**
 * `<backend_src>/database.ts`: the one system the generated modules use (`{ db }`), and the pool it closes on stop.
 * Written once; the project owns it (a SQLite or test database is a different `create`).
 */
export function patternStackDatabaseContent(layout: ProjectLayout, mode: RuntimeMode): string {
	const from = layout.databaseSystem;
	return `import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { scopedClient } from '${scopedClientImport(mode, layout, from)}';
import { relations, SCOPES } from '${importSpecifier(from, path.join(layout.generated, RELATIONS_MANIFEST_FILE))}';
import { defineSystem } from '${importSpecifier(from, path.join(layout.generated, 'wiring'))}';

/**
 * The \`database\` system: the Drizzle client every generated repository takes. \`relations\` is the generated manifest
 * (what makes \`db.query.<table>.findMany({ with: … })\` typed). It connects to \`settings.database.url\`
 * (\`${DATABASE_URL_ENV}\`, required: unset, composing the app refuses with every other missing setting) unless given a
 * URL. The pool connects on first use and ends on stop.
 */
export function databaseSystem(connectionString?: string) {
  let pool: Pool | undefined;
  return defineSystem({
    name: '${DATABASE_SYSTEM}',
    uses: ['settings'],
    create: ({ settings }) => {
      pool = new Pool({ connectionString: connectionString ?? settings.database.url });
${SCOPED_CLIENT_COMMENT.map((line) => `      // ${line}`).join('\n')}
      return { db: scopedClient(drizzle({ client: pool, relations }), SCOPES) };
    },
    stop: () => pool?.end(),
  });
}
`;
}

/**
 * `<backend_src>/compose.ts`: the app's systems and every generated module (\`MODULES\`, rewritten by each
 * \`entity new\`), composed. Written once; add your own systems and modules here.
 */
export function patternStackComposeContent(layout: ProjectLayout): string {
	const from = layout.composeTs;
	return `import { compose } from '${importSpecifier(from, path.join(layout.generated, 'wiring'))}';
import { MODULES, SYSTEMS } from '${importSpecifier(from, path.join(layout.generated, 'composition'))}';
import { databaseSystem } from '${importSpecifier(from, layout.databaseSystem)}';

/**
 * The app: its systems (the database, then the ones codegen generates, such as \`events\` once installed), then every
 * generated module (one per entity \`context:\`), in the order they depend on each other. Nothing runs until
 * \`start()\`; \`stop()\` stops what started, in reverse.
 */
export function composeApp(options: { databaseUrl?: string } = {}) {
  return compose({
    systems: [databaseSystem(options.databaseUrl), ...SYSTEMS],
    modules: [...MODULES],
  });
}

export type App = ReturnType<typeof composeApp>;
`;
}

/**
 * `<backend_src>/main.ts`: compose, start, do the app's work, stop. No HTTP (\`http: none\`): a CLI, hook, worker or
 * MCP app replaces \`run\`. SIGINT / SIGTERM stop the composition before the process exits.
 */
export function patternStackMainContent(layout: ProjectLayout): string {
	return `import { composeApp, type App } from '${importSpecifier(layout.mainTs, layout.composeTs)}';

/** The app's work. Replace it: read a module with \`app.module('<context>')\` and call its use cases. */
async function run(app: App): Promise<void> {
  // eslint-disable-next-line no-console
  console.log(\`composed: \${app.order.join(', ')}\`);
}

async function main(): Promise<void> {
  const app = composeApp();
  let stopping = false;
  const stop = (signal: string) => {
    stopping = true;
    // eslint-disable-next-line no-console
    console.log(\`\${signal}: stopping\`);
    app.stop().then(
      () => process.exit(0),
      (err) => {
        // eslint-disable-next-line no-console
        console.error(err);
        process.exit(1);
      },
    );
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  await app.start();
  // A signal during start stops what started; don't run on a stopped app.
  if (stopping) return;
  try {
    await run(app);
  } finally {
    await app.stop();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Failed:', err);
  process.exit(1);
});
`;
}

/** The `http` values pattern-stack wiring takes (its `TARGET_APPS` rows). */
type PatternStackHttpValue = Extract<TargetApp, { wiring: 'pattern-stack' }>['http'];

/**
 * Each pattern-stack `http` value's `main.ts` (H-1b), read with `rowFor`: `none` runs the app's work; every HTTP layer
 * serves it, by its own row in `HTTP_RENDERERS` (so a new layer needs that row only).
 */
const PATTERN_STACK_MAINS: { readonly [H in PatternStackHttpValue]: (layout: ProjectLayout) => string } = {
	none: patternStackMainContent,
	...(Object.fromEntries(
		Object.entries(HTTP_RENDERERS).map(([name, renderers]) => [
			name,
			(layout: ProjectLayout) =>
				renderers.mainContent({
					composeImport: importSpecifier(layout.mainTs, layout.composeTs),
					httpImport: importSpecifier(layout.mainTs, path.join(layout.generated, HTTP_APP_FILE.replace(/\.ts$/, ''))),
				}),
		]),
	) as { readonly [H in PatternStackHttp]: (layout: ProjectLayout) => string }),
};

function rootSchemaContent(layout: ProjectLayout): string {
	const barrel = path.join(layout.generated, SCHEMA_MODULE);
	return `/**
 * Drizzle schema root.
 * Re-exports the generated schema barrel, which holds every entity's table and every installed subsystem's. Codegen owns
 * ${path.relative(layout.root, barrel).split(path.sep).join('/')}.ts, and drizzle.config.ts reads it directly.
 */
export * from '${importSpecifier(layout.rootSchema, barrel)}';
`;
}

/**
 * `<entities>/README.md` — how to add an entity. Not YAML: every whole-set step
 * reads the entities directory, and a placeholder entity file that fails the
 * schema is a rejection of the next command (#915), so init seeds a note
 * instead of a file a loader would read.
 */
export function entitiesReadme(): string {
	return `# Entities

One YAML file per entity in this directory; \`codegen entity new <file>.yaml\` (or
\`codegen entity new --all\`) generates its module.

\`\`\`yaml
# account.yaml
entity:
  name: account
  plural: accounts
  pattern: Base   # Base | Integrated | Activity | Metadata | Knowledge (or app-defined)
  context: ${SCAFFOLD_CONTEXT}   # the context codegen.config.yaml's \`access:\` block grants: every role can work with it

fields:
  name:
    type: string
    required: true
  email:
    type: string
  status:
    type: enum
    choices: [active, inactive]

queries:
  - by: [email]
    unique: true
\`\`\`

\`codegen skills install\` vendors the consumer skill into \`.claude/skills/codegen/SKILL.md\`: the
entity YAML shape, every config key, and what each command emits.
`;
}

function tsconfigTemplate(layout: ProjectLayout, decorators: boolean): string {
	const aliases = tsconfigAliases(layout);
	const alias = (name: string) => `"${name}": ["${aliases[name]![0]}"]`;
	const includes = tsconfigIncludes(layout).map((g) => `    "${g}",`).join('\n');
	return `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
${decorators ? '    "experimentalDecorators": true,\n    "emitDecoratorMetadata": true,\n' : ''}    "strict": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "paths": {
      ${alias('@shared/*')},
      ${alias('@modules/*')},
      ${alias('@generated/*')}
    },
    "types": ["node"]
  },
  "include": [
${includes}
    "drizzle.config.ts"
  ]
}
`;
}

// ---------------------------------------------------------------------------
// tsconfig merge
// ---------------------------------------------------------------------------

interface TsconfigMergeResult {
	content: string;
	added: string[];
	unchanged: boolean;
}

/**
 * Strip JSONC single-line (//) and block (/* ... *&#47;) comments so
 * JSON.parse can handle a typical tsconfig.json authored by `bun init` or
 * similar tooling. Deliberately simple — doesn't handle comment-looking
 * substrings inside string literals, which is acceptable because tsconfig
 * values are well-known shapes.
 */
function stripJsonComments(raw: string): string {
	let out = '';
	let i = 0;
	let inString = false;
	let stringChar = '';
	while (i < raw.length) {
		const c = raw[i];
		const next = raw[i + 1];
		if (inString) {
			out += c;
			if (c === '\\' && i + 1 < raw.length) {
				out += next;
				i += 2;
				continue;
			}
			if (c === stringChar) inString = false;
			i++;
			continue;
		}
		if (c === '"' || c === "'") {
			inString = true;
			stringChar = c;
			out += c;
			i++;
			continue;
		}
		if (c === '/' && next === '/') {
			// single-line comment — skip to newline
			while (i < raw.length && raw[i] !== '\n') i++;
			continue;
		}
		if (c === '/' && next === '*') {
			i += 2;
			while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
			i += 2;
			continue;
		}
		out += c;
		i++;
	}
	// Strip trailing commas before ] and }
	return out.replace(/,\s*([\]}])/g, '$1');
}

const REQUIRED_COMPILER_OPTIONS: Record<string, unknown> = {
	experimentalDecorators: true,
	emitDecoratorMetadata: true,
};

/**
 * Idempotent merge of required path aliases + compiler options into an
 * existing tsconfig. Only adds missing entries — never clobbers user-
 * authored paths or flags. Tolerates JSONC via a comment-stripping pass.
 */
export function mergeTsconfig(
	raw: string,
	layout: ProjectLayout,
	/** Nest's decorator flags; `wiring: pattern-stack` emits no decorator, so it adds none (PW-4). */
	decorators = true,
): TsconfigMergeResult & { parseError?: string } {
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(stripJsonComments(raw));
	} catch (err: unknown) {
		return {
			content: raw,
			added: [],
			unchanged: true,
			parseError: err instanceof Error ? err.message : String(err),
		};
	}

	const compilerOptions = (parsed.compilerOptions ?? {}) as Record<string, unknown>;
	const paths = (compilerOptions.paths ?? {}) as Record<string, unknown>;

	const added: string[] = [];
	for (const [alias, target] of Object.entries(tsconfigAliases(layout))) {
		if (!(alias in paths)) {
			paths[alias] = target;
			added.push(alias);
		}
	}

	// Also ensure decorator flags are enabled — NestJS generated code uses them.
	for (const [opt, value] of Object.entries(decorators ? REQUIRED_COMPILER_OPTIONS : {})) {
		if (compilerOptions[opt] === undefined) {
			compilerOptions[opt] = value;
			added.push(opt);
		}
	}

	// Verbatim module syntax + allowImportingTsExtensions (bun init defaults)
	// conflict with NestJS decorator metadata — turn them off for decorated code.
	if (compilerOptions.verbatimModuleSyntax === true) {
		compilerOptions.verbatimModuleSyntax = false;
		added.push('verbatimModuleSyntax=false');
	}

	if (added.length === 0) {
		return { content: raw, added: [], unchanged: true };
	}

	compilerOptions.paths = paths;
	// NO `baseUrl`. TypeScript 7 REMOVED the option outright (TS5102, not a
	// deprecation), so emitting it into a consumer's tsconfig hands them a
	// config their compiler rejects. Every `paths` entry this scaffold writes
	// is already relative (`./<backend_src>/shared/*`), and without `baseUrl` those
	// resolve against the tsconfig's own directory — the same target `baseUrl:
	// '.'` was producing. `provider-module-generator.ts` reads
	// `compilerOptions.baseUrl ?? '.'`, so the alias map is unaffected.
	parsed.compilerOptions = compilerOptions;

	return {
		content: JSON.stringify(parsed, null, 2) + '\n',
		added,
		unchanged: false,
	};
}

// ---------------------------------------------------------------------------
// Frontend dependency merge (ADR-038 FE-4)
// ---------------------------------------------------------------------------

interface PackageJsonMergeResult {
	content: string;
	added: string[];
	/**
	 * Lockstep entries rewritten to the pinned version, as
	 * `<pkg> <old> → <pinned>`. Empty when nothing was corrected.
	 */
	corrected: string[];
	unchanged: boolean;
	parseError?: string;
}

/**
 * Idempotent merge of {@link FRONTEND_EMITTED_DEPS} into a consumer frontend
 * `package.json`'s `dependencies`, and of {@link FRONTEND_DEP_OVERRIDES} into
 * its `overrides`. The emitted frontend imports against these packages
 * (ADR-038 version-pairing contract); the deps comment in `generated/index.ts`
 * keeps drift visible.
 *
 * Two rules, by what the entry is:
 *
 * - **The lockstep set ({@link FRONTEND_LOCKSTEP_DEPS}) and the overrides
 *   ({@link FRONTEND_DEP_OVERRIDES}) are corrected.** Those
 *   four pin `@tanstack/db` exactly and release together; any other value —
 *   the caret ranges `project init` wrote before FE-0, or one package moved
 *   without the other three — splits the tree into several `@tanstack/db`
 *   type identities and the emitted collections stop compiling (FE-0, #620).
 *   A pre-FE-0 project re-running init would otherwise keep the broken ranges
 *   forever. Each rewrite is reported in `corrected` so init can say so. There
 *   is no "consumer's choice" to preserve here: the set is the one
 *   `just test-smoke-frontend` proves, and moving it is a codegen change.
 * - **Everything else only ADDS missing keys** — an existing entry is
 *   preserved verbatim (the consumer's choice wins; mirrors
 *   {@link mergeTsconfig}).
 *
 * Re-running init never duplicates or reorders existing entries — when every
 * required key in BOTH maps is already present and the lockstep set already
 * matches, `unchanged: true` and the raw content is returned untouched.
 */
export function mergeFrontendDeps(raw: string): PackageJsonMergeResult {
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(raw) as Record<string, unknown>;
	} catch (err: unknown) {
		return {
			content: raw,
			added: [],
			corrected: [],
			unchanged: true,
			parseError: err instanceof Error ? err.message : String(err),
		};
	}

	const deps = (parsed.dependencies ?? {}) as Record<string, unknown>;
	const lockstep: Record<string, string> = FRONTEND_LOCKSTEP_DEPS;
	const added: string[] = [];
	const corrected: string[] = [];
	for (const [pkg, range] of Object.entries(FRONTEND_EMITTED_DEPS)) {
		if (!(pkg in deps)) {
			deps[pkg] = range;
			added.push(pkg);
		} else if (pkg in lockstep && deps[pkg] !== range) {
			corrected.push(`${pkg} ${String(deps[pkg])} → ${range}`);
			deps[pkg] = range;
		}
	}

	const overrides = (parsed.overrides ?? {}) as Record<string, unknown>;
	const addedOverrides: string[] = [];
	for (const [pkg, spec] of Object.entries(FRONTEND_DEP_OVERRIDES)) {
		if (!(pkg in overrides)) addedOverrides.push(`overrides.${pkg}`);
		else if (overrides[pkg] !== spec) corrected.push(`overrides.${pkg} ${String(overrides[pkg])} → ${spec}`);
		overrides[pkg] = spec;
	}

	if (added.length === 0 && addedOverrides.length === 0 && corrected.length === 0) {
		return { content: raw, added: [], corrected: [], unchanged: true };
	}

	parsed.dependencies = deps;
	// Only when there is something to say — an empty `overrides: {}` added to a
	// consumer's package.json because a DEPENDENCY was missing would be noise.
	if (Object.keys(overrides).length > 0) parsed.overrides = overrides;
	return {
		content: JSON.stringify(parsed, null, 2) + '\n',
		added: [...added, ...addedOverrides],
		corrected,
		unchanged: false,
	};
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

function relOf(cwd: string, abs: string): string {
	return path.relative(cwd, abs) || abs;
}

/**
 * The two install lines a new project runs after `project init`: the NestJS + Drizzle
 * peers the generated app imports (`@nestjs/platform-express` is not a peer of the
 * package, but the generated `main.ts` boots on it) and the dev tools. `project init`
 * prints them, and docs/CONSUMER-SETUP.md carries them verbatim
 * (`consumer-setup-install.test.ts` holds the doc to this constant).
 * drizzle-orm / drizzle-kit are exact: prerelease pins are exact (charter §8).
 */
const PIN = { drizzleOrm: DRIZZLE_ORM, pg: 'pg@8', zod: 'zod@4' } as const;
/** The dev tools, the same under every wiring. */
const DEV_INSTALL_LINE = `bun add -D ${DRIZZLE_KIT} typescript@5 @types/pg@8`;

export const CONSUMER_INSTALL_LINES = [
	`bun add @nestjs/common@10 @nestjs/core@10 @nestjs/platform-express@10 @nestjs/swagger@7 ${PIN.drizzleOrm} ${PIN.pg} reflect-metadata@0.2 rxjs@7 ${PIN.zod}`,
	DEV_INSTALL_LINE,
] as const;

/**
 * The install lines under `wiring: pattern-stack` (PW-4): no Nest, no reflect-metadata; `@pattern-stack/wiring`
 * composes the modules.
 */
export const PATTERN_STACK_INSTALL_LINES = [
	`bun add @pattern-stack/wiring ${PIN.drizzleOrm} ${PIN.pg} ${PIN.zod}`,
	DEV_INSTALL_LINE,
] as const;

/** The install lines `project init` prints, by wiring. */
export const INSTALL_LINES: Record<TargetWiring, readonly string[]> = {
	nest: CONSUMER_INSTALL_LINES,
	'pattern-stack': PATTERN_STACK_INSTALL_LINES,
};

/**
 * The first line of the `codegen.config.yaml` init writes: points yaml-language-server
 * (VS Code's YAML extension, Zed, Helix …) at the generated editor schema shipped in
 * the package, for completion and validation of every key, `target:` included.
 */
export const CONFIG_SCHEMA_MODELINE =
	'# yaml-language-server: $schema=./node_modules/@pattern-stack/codegen/src/schema/codegen-config.schema.json';

/**
 * The `access:` and `contexts:` blocks init writes (ADR-049 §4, ACCESS-1): three roles for people and `system` for the
 * app's own work, one grant set over the `work` context, and `member` as the role of an actor whose way in names none.
 */
export const DEFAULT_ACCESS_YAML = `
${accessBlockYaml({
	about: `Read and change everything in the ${SCAFFOLD_CONTEXT} context.`,
	grants: [grantLine({ context: SCAFFOLD_CONTEXT }, ACTION_NAMES)],
})}

contexts:
  # A grant on this context covers every entity that says \`context: ${SCAFFOLD_CONTEXT}\`, including ones added later.
  # An entity in no context, or in one without this flag, is granted by name.
  ${SCAFFOLD_CONTEXT}:
    grant_children_automatically: true
`;

/**
 * `drizzle.config.ts` for a new project: drizzle-kit 1.0, Postgres, one schema module, the database URL through the
 * settings loader imported from `settingsImport`.
 */
export function drizzleConfigContent(schemaRelPath: string, settingsImport: string): string {
	const schema = schemaRelPath.startsWith('.') ? schemaRelPath : `./${schemaRelPath}`;
	return `import { defineConfig } from 'drizzle-kit';
import { loadSettings } from '${settingsImport}';

// drizzle-kit's entry point. \`codegen project database --push\` applies the generated schema, and what the
// database needs after it, to ${DATABASE_URL_ENV} (a dev-loop convenience). \`bunx drizzle-kit generate\` writes
// reviewable migrations to ./drizzle; after one, run \`codegen project database --apply\`. Codegen writes this
// file once; it is yours to edit.
export default defineConfig({
  schema: '${schema}',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    // Read when drizzle-kit connects, which \`generate\` never does. Unset, it refuses, naming the setting.
    get url() {
      return ${databaseUrlExpression()};
    },
  },
});
`;
}

/** What a new app keeps out of git. `.env.example` has names and no values, and is committed. */
const GITIGNORE = 'node_modules/\ndist/\n.env\n.env.*\n!.env.example\n';

function fileEntry(
	cwd: string,
	absPath: string,
	content: string,
	opts: { force?: boolean; skipReason?: string }
): PlanEntry {
	const exists = fs.existsSync(absPath);
	let action: PlanAction;
	let reason: string | undefined;
	if (!exists) {
		action = 'create';
	} else if (opts.force) {
		action = 'overwrite';
		reason = 'exists — --force';
	} else {
		action = 'skip';
		reason = opts.skipReason ?? 'already exists';
	}
	return { path: absPath, relPath: relOf(cwd, absPath), action, content, reason };
}

/**
 * `<generated>/permissions.ts` over the project's own entities (none, in a new one). Never overwritten: `entity new`
 * keeps it current. A project whose definitions or grants are wrong gets none from init, and `entity new` says what is.
 * A permission no role is granted is not a wrong grant: the file is true without it, the composition imports it, and
 * `entity new`, init's next step, stops on it.
 */
async function permissionsEntry(ctx: Context, file: string): Promise<PlanEntry> {
	const skipped = (reason: string): PlanEntry => ({ path: file, relPath: relOf(ctx.cwd, file), action: 'skip', reason });
	if (fs.existsSync(file)) return skipped('exists — `entity new` keeps it current');
	try {
		const access = await projectAccess(ctx);
		const wrong = issuesOfSeverity(access, 'error').filter((i) => i.rule !== 'coverage');
		if (wrong.length > 0) throw new AccessIssuesError(wrong, undefined);
		return fileEntry(ctx.cwd, file, renderPermissionsModule(access), {});
	} catch (err: unknown) {
		return skipped(`\`entity new\` writes it once this is fixed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function dirEntry(cwd: string, absPath: string): PlanEntry {
	const exists = fs.existsSync(absPath);
	return {
		path: absPath,
		relPath: relOf(cwd, absPath),
		action: exists ? 'skip' : 'create',
		directory: true,
		reason: exists ? 'already exists' : undefined,
	};
}

/** A plan init won't build: the message says why and what to do instead. */
export class InitRefusal extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InitRefusal';
	}
}

/**
 * Why init refuses this wiring here, or null (PW-4): `--wiring` names a wiring other than the existing config's. The
 * config isn't rewritten without `--force`, so init would write one wiring's app over a config that generates the
 * other's. (Pattern-stack over a SQLite target needs no check here: the config schema refuses it until G7.)
 */
export function initWiringRefusal(ctx: Context, cwd: string, options: InitOptions): string | null {
	const configExists = fs.existsSync(path.join(cwd, 'codegen.config.yaml'));
	const target = configOrDefaults(ctx.config).target;
	const configWiring = targetWiring(target);
	if (options.wiring && configExists && !options.force && options.wiring !== configWiring) {
		return (
			`--wiring ${options.wiring}, but codegen.config.yaml says target.wiring ${configWiring}. Set ` +
			`target.wiring in codegen.config.yaml and re-run init without --wiring, or pass --force, which writes a new codegen.config.yaml over yours (commit first).`
		);
	}
	// H-1b: an existing config is kept (init skips it), so an `--http` it doesn't say would write files for a layer the
	// project doesn't have.
	const configHttp = targetApp(target).http;
	if (options.http && configExists && !options.force && options.http !== configHttp) {
		return (
			`--http ${options.http}, but codegen.config.yaml says target.http ${configHttp}${configWiring === 'nest' ? ' (wiring nest)' : ''}. Set ` +
			`target.wiring: pattern-stack and target.http in codegen.config.yaml and re-run init without --http, or pass --force, which writes a new codegen.config.yaml over yours (commit first).`
		);
	}
	return null;
}

/**
 * Build the complete init plan without touching disk.
 *
 * Detection: if `ctx.framework` is provided (not null), it's used; otherwise
 * we run `scanProject()` unless `skipScan` is set.
 */
export async function buildInitPlan(
	ctx: Context,
	options: InitOptions
): Promise<InitPlan> {
	const cwd = options.cwd;
	const force = Boolean(options.force);
	// Runtime mode (ADR-037). Default `package` — generated code depends on the
	// npm package; nothing is vendored. `vendored` keeps the legacy `@shared/**`
	// model and vendors the runtime closure below.
	const runtimeMode = options.runtimeMode === 'vendored' ? 'vendored' : 'package';
	// `target.wiring` (PW-4): the flag, else the existing config's, else `nest`.
	// An `--http` alone means pattern-stack: only pattern-stack wiring has a layer to pick (H-1b).
	const wiring: TargetWiring =
		options.wiring ?? (options.http !== undefined ? 'pattern-stack' : targetWiring(configOrDefaults(ctx.config).target));
	const patternStack = wiring === 'pattern-stack';
	// `target.http` (H-1b): the flag, else the existing config's when it is this wiring's, else the wiring's first
	// `TARGET_APPS` row (`targetApp` with no http). Its layer is its `HTTP_LAYERS` row.
	const configured = configOrDefaults(ctx.config).target;
	// `target.http` (H-1b): the flag, else the existing config's when it is this wiring's, else the wiring's first
	// `TARGET_APPS` row (`targetApp` with no http). Its layer is its `HTTP_LAYERS` row.
	const configuredHttp = targetWiring(configured) === wiring ? configured.http : undefined;
	const http: TargetHttp = targetApp({ wiring, http: options.http ?? configuredHttp }).http;
	const httpName = patternStackHttpName({ wiring, http });
	const httpLayer = patternStackHttpLayer({ wiring, http });
	// ADR-051: the ways in an existing config turns on; a new one turns on none but REST.
	const waysIn: readonly WayIn[] = projectWaysIn({ target: { wiring, http }, generate: configOrDefaults(ctx.config).generate });
	// The target's row of TARGET_APPS (the config writes it out unless it is the default).
	const app = targetApp({ wiring, http });
	const refusal = initWiringRefusal(ctx, cwd, options);
	if (refusal) throw new InitRefusal(refusal);

	// Detection — drive config defaults.
	let framework = 'nestjs';
	let orm = 'drizzle';
	let frontend = false;

	if (!options.skipScan) {
		try {
			const profile = ctx.framework ?? (await scanProject({ directory: cwd }));
			const proposed = generateConfig(profile);
			framework = proposed.framework;
			orm = proposed.orm;
			frontend = proposed.generate.frontend;
		} catch {
			// Detection failed — keep defaults.
		}
	}

	// Every target below resolves from the project's `paths.*` — its existing
	// `codegen.config.yaml` when there is one, else the schema defaults, which
	// are also what the config written in step 1 declares (#566, PATH-0).
	const layout = projectLayout(cwd, ctx.config);
	const runtimePath = options.runtimePath ?? resolveRuntimePath(layout);

	const entries: PlanEntry[] = [];

	// 1. codegen.config.yaml, and the config the project has once init is done: the one this writes, or the one it keeps.
	let configInEffect = ctx.config;
	{
		const configPath = path.join(cwd, 'codegen.config.yaml');
		const config = {
			// Runtime mode (ADR-037). `package` (default) imports the runtime from
			// `@pattern-stack/codegen/*`; `vendored` imports it via `@shared/*` and
			// vendors `src/shared/**`. Existing vendored projects MUST set this to
			// `vendored` explicitly — the default does not silently flip them.
			runtime: runtimeMode,
			// The generation target (ADR-047): written out so the key — and the editor
			// completion the `$schema` line below gives it — is visible from day one.
			target: {
				database: DEFAULT_TARGET_PAIR.database,
				orm: DEFAULT_TARGET_PAIR.orm,
				// The wiring's row of TARGET_APPS, written out unless it is the default (`{ wiring: pattern-stack, http: none }`).
				...(app === DEFAULT_TARGET_APP ? {} : { wiring: app.wiring, http: app.http }),
			},
			paths: {
				backend_src: DEFAULT_CODEGEN_CONFIG.paths.backend_src,
				entities: DEFAULT_CODEGEN_CONFIG.paths.entities,
				events_dir: DEFAULT_CODEGEN_CONFIG.paths.events_dir,
				generated: DEFAULT_CODEGEN_CONFIG.paths.generated,
			},
			generate: {
				frontend,
			},
		};
		const content = `${CONFIG_SCHEMA_MODELINE}\n${stringifyYaml(config, { indent: 2 })}${DEFAULT_ACCESS_YAML}`;
		const entry = fileEntry(cwd, configPath, content, { force });
		entries.push(entry);
		if (entry.action !== 'skip') configInEffect = parseCodegenConfigText(content, configPath);
	}

	// 1b. drizzle.config.ts — drizzle-kit's entry point (push / generate), pointed at the generated schema barrel, which
	// holds every table the app has: the entities' and each installed subsystem's (SCHEMA-1, #348). The project owns it after init.
	const generatedSchema = (module: string) => path.join(layout.generated, `${module}.ts`);
	entries.push(
		fileEntry(
			cwd,
			path.join(cwd, 'drizzle.config.ts'),
			drizzleConfigContent(
				relOf(cwd, generatedSchema(SCHEMA_MODULE)),
				settingsLoaderImport(runtimeMode, layout, path.join(cwd, 'drizzle.config.ts')),
			),
			{ force },
		),
	);

	// 1c. .gitignore: the settings' values go in `.env`, so an app has to keep it out of git from its first commit. One that is
	// there is the project's own.
	entries.push(fileEntry(cwd, path.join(cwd, '.gitignore'), GITIGNORE, { skipReason: 'exists — keep `.env` in it' }));

	// 2. tsconfig.json — idempotent merge
	{
		const tsconfigPath = path.join(cwd, 'tsconfig.json');
		if (fs.existsSync(tsconfigPath)) {
			const raw = fs.readFileSync(tsconfigPath, 'utf-8');
			const merged = mergeTsconfig(raw, layout, !patternStack);
			if (merged.parseError) {
				entries.push({
					path: tsconfigPath,
					relPath: relOf(cwd, tsconfigPath),
					action: 'skip',
					reason: `unable to parse (${merged.parseError}); add aliases manually`,
				});
			} else if (merged.unchanged) {
				entries.push({
					path: tsconfigPath,
					relPath: relOf(cwd, tsconfigPath),
					action: 'skip',
					reason: 'path aliases already present',
				});
			} else {
				entries.push({
					path: tsconfigPath,
					relPath: relOf(cwd, tsconfigPath),
					action: 'merge',
					content: merged.content,
					reason: `add aliases: ${merged.added.join(', ')}`,
				});
			}
		} else if (options.withTsconfig) {
			entries.push({
				path: tsconfigPath,
				relPath: relOf(cwd, tsconfigPath),
				action: 'create',
				content: tsconfigTemplate(layout, !patternStack),
				reason: 'new tsconfig.json',
			});
		} else {
			entries.push({
				path: tsconfigPath,
				relPath: relOf(cwd, tsconfigPath),
				action: 'skip',
				reason: 'missing — pass --with-tsconfig to create one',
			});
		}
	}

	// 3. <backend_src>/shared/database/database.module.ts (Nest), or <backend_src>/database.ts, the `database` system
	// (pattern-stack, PW-4).
	entries.push(
		patternStack
			? fileEntry(cwd, layout.databaseSystem, patternStackDatabaseContent(layout, runtimeMode), { skipReason: 'exists — yours to edit' })
			: fileEntry(
					cwd,
					layout.databaseModule,
					databaseModuleContent(runtimeMode, layout),
					{ force },
				),
	);

	// 4-6. Vendor runtime files into <backend_src>/shared/ — ONLY in `vendored` mode
	// (ADR-037). Vendoring (vs re-export) avoids the dual-drizzle type-identity
	// clash the old shim form triggered when the consumer and runtime each
	// resolved their own drizzle-orm. In `package` mode the consumer depends on
	// `@pattern-stack/codegen` and the generated code imports from the package, so
	// there is nothing to vendor. See VENDORED_RUNTIME_FILES comment.
	if (runtimeMode === 'vendored') {
		for (const v of vendoredRuntimeFiles(wiring, httpLayer, { waysIn })) {
			entries.push(
				fileEntry(cwd, path.join(layout.shared, v.target), loadRuntimeFile(v.runtime), { force })
			);
		}
	}

	// 7. <generated>/modules.ts and the schema barrels, over no entity. The first still lists the runtime's own modules, so an
	// app with no entity yet knows who is asking. No Nest modules barrel under pattern-stack: its composition
	// (`wiring.ts`, `composition.ts`, `openapi.ts`), over no entity yet, so `compose.ts` compiles before the first
	// `entity new` rewrites it (PW-4).
	if (patternStack) {
		for (const f of emptyPatternStackComposition({ modulesDir: layout.modules, generatedDir: layout.generated }, runtimeMode, configInEffect, httpName, waysIn)) {
			// Never forced: over a project with entities it would empty `MODULES` until the next `entity new`.
			entries.push(fileEntry(cwd, f.path, f.content, { skipReason: 'exists — `entity new` keeps it current' }));
		}
		// SET-1: `.env.example` over the project's own settings; `entity new` rewrites it with every provider's.
		entries.push(
			fileEntry(cwd, path.join(cwd, '.env.example'), envExampleContent(deriveProjectSettings({ providers: [], installedSubsystems: [], wiring: 'pattern-stack', http })), {
				skipReason: 'exists — `entity new` keeps it current',
			}),
		);
	} else {
		const barrel = path.join(layout.generated, 'modules.ts');
		const content = buildModulesBarrel([], relOf(cwd, barrel), configOrDefaults(configInEffect).paths, runtimeMode, roleSourceOf(configInEffect?.access));
		entries.push(fileEntry(cwd, barrel, content, { force }));
		// What it asks of the database (DATABASE-1), which that barrel imports: nothing yet. Never forced: over a project with
		// entities it would stop asking until the next `entity new`.
		entries.push(
			fileEntry(cwd, path.join(layout.generated, DATABASE_STEPS_FILE), renderDatabaseStepsModule([], runtimeImport(runtimeMode, 'database-steps')), {
				skipReason: 'exists — `entity new` keeps it current',
			}),
		);
	}
	// The schema barrels, over no entity and no subsystem yet, from the builders that keep them current. The subsystems'
	// one is never forced: over a project with subsystems it would drop their tables until the next command.
	entries.push(
		fileEntry(cwd, generatedSchema(ENTITIES_SCHEMA_MODULE), buildEntitiesSchemaBarrel([], '', configOrDefaults(ctx.config).paths), { force }),
		fileEntry(cwd, generatedSchema(SUBSYSTEMS_SCHEMA_MODULE), buildSubsystemSchemaBarrel([]), {
			skipReason: 'exists — `entity new` and `subsystem install` keep it current',
		}),
		fileEntry(cwd, generatedSchema(SCHEMA_MODULE), SCHEMA_BARREL_CONTENT, { force }),
	);
	// The relations manifest (REL-1). Emitted here too, and not only by the
	// `entity new` post-step, because `database.module.ts` imports it
	// unconditionally — a freshly initialized project with zero entities must
	// still compile. The content comes from the emitter's own builder, so there
	// is no second hand-written shape to drift (charter I1/I2).
	entries.push(
		fileEntry(
			cwd,
			path.join(layout.generated, 'relations.ts'),
			emptyRelationsManifest(),
			{ force }
		)
	);
	// `permissions.ts` (ACCESS-2a), for the same reason: the pattern-stack composition above imports it, and so does the
	// Nest modules barrel. From the derivation `entity new` writes it from, so it has init's roles from the start.
	entries.push(await permissionsEntry({ ...ctx, cwd, config: configInEffect }, path.join(layout.generated, PERMISSIONS_FILE)));
	// The API document's groups, over no entity yet: the served `main.ts` and `<generated>/http.ts` import it.
	entries.push(
		fileEntry(
			cwd,
			path.join(layout.generated, OPENAPI_GROUPS_FILE),
			renderOpenApiGroups({ tags: [], groups: [] }, openApiImport(runtimeMode)),
			{ skipReason: 'exists — `entity new` keeps it current' },
		),
	);
	// Its sibling, the HTTP include allowlist (REL-2 §5). Written here for the
	// same reason and from the same builder — and empty means "nothing exposed",
	// which is the posture every entity has until it declares `api.includes`.
	entries.push(
		fileEntry(
			cwd,
			path.join(layout.generated, 'api-includes.ts'),
			buildApiIncludes([]),
			{ force }
		)
	);

	// 7b. <generated>/app-config.ts — the config values main.ts reads (CFG-1).
	// Generated, so always (re)written from the config in effect: the existing
	// file's when there is one, else the defaults the config in step 1 carries.
	{
		const appConfigPath = path.join(layout.generated, APP_CONFIG_FILE);
		entries.push({
			path: appConfigPath,
			relPath: relOf(cwd, appConfigPath),
			action: fs.existsSync(appConfigPath) ? 'overwrite' : 'create',
			content: buildAppConfigContent(ctx.config),
		});
	}

	// 8. <backend_src>/app.module.ts — only if missing (never clobber user auth'd module). Under pattern-stack,
	// `compose.ts` in its place (PW-4), likewise never clobbered.
	if (patternStack) {
		entries.push(fileEntry(cwd, layout.composeTs, patternStackComposeContent(layout), { skipReason: 'exists — yours to edit' }));
	} else {
		const appModulePath = layout.appModule;
		if (!fs.existsSync(appModulePath)) {
			entries.push({
				path: appModulePath,
				relPath: relOf(cwd, appModulePath),
				action: 'create',
				content: appModuleContent(runtimeMode, layout),
			});
		} else {
			entries.push({
				path: appModulePath,
				relPath: relOf(cwd, appModulePath),
				action: 'skip',
				reason:
					`exists — run \`codegen project upgrade-openapi\` to patch; for manual wiring see OpenAPI in ${CONSUMER_SETUP_URL}`,
			});
		}
	}

	// 8b. <backend_src>/main.ts — NestFactory bootstrap + conditional Swagger setup
	// (OPENAPI-4). Never clobber an existing main.ts — consumers who own
	// their own bootstrap (custom logging, Helmet, cors, etc.) copy the
	// Swagger block manually from CONSUMER-SETUP §OpenAPI. Under pattern-stack: compose, start, run, stop (PW-4).
	if (patternStack) {
		// H-1b: each http value's main.ts is its row: `none` runs the app's work, an HTTP layer serves it.
		const main = rowFor('target.http', PATTERN_STACK_MAINS, http)(layout);
		entries.push(fileEntry(cwd, layout.mainTs, main, { skipReason: 'exists — yours to edit' }));
	} else {
		const mainPath = layout.mainTs;
		if (!fs.existsSync(mainPath)) {
			entries.push({
				path: mainPath,
				relPath: relOf(cwd, mainPath),
				action: 'create',
				content: mainTsContent(runtimeMode, layout),
			});
		} else {
			entries.push({
				path: mainPath,
				relPath: relOf(cwd, mainPath),
				action: 'skip',
				reason:
					`exists — run \`codegen project upgrade-openapi\` to patch; for manual wiring see OpenAPI in ${CONSUMER_SETUP_URL}`,
			});
		}
	}

	// 9. <backend_src>/schema.ts — drizzle schema root
	{
		const schemaPath = layout.rootSchema;
		if (!fs.existsSync(schemaPath)) {
			entries.push({
				path: schemaPath,
				relPath: relOf(cwd, schemaPath),
				action: 'create',
				content: rootSchemaContent(layout),
			});
		} else {
			entries.push({
				path: schemaPath,
				relPath: relOf(cwd, schemaPath),
				action: 'skip',
				reason: `exists — ensure it re-exports '${importSpecifier(schemaPath, path.join(layout.generated, SCHEMA_MODULE))}'`,
			});
		}
	}

	// 10. <entities>/ + <entities>/README.md (not YAML: no loader reads it)
	entries.push(dirEntry(cwd, layout.entities));
	{
		const readmePath = path.join(layout.entities, 'README.md');
		entries.push(
			fs.existsSync(readmePath)
				? { path: readmePath, relPath: relOf(cwd, readmePath), action: 'skip', reason: 'already exists' }
				: { path: readmePath, relPath: relOf(cwd, readmePath), action: 'create', content: entitiesReadme() },
		);
	}

	// 11. Frontend consumer deps (ADR-038 FE-4). Only when the proposed config
	// enables the frontend pipeline on an app that has one (its `TARGET_APPS` row). The emitter emits imports against the
	// version-pairing contract (FRONTEND_EMITTED_DEPS); the consumer must install
	// them. We locate the frontend package.json from `paths.frontend_src`'s parent.
	//   - package.json present → idempotent MERGE (add only missing keys, never
	//     clobber an existing version range);
	//   - absent → a `skip` plan-entry NOTICE listing the required deps verbatim,
	//     so the user knows what to install. Never fails init.
	// `@pattern-stack/codegen` itself gains no runtime dep from this.
	if (frontend && app.frontend) {
		const frontendRoot = path.dirname(layout.frontendSrc);
		const pkgPath = path.join(frontendRoot, 'package.json');
		const depsList = Object.entries(FRONTEND_EMITTED_DEPS)
			.map(([p, r]) => `${p}@${r}`)
			.join(', ');
		// FE-0 (#620): the override is needed beside the pins (deps.ts). Named for
		// every manager, since a consumer doing this by hand may not be on bun or npm.
		const overridesList = Object.entries(FRONTEND_DEP_OVERRIDES)
			.map(([p, spec]) => `"${p}": "${spec}"`)
			.join(', ');
		const overridesNote =
			` — and add {${overridesList}} under "overrides" (npm/bun), "pnpm.overrides" (pnpm)` +
			` or "resolutions" (yarn). It is needed: @pattern-stack/frontend-patterns asks for an older @tanstack/db, and without it the app has two`;
		if (fs.existsSync(pkgPath)) {
			const raw = fs.readFileSync(pkgPath, 'utf-8');
			const merged = mergeFrontendDeps(raw);
			if (merged.parseError) {
				entries.push({
					path: pkgPath,
					relPath: relOf(cwd, pkgPath),
					action: 'skip',
					reason: `unable to parse (${merged.parseError}); add frontend deps manually: ${depsList}${overridesNote}`,
				});
			} else if (merged.unchanged) {
				entries.push({
					path: pkgPath,
					relPath: relOf(cwd, pkgPath),
					action: 'skip',
					reason: 'frontend deps + overrides already present',
				});
			} else {
				entries.push({
					path: pkgPath,
					relPath: relOf(cwd, pkgPath),
					action: 'merge',
					content: merged.content,
					reason: [
						merged.added.length > 0 ? `add frontend deps: ${merged.added.join(', ')}` : null,
						merged.corrected.length > 0
							? `correct the @tanstack lockstep set (FE-0 — any other version splits @tanstack/db): ${merged.corrected.join(', ')}`
							: null,
					]
						.filter(Boolean)
						.join('; '),
				});
			}
		} else {
			entries.push({
				path: pkgPath,
				relPath: relOf(cwd, pkgPath),
				action: 'skip',
				reason: `frontend enabled but ${relOf(cwd, pkgPath)} not found — install: ${depsList}${overridesNote}`,
			});
		}
	}

	return {
		entries,
		summary: {
			cwd,
			framework,
			orm,
			frontend,
			runtimePath,
			wiring,
			httpSignInStep: httpLayer?.signInStep ?? null,
			httpPackages: [...(httpLayer?.packages ?? []), ...waysIn.flatMap((way) => wayInRow(way).packages)],
		},
	};
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

export interface WriteResult {
	created: PlanEntry[];
	merged: PlanEntry[];
	overwritten: PlanEntry[];
	skipped: PlanEntry[];
}

export function writePlan(plan: InitPlan): WriteResult {
	const created: PlanEntry[] = [];
	const merged: PlanEntry[] = [];
	const overwritten: PlanEntry[] = [];
	const skipped: PlanEntry[] = [];

	for (const e of plan.entries) {
		if (e.action === 'skip') {
			skipped.push(e);
			continue;
		}
		if (e.directory) {
			fs.mkdirSync(e.path, { recursive: true });
			created.push(e);
			continue;
		}
		if (e.content === undefined) {
			skipped.push(e);
			continue;
		}
		fs.mkdirSync(path.dirname(e.path), { recursive: true });
		writeRecorded(e.path, e.content, 'utf-8');
		if (e.action === 'create') created.push(e);
		else if (e.action === 'merge') merged.push(e);
		else if (e.action === 'overwrite') overwritten.push(e);
	}

	return { created, merged, overwritten, skipped };
}
