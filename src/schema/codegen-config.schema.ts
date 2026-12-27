import { z } from "./zod.js";
import { DEFAULT_TARGET_PAIR, supportedTargetPairs, TARGET_PAIRS, targetPairRow } from '../targets/pairs.js';
import { supportedTargetApps, TARGET_APPS, TARGET_HTTPS, TARGET_WIRINGS, targetAppRow, type TargetHttp, type TargetWiring } from '../targets/apps.js';
import { unsupportedWaysIn } from '../targets/ways-in.js';
import { DEFAULT_TENANT_COLUMN, TENANT_COLUMN_PATTERN } from "./tenancy.js";
import { CONTEXT_GRANTS_CHILDREN_BY_DEFAULT, PERMISSION_NAME_PATTERN, SNAKE_NAME_PATTERN } from "./access-rules.js";
import { TABLE_PREFIX_PATTERN } from "../config/table-naming.js";
import { SYNC_MODES } from "./sync.js";
import { DEFAULT_ROLE_SOURCE, ROLE_SOURCE_NAMES } from "../../runtime/access/names.js";
import {
  IDENTITY_DEFAULTS,
  REQUESTER_CACHE_NAMES,
  REQUESTER_RESOLVER_NAMES,
  WORKSPACE_SOURCE_NAMES,
} from "../../runtime/subsystems/identity/names.js";

/**
 * Codegen Configuration Schemas
 *
 * Zod schemas for every `codegen.config.yaml` block. {@link CodegenConfigSchema}
 * at the bottom composes them into the whole file; `src/config/project-config.ts`
 * parses the file through it once, for every reader (CFG-0, #640). Every key
 * declared here names its reader; a key nothing reads is deleted, not declared.
 * Every block whose keys can be enumerated is `.strict()`, so an unknown or
 * removed key is an error naming the key — never a silent default.
 *
 * Ships in the package's `files` (the hygen prompts import the loader, `.ts`
 * resolved by bun), so it may import only `zod`, other shipped schema files,
 * and pure shipped runtime modules.
 *
 * A few blocks are open maps, because they model a map: `jobs.pools` (keyed
 * by pool name; each value is strict), `frontend.parsers` (keyed by Electric
 * column type), `access.roles` / `access.grant_sets` (keyed by name) and
 * `contexts` (keyed by context name).
 */

// ============================================================================
// Generate Config
// ============================================================================

/**
 * Top-level entity generation toggle schema.
 *
 * The `generate` block in `codegen.config.yaml` controls which pipelines the
 * entity generator walks and which coarse-grained outputs it produces. These
 * are the user-facing generation switches (`generate.frontend` is the single
 * frontend gate since ADR-038 FE-1 dropped the dead `pipelines:` block).
 *
 * Keys validated here:
 * - `frontend`: whether to emit the frontend pipeline at all. Defaults to
 *   `false` so backend-only projects don't get a half-built frontend tree.
 *   Readers: `paths.mjs`, `entity.ts`.
 * - `semantic`: whether to emit the semantic model (SEM-1, ADR-045). It
 *   replaced `analytics: none | cube`, which is now rejected by name.
 *
 * There is no backend-architecture key: backend is the only backend
 * pipeline (ARCH-0, #677). `architecture` and the `clean` pipeline's
 * `drizzleSchema` / `commands` / `queries` / `dtos` toggles were deleted with
 * it, so each is an unknown-key error.
 *
 * `.strict()` (CFG-0) — the frontend toggles deleted in FE-3 and the
 * never-consumed `schemaServer` / `schemaClient` / `electricMigrations` are
 * errors, not silent passthrough.
 */
export const GenerateConfigSchema = z
  .object({
    /**
     * Whether to emit the frontend pipeline (collections, hooks, entity metadata).
     * Default: false — backend-only projects opt out by default.
     */
    frontend: z.boolean().default(false),
    /**
     * Whether to emit the semantic model — the declared `AggregateModel` the
     * semantic-query layer runs against, built from the `role` / `agg` /
     * `aggs` / `additivity` / `time` field tags and the entity `analytics:`
     * block (SEM-1, ADR-045). Default false, mirroring `frontend`.
     *
     * Declared here by SEM-1; the emitter it gates lands in SEM-2, so nothing
     * reads it yet.
     */
    semantic: z.boolean().default(false),
    /**
     * Whether to emit a tRPC router over the commands (TRPC-1, ADR-051), mounted at `/trpc`. What it adds and the
     * targets it supports is its row in `WAYS_IN` (`src/targets/ways-in.ts`).
     */
    trpc: z.boolean().default(false).describe('A tRPC router over the commands, mounted at /trpc'),
    /** Whether to emit an MCP server over the commands (MCP-1, ADR-051), mounted at `/mcp`: its row in `WAYS_IN`. */
    mcp: z.boolean().default(false).describe('An MCP server over the commands, mounted at /mcp'),
    /**
     * Removed by SEM-1 (ADR-045). Declared so the error names the key and its
     * replacement: `.strict()` alone reports an unrecognized key with no path,
     * which is exactly the silent-drift class CFG-0 and SEM-1 both closed.
     */
    analytics: z
      .never({
        error:
          "'generate.analytics' was removed by SEM-1 (ADR-045) — use 'generate.semantic: true' to emit the semantic model",
      })
      .optional(),
  })
  .strict();

export type GenerateConfig = z.infer<typeof GenerateConfigSchema>;

// ============================================================================
// Paths Config
// ============================================================================

