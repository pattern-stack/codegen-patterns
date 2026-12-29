/**
 * Runtime mode resolver — `.mjs` twin of `src/cli/shared/runtime-import.ts`
 * (ADR-037), for the Hygen entity templates that run in a subprocess and can
 * only import plain ESM. Keep the two in sync: both map a runtime mode +
 * logical subpath to the concrete import specifier.
 *
 *   - `package`  → `@pattern-stack/codegen/subsystems` +
 *                  `@pattern-stack/codegen/runtime/<relpath>`.
 *   - `vendored` → `@shared/subsystems/<name>` + `@shared/<relpath>` (the
 *                  convention the entity templates have always emitted).
 *
 * NOT routed through here: consumer-app files the package never owns and that
 * `project init` always scaffolds locally regardless of mode —
 * `@shared/database/*`, `@shared/http/*`, `@shared/openapi`, `@shared/pipes/*`.
 * Those stay `@shared/*` in both modes.
 */

import { loadProjectConfig } from "./project-config.js";

const PACKAGE = "@pattern-stack/codegen";

/**
 * The `runtime` mode of the project at `cwd`, from the parsed config
 * (`project-config.ts`, CFG-0). `package` (ADR-037) when there is no config
 * file; an invalid file throws `CodegenConfigError`.
 * @returns {'package' | 'vendored'}
 */
export function loadRuntimeMode(cwd = process.cwd()) {
  return loadProjectConfig(cwd)?.runtime ?? "package";
}

/**
 * Import specifier for a subsystem barrel.
 * @param {'package' | 'vendored'} mode
 * @param {string} [subsystem] logical subsystem name (`events`, `integration`,
 *   `auth`, …) — selects the vendored per-subsystem barrel; ignored in package
 *   mode (one barrel serves all).
 */
export function subsystemsImport(mode, subsystem) {
  if (mode === "vendored") {
    return subsystem ? `@shared/subsystems/${subsystem}` : "@shared/subsystems";
  }
  return `${PACKAGE}/subsystems`;
}

/**
 * Import specifier for a subsystem's Nest-free entry (PW-0,
 * `runtime/subsystems/<name>/core.ts`). Twin of `subsystemCoreImport` in
 * `runtime-import.ts`.
 * @param {'package' | 'vendored'} mode
 * @param {string} subsystem one of `NEST_FREE_SUBSYSTEMS` (`runtime-import.ts`)
 */
export function subsystemCoreImport(mode, subsystem) {
  return runtimeImport(mode, `subsystems/${subsystem}/core`);
}

/**
 * Import specifier for a non-subsystem runtime file (base-classes, types,
 * constants, helpers). `relpath` is the path under the runtime root WITHOUT a
 * leading slash (e.g. `base-classes/integrated-entity-repository`,
 * `constants/tokens`, `types/drizzle`, `eav-helpers`).
 * @param {'package' | 'vendored'} mode
 * @param {string} relpath
 */
export function runtimeImport(mode, relpath) {
  const clean = String(relpath).replace(/^\/+/, "");
  return mode === "vendored" ? `@shared/${clean}` : `${PACKAGE}/runtime/${clean}`;
}

/**
 * Rewrite a legacy `@shared/<relpath>` specifier to the mode-correct form. Used
 * to convert pattern-library base-class imports (authored as `@shared/...`) to
 * the package form in package mode without duplicating the path in every
 * pattern. A non-`@shared/` specifier (app-defined pattern alias, e.g.
 * `@/patterns/...`) is returned untouched.
 * @param {'package' | 'vendored'} mode
 * @param {string} specifier
 */
export function rewriteSharedImport(mode, specifier) {
  if (mode === "vendored") return specifier;
  if (typeof specifier !== "string" || !specifier.startsWith("@shared/")) {
    return specifier;
  }
  return runtimeImport(mode, specifier.slice("@shared/".length));
}

/**
 * Every mode-resolved runtime import specifier the entity templates emit, as
 * the `*Import` locals `templates/entity/new/prompt.js` passes to them. One
 * table, so the unit tests that render backend bodies use the prompt's
 * values rather than a fallback of their own (#638).
 * @param {'package' | 'vendored'} mode
 */
