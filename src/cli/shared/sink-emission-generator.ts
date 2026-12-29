/**
 * Default `IIntegrationSink` emitter — TWO-FILE SEAM (#491, RFC-0002 §4, Track D · E1).
 *
 * ## Two-file seam design (Shape C — tsc-verified, TS 6.0.3 --strict, probe_BConly.ts)
 *
 * Per (surface, entity-with-`surface:` + `pattern: Integrated`), emits:
 *   1. **`<entity>.sink.generated.ts`** — `@generated` (regenerated via `writeIfChanged`).
 *      Carries two STANDALONE DEFAULT FUNCTIONS at CONCRETE projection/write types
 *      (`default<E>BuildWrite` / `default<E>ToCanonicalView`) and an abstract base class
 *      (`<Entity>SinkBase<TCanonical = <E>IntegrationProjection>`) with three CONCRETE
 *      protocol methods and two ABSTRACT seams. A YAML field change reflows the mapping
 *      here on every run — the central acceptance gain over emit-once.
 *   2. **`<entity>.sink.ts`** — emit-once (`existsSync`-skip), the author subclass
 *      `class <Entity>Sink extends <Entity>SinkBase` with the two one-line seam wirings.
 *      Regen never touches it; author overrides survive. Keeps the class name +
 *      import path the assembly binding already uses.
 *
 * ## Why Shape C (the generic/cast trilemma — RESOLVED)
 *
 * RFC-0002 §4 describes the trilemma; `src/__tests__/cli/sink-widened-canonical.gate.test.ts`
 * (§3b gate) runs `tsc --noEmit` on the emitted base + widened + projection-default subclasses
 * to prove it compiles cast-free on every CI run. Shape A fails TS2322; Shape C compiles:
 *   - Shape A FAILS — a generic base with a default-bodied seam typed `TCanonical` is
 *     TS2322: the literal `{…projection…}` is not assignable to `TCanonical` when
 *     the subclass widens it to an unrelated canonical type.
 *   - Shape C COMPILES CAST-FREE — abstract seams on the base (no body → no TS2322),
 *     the mechanical default bodies in STANDALONE FUNCTIONS at the CONCRETE types
 *     (literal IS the return type, no cast), and the projection-default subclass
 *     wires the defaults in one line each.
 *
 * ## The four author seams and how each survives regen
 *
 * | # | Seam | Survives regen because… |
 * |---|---|---|
 * | 1 | Canonical widening | type-arg lives in the emit-once subclass (`extends <E>SinkBase<YourCanonical>`) |
 * | 2 | FK activation | override `buildWrite` in the subclass, replacing the default wiring |
 * | 3 | Typed-json narrowing | override `toCanonicalView` in the subclass |
 * | 4 | Null-coercion on widen | same `toCanonicalView` override; TS forces the choice |
 *
 * ## `write` object (SEAM #2)
 *
 * Built by explicit field enumeration so it type-checks against `<Entity>IntegrationWrite`
 * with no spread/cast:
 *   - `externalId` — always present.
 *   - copy-through fields (`copyThroughFields` — post-exclusion), one `<f>: record.<f>` each
 *     (`userId`, if declared, is just another copy-through field — `record.userId`).
 *   - FK external join-keys — emitted as `<writeKey>: null` + SEAM comment. The
 *     projection-default canonical has no external-key member; null is write-safe (the
 *     repo's `!== null` guard skips it, `integrated-entity-repository.ts:118-120`). Replace
 *     `null` with `record.<writeKey>` in a subclass `buildWrite` override after widening.
 *
 * ## Find-side reshaping (SEAM #3/#4) — #488
 *
 * `default<E>ToCanonicalView` returns an EXPLICIT projection → canonical view. Every field
 * is a BARE passthrough (`<f>: row.<f>`) — no `??` coercion and no `as` cast:
 *   - Bare passthrough PRESERVES `null` so the orchestrator's `DeepEqualDiffer` converges
 *     to noop (`null ≠ ''`; a `?? ''` coercion would make a legitimately-null column diff
 *     false → spurious upsert).
 *   - `type: json` columns pass through at `unknown` — a typed cast is the SEAM #3
 *     author override (`toCanonicalView` in the subclass, surfaced as a compile error on widen).
 *   - Find view uses `viewCopyThroughFields` (FULL projection incl. excluded fields) per
 *     #490 Gate 2.5: exclusion is write-surface-only. The view is knob-independent.
 *
 * AUTHOR SEAM (override `toCanonicalView` in the subclass):
 *   - Typed-json narrowing (`unknown → MyType[]`) — no cast-free generator solution.
 *   - ALL null-coercion defaults — added only when a member is widened to non-null.
 *   - External-key reconstruction on the find side (a local `accountId` ≠ `accountExternalId`).
 *   - Dropping local-only projection columns when you widen the canonical.
 *
 * ## `userId` is a plain declared field — read from `record`
 *
 * If the entity has a `user_id` field (declared, or added by `user_tracking`), `userId` is on the
 * projection and the write reads it via `record.userId`, exactly like any other copy-through field.
 * If not, the write object omits `userId` entirely. A user-tracked entity's `userId` names the row's
 * owner, and a record that leaves it out belongs to the user the run is for (`ownerFromRun`, USER-1). (Pre-#528 emit special-cased it as a bare
 * `userId,` shorthand — but the standalone `default<E>BuildWrite(record)` has only `record`
 * in scope, so the shorthand was an undeclared binding → TS18004; the base never compiled.)
 *
 * ## @Injectable() — OMITTED (OQ2 CLOSED, #491)
 *
 * The assembly binds the sink via `useFactory: (repo) => new <E>Sink(repo, '<provider>')`
 * (`assembly-emission-generator.ts:204-206`). NestJS never class-token-instantiates the sink;
 * the decorator is dead under a `useFactory`. Omitted to keep the generated base lean.
 */