/**
 * Filesystem path configuration for the `paths` block.
 *
 * **This is the single source of truth for `paths.*`.** Every key below is one
 * the codebase actually reads; `src/__tests__/config/config-census.test.ts`
 * greps the source for `paths.<key>` reads and fails on any key not declared
 * here (CFG-0 gate 2). It used to be a hand-maintained duplicate, which drifted
 * (GATE-1, #599), and then `.passthrough()` and never parsed, which let a
 * deleted key (`entities_dir`, #634) be silently ignored (#640).
 *
 * `.strict()` — an unknown key is an error naming it.
 *
 * Every key has exactly ONE default, declared here (PATH-0, #642). No reader
 * carries its own fallback literal: the CLI, the `.mjs` helpers and the prompts
 * all read the resolved block (`DEFAULT_CODEGEN_CONFIG` when there is no file).
 *
 * Static defaults (`.default()` below):
 * - `backend_src` = `src`: backend source root (ADR-037 consumer layout).
 * - `frontend_src` = `apps/frontend/src`: frontend source root (init locates the
 *   frontend `package.json` from its parent).
 * - `entities` = `entities`: where entity YAML is read from (`entities-dir.ts`).
 * - `events_dir` = `events`, `jobs_dir` = `definitions/jobs`, `providers` =
 *   `definitions/providers`: definition roots for the events, jobs (RFC-0005)
 *   and integration-provider (RFC-0001) loaders.
 *
 * Derived from the resolved `backend_src` by {@link resolvePathDefaults} when
 * absent:
 * - `generated` = `<backend_src>/generated`: codegen-owned cross-entity barrels.
 * - `modules_dir` = `<backend_src>/modules`: the backend entity module
 *   tree (every emitter that locates an entity module reads it, PATH-1) and the
 *   `auth-integrations` vendor target; the `@modules/*` alias points at it.
 * - `orchestration_src` = `<backend_src>/orchestration` (ADR-032 / O-6).
 *
 * There is no `subsystems` key (PATH-1, #645): the vendored runtime is
 * reachable only through `@shared/*` → `<backend_src>/shared`, so the
 * subsystems root is `<backend_src>/shared/subsystems`, derived in
 * `project-layout.ts`.
 */
export const PathsConfigSchema = z
  .object({
    backend_src: z.string().min(1).default("src"),
    frontend_src: z.string().min(1).default("apps/frontend/src"),
    entities: z.string().min(1).default("entities"),
    events_dir: z.string().min(1).default("events"),
    jobs_dir: z.string().min(1).default("definitions/jobs"),
    providers: z.string().min(1).default("definitions/providers"),
    modules_dir: z.string().min(1).optional(),
    orchestration_src: z.string().min(1).optional(),
    generated: z.string().min(1).optional(),
  })
  .strict();

/** The `paths` block as written. */
export type PathsConfigInput = z.input<typeof PathsConfigSchema>;

/** `<backend_src>/<child>`, with `.` / empty `backend_src` giving `<child>`. */
function underBackendSrc(backendSrc: string, child: string): string {
  const root = backendSrc.replace(/\/+$/, "");
  return root === "" || root === "." ? child : `${root}/${child}`;
}

/** Fill the keys whose default is relative to `backend_src`. */
export function resolvePathDefaults(paths: z.output<typeof PathsConfigSchema>) {
  const under = (child: string) => underBackendSrc(paths.backend_src, child);
  return {
    ...paths,
    generated: paths.generated ?? under("generated"),
    modules_dir: paths.modules_dir ?? under("modules"),
    orchestration_src: paths.orchestration_src ?? under("orchestration"),
  };
}

/** `paths` as every reader sees it: every key resolved. */
export const ResolvedPathsSchema = PathsConfigSchema.transform(resolvePathDefaults);

export type PathsConfig = z.output<typeof ResolvedPathsSchema>;

// ============================================================================
// Patterns Config (ADR-031, PATTERN-5)
// ============================================================================

/**
 * Patterns manifest — array of globs, relative to project root, that
 * `loadAppPatterns()` expands and dynamic-imports to discover app-defined
 * patterns. Library-shipped patterns (Base / Integrated / Activity / Knowledge
 * / Metadata) are pre-registered by the codegen package; consumers never
 * list them.
 *
 * Default (when the key is absent): `['<backend_src>/patterns/*.pattern.ts']`,
 * filled by {@link resolveConfigDefaults} from the resolved `paths.backend_src`
 * (PATH-1, #645). An explicit `patterns: []` means "no app patterns".
 *
 * Example:
 * ```yaml
 * patterns:
 *   - src/patterns/*.pattern.ts
 *   - vendor/internal-patterns/*.pattern.ts
 * ```
 */
export const PatternsConfigSchema = z.array(z.string()).optional();

export type PatternsConfig = z.infer<typeof PatternsConfigSchema>;

// ============================================================================
// Runtime Mode (ADR-037)
// ============================================================================

/**
 * Which copy of the framework runtime the generated code imports from.
 *
 * - `package` (DEFAULT) — generated code imports the runtime from the npm
 *   package: `@pattern-stack/codegen/subsystems` and
 *   `@pattern-stack/codegen/runtime/*`. The consumer depends on the package;
 *   `project init` vendors nothing.
 * - `vendored` — generated code imports the runtime via the consumer's
 *   `@shared/*` tsconfig alias; `project init` copies the runtime closure into
 *   `src/shared/**` (ADR-035). Keeps a single drizzle-orm type identity in the
 *   consumer's module graph.
 *
 * ADR-037: the default is `package`. **Existing vendored projects must set
 * `runtime: vendored` explicitly** so the new default does not silently flip
 * them to package specifiers they can't resolve.
 */
export const RuntimeModeSchema = z.enum(['package', 'vendored']).default('package');

export type RuntimeMode = z.infer<typeof RuntimeModeSchema>;

// ============================================================================
// Generation Target (TGT-0, ADR-047)
// ============================================================================

/** A row of a pair table, as the schema reads it: the two keys and their descriptions. */
export interface TargetPairRow {
  readonly database: string;
  readonly orm: string;
  readonly databaseDescription: string;
  readonly ormDescription: string;
}

/**
 * `target:` as written: one member per row of `TARGET_PAIRS`, never the cross product of its databases and orms, plus
 * the app's two optional keys (`TARGET_APPS`, PW-3), absent meaning the first app row.
 */
export type TargetConfig = ((typeof TARGET_PAIRS)[number] extends infer R
  ? R extends { database: infer D; orm: infer O }
    ? { database: D; orm: O }
    : never
  : never) & { wiring?: TargetWiring; http?: TargetHttp };

const appsLine = () => `Supported: ${supportedTargetApps().join(', ')}.`;

