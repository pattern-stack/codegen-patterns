/**
 * Runtime import resolver (ADR-037).
 *
 * The single place that decides which copy of the framework runtime generated
 * code imports from. Keyed off the project's `runtime` mode:
 *
 *   - `package`  → `@pattern-stack/codegen/subsystems` (single barrel) +
 *                  `@pattern-stack/codegen/runtime/<relpath>` for non-subsystem
 *                  runtime files (base-classes, types, constants, …).
 *   - `vendored` → the consumer's `@shared/*` aliases (the convention the entity
 *                  templates have always emitted) — `@shared/subsystems/<name>`
 *                  + `@shared/<relpath>`.
 *
 * EVERY hardcoded runtime specifier in the generators routes through here, so
 * the two emission shapes never drift and a new project gets the package model
 * by default. `vendored` mode is byte-for-byte unchanged from the pre-ADR-037
 * emission.
 *
 * NOT routed through here: consumer-app files the package never owns and that
 * `project init` always scaffolds locally regardless of mode —
 * `@shared/database/database.module`, `@shared/connections/*`. Those have no
 * package specifier and stay `@shared/*` in both modes. (`@shared/openapi` is
 * routed: `openApiImport`.)
 */

import type { TargetWiring } from '../../targets/apps.js';

export type RuntimeMode = 'package' | 'vendored';

/** The npm package the runtime is published under. */
const PACKAGE = '@pattern-stack/codegen';

/**
 * Resolve the effective runtime mode from a (possibly partial) project config.
 * Defaults to `package` (ADR-037) when the key is absent or invalid — matching
 * the schema default in `codegen-config.schema.ts`.
 */
export function resolveRuntimeMode(
  config: { runtime?: unknown } | null | undefined,
): RuntimeMode {
  return config?.runtime === 'vendored' ? 'vendored' : 'package';
}

/**
 * Import specifier for the subsystems runtime.
 *
 * In `package` mode every subsystem resolves to the single published barrel
 * (`@pattern-stack/codegen/subsystems`) — the package exposes one `./subsystems`
 * export that re-exports all subsystems. In `vendored` mode each subsystem has
 * its own vendored barrel under `@shared/subsystems/<name>`.
 *
 * @param subsystem logical subsystem name (`events`, `integration`, `auth`, …).
 *   Required for vendored mode (selects the per-subsystem barrel); ignored in
 *   package mode (one barrel serves all).
 */
export function subsystemsImport(mode: RuntimeMode, subsystem?: string): string {
  if (mode === 'vendored') {
    return subsystem ? `@shared/subsystems/${subsystem}` : '@shared/subsystems';
  }
  return `${PACKAGE}/subsystems`;
}

/**
 * Import specifier for a subsystem's Nest-free entry (PW-0): the part of its
 * public API that loads no `@nestjs/*` package (`runtime/subsystems/<name>/core.ts`).
 * Pattern-stack wiring output imports subsystems through this, never through
 * {@link subsystemsImport}, whose barrels re-export the Nest modules.
 *
 * Package mode reaches the file through the package's `./runtime/*` export;
 * vendored mode through the vendored subsystem folder.
 *
 * @param subsystem one of {@link NEST_FREE_SUBSYSTEMS}.
 */
export function subsystemCoreImport(mode: RuntimeMode, subsystem: NestFreeSubsystem): string {
  return runtimeImport(mode, `subsystems/${subsystem}/core`);
}

/**
 * Import specifier for the OpenAPI registry (`runtime/shared/openapi`). Vendored mode drops the leading `shared/`
 * (`@shared/openapi`); package mode keeps the runtime relpath. The twin of `runtimeImportLocals(mode).openApiImport`
 * in `src/config/runtime-mode.mjs`, which the templates print; a test holds the two equal.
 */
export function openApiImport(mode: RuntimeMode): string {
  return mode === 'vendored' ? '@shared/openapi' : `${PACKAGE}/runtime/shared/openapi`;
}

/** The subsystems with a Nest-free entry (`runtime/subsystems/<name>/core.ts`). */
export const NEST_FREE_SUBSYSTEMS = ['events', 'auth', 'integration', 'jobs', 'bridge', 'identity'] as const;
export type NestFreeSubsystem = (typeof NEST_FREE_SUBSYSTEMS)[number];

/** The runtime files a project vendors under another name (`VENDORED_RUNTIME_FILES`); a test holds the two equal. */
const VENDORED_AS: Readonly<Record<string, string>> = { 'http/pagination': 'http/page' };

/**
 * Import specifier for a non-subsystem runtime file — base classes, types,
 * constants, helpers, pipes. `relpath` is the path under the runtime root
 * WITHOUT a leading slash (e.g. `base-classes/integrated-entity-repository`,
 * `constants/tokens`, `types/drizzle`, `eav-helpers`).
 *
 * Package mode resolves it through the package's `./runtime/*` export; vendored
 * mode through the consumer's `@shared/*` alias.
 */
export function runtimeImport(mode: RuntimeMode, relpath: string): string {
  const clean = relpath.replace(/^\/+/, '');
  return mode === 'vendored'
    ? `@shared/${VENDORED_AS[clean] ?? clean}`
    : `${PACKAGE}/runtime/${clean}`;
}

/**
 * The integration subsystem's entry, by `target.wiring` (S-3): the subsystems barrel under nest, the Nest-free
 * `…/integration/core` under pattern-stack (the barrel re-exports the Nest module). The sinks, the change emitter and
 * the adapter scaffold all import it from here.
 */
const INTEGRATION_ENTRY: Readonly<Record<TargetWiring, (mode: RuntimeMode) => string>> = {
  nest: (mode) => subsystemsImport(mode, 'integration'),
  'pattern-stack': (mode) => subsystemCoreImport(mode, 'integration'),
};

export function integrationImportFor(wiring: TargetWiring, mode: RuntimeMode): string {
  return INTEGRATION_ENTRY[wiring](mode);
}