import { integrationImportFor, subsystemCoreImport, subsystemsImport, type RuntimeMode } from "./runtime-import";
import type { TargetWiring as Wiring } from "../../targets/apps.js";
import { emittedStem } from '../../config/file-naming.js';
import type { Comparison } from '../../../runtime/subsystems/integration/integration-field-diff.protocol.js';
import type { TimeValue } from '../../schema/field-time.js';

// ============================================================================
// Input
// ============================================================================

/** One copy-through scalar column on the integration write/projection surface.
 *  Mirrors `buildIntegrationSurface().writeFields` in the backend
 *  prompt-extension: `camelName` + nullable-aware `tsType`. */
export interface SinkCopyThroughField {
  /** camelCase column name (e.g. `email`, `userId`). */
  camelName: string;
  /** nullable-aware TS type (`string`, `string | null`, `Date`, …). Carried for
   *  parity with the repo template; the sink body itself does not re-type it. */
  tsType: string;
  /** The column's `time` (DATE-1). The sink checks each `day` it writes. */
  time: TimeValue | null;
}

/** One external FK join-key on the integration write surface. Mirrors
 *  `buildIntegrationSurface().writeFkFields`: `<relationKey>ExternalId`,
 *  always `string | null`. Emitted as `<writeKey>: null` in the base default
 *  function; the author overrides `buildWrite` in the subclass to activate it
 *  after widening `<Entity>Canonical` (RFC-0004 / #489 track canonical ownership). */
export interface SinkFkExternalKey {
  /** Write-surface key name, e.g. `accountExternalId`. */
  writeKey: string;
}

/** One key of the record and how a sync compares it (`src/derived/integration/compares.ts`). */
export interface SinkCompare {
  camelName: string;
  comparison: Comparison;
}

/** Pure input for {@link generateSinkBase} / {@link generateSinkSubclass}.
 *  The caller (E2) derives this from the entity definition + locations config;
 *  nothing here is path-computed inside the emitter. */