/** The keys `target:` takes. */
const TARGET_KEYS = ['database', 'orm', 'wiring', 'http'] as const;

/**
 * Why a `target:` value is refused, for a table with more than one row (Zod 3 reports a failed union as one
 * `invalid_union` issue, so the message is worked out here from the value itself). Says the same things the
 * one-row schema says per key: a key that doesn't exist, a missing key, or a pair the table lacks — each naming the
 * supported pairs.
 */
function targetUnionMessage(data: unknown, pairs: readonly TargetPairRow[]): string {
  const supported = `supported: ${supportedTargetPairs(pairs).join(', ')}`;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return `write { database, orm }; ${supported}`;
  }
  const unknown = Object.keys(data).filter((k) => !(TARGET_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) return `unknown key ${unknown.join(', ')} (expected one of: ${TARGET_KEYS.join(', ')})`;
  const { database, orm, wiring, http } = data as { database?: unknown; orm?: unknown; wiring?: unknown; http?: unknown };
  if (database === undefined || orm === undefined) return `required: write both database and orm; ${supported}`;
  const pairKnown = pairs.some((p) => p.database === database && p.orm === orm);
  if (pairKnown) {
    // The pair is fine, so the app key is what failed (PW-3).
    if (wiring !== undefined && !(TARGET_WIRINGS as readonly unknown[]).includes(wiring)) {
      return `wiring: ${String(wiring)} is not one of ${TARGET_WIRINGS.join(', ')}; ${appsLine()}`;
    }
    if (http !== undefined && !(TARGET_HTTPS as readonly unknown[]).includes(http)) {
      return `http: ${String(http)} is not one of ${TARGET_HTTPS.join(', ')}; ${appsLine()}`;
    }
  }
  return `{ database: ${String(database)}, orm: ${String(orm)} } is not a supported (database, orm) pair; ${supported}`;
}

/**
 * One supported pair as a strict object: each key a literal, described for editors (so the JSON Schema offers the
 * values with their descriptions). A wrong value, or a missing key, names the supported pairs.
 */
function targetPairSchema(pair: TargetPairRow, pairs: readonly TargetPairRow[]) {
  const supported = `supported: ${supportedTargetPairs(pairs).join(', ')}`;
  const error = (issue: { input?: unknown }) =>
    issue.input === undefined
      ? `required: write both database and orm; ${supported}`
      : `not a supported (database, orm) pair; ${supported}`;
  return z
    .object({
      database: z.literal(pair.database, { error }).describe(pair.databaseDescription),
      orm: z.literal(pair.orm, { error }).describe(pair.ormDescription),
      wiring: z
        .enum(TARGET_WIRINGS)
        .optional()
        .describe(`How the generated classes are composed (PW-3); default ${TARGET_APPS[0].wiring}. ${appsLine()}`),
      http: z
        .enum(TARGET_HTTPS)
        .optional()
        .describe(`The HTTP layer (PW-3); default follows wiring. ${appsLine()}`),
    })
    .strict();
}

/**
 * The `target:` schema for a pair table: one strict object per row, a union when there is more than one. Exported
 * for its test, which builds it over a two-row table to hold the union's messages before a second pair exists.
 *
 * - One row: the object itself, so each issue lands on its key (`target.database: …`, `target.http: unknown key`).
 * - More rows: `z.union`, whose one `invalid_union` issue (at `target`) gets {@link targetUnionMessage}, which says
 *   the same things.
 */
export function targetConfigSchemaFor(
  pairs: readonly TargetPairRow[],
): z.ZodType<{ database: string; orm: string; wiring?: TargetWiring; http?: TargetHttp }> {
  const [first, ...rest] = pairs.map((pair) => targetPairSchema(pair, pairs));
  if (first === undefined) throw new Error('targetConfigSchemaFor: the pair table is empty');
  if (rest.length === 0) return first;
  return z.union([first, ...rest] as [typeof first, typeof first, ...(typeof first)[]], {
    error: (issue) => (issue.code === 'invalid_union' ? targetUnionMessage(issue.input, pairs) : undefined),
  });
}

/**
 * `target:` — what the generator writes the app in: one object, one key per choice (ADR-047). The data layer is two
 * keys, `database` and `orm`, that vary separately; the column text is the PAIR's, so the schema is a union of the
 * supported pairs, DERIVED from `TARGET_PAIRS` (`src/targets/pairs.ts`) — the same table the column renderers and
 * the refusal read. An unsupported pair is refused naming the supported ones; when written, both keys are required.
 * `http`, `wiring` and `runtime` join when their second value exists; until then they are unknown keys. The
 * database driver (node-postgres, bun:sqlite, …) follows from `database` + `runtime` and has no key.
 *
 * Typed as {@link TargetConfig}: each row's literals are what the runtime schema accepts, which a schema built over
 * a table can't say in its own type.
 */
export const TargetConfigSchema = targetConfigSchemaFor(TARGET_PAIRS).superRefine((target, ctx) => {
  // PW-3: the (wiring, http) combination is one of `TARGET_APPS`' rows, and pattern-stack wiring needs a pair whose row emits
  // the app layers (Postgres today; SQLite pattern-stack is G7).
  if (!targetAppRow(target)) {
    ctx.addIssue({
      code: 'custom',
      path: ['http'],
      message: `{ wiring: ${target.wiring ?? TARGET_APPS[0].wiring}, http: ${target.http} } is not a supported app; supported: ${supportedTargetApps().join(', ')}`,
    });
    return;
  }
  if (target.wiring === 'pattern-stack' && targetPairRow(target).layers !== 'nest') {
    ctx.addIssue({
      code: 'custom',
      path: ['wiring'],
      message: `wiring: pattern-stack needs a pair that emits the app layers; { database: ${target.database}, orm: ${target.orm} } emits the storage layer only until G7`,
    });
  }
}) as unknown as z.ZodType<TargetConfig>;

/** `target:` when the file has none: the first row of `TARGET_PAIRS`. */
export const DEFAULT_TARGET: TargetConfig = {
  database: DEFAULT_TARGET_PAIR.database,
  orm: DEFAULT_TARGET_PAIR.orm,
};