export function runtimeImportLocals(mode) {
  return {
    // The TYPED_EVENT_BUS *token* specifier (and DrizzleClient token/type
    // below). In `vendored` mode the consumer wires `@shared/*` to the vendored
    // runtime under `src/shared/…` (subsystem barrel at
    // `<subsystems_root>/events/index.ts`). The `TypedEventBus` *class* is the
    // project's generated bus, whose specifier depends on the module folder, so
    // `entity-locals.js` computes it (`typedEventBusImport`, #814).
    eventsTokenImport: subsystemsImport(mode, "events"),
    drizzleTokenImport: runtimeImport(mode, "constants/tokens"),
    // PW-0: the plain errors a generated service throws (`BadRequestError`), on both targets.
    errorsImport: runtimeImport(mode, "errors"),
    // H-1: the generated commands' runtime (refusals, `invokeCommand`), pattern-stack only.
    commandsImport: runtimeImport(mode, "commands"),
    drizzleTypeImport: runtimeImport(mode, "types/drizzle"),
    // ADR-043 §5: use-cases read the acting principal from the ambient
    // RequesterContext (ALS), never from self-asserted request headers.
    tenantContextImport: runtimeImport(mode, "base-classes/tenant-context"),
    // Pagination contract (pagination-by-default) — the ONE envelope of a
    // generated API: the list endpoint and the `queries: search` endpoint both
    // import it from here (#744). ASYMMETRIC by mode:
    //   - package  → `@pattern-stack/codegen/runtime/http/pagination` (Page<T>,
    //     listQuerySchema, resolveListQuery, buildPage, cursor codec).
    //   - vendored → `@shared/http/page` (vendored to `src/shared/http/page.ts`
    //     by project init's VENDORED_RUNTIME_FILES).
    // Unlike most @shared/http/* files (which the package never owns), THIS one
    // IS package-published — the list endpoint is unconditional, so its contract
    // must ship with codegen (package mode) and be vendored (vendored mode).
    paginationImport:
      mode === "vendored" ? "@shared/http/page" : runtimeImport(mode, "http/pagination"),
    // HTTP-1: what a request may hold (`requestSchema`): the controllers' and the commands' inputs.
    requestImport: runtimeImport(mode, "http/request"),
    // PART-4: an owner's create saves each list of its parts through it, so a refusal names the row.
    eachAtImport: runtimeImport(mode, "each-at"),
    customFieldsImport: runtimeImport(mode, "base-classes/custom-fields"),
    customFieldsBodyImport: runtimeImport(mode, "http/custom-fields"),
    queryFieldsImport: runtimeImport(mode, "http/query-fields"),
    // A search's filters by a column whose type has an order: their schema, and their condition.
    rangedImport: runtimeImport(mode, "http/ranged"),
    columnFilterImport: runtimeImport(mode, "base-classes/column-filter"),
    filterRangesImport: runtimeImport(mode, "base-classes/filter-ranges"),
    outputImport: runtimeImport(mode, "http/output"),
    jsonBodyGuardImport: runtimeImport(mode, "http/json-body.guard"),
    // REL-2 (#587): the request-time include-allowlist resolver. Like pagination
    // this one IS package-published (a generated controller always imports it),
    // but unlike pagination the vendored alias matches the runtime filename, so
    // no rename is needed.
    includesImport:
      mode === "vendored" ? "@shared/http/includes" : runtimeImport(mode, "http/includes"),
    // Integration subsystem barrel (ADR-033.1 inline-sync `integration-source`
    // module — emitted only for entities with an inline `detection:` block).
    integrationSubsystemImport: subsystemsImport(mode, "integration"),
    withAnalyticsImport: runtimeImport(mode, "base-classes/with-analytics"),
    // ACCESS-2c-2: `Access`, which a generated service types over the app's own permissions.
    accessImport: runtimeImport(mode, "access/index"),
    integrationUpsertConfigImport: runtimeImport(mode, "base-classes/integration-upsert-config"),
    baseRepositoryImport: runtimeImport(mode, "base-classes/base-repository"),
    // Joined-table inheritance read helpers (RFC-0006, #875): flattenBase, asKind, OrphanBaseError.
    inheritanceImport: runtimeImport(mode, "base-classes/inheritance"),
    // Versions of an entity (VERSION-1): the swap a version's repository returns.
    versionsImport: runtimeImport(mode, "base-classes/versions"),
    eavHelpersImport: runtimeImport(mode, "eav-helpers"),
    zodValidationPipeImport: runtimeImport(mode, "pipes/zod-validation.pipe"),
    // On every generated controller: its routes need somebody signed in.
    signedInGuardImport: runtimeImport(mode, "nest-signed-in.guard"),
    // OpenAPI barrel: the runtime source lives at `runtime/shared/openapi`, but
    // the VENDORED target drops the leading `shared/` (vendored alias is
    // `@shared/openapi`, NOT `@shared/shared/openapi`). Package mode keeps the
    // full runtime relpath.
    openApiImport:
      mode === "vendored" ? "@shared/openapi" : runtimeImport(mode, "shared/openapi"),
  };
}