export interface SinkEmitInput {
  /** Entity name, snake_case singular (`contact`). For messages only. */
  entityName: string;
  /** PascalCase entity class (`Contact`). Drives the sink + type names. */
  entityClass: string;
  /** Surface tag (`crm`). For the doc banner only. */
  surface: string;
  /** Resolved pattern name. MUST be `Integrated` or the emitter throws. */
  pattern: string;
  /** Bare provider slug bound at construction (`google`, `hubspot`). */
  provider: string;
  /** Copy-through scalar columns for the WRITE OBJECT — the entity's `fields:`
   *  block with FK columns AND any `integration.sink.exclude_fields` entries
   *  removed, exactly as the repo template's `writeFields` after #490 exclusion.
   *  Excluded fields are absent here (no-clobber: the repo never writes them on
   *  upsert) but ARE still present in `viewCopyThroughFields` (the find view
   *  enumerates the full projection so the canonical type-checks). */
  copyThroughFields: SinkCopyThroughField[];
  /** Copy-through scalar columns for the FIND VIEW — the entity's `fields:` block
   *  with FK columns excluded but `integration.sink.exclude_fields` entries kept.
   *  Enumerated as bare passthroughs in `default<E>ToCanonicalView` so the view
   *  satisfies the projection-default canonical (TS requires all members; excluded
   *  fields stay in the projection type). `compares` names them `not_compared`.
   *
   *  When omitted (callers that predate #490 or pass only `copyThroughFields`),
   *  falls back to `copyThroughFields` for backward-compat (no regression for
   *  entities without `exclude_fields`). */
  viewCopyThroughFields?: SinkCopyThroughField[];
  /** External FK join-keys — one per belongs_to, exactly as the repo template's
   *  `writeFkFields`. */
  fkExternalKeys: SinkFkExternalKey[];
  /** Local FK columns the write carries as given — one per `belongs_to` whose parent is not integrated, named by its
   *  local id (docs/specs/integration-local-parent-keys.md). Emitted as `<column>: record.<column>`: the canonical
   *  already carries the column (`localFkColumns`), so there is no seam. */
  localFkWrites: Array<{ camelName: string }>;
  /** USER-1: the entity is user-tracked and its write names the owner as `userId`; the sink fills in the run's user for a
   *  record that leaves it out. */
  ownerFromRun: boolean;
  /** Module specifier the generated repo + projection + write types import
   *  from (e.g. `../../../crm/contacts/contact.repository`). Caller-computed. */
  repoImportSpecifier: string;
  /** Runtime mode (ADR-037) — selects the `IIntegrationSink` import specifier.
   *  Defaults to `package` when omitted. */
  mode?: RuntimeMode;
  /** Whether the entity declares `timestamps` behavior (`created_at`/`updated_at`
   *  columns). When true, the find-side view enumerates `createdAt`/`updatedAt`
   *  as bare passthroughs — required because the projection-default canonical
   *  (`<E>IntegrationProjection`) includes timestamps and TS requires all members.
   *  Sourced from the same `hasTimestamps` flag the template uses
   *  (`prompt-extension.js:1108`). Defaults to false when omitted. */
  hasTimestamps?: boolean;
  /** Local FK column camelNames carried on the projection (e.g. `accountId`
   *  for a `belongs_to(account)` with `foreign_key: account_id`). Enumerated
   *  as bare scalar passthroughs in the find-side view, in projection order
   *  (after copy-through fields, before timestamps). Mirrors `belongsTo.map(rel
   *  => rel.camelField)` from `projectionFields` in `buildIntegrationSurface`
   *  (`prompt-extension.js:940-943`). Defaults to empty when omitted. */
  localFkColumns?: SinkCopyThroughField[];
  /** Every key of the projection with its comparison (SYNC-DIFF-1): `default<E>Compares`. */
  compares: SinkCompare[];
  /**
   * Resolved delete behavior for the sink BODY (#490).
   *
   * - `'delegate'` — default; emit `return this.repo.softDeleteByExternalId(...)`.
   *   Both `soft` and `tombstone` YAML knob values map here (the distinction is
   *   the REPO config boolean — `softDelete: true/false` — not the sink body).
   * - `'noop'` — emit a silent `return null;` body with a doc comment. The
   *   sink short-circuits; the repo is never called for the delete path.
   *
   * Absent knob defaults to `'delegate'` (preserves today's exact behavior).
   *
   * Default: `'delegate'` when omitted.
   */
  deleteMode?: 'delegate' | 'noop';
  /** `target.wiring` (S-3): under pattern-stack the base imports `IIntegrationSink` from the Nest-free entry. */
  wiring?: Wiring;
}

// ============================================================================
// Names
// ============================================================================

interface SinkNames {
  sinkClass: string;       // ContactSink
  sinkBaseClass: string;   // ContactSinkBase
  repoClass: string;       // ContactRepository
  projectionType: string;  // ContactIntegrationProjection
  writeType: string;       // ContactIntegrationWrite
  defaultBuildWrite: string;      // defaultContactBuildWrite
  defaultToCanonicalView: string; // defaultContactToCanonicalView
  defaultCompares: string;        // defaultContactCompares
}