// ============================================================================
// Frontend Config (ADR-038, FE-4)
// ============================================================================

/**
 * `frontend.auth` — the auth-header function the emitted Electric collections
 * and REST client wire in.
 *
 * `function`:
 * - **absent** → defaults to `'getAuthorizationHeader'` (the house default).
 * - **explicit `null`** → auth is DISABLED; the emitter writes no header lines.
 *
 * Zod `.default()` only fires on `undefined`, so an explicit `null` flows
 * through unchanged — this preserves the old `hasOwnProperty('function')`
 * "present-but-null disables" semantics without a separate sentinel.
 */
export const FrontendAuthConfigSchema = z
  .object({
    function: z.string().nullable().default('getAuthorizationHeader'),
  })
  .default({ function: 'getAuthorizationHeader' });

export type FrontendAuthConfig = z.infer<typeof FrontendAuthConfigSchema>;

/**
 * `frontend.sync` — global sync defaults + the Electric/REST emission knobs the
 * collection + api builders consume. Per-entity `sync:` (entity YAML) overrides
 * `mode`; everything else here is global.
 *
 * - `mode` — global default sync mode (`api` | `electric`). Per-entity `sync:`
 *   wins. Default `api`: nothing is a live feed until the project, or an entity, says so (SYNC-2). Read through `projectSyncMode` (`src/derived/sync/`), the one
 *   rule for what an entity with no `sync:` resolves to. (`offline` is deferred — see the spec OQ-6.)
 * - `shapeUrl` — Electric shape base path. Default `/v1/shape`.
 * - `useTableParam` — emit the `params: { table }` shape-URL form. Default true.
 * - `columnMapper` — Electric column-mapper fn name, or `null` to emit none.
 *   Default `snakeCamelMapper`.
 * - `columnMapperNeedsCall` — call the mapper (`fn()`) vs reference it (`fn`).
 *   Default true.
 * - `apiBaseUrlImport` — when set, the api client imports `API_BASE_URL` from
 *   this module and uses it as baseURL. Default `null` (use `apiUrl`).
 * - `apiUrl` — REST base path used when no `apiBaseUrlImport`. Default `/api`.
 */
export const FrontendSyncConfigSchema = z
  .object({
    mode: z.enum(SYNC_MODES).default('api'),
    shapeUrl: z.string().default('/v1/shape'),
    useTableParam: z.boolean().default(true),
    columnMapper: z.string().nullable().default('snakeCamelMapper'),
    columnMapperNeedsCall: z.boolean().default(true),
    apiBaseUrlImport: z.string().nullable().default(null),
    apiUrl: z.string().default('/api'),
  })
  .prefault({});

export type FrontendSyncConfig = z.infer<typeof FrontendSyncConfigSchema>;

/**
 * `frontend.catalog` — display grouping for the emitted providers catalog
 * (`generated/providers.ts`, emitted when `definitions/providers/` exists).
 *
 * `categories` is the ordered list of catalog groups; each provider joins a
 * group via its `display.category` (provider YAML). Providers whose category
 * matches no entry — or who declare none — still appear in the flat
 * `PROVIDERS` export, just not in `PROVIDER_CATALOG`.
 */
export const FrontendCatalogConfigSchema = z
	.object({
		categories: z
			.array(
				z
					.object({
						id: z.string(),
						name: z.string(),
						blurb: z.string().default(''),
					})
					.strict(),
			)
			.default([]),
	})
	.prefault({});

export type FrontendCatalogConfig = z.infer<typeof FrontendCatalogConfigSchema>;

/**
 * `frontend.fields` — field-meta inference knobs.
 *
 * `textareaThreshold`:
 * - **absent** → `500` (today's behavior; byte-identical emitter output).
 * - **explicit number** → custom cutoff; `maxLength` must *strictly exceed* it
 *   to produce `textarea` (same strict `>` semantics as the hardcoded value).
 * - **explicit `null`** → heuristic DISABLED; bounded strings always stay
 *   `text` unless the author sets `ui_type: textarea` explicitly.
 *
 * Follows the house present-but-null disables convention (same as
 * `auth.function`, `sync.columnMapper`): Zod `.default()` fires only on
 * `undefined`, so explicit `null` flows through unchanged.
 *
 * `.strict()` — an unknown key here is a stale-config error, matching the
 * rationale for `.strict()` on {@link FrontendConfigSchema}.
 */
export const FrontendFieldsConfigSchema = z
  .object({
    /**
     * String → textarea cutoff (strictly greater than). Absent or `undefined`
     * ⇒ 500. Explicit `null` ⇒ heuristic disabled (all bounded strings stay
     * `text` unless the author sets `ui_type: textarea`).
     */
    textareaThreshold: z.number().int().positive().nullable().default(500),
  })
  .strict()
  .prefault({});

export type FrontendFieldsConfig = z.infer<typeof FrontendFieldsConfigSchema>;

/**
 * The `frontend:` block in `codegen.config.yaml`.
 *
 * Gated entirely by `generate.frontend` — when that boolean is false the
 * emitter never runs and these knobs are inert. Validated always (defaults
 * applied even when the whole block is absent), like the `generate` block, so
 * the emitter can read a fully-populated config without per-key fallbacks.
 *
 * - `auth` — see {@link FrontendAuthConfigSchema}.
 * - `parsers` — Electric column-type → parser-fn source map. Default maps
 *   `timestamptz` to a `Date` constructor; consumers extend it per column type.
 * - `sync` — see {@link FrontendSyncConfigSchema}.
 * - `catalog` — see {@link FrontendCatalogConfigSchema}.
 * - `fields` — see {@link FrontendFieldsConfigSchema}.
 *
 * `.strict()` — the FE-1 mimicry knobs (`collections.schemaPrefix`, etc.) are
 * deleted with their templates; an unknown key here is a stale-config error,
 * not silent passthrough.
 */