function sinkNames(entityClass: string): SinkNames {
  return {
    sinkClass: `${entityClass}Sink`,
    sinkBaseClass: `${entityClass}SinkBase`,
    repoClass: `${entityClass}Repository`,
    projectionType: `${entityClass}IntegrationProjection`,
    writeType: `${entityClass}IntegrationWrite`,
    defaultBuildWrite: `default${entityClass}BuildWrite`,
    defaultToCanonicalView: `default${entityClass}ToCanonicalView`,
    defaultCompares: `default${entityClass}Compares`,
  };
}

// ============================================================================
// Shared validation
// ============================================================================

function assertIntegrated(input: SinkEmitInput): void {
  if (input.pattern !== "Integrated") {
    throw new Error(
      `cannot emit default integration sink for entity '${input.entityName}': ` +
        `it is 'pattern: ${input.pattern}', but the default sink is emittable ` +
        `only for 'pattern: Integrated' entities (the only family with the ` +
        `integrationUpsertOne / findByExternalIdProjected projection path). ` +
        `Add 'pattern: Integrated' to the entity or provide a hand-authored sink.`,
    );
  }
}

// ============================================================================
// Shared body builders (reused by both emitters)
// ============================================================================

function buildWriteBodyLines(input: SinkEmitInput, _n: SinkNames): string[] {
  // `userId` is a DECLARED copy-through field carried on the projection — it is
  // read from `record.userId` exactly like every other field. (Earlier emit
  // special-cased it as a bare `userId,` shorthand "sourced from the method
  // param" — but `default<E>BuildWrite(record)` is a standalone function with
  // ONLY `record` in scope, so the shorthand referenced an undeclared binding →
  // TS18004 and the generated base never compiled. Issue #528.)
  const copyThroughLines = input.copyThroughFields.map(
    (f) => `      ${f.camelName}: record.${f.camelName},`,
  );
  const fkLines = input.fkExternalKeys.flatMap((fk) => [
    `      // SEAM (FK external key — null until you widen ${_n.projectionType} to carry \`${fk.writeKey}\`):`,
    `      // Replace null with record.${fk.writeKey} after widening. Write-safe: repo skips null FKs.`,
    `      ${fk.writeKey}: null,`,
  ]);

  const lines: string[] = [
    `      externalId: record.externalId,`,
  ];
  if (copyThroughLines.length > 0) {
    lines.push(
      `      // copy-through fields (one line per \`fields:\` entry):`,
      ...copyThroughLines,
    );
  }
  if (input.localFkWrites.length > 0) {
    lines.push(
      `      // local FK columns (a parent that is not integrated is named by its local id, as the canonical carries it):`,
      ...input.localFkWrites.map((fk) => `      ${fk.camelName}: record.${fk.camelName},`),
    );
  }
  if (fkLines.length > 0) {
    lines.push(
      `      // FK external join-keys (null until canonical widens to carry them):`,
      ...fkLines,
    );
  }
  return lines;
}

function buildFindViewLines(input: SinkEmitInput): string[] {
  // Exclusion (#490): viewCopyThroughFields is the FULL projection copy-through
  // list (no exclude_fields filter). Excluded fields stay in the view as bare
  // passthroughs — the projection type requires them. `compares` names them `not_compared`. Falls back to copyThroughFields
  // when viewCopyThroughFields is absent (pre-#490 callers).
  const viewFields = input.viewCopyThroughFields ?? input.copyThroughFields;
  const lines: string[] = [
    `    id: row.id,`,
    `    externalId: row.externalId,`,
  ];
  for (const f of viewFields) {
    const isJson = f.tsType.startsWith("unknown");
    if (isJson) {
      // SEAM (typed json): `unknown` passes through; typed-narrowing is author-owned.
      // When you widen the canonical to a concrete type (e.g. MyType[]), this line
      // becomes a compile error — that is intentional: no cast-free generator
      // solution exists; you supply the typed narrowing (or a safe runtime guard).
      lines.push(`    // SEAM (typed json — unknown; narrow on canonical widen): ${f.camelName}`);
    }
    lines.push(`    ${f.camelName}: row.${f.camelName},`);
  }
  for (const localFk of input.localFkColumns ?? []) {
    lines.push(`    ${localFk.camelName}: row.${localFk.camelName},`);
  }
  if (input.hasTimestamps) {
    lines.push(`    createdAt: row.createdAt,`);
    lines.push(`    updatedAt: row.updatedAt,`);
  }
  return lines;
}