export const FrontendConfigSchema = z
  .object({
    auth: FrontendAuthConfigSchema,
    parsers: z
      .record(z.string(), z.string())
      .default({ timestamptz: '(date: string) => new Date(date)' }),
    sync: FrontendSyncConfigSchema,
    catalog: FrontendCatalogConfigSchema,
    fields: FrontendFieldsConfigSchema,
  })
  .strict()
  .prefault({});

export type FrontendConfig = z.infer<typeof FrontendConfigSchema>;

// ============================================================================
// Auth Config (ADR-043)
// ============================================================================

/**
 * The `auth:` block — closed-by-default data-plane authentication (ADR-043)
 * plus the auth subsystem's install knob.
 *
 * - `devAllowAnonymous` — emitted into `<generated>/app-config.ts`
 *   (`authConfig`, CFG-1) and read by the generated `main.ts` boot-fail check
 *   (ADR-043 §4). When no `IUserContext` is
 *   bound under `AUTH_USER_CONTEXT`, the app refuses to serve — UNLESS this flag
 *   is `true`, which makes that a loud warning so a bare scaffold can be run on
 *   localhost. It opens no generated route: with nobody signed in each answers
 *   401 (`SignedInGuard`). The app's own routes answer everybody, so it must
 *   never be set in a non-localhost deployment.
 * - `redirect_uri_base` — OAuth redirect base baked into the auth subsystem
 *   install (`auth-scaffold-locals.ts`). Absent ⇒ `http://localhost:3000`.
 *
 * `.strict()` — an unknown key under `auth:` is a stale-config error, not a
 * silent passthrough. (The auth injector used to write `encryption_key`,
 * `oauth_state_store` and `enable_controller`, which nothing read; CFG-0
 * deleted them.)
 */
export const AuthConfigSchema = z
  .object({
    devAllowAnonymous: z.boolean().default(false),
    redirect_uri_base: z.string().optional(),
  })
  .strict()
  .prefault({});

export type AuthConfig = z.infer<typeof AuthConfigSchema>;

// ============================================================================
// Access (ADR-049 §4, ACCESS-1)
// ============================================================================

/** A role, grant set, context, entity or action name: lowercase snake_case, the entity schema's own rule. */
const accessName = (what: string) => z.string().regex(SNAKE_NAME_PATTERN, `${what} must be lowercase snake_case`);
const grantActions = z.array(accessName('an action')).min(1);

/**
 * One grant line: the actions it gives on one entity, or on every entity of one context. A line only adds; there are
 * no wildcards and no exclusions. A context line needs `contexts.<name>.grant_children_automatically: true`.
 */
const GrantLineSchema = z.union(
  [
    z.object({ entity: accessName('an entity name'), actions: grantActions }).strict(),
    z.object({ context: accessName('a context name'), actions: grantActions }).strict(),
  ],
  { error: 'a grant line is { entity, actions } or { context, actions }' },
);

export type GrantLine = z.infer<typeof GrantLineSchema>;

/** A grant set: a named, described list of grant lines. Sets do not include sets. */
const GrantSetSchema = z
  .object({
    about: z.string().min(1).describe('What the set lets someone do, in plain words'),
    grants: z
      .array(GrantLineSchema, { error: "a grant set's grants are lines ({ entity | context, actions }); a set can't include another set" })
      .min(1),
  })
  .strict();

/** A role: what it is for, the roles it includes (the one inheritance), and its grants (a set's name, or a line). */
const RoleSchema = z
  .object({
    about: z.string().min(1).describe('Who has the role and what it is for, in plain words'),
    includes: z.array(accessName('a role name')).default([]).describe('Roles whose grants this role also has'),
    grants: z
      .array(
        z.union([accessName('a grant set name'), GrantLineSchema], {
          error: 'a grant is a grant set name, { entity, actions } or { context, actions }',
        }),
      )
      .default([]),
  })
  .strict();

/**
 * `access:` (ADR-049 §4, ACCESS-1) — who can do what. Read by `src/derived/access/` (`resolveAccessTable`), which
 * `codegen project access`, `<generated>/permissions.ts`, `ACCESS.md` and Studio print from.
 *
 * - `roles`: keyed by name. Roles are data: a service names a permission, never a role.
 * - `grant_sets`: keyed by name.
 * - `default_role`: the role of an actor whose way in names none (a signed-in user in an app with no notion of roles).
 *   Absent: such an actor holds nothing. Nobody signed in never gets it, nor does somebody known to have no role.
 * - `role_source`: where the running app reads roles from, a row of `ROLE_SOURCES` (`runtime/access/role-sources.ts`);
 *   the enum is that registry's name list. Default `config`: this block, through `<generated>/permissions.ts`.
 * - `nobody`: permissions granted to no role on purpose. Every permission is granted to a role or listed here:
 *   `codegen project access --check` fails otherwise, and generation warns (an error once ACCESS-2 checks them).
 *
 * `.strict()` — an unknown key under `access:` is an error naming it.
 */
export const AccessConfigSchema = z
  .object({
    default_role: accessName('access.default_role').optional().describe("The role of an actor whose way in names none"),
    role_source: z
      .enum(ROLE_SOURCE_NAMES, {
        error: (issue) => `'${String(issue.input)}' isn't a role source: use one of ${ROLE_SOURCE_NAMES.join(', ')}`,
      })
      .default(DEFAULT_ROLE_SOURCE)
      .describe('Where the running app reads roles and their grants from'),
    grant_sets: z.record(accessName('a grant set name'), GrantSetSchema).default({}),
    roles: z.record(accessName('a role name'), RoleSchema),
    nobody: z
      .array(z.string().regex(PERMISSION_NAME_PATTERN, 'access.nobody lists permissions, each <entity>.<action>'))
      .default([])
      .describe('Permissions granted to no role on purpose'),
  })
  .strict();

export type AccessConfig = z.infer<typeof AccessConfigSchema>;

/**
 * `contexts:` (ADR-049 §4, ACCESS-1) — one entry per `context:` the access rules say something about. Read by
 * `src/derived/access/`.
 *
 * - `grant_children_automatically`: `true` lets a grant name the context (`{ context: <name>, actions }`) and makes it
 *   cover every entity in the context, including ones added later. Default `false`: a grant lists the context's
 *   entities, and each new entity is a decision.
 */
export const ContextsConfigSchema = z.record(
  accessName('a context name'),
  z
    .object({
      grant_children_automatically: z
        .boolean()
        .default(CONTEXT_GRANTS_CHILDREN_BY_DEFAULT)
        .describe('true: a grant on this context covers every entity in it, including ones added later'),
    })
    .strict(),
);

export type ContextsConfig = z.infer<typeof ContextsConfigSchema>;

// ============================================================================
// Tenancy (ADR-042, #791)
// ============================================================================

/**
 * The `tenancy:` block — the project default for the column `tenant_scoped`
 * entities are scoped on.
 *
 * - `column` — snake_case column name, default `tenant_id`. An entity's own
 *   `tenant_scoped: { column: … }` overrides it. When the entity already
 *   declares a field or a `belongs_to` foreign key with that name, the tenant
 *   behavior ADOPTS it rather than emitting a second column; otherwise it emits
 *   a nullable `uuid` column under that name. The rule lives in one place,
 *   `src/schema/tenancy.ts`.
 *
 * `.strict()` — an unknown key under `tenancy:` is an error naming it.
 */
export const TenancyConfigSchema = z
  .object({
    column: z
      .string()
      .regex(TENANT_COLUMN_PATTERN, 'tenancy.column must be a snake_case column name')
      .default(DEFAULT_TENANT_COLUMN),
  })
  .strict()
  .prefault({});

export type TenancyConfig = z.infer<typeof TenancyConfigSchema>;

// ============================================================================
// Tables (TABLE-0)
// ============================================================================

/**
 * The `tables:` block — project defaults for SQL table names.
 *
 * - `prefix` — prepended to every generated entity and junction table whose
 *   YAML does not set `table:` (taken verbatim) or its own
 *   `table_prefix:` (`''` opts out). Default `''`. Only the SQL name changes:
 *   the Drizzle export, `db.query` key and module folder stay on `plural`.
 *   ADR-0004's `<context>__` convention is a prefix value; the deferred knob
 *   that derives it from `entity.context` lands beside this one. The rule lives
 *   in one place, `src/config/table-naming.ts`.
 *
 * `.strict()` — an unknown key under `tables:` is an error naming it.
 */
export const TablesConfigSchema = z
  .object({
    prefix: z
      .string()
      .regex(TABLE_PREFIX_PATTERN, "tables.prefix must be empty or lowercase snake_case (e.g. 'crm__')")
      .default(''),
  })
  .strict()
  .prefault({});

export type TablesConfig = z.infer<typeof TablesConfigSchema>;

// ============================================================================
// Behaviors (#845, #796 follow-up)
// ============================================================================

/**
 * The `behaviors:` block — project defaults for the columns entity behaviors
 * emit.
 *
 * - `timezone` — default `true`: the `timestamps` / `soft_delete` columns
 *   (`created_at`, `updated_at`, `deleted_at`) are `timestamp with time zone`.
 *   `false` makes them `timestamp without time zone`, for a host whose columns
 *   are naive and hold UTC. A behavior's own `options: { timezone }` in an
 *   entity's `behaviors:` list overrides it. Junction and relationship tables
 *   follow it too, for every time column they emit themselves. The rule lives in one place,
 *   `behaviorWithTimezone` in `src/schema/field-timestamp.ts`.
 *
 * `.strict()` — an unknown key under `behaviors:` is an error naming it.
 */
export const BehaviorsConfigSchema = z
  .object({
    timezone: z.boolean().default(true),
  })
  .strict()
  .prefault({});

export type BehaviorsConfig = z.infer<typeof BehaviorsConfigSchema>;

// ============================================================================
// Locations (path + import pairs — the frontend emitter's roots)
// ============================================================================

/** One `locations.<name>` override — either half may be given. */
const LocationSchema = z
  .object({
    path: z.string().optional(),
    import: z.string().optional(),
  })
  .strict();

/**
 * Every location name the generator reads — all three are the frontend
 * emitter's (`src/emitters/frontend/load-context.ts`, which resolves them from
 * the raw config against the defaults it declares). A `locations.<name>` entry
 * overrides a default shallowly, per half.
 *
 * CFG-0 deleted the eight defaults nothing read. ARCH-1 (#682) deleted the next
 * eighteen: the 14 `backend*` layer dirs, whose only reader was `paths.mjs`'s
 * `BACKEND_LAYERS` / `getImportPaths` feeding the deleted `clean` pipeline's
 * templates, and `dbSchemaServer` / `dbSchemaClient` / `dbMigrations` /
 * `dbContextEngine`, which nothing read at all. A name outside this list is an
 * error, not an unused entry.
 */
export const LOCATION_NAMES = [
  'dbEntities',
  'frontendGenerated',
  'frontendCollectionsAuth',
] as const;

export type LocationName = (typeof LOCATION_NAMES)[number];

export const LocationsConfigSchema = z
  .object(
    Object.fromEntries(LOCATION_NAMES.map((name) => [name, LocationSchema.optional()])) as Record<
      LocationName,
      z.ZodOptional<typeof LocationSchema>
    >,
  )
  .strict();

export type LocationsConfig = z.infer<typeof LocationsConfigSchema>;

// ============================================================================
// Dev (`codegen dev`)
// ============================================================================

/** `dev.port` — the app port `codegen dev` probes (`src/cli/commands/dev.ts`). */
export const DevConfigSchema = z
  .object({
    port: z.number().int().positive().optional(),
  })
  .strict();

// ============================================================================
// Subsystems (ADR-008 + ADR-037)
// ============================================================================

/**
 * Every subsystem name `codegen subsystem install` accepts — the `name`s of
 * `SUBSYSTEMS` in `src/cli/shared/subsystem-detect.ts` (a unit test asserts the
 * two agree).
 */
export const SUBSYSTEM_NAMES = [
  'events',
  'jobs',
  'cache',
  'storage',
  'integration',
  'bridge',
  'openapi-config',
  'observability',
  'auth',
  'auth-integrations',
  'identity',
] as const;