/** The days the write holds (DATE-1): the sink asks `assertDays` of each. */
function writtenDays(input: SinkEmitInput): string[] {
  return input.copyThroughFields.filter((f) => f.time === "day").map((f) => f.camelName);
}

/**
 * The upsert call: `buildWrite`'s object, its days checked (DATE-1), and for a user-tracked entity the owner the record
 * left out (USER-1).
 */
function buildUpsertLines(input: SinkEmitInput): string {
  const days = writtenDays(input);
  const check = days.length > 0 ? [`assertDays(write, [${days.map((d) => `'${d}'`).join(", ")}]);`] : [];
  if (!input.ownerFromRun) {
    if (check.length === 0) return `const proj = await this.repo.integrationUpsertOne(this.buildWrite(record), this.provider, tx);`;
    return [
      `const write = this.buildWrite(record);`,
      ...check,
      `const proj = await this.repo.integrationUpsertOne(write, this.provider, tx);`,
    ].join("\n    ");
  }
  return [
    `const write = this.buildWrite(record);`,
    ...check,
    `// A record that names no owner belongs to the user this run is for. A run for nobody passes 'system', which the`,
    `// repository refuses by name: such a record has to name its owner.`,
    `const owned = { ...write, userId: write.userId === undefined ? userId : write.userId };`,
    `const proj = await this.repo.integrationUpsertOne(owned, this.provider, tx);`,
  ].join("\n    ");
}

function buildDeleteBody(input: SinkEmitInput): string {
  // softDeleteByExternalId body (#490 delete knob):
  //   'delegate' (default) → repo delegation (unchanged behavior).
  //   'noop'              → silent return null; + comment explains intent.
  if ((input.deleteMode ?? "delegate") === "noop") {
    return [
      `// delete:noop (YAML integration.sink.delete: noop) — tombstone-preserving:`,
      `// an upstream delete signal is a no-op here; the repo row is left intact.`,
      `// Returns null → the orchestrator records an audit noop. Override this`,
      `// method in the subclass if you need a log line.`,
      `return null;`,
    ].join("\n    ");
  }
  return `return this.repo.softDeleteByExternalId(externalId, this.provider, tx);`;
}

// ============================================================================
// Emitters
// ============================================================================

/**
 * Emit the `@generated` base file (`<entity>.sink.generated.ts`) — Shape C
 * (probe-proven, cast-free under TS 6.0.3 `--strict`).
 *
 * Three parts:
 *   1. Standalone `default<E>BuildWrite` / `default<E>ToCanonicalView` functions
 *      at CONCRETE projection/write types — the regenerated home of the #487 write
 *      body and #488 find view. A YAML field change reflows here on every run.
 *   2. `abstract class <Entity>SinkBase<TCanonical = <Entity>IntegrationProjection>
 *      implements IIntegrationSink<TCanonical>` — three CONCRETE methods (provider
 *      assert, repo delegation, #490 knob-driven delete), two `protected abstract`
 *      seams (`buildWrite` / `toCanonicalView`). No `@Injectable()` (OQ2 CLOSED).
 *      No `extends` bound (an `extends <E>IntegrationProjection` bound rejects a
 *      widened canonical that drops a projection column).
 *
 * Callers: `emitAdapters` in `adapter-emission-generator.ts` (always regenerates
 * via `writeIfChanged` — no existsSync gate on the base file).
 */