/**
 * `subsystems.install` — in `runtime: package` mode the install list IS the
 * record of installed subsystems (ADR-037). Written by
 * `subsystems-install-config.ts`; read by `subsystem-detect.ts`.
 */
export const SubsystemsConfigSchema = z
  .object({
    install: z.array(z.enum(SUBSYSTEM_NAMES)).optional(),
  })
  .strict();

/**
 * `identity:` (ID-1) — written by `subsystem install identity`; read by the pattern-stack composition's `requester`
 * system. Each value names a row in its registry (`runtime/subsystems/identity/`), and the enums are those registries'
 * name lists, so a value with no row is refused here, naming the rows.
 */
export const IdentityConfigSchema = z
  .object({
    workspace_from: z.enum(WORKSPACE_SOURCE_NAMES).default(IDENTITY_DEFAULTS.workspace_from),
    requester: z
      .object({
        resolver: z.enum(REQUESTER_RESOLVER_NAMES).default(IDENTITY_DEFAULTS.requester.resolver),
        cache: z.enum(REQUESTER_CACHE_NAMES).default(IDENTITY_DEFAULTS.requester.cache),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type IdentityConfig = z.infer<typeof IdentityConfigSchema>;

/** `multi_tenant` + a `backend` enum — the shape every durable subsystem shares. */
const drizzleOrMemory = z.enum(['drizzle', 'memory']);

/**
 * `events:` — written by `templates/subsystem/events-config/`; read by
 * `subsystem-barrel-generator.ts` (`EventsModule.forRoot`), `subsystem-detect.ts`
 * (`backend`) and `events-scaffold-locals.ts` (`multi_tenant`).
 */
export const EventsConfigSchema = z
  .object({
    backend: drizzleOrMemory.optional(),
    multi_tenant: z.boolean().optional(),
    extensions: z
      .object({
        drizzle: z
          .object({
            /** LISTEN-NOTIFY-1 — `EventsModule.forRoot({ listenNotify })`. */
            listen_notify: z.boolean().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * One `jobs.pools.<name>` entry (JOBS-3): a pool is a `@pattern-stack/jobs` limiter of that name, and
 * `concurrency` is its `inFlight`. A job's step names its pool as `step({ limiter: '<name>' })`; a step naming a pool
 * with no entry stops the boot. Priority is a pool of its own (codegen-targets d36).
 */
/** A key JOBS-3 removed, declared so the error names it and what replaces it (as `generate.analytics` does). */
const removedJobsKey = (key: string, instead: string) =>
  z.never({ error: `'${key}' was removed by JOBS-3 (@pattern-stack/jobs) — ${instead}; see docs/MIGRATION-jobs-engine.md` }).optional();

const JobsPoolSchema = z
  .object({
    concurrency: z.number().int().positive(),
    description: z.string().optional(),
    queue: removedJobsKey('jobs.pools.<name>.queue', 'a pool is a limiter now, named by the pool key alone'),
    reserved: removedJobsKey('jobs.pools.<name>.reserved', 'there are no framework-reserved pools'),
  })
  .strict();

/**
 * `jobs:` (JOBS-3) — `@pattern-stack/jobs` run in process. Written by `templates/subsystem/jobs-config/`; read by
 * `subsystem-barrel-generator.ts` (`JobsEngineModule.forRoot`), `app-config-generator.ts` (`jobLimiters`,
 * `jobsEngineOptions`) and `jobs-scaffold-locals.ts`.
 *
 * - `worker_mode`: `embedded` (default: the HTTP process runs the executor) or `standalone` (`src/worker.ts` runs it;
 *   the HTTP process only starts runs, which the worker's open-run sweep finds).
 * - `pools`: the limiters steps name, keyed by name.
 * - `poll_interval_ms`, `open_sweep_every`, `version_grace_ms`: the in-process executor's poll, how many polls
 *   between open-run sweeps, and the drain window a version bump gives the old version's open runs (set it above a
 *   deploy's length when replicas roll).
 * - `lease_ttl_ms` (J-1): how long a run's advance lease and a chunk's claim live without a heartbeat, so how long a
 *   run a crashed process held waits before another process resumes it. Default 60 s.
 * - Under `target.wiring: pattern-stack` `worker_mode` is not read: each process's `JOBS_WORKER` setting says whether it
 *   runs the executor (J-1).
 * - A run's tenant is the start's (`JobStarter.start({ tenantId })`; the bridge passes the event's), so there is no
 *   `multi_tenant` key.
 * - `providers` (J-3 §1.7): the model providers agent steps call. Each one's rate is a setting
 *   (`JOBS_MODEL_<PROVIDER>_CALLS_PER_MINUTE`), read by its `model.<provider>` limiter, and listing any adds the
 *   per-run spend ceiling (`JOBS_MAX_USD_PER_RUN`). A new provider is a config line, never code.
 */
export const JobsConfigSchema = z
  .object({
    multi_tenant: removedJobsKey('jobs.multi_tenant', "a run's tenant is what the caller passes to JobStarter.start (the bridge passes the event's), else the requester's; delete the key"),
    worker_mode: z.enum(['embedded', 'standalone']).default('embedded'),
    pools: z.record(z.string(), JobsPoolSchema).optional(),
    poll_interval_ms: z.number().int().positive().optional(),
    open_sweep_every: z.number().int().positive().optional(),
    version_grace_ms: z.number().int().nonnegative().optional(),
    lease_ttl_ms: z.number().int().positive().optional(),
    // J-3 §1.7: the model providers agent steps call (`anthropic`, `openai`). Each is a `model.<provider>` limiter
    // whose rate is the setting `JOBS_MODEL_<PROVIDER>_CALLS_PER_MINUTE`; listing any adds `JOBS_MAX_USD_PER_RUN`.
    providers: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/, { error: 'a provider is a lowercase slug (anthropic)' })).optional(),
    backend: removedJobsKey('jobs.backend', "the store is always the app's Postgres; delete the key"),
    extensions: removedJobsKey('jobs.extensions', 'use poll_interval_ms / open_sweep_every; there is no BullMQ or LISTEN option'),
    worker_pools: removedJobsKey('jobs.worker_pools', 'every executor runs every pool; delete the key'),
    all_pools: removedJobsKey('jobs.all_pools', 'every executor runs every pool; delete the key'),
  })
  .strict();

/**
 * `bridge:` — written by `templates/subsystem/bridge-config/`; read by
 * `subsystem-barrel-generator.ts`, `bridge-scaffold-locals.ts`,
 * `subsystem-detect.ts`.
 */
export const BridgeConfigSchema = z
  .object({
    backend: drizzleOrMemory.optional(),
    multi_tenant: z.boolean().optional(),
  })
  .strict();

/**
 * `integration:` — written by `templates/subsystem/integration-config/`; read
 * by `subsystem-barrel-generator.ts` (`IntegrationModule.forRoot`, including
 * `differ`), `integration-scaffold-locals.ts`, `subsystem-detect.ts`.
 */
export const IntegrationConfigSchema = z
  .object({
    backend: drizzleOrMemory.optional(),
    multi_tenant: z.boolean().optional(),
    /** DIFFER-UNIGNORE — field names added to / removed from the default ignore list. */
    differ: z
      .object({
        ignore: z.array(z.string()).optional(),
        unignore: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * `observability:` — written by `templates/subsystem/observability-config/`;
 * read by `subsystem-barrel-generator.ts`, which passes an enabled reporter
 * verbatim as `ObservabilityModuleOptions.reporters` (camelCase keys).
 */
export const ObservabilityConfigSchema = z
  .object({
    reporters: z
      .object({
        bridgeMetrics: z
          .object({
            enabled: z.boolean(),
            intervalMs: z.number().int().positive().optional(),
            windowHours: z.number().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * `openapi:` — written by `templates/subsystem/openapi-config/`; parsed with
 * its defaults and emitted into `<generated>/app-config.ts` (`openapiConfig`,
 * CFG-1) by `app-config-generator.ts`, which the generated `main.ts` (and the
 * `project upgrade-openapi` block) import. The defaults live here, once.
 */
export const OpenApiConfigSchema = z
  .object({
    /** Master switch: `false` ⇒ no `/docs`, no `<path>-json`. */
    enabled: z.boolean().default(false),
    /** Swagger UI mount point; the JSON document is served at `<path>-json`. */
    // The page's files and the document (`<path>-json`) are addressed from it, so a slash at its end leads nowhere.
    path: z
      .string()
      .regex(/[^/]$/, { error: 'openapi.path must not be `/` or end in `/`: write it as `/docs`' })
      .default('/docs'),
    title: z.string().default('API'),
    version: z.string().default('0.0.0'),
    description: z.string().optional(),
    /** `bearer` ⇒ `DocumentBuilder.addBearerAuth()`. */
    auth: z.enum(['bearer', 'none']).default('bearer'),
  })
  .strict();

/** `cache:` — `backend` only, read by `subsystem-detect.ts`. */
export const CacheConfigSchema = z
  .object({ backend: drizzleOrMemory.optional() })
  .strict();

/** `storage:` — `backend` only, read by `subsystem-detect.ts`. */
export const StorageConfigSchema = z
  .object({ backend: z.enum(['local', 'memory']).optional() })
  .strict();

// ============================================================================
// The whole file
// ============================================================================

/**
 * `codegen.config.yaml`, whole. Parsed once per process by
 * `src/config/project-config.ts`; every reader — the CLI context, the `.mjs`
 * helpers, the hygen prompts — receives the parsed object and nothing reads the
 * raw YAML (CFG-0, #640).
 *
 * `.strict()` at the top level: an unknown block is an error naming it.
 * Blocks with defaults are always populated after parse; the subsystem blocks
 * stay absent until their subsystem is installed.
 *
 * The object itself — its `.shape` is what the census and the loader's
 * unknown-key hint read. {@link CodegenConfigSchema} adds the defaults that
 * depend on another block.
 */
export const CodegenConfigObjectSchema = z
  .object({
    runtime: RuntimeModeSchema,
    target: TargetConfigSchema.default(DEFAULT_TARGET),
    paths: ResolvedPathsSchema.prefault({}),
    generate: GenerateConfigSchema.prefault({}),
    patterns: PatternsConfigSchema,
    locations: LocationsConfigSchema.optional(),
    frontend: FrontendConfigSchema,
    auth: AuthConfigSchema,
    access: AccessConfigSchema.optional(),
    contexts: ContextsConfigSchema.optional(),
    tenancy: TenancyConfigSchema,
    tables: TablesConfigSchema,
    behaviors: BehaviorsConfigSchema,
    dev: DevConfigSchema.optional(),
    subsystems: SubsystemsConfigSchema.optional(),
    events: EventsConfigSchema.optional(),
    jobs: JobsConfigSchema.optional(),
    bridge: BridgeConfigSchema.optional(),
    integration: IntegrationConfigSchema.optional(),
    identity: IdentityConfigSchema.optional(),
    observability: ObservabilityConfigSchema.optional(),
    openapi: OpenApiConfigSchema.optional(),
    cache: CacheConfigSchema.optional(),
    storage: StorageConfigSchema.optional(),
  })
  .strict();

/**
 * Fill the top-level defaults that derive from another block: `patterns`
 * from the resolved `paths.backend_src` (PATH-1, #645).
 */
export function resolveConfigDefaults(config: z.output<typeof CodegenConfigObjectSchema>) {
  return {
    ...config,
    patterns: config.patterns ?? [underBackendSrc(config.paths.backend_src, "patterns/*.pattern.ts")],
  };
}

/** `codegen.config.yaml` as every reader sees it: every default resolved. */
export const CodegenConfigSchema = CodegenConfigObjectSchema.superRefine((config, ctx) => {
  // ADR-051: a way in the target can't have is refused, naming the ones that can.
  for (const { key, message } of unsupportedWaysIn(config)) ctx.addIssue({ code: 'custom', path: ['generate', key], message });
}).transform(resolveConfigDefaults);

/** The parsed file: defaults applied. */
export type CodegenConfig = z.infer<typeof CodegenConfigSchema>;