export function generateSinkBase(input: SinkEmitInput): string {
  assertIntegrated(input);

  const n = sinkNames(input.entityClass);
  const writeBodyLines = buildWriteBodyLines(input, n);
  const writeBody = writeBodyLines.join("\n");

  const findViewLines = buildFindViewLines(input);
  const findViewBody = findViewLines.map((l) => `  ${l}`).join("\n");

  const compareLines = input.compares.map((c) => `  ${c.camelName}: '${c.comparison}',`).join("\n");

  const deleteBody = buildDeleteBody(input);
  const upsertBody = buildUpsertLines(input);
  // Both writes always declare `tx`: the runner reads a method's parameter count to see whether it takes one (SYNC-TX-1).
  const deleteTx = (input.deleteMode ?? "delegate") === "noop" ? "_tx" : "tx";

  const banner =
    `// @generated by @pattern-stack/codegen from definitions entity '${input.entityName}' ` +
    `(surface: ${input.surface}) — DO NOT EDIT.\n` +
    `// Hand edits are overwritten on re-emit. Regenerate with \`bun run codegen\`.\n` +
    `//\n` +
    `// Two-file seam (Shape C, #491, RFC-0002 §4):\n` +
    `//   THIS FILE  — @generated base: two standalone default functions at concrete types\n` +
    `//                + abstract class ${n.sinkBaseClass}<TCanonical>.\n` +
    `//                A YAML field change reflows the mapping here on every run.\n` +
    `//   ${input.entityName}.sink.ts — emit-once subclass: \`class ${n.sinkClass} extends ${n.sinkBaseClass}\`\n` +
    `//                with the two one-line seam wirings. Author overrides survive regen.\n` +
    `//\n` +
    `// SEAM #1 (canonical widening): change \`extends ${n.sinkBaseClass}\` →\n` +
    `//   \`extends ${n.sinkBaseClass}<YourCanonical>\` in the subclass, and name its keys in \`compares\`.\n` +
    `// SEAM #2 (FK activation): override \`buildWrite\` in the subclass.\n` +
    `//   Replace \`${n.defaultBuildWrite}(record)\` with your body that sets\n` +
    `//   \`<writeKey>: record.<writeKey>\` after widening the canonical to carry it.\n` +
    `// SEAM #3/#4 (typed-json narrow / null-coerce on widen): override \`toCanonicalView\`.\n` +
    `//   The bare passthrough preserves null (diff-soundness); coerce only on canonical widen.`;

  const integrationEntry = integrationImportFor(input.wiring ?? "nest", input.mode ?? "package");
  // A sink with no day has no call and no import.
  const daysImport = writtenDays(input).length > 0 ? `\nimport { assertDays } from '${integrationEntry}';` : "";

  return `${banner}
import type { Compares, DrizzleTx, IIntegrationSink } from '${integrationEntry}';${daysImport}
import {
  ${n.repoClass},
  type ${n.projectionType},
  type ${n.writeType},
} from '${input.repoImportSpecifier}';

// Standalone default functions at CONCRETE projection/write types — the literal IS the
// return type, so NO cast is needed (this is what dodges the TS2322 of a generic default
// body). The regenerated home of the #487 write body and #488 find view.
// Override these in the emit-once subclass via buildWrite / toCanonicalView.
export function ${n.defaultBuildWrite}(record: ${n.projectionType}): ${n.writeType} {
  return {
${writeBody}
  };
}

export function ${n.defaultToCanonicalView}(row: ${n.projectionType}): ${n.projectionType} {
  // BARE passthrough — preserves null so the orchestrator's DeepEqualDiffer converges
  // to noop (null ≠ ''). The projection-default canonical
  // is exactly the projection shape, so bare passthrough type-checks without a cast.
  const view: ${n.projectionType} = {
${findViewBody}
  };
  return view;
}

// What the sync compares (SYNC-DIFF-1): each column written from the record. A widened record names its own keys; to
// keep these and add one: \`readonly compares: Compares<YourCanonical> = { ...${n.defaultCompares}, nickname: 'text' };\`
export const ${n.defaultCompares} = {
${compareLines}
} satisfies Compares<${n.projectionType}>;

// Abstract base — the three IIntegrationSink methods are CONCRETE (machinery: provider
// assert, repo delegation, #490 knob-driven delete). The two protected abstract seams are
// typed at TCanonical with NO body — a default body returning TCanonical would be TS2322
// (Shape A failure — see RFC-0002 §4 and the §3b gate: sink-widened-canonical.gate.test.ts).
// The bodies live in the standalone functions above; the emit-once subclass wires them in one
// line each. ${input.wiring === "pattern-stack" ? "No decorator — the `integrations` module constructs it (S-3)." : "No @Injectable() — the assembly binds via useFactory (OQ2 CLOSED, #491)."}
export abstract class ${n.sinkBaseClass}<TCanonical = ${n.projectionType}>
  implements IIntegrationSink<TCanonical> {
  // No value here: one would compile for any record.
  abstract readonly compares: Compares<TCanonical>;

  constructor(
    protected readonly repo: ${n.repoClass},
    protected readonly provider: string,
  ) {}

  async findByExternalId(userId: string, externalId: string): Promise<TCanonical | null> {
    const row = await this.repo.findByExternalIdProjected(externalId, this.provider);
    if (row === null) return null;
    // The repo lookup is (provider, externalId)-scoped. If your external_id is not
    // globally unique, enforce ownership here (e.g. row.userId === userId).
    return this.toCanonicalView(row);
  }

  async upsertByExternalId(
    userId: string,
    record: TCanonical,
    provider: string,
    tx?: DrizzleTx,
  ): Promise<{ id: string; saved: TCanonical }> {
    if (provider !== this.provider) {
      throw new Error(\`${n.sinkClass}: bound provider '\${this.provider}' != run provider '\${provider}'\`);
    }
    ${upsertBody}
    return { id: proj.id, saved: record };
  }

  async softDeleteByExternalId(_userId: string, externalId: string, ${deleteTx}?: DrizzleTx): Promise<{ id: string } | null> {
    ${deleteBody}
  }

  // ABSTRACT seams (NO body — a default body returning TCanonical is TS2322).
  // The projection-default subclass wires the default functions; a widened
  // subclass reimplements them (FK activation / typed-json narrow / null-coerce).
  protected abstract toCanonicalView(row: ${n.projectionType}): TCanonical;
  protected abstract buildWrite(record: TCanonical): ${n.writeType};
}
`;
}

/**
 * Emit the emit-once subclass file (`<entity>.sink.ts`) — `class <Entity>Sink
 * extends <Entity>SinkBase` with the two one-line seam wirings.
 *
 * NOT an empty body — the seams are `abstract` on the base, so the subclass
 * MUST implement them. The two wirings call the standalone default functions
 * from the `@generated` base file — the mapping reflows there on every run.
 *
 * `existsSync`-skipped by the caller (`emitAdapters`): regen never overwrites
 * this file after the first emit. Author overrides in this file survive regen.
 *
 * How to widen (all four seams):
 *   1. `extends ${EntityName}SinkBase<YourCanonical>` — binds the type param.
 *   2. Override `toCanonicalView` — reshape the projection, narrow json, coerce nulls.
 *   3. Override `buildWrite` — activate FK write keys, pass from your canonical.
 *   4. If needed, override `softDeleteByExternalId` for a log line (the base handles
 *      the delegate/noop knob — override only for extra side effects).
 *
 * You MAY call `default<E>BuildWrite(record)` inside `buildWrite` and spread-then-
 * override a single key — the standalone function is importable for exactly this use.
 */
export function generateSinkSubclass(input: SinkEmitInput): string {
  assertIntegrated(input);

  const n = sinkNames(input.entityClass);

  return `// Emit-once — author-owned. Regen never overwrites this file.
// The mechanical mapping lives in ${input.entityName}.sink.generated.ts and reflows on every
// codegen run (a YAML field change reflows into the @generated base + default functions).
//
// To WIDEN (all four seams — see ${input.entityName}.sink.generated.ts banner for detail):
//   1. Change \`extends ${n.sinkBaseClass}\` → \`extends ${n.sinkBaseClass}<YourCanonical>\`.
//   2. Override \`toCanonicalView\`: reshape projection, narrow typed json, coerce nulls.
//   3. Override \`buildWrite\`: activate FK write keys (\`<writeKey>: record.<writeKey>\`).
//   4. Optionally override \`softDeleteByExternalId\` if you want a log line.
//      (The base handles delegate/noop via the #490 YAML knob — no override needed otherwise.)
//   With 1, give \`compares\` a comparison for each key of your canonical: what is compared is what you write.
// Source: definitions entity '${input.entityName}' (surface: ${input.surface}).
import {
  ${n.sinkBaseClass},
  ${n.defaultToCanonicalView},
  ${n.defaultBuildWrite},
  ${n.defaultCompares},
} from './${emittedStem(input.entityName)}.sink.generated';
import type {
  ${n.projectionType},
  ${n.writeType},
} from '${input.repoImportSpecifier}';

export class ${n.sinkClass} extends ${n.sinkBaseClass} {
  readonly compares = ${n.defaultCompares};

  protected toCanonicalView(row: ${n.projectionType}): ${n.projectionType} {
    return ${n.defaultToCanonicalView}(row);
  }

  protected buildWrite(record: ${n.projectionType}): ${n.writeType} {
    return ${n.defaultBuildWrite}(record);
  }
}
`;
}

