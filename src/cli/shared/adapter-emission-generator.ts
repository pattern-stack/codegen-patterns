/**
 * Adapter / module / barrel / surface-aggregator emission (RFC-0001 §2 + §4,
 * Track D · D3).
 *
 * Per (provider × surface) — driven by `definitions/providers/*.yaml`
 * `surfaces[]` ∩ the surfaces a `<Surface>Port` package exists for — emits the
 * layer that ties D2's provider modules, C6's `<Surface>Port`, and C7's
 * `IEntityChangeSourceRegistry` together:
 *
 *   src/integrations/<surface>/
 *     adapters/
 *       <provider>/<provider>-<surface>.adapter.ts          SCAFFOLD (emit-once)
 *       <provider>/<provider>-<surface>.adapter.module.ts   @generated (re-emit)
 *       index.ts                                            @generated barrel
 *     <surface>-adapters.tokens.ts                          @generated (minimal — D4 owns full)
 *     <surface>-adapters.module.ts                          @generated aggregator
 *
 * **Surface → port mapping.** A scaffold `implements <Surface>Port`, so a
 * surface is only emittable once its surface package exists (Track C). Today
 * only `crm` (CrmPort, C6) does; a provider serving `calendar`/`mail`/etc. is
 * recorded in `skippedSurfaces` with a clear reason until that surface's
 * package lands. This is the deliberate seam, not an omission.
 *
 * **Emit-once.** The adapter scaffold carries a `// <CODEGEN-SCAFFOLD-V1>`
 * sentinel; on re-emit an existing scaffold is detected and skipped
 * (author-owned). Everything else is fully codegen-owned and re-emitted
 * byte-identically (RFC-0001 §2 idempotency).
 *
 * **D4 boundary.** The registry tokens' full contract (multi-injection
 * semantics, the AdapterContribution fold, per-consumer typed views, removal of
 * ADR-033.2 tuples) is Track D · D4. D3 emits a *minimal* tokens file so the
 * modules compile and notes D4 owns the finalized contract — it does not pull
 * D4 forward.
 */

import type { SinkDelete } from '../../derived/integration/sink-delete.js';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { generating, SCAFFOLD_SENTINEL, writeGeneratedFile, writeGeneratedFileIfChanged } from "../../utils/generated-file";
import { relativeImport } from "../../utils/import-path.js";
import { TIME_VALUES, timeValueOf } from "../../schema/field-time.js";
import { adapterScaffoldFile, providerFactoryFile } from "../../config/integration-layout.js";
import { type ActiveProviderDefinition, isActiveProvider, parseImportRef, type ProviderDefinition } from "../../schema/provider-definition.schema";
import type { LoadedProvider } from "../../parser/validate-providers";
import { isDivisibleCursor } from "../../../runtime/subsystems/integration";
import type {
  DetectionConfig,
  ResolvedFilter,
} from "../../../runtime/subsystems/integration";
import { providerConstantCase, providerPascalCase } from "./provider-module-generator";
import { generateChangeEmitter } from "./change-emitter-emission-generator";
import { generateSinkBase, generateSinkSubclass, type SinkCompare, type SinkEmitInput } from "./sink-emission-generator";
import { comparisonOf, type RecordPart } from "../../derived/integration/compares";
import { externalIdKeyOf, type ParentDefinition, parentKeyOf } from "../../derived/integration/parent-keys.js";
import {
  generateAssemblyModule,
  generateIntegrationAggregator,
  generateIntegrationTokens,
  resolveEntityModuleImports,
  toImportSpecifier,
  type IntegrationAssemblyEntry,
  type IntegrationTokenEntry,
} from "./assembly-emission-generator";
import { integrationImportFor, subsystemCoreImport, subsystemsImport, type RuntimeMode } from "./runtime-import";
import type { TargetWiring } from "../../targets/apps.js";
import { camelCase, emittedStem, pascalCase } from '../../config/file-naming.js';
import { inheritsOf } from "../../schema/inheritance.js";
import { memberTenantColumn, resolveTenancy, type TenantScopedDeclaration } from '../../schema/tenancy.js';
import { fieldsWithUserColumn, userColumnOf } from '../../schema/user-column.js';
import {
  fieldColumnNullable,
  foreignKeyColumnNullable,
  type FieldNullabilityDeclaration,
} from "../../schema/field-nullability";
import { composePatterns, declaredPatternNames, getPattern } from "../../patterns/index.js";
import { holdsKey } from "../../schema/relationship-kinds.js";

// ============================================================================
// Surface registry — which surfaces have an emittable <Surface>Port package
// ============================================================================

interface L2PortSpec {
  /** Property name on the port (`fields`). */
  prop: string;
  /** Port interface type (`IFieldDefinitionReader`). */
  type: string;
  /** Stub method name (`list`). */
  method: string;
  /** Stub method parameter list, args underscore-prefixed (`(_integrationId, _entity)`). */
  params: string;
  /** Matching `CrmCapabilities` flag (`fieldDefinitions`). */
  capFlag: string;
}

interface SurfaceSpec {
  /** Package the port + vocab come from. */
  packageName: string;
  /** Composing port type (`CrmPort`). */
  portType: string;
  /** Capabilities type (`CrmCapabilities`). */
  capabilitiesType: string;
  /** Empty-capabilities const (`NO_CRM_CAPABILITIES`). */
  noCapsConst: string;
  /** L2 ports the adapter implements (stubbed). */
  l2Ports: L2PortSpec[];
  /**
   * Interaction surfaces (mail/calendar/transcript/messaging), whose reads go through the `IncrementalRead`
   * enumerate/hydrate primitive (RFC-0003): the entities the package has a `Canonical<Entity>` type for. The scaffold
   * emits a per-entity `IncrementalReadBase<Canonical<Entity>, ResolvedFilter[]>` subclass and registers it in
   * `changeSources`; an entity by another name gets its `Canonical<Entity>` in the scaffold, for the author to fill.
   * Absent (`crm`: field-reader model, no single canonical `T`): the empty author-filled `changeSources` seam.
   */
  readPrimitive?: readonly string[];
  /**
   * The entities whose `Canonical<Entity>` carries a mark of being deleted: the field that holds it. The scaffold of
   * such an entity writes `isDeleted`.
   */
  deletedMark?: Readonly<Record<string, string>>;
}

/**
 * Known surfaces. Extend as Track C ships more surface packages (mail,
 * calendar, transcript, …). A provider surface absent here is skipped.
 */
export const SURFACE_REGISTRY: Record<string, SurfaceSpec> = {
  crm: {
    packageName: "@pattern-stack/codegen-crm",
    portType: "CrmPort",
    capabilitiesType: "CrmCapabilities",
    noCapsConst: "NO_CRM_CAPABILITIES",
    l2Ports: [
      {
        prop: "fields",
        type: "IFieldDefinitionReader",
        method: "list",
        params: "(_integrationId, _entity)",
        capFlag: "fieldDefinitions",
      },
      {
        prop: "picklists",
        type: "IPicklistReader",
        method: "values",
        params: "(_integrationId, _entity, _fieldId)",
        capFlag: "picklists",
      },
      {
        prop: "associations",
        type: "IAssociationReader",
        method: "list",
        params: "(_integrationId, _fromEntity, _fromId, _toEntity)",
        capFlag: "associations",
      },
    ],
  },
  // Interaction surfaces (#416) are incremental-read with no L2 sub-ports — the
  // port composes L1 (auth + sources) + a capabilities descriptor whose only
  // field is `entities`; reads go through the change-source registry. So
  // `l2Ports: []` and the scaffold emits no L2 readers/stubs/capability flags.
  calendar: {
    packageName: "@pattern-stack/codegen-calendar",
    portType: "CalendarPort",
    capabilitiesType: "CalendarCapabilities",
    noCapsConst: "NO_CALENDAR_CAPABILITIES",
    l2Ports: [],
    readPrimitive: ["meeting"],
  },
  mail: {
    packageName: "@pattern-stack/codegen-mail",
    portType: "MailPort",
    capabilitiesType: "MailCapabilities",
    noCapsConst: "NO_MAIL_CAPABILITIES",
    l2Ports: [],
    readPrimitive: ["email"],
  },
  transcript: {
    packageName: "@pattern-stack/codegen-transcript",
    portType: "TranscriptPort",
    capabilitiesType: "TranscriptCapabilities",
    noCapsConst: "NO_TRANSCRIPT_CAPABILITIES",
    l2Ports: [],
    readPrimitive: ["transcript"],
  },
  // messaging (swe-brain ADR-0008) — interaction surface like transcript: the
  // adapter contributes per-entity change sources for `channel` + `message`
  // (`conversation` is domain-derived by segmentation, not vendor-read). The
  // capability descriptor adds an optional `canWrite` flag for the bot-user write
  // path, which ships dark in v1; the scaffold still only constructs `entities`.
  messaging: {
    packageName: "@pattern-stack/codegen-messaging",
    portType: "MessagingPort",
    capabilitiesType: "MessagingCapabilities",
    noCapsConst: "NO_MESSAGING_CAPABILITIES",
    l2Ports: [],
    readPrimitive: ["channel", "message", "reaction"],
    deletedMark: { message: "deletedAt" },
  },
};

/**
 * A provider is "client-less" (per-connection auth, RFC-0003 R5) when EVERY
 * surface it serves is a read-primitive interaction surface — calendar/mail/
 * transcript/messaging. Such providers build a per-connection client inside
 * `enumerate`/`hydrate` from `ctx.subscription.externalRef`, so the provider
 * module drops the singleton `<SLUG>_CLIENT` and registry-backs the strategy.
 *
 * A provider with ANY non-read-primitive surface (e.g. `crm`, single-account
 * provider-level auth) keeps the client-ful shape: only drop the client when no
 * surface needs a singleton client. A surface unknown to `SURFACE_REGISTRY` is
 * treated as needing a client (conservative — keeps the legacy shape).
 */
/**
 * Does the pattern-stack adapter for (provider, surface) take a client (S-3)? Not on a read-primitive surface with
 * entities (it builds one per connection), and never for a client-less provider (its factory builds none). The
 * scaffold's constructor and the adapters system's `new` both read this, so they agree.
 */
export function adapterTakesClient(def: { surfaces: readonly string[] }): boolean {
  return !isClientlessProvider(def.surfaces);
}

/**
 * Is this surface's adapter a read primitive (RFC-0003 R3: per-entity `IncrementalReadBase` subclasses, one per
 * connection)? A read-primitive surface with no entity yet scaffolds the empty seam.
 */
export function isReadPrimitiveAdapter(surface: string, entities: readonly string[]): boolean {
  return !!SURFACE_REGISTRY[surface]?.readPrimitive && entities.length > 0;
}

/** The adapter class a provider contributes to a surface: `<Provider><Surface>Adapter`. */
export function adapterClassName(providerSlug: string, surface: string): string {
  return `${providerPascalCase(providerSlug)}${providerPascalCase(surface)}Adapter`;
}

/** The type of a provider's parts (`auth`, `client`), what its author-owned factory returns (S-3): `<Provider>Provider`. */
export function providerApiType(providerSlug: string): string {
  return `${providerPascalCase(providerSlug)}Provider`;
}

/** Each surface entity's detection config for one provider (RFC-0003 R3: detection is provider-keyed on the entity). */
export function adapterDetection(
  entityByName: ReadonlyMap<string, { entity: { detection?: Record<string, DetectionConfig> | null } }>,
  surfaceEntities: readonly string[],
  slug: string,
): Map<string, DetectionConfig> {
  const out = new Map<string, DetectionConfig>();
  for (const name of surfaceEntities) {
    const det = entityByName.get(name)?.entity.detection?.[slug];
    if (det) out.set(name, det);
  }
  return out;
}

export function isClientlessProvider(surfaces: readonly string[]): boolean {
  return (
    surfaces.length > 0 &&
    surfaces.every((s) => SURFACE_REGISTRY[s]?.readPrimitive !== undefined)
  );
}

// ============================================================================
// Banner + sentinel
// ============================================================================


/** The banner every @generated integration file starts with. */
export function generatedBanner(sourceDesc: string): string {
  return (
    `// @generated by @pattern-stack/codegen from ${sourceDesc} — DO NOT EDIT.\n` +
    `// Hand edits are overwritten on re-emit. Regenerate with \`bun run codegen\`.`
  );
}

// ============================================================================
// Entities-by-surface
// ============================================================================

/**
 * Group entity names by their declared `surface:` (the field added in D1). The
 * union per surface populates each adapter's `capabilities.entities`.
 */
export function collectEntitiesBySurface(
  entities: Iterable<{ entity: { name: string; surface?: string } }>,
): Map<string, string[]> {
  const bySurface = new Map<string, string[]>();
  for (const e of entities) {
    const surface = e.entity.surface;
    if (!surface) continue;
    const list = bySurface.get(surface) ?? [];
    list.push(e.entity.name);
    bySurface.set(surface, list);
  }
  // Deterministic order within each surface.
  for (const [surface, list] of bySurface) {
    bySurface.set(surface, [...list].sort());
  }
  return bySurface;
}

// ============================================================================
// Naming
// ============================================================================

interface Names {
  providerPascal: string; // Hubspot
  providerConst: string; // HUBSPOT
  surfacePascal: string; // Crm
  surfaceConst: string; // CRM
  adapterClass: string; // HubspotCrmAdapter
  adapterModuleClass: string; // HubspotCrmAdapterModule
  providerModuleClass: string; // HubspotProviderModule
  aggregatorClass: string; // CrmAdaptersModule
  strategyToken: string; // HUBSPOT_AUTH_STRATEGY
  clientToken: string; // HUBSPOT_CLIENT
  contributionsToken: string; // CRM_ADAPTER_CONTRIBUTIONS
  entitySourcesToken: string; // CRM_ENTITY_SOURCES
}

function names(providerSlug: string, surface: string): Names {
  const providerPascal = providerPascalCase(providerSlug);
  const providerConst = providerConstantCase(providerSlug);
  const surfacePascal = providerPascalCase(surface);
  const surfaceConst = providerConstantCase(surface);
  return {
    providerPascal,
    providerConst,
    surfacePascal,
    surfaceConst,
    adapterClass: adapterClassName(providerSlug, surface),
    adapterModuleClass: `${providerPascal}${surfacePascal}AdapterModule`,
    providerModuleClass: `${providerPascal}ProviderModule`,
    aggregatorClass: `${surfacePascal}AdaptersModule`,
    strategyToken: `${providerConst}_AUTH_STRATEGY`,
    clientToken: `${providerConst}_CLIENT`,
    contributionsToken: `${surfaceConst}_ADAPTER_CONTRIBUTIONS`,
    entitySourcesToken: `${surfaceConst}_ENTITY_SOURCES`,
  };
}

// ============================================================================
// Pure emitters
// ============================================================================

/** CONSTANT_CASE an entity name (`calendar-event` → `CALENDAR_EVENT`). */
function entityConstCase(name: string): string {
  return name.replace(/-/g, "_").toUpperCase();
}

/** Emit a `ResolvedFilter[]` TS literal (one line per clause, or `[]`). */
function serializeFilterArray(filters: ResolvedFilter[]): string {
  if (filters.length === 0) return "[]";
  const items = filters.map(
    (f) =>
      `  { field: ${JSON.stringify(f.field)}, op: ${JSON.stringify(f.op)}, value: ${JSON.stringify(f.value)} },`,
  );
  return `[\n${items.join("\n")}\n]`;
}

interface ReadPrimitiveEmission {
  /** Canonical record types to import from the surface package. */
  canonicalTypes: string[];
  /** Module-level filter consts + `IncrementalReadBase` subclasses. */
  preamble: string;
  /** `changeSources` object-literal entries (one per entity). */
  changeSourceEntries: string[];
}

/** The record type of an entity the surface's package has none for: the author's, in the author's file. */
function ownCanonical(entity: string, canonical: string, surface: string, known: readonly string[]): string {
  const { packageName } = SURFACE_REGISTRY[surface]!;
  return `/**
 * One \`${entity}\` as \`toCanonical\` makes it and the sink saves it. Yours to fill in: ${packageName}
 * has a type for ${known.map((name) => `\`${name}\``).join(", ")} alone.
 */
export type ${canonical} = {
  /** Vendor-prefixed id, e.g. \`google:abc123\`. */
  externalId: string;
  [field: string]: unknown;
};`;
}

/**
 * Build the read-side emission for an interaction surface (RFC-0003 R3): one
 * `IncrementalReadBase<Canonical<Entity>, ResolvedFilter[]>` subclass per entity
 * (fork #1 typing), a static `detection.filters` const returned by `filterFor`
 * (fork #2 threading), and `cursorDivisible = false` when the entity's cursor
 * strategy is atomic (R2 wiring). The author fills `enumerate`/`hydrate`/
 * `toCanonical`. The subclass ctor injects auth only (RFC-0003 R5): there is no
 * provider-level singleton client — per-connection adapters build a client
 * inside `enumerate`/`hydrate` from `ctx.subscription.externalRef` via
 * `auth.resolve(...)`.
 */
function buildReadPrimitiveEmission(
  providerSlug: string,
  providerPascal: string,
  surface: string,
  entities: string[],
  entityDetection: Map<string, DetectionConfig> | undefined,
  authType = "IAuthStrategy",
): ReadPrimitiveEmission {
  const canonicalTypes: string[] = [];
  const blocks: string[] = [];
  const entries: string[] = [];

  for (const entity of entities) {
    const pascal = pascalCase(entity);
    const canonical = `Canonical${pascal}`;
    const className = `${providerPascal}${pascal}IncrementalRead`;
    const constName = `${entityConstCase(entity)}_DETECTION_FILTERS`;
    const known = SURFACE_REGISTRY[surface]!.readPrimitive!;
    if (known.includes(entity)) canonicalTypes.push(canonical);
    else blocks.push(ownCanonical(entity, canonical, surface, known));

    const det = entityDetection?.get(entity);
    const filters = det?.filters ?? [];
    const cursorKind = det && det.mode === "poll" ? det.poll.cursor.kind : undefined;
    const atomic = cursorKind !== undefined && !isDivisibleCursor(cursorKind);
    const cursorOverride = atomic
      ? `
  // \`${cursorKind}\` is an ATOMIC cursor (RFC-0003 §3): its next value only exists
  // at end-of-walk, so per-ref cursors are withheld and only the final record
  // carries the token — a mid-walk crash never persists an unresumable value.
  protected override readonly cursorDivisible = false;`
      : "";

    const marked = SURFACE_REGISTRY[surface]!.deletedMark?.[entity];
    const isDeleted = marked
      ? `
  /**
   * A record with \`${marked}\` was deleted at the source: its row is deleted as the entity says (kept and marked
   * with \`soft_delete\`, removed without). So \`toCanonical\` has to give a deleted record back, not \`null\`: one it
   * drops is never asked, and its row stays.
   */
  protected override isDeleted(record: ${canonical}): boolean {
    return record.${marked} != null;
  }
`
      : "";

    blocks.push(`/**
 * \`detection.filters\` for \`${entity}\`, emitted from YAML as a static
 * \`ResolvedFilter[]\` (RFC-0003 §4 fork #2); \`filterFor()\` returns it.
 */
const ${constName}: ResolvedFilter[] = ${serializeFilterArray(filters)};

// Emit-once read primitive (author-owned). Fill the three vendor methods below.
export class ${className} extends IncrementalReadBase<${canonical}, ResolvedFilter[]> {
  readonly label = '${providerSlug}-${surface}-${entity}';
  // Flip to \`true\` if your \`enumerate\` pushes the request filter to the vendor
  // (e.g. Gmail \`q=\`); leave \`false\` to filter post-hydrate via \`matchesRecord\`.
  protected override readonly filterPushdown = false;${cursorOverride}

  constructor(private readonly auth: ${authType}) {
    super();
  }

  /**
   * TODO: walk the vendor list endpoint → pages of \`Ref\` (id + cursor + meta).
   * There is no provider-level singleton client. The subscription's \`connection_id\` names the account and its
   * \`external_ref\` what to read in it. A source is told \`_ctx.subscription\`'s \`id\` and \`externalRef\`, not the
   * connection: with more than one account, look \`connection_id\` up by \`id\` and resolve its token with
   * \`this.auth.resolve(connectionId)\`, or give each run a source built for its account (\`sourceOverride\`).
   *
   * Deletes: give a ref \`deleted: true\` when the vendor says its record was
   * deleted; it needs only the id and the cursor, and is not hydrated. A record
   * that is only missing is never taken for a delete. If the vendor has lost
   * your position (an expired token), call
   * \`_ctx?.positionLost?.('<what it answered>')\` and read everything again.
   */
  protected async *enumerate(
    _mode: ReadMode,
    _filter?: ResolvedFilter[],
    _pageSize?: number,
    _ctx?: ReadContext,
  ): AsyncIterable<Ref[]> {
    throw new Error('not implemented: ${className}.enumerate');
  }

  /**
   * TODO: batched fetch-by-id → \`Map<id, raw>\` (\`mapConcurrent\`, or a vendor /batch).
   * Use \`_ctx?.subscription?.id\` to key raw-landing rows per connection.
   */
  protected async hydrate(_ids: string[], _ctx?: ReadContext): Promise<Map<string, unknown>> {
    throw new Error('not implemented: ${className}.hydrate');
  }

  /** TODO: vendor payload → \`${canonical}\` (return \`null\` to drop). */
  protected toCanonical(_raw: unknown): ${canonical} | null {
    throw new Error('not implemented: ${className}.toCanonical');
  }
${isDeleted}
  protected override filterFor(
    _subscription: IntegrationSubscriptionView,
  ): ResolvedFilter[] {
    return ${constName};
  }
}`);
    entries.push(`      ${entity}: new ${className}(this.auth),`);
  }

  return { canonicalTypes, preamble: blocks.join("\n\n"), changeSourceEntries: entries };
}

/**
 * The emit-once adapter scaffold. Implements the surface port, injects L1
 * (auth strategy + client), declares capabilities (entities from `surface:`),
 * and stubs the L2 port methods. For interaction surfaces (`readPrimitive`),
 * emits per-entity `IncrementalReadBase` subclasses + `changeSources`
 * registration (RFC-0003 R3); `entityDetection` supplies each entity's parsed
 * `DetectionConfig` (resolved for this provider) for the filter const + cursor
 * divisibility.
 */
export function generateAdapterScaffold(
  def: ActiveProviderDefinition,
  surface: string,
  entities: string[],
  entityDetection?: Map<string, DetectionConfig>,
  mode: RuntimeMode = "package",
  wiring: TargetWiring = "nest",
): string {
  const spec = SURFACE_REGISTRY[surface];
  if (!spec) throw new Error(`no surface package for '${surface}'`);
  const n = names(def.slug, surface);
  const client = parseImportRef(def.client.class);
  // S-3: under pattern-stack the adapter is a plain class the surface's adapters system constructs from the
  // provider system's parts. `auth` and `client` are typed by the provider's own factory (author-owned), so the
  // adapter needs no auth subsystem; the integration imports come from the Nest-free entry.
  const patternStack = wiring === "pattern-stack";
  const providerType = providerApiType(def.slug);
  // RFC-0001/0003 emitter imports the L1 strategies/read-primitive from the
  // runtime; the specifier is mode-resolved (ADR-037). The adapter scaffold
  // pulls from the `integration` subsystem barrel.
  const subsystemsSpec = integrationImportFor(wiring, mode);

  const entitiesLiteral = entities.length
    ? `[${entities.map((e) => `'${e}'`).join(", ")}]`
    : "[]";

  // RFC-0003 R3: interaction surfaces emit per-entity IncrementalReadBase
  // subclasses + changeSources registration; other surfaces keep the empty seam.
  const authType = patternStack ? `${providerType}['auth']` : "IAuthStrategy";
  const rp = isReadPrimitiveAdapter(surface, entities)
    ? buildReadPrimitiveEmission(
        def.slug,
        n.providerPascal,
        surface,
        entities,
        entityDetection,
        authType,
      )
    : null;

  // Surface-package type imports: the port, each L2 reader type (none for
  // incremental-read interaction surfaces), the capabilities type, then (for
  // read-primitive surfaces) each entity's canonical record type. Sorted to
  // match biome's organize-imports order so the emitted file is canonical.
  const surfaceTypeImports = [
    spec.portType,
    ...spec.l2Ports.map((p) => p.type),
    spec.capabilitiesType,
    ...(rp ? rp.canonicalTypes : []),
  ]
    .sort()
    .map((t) => `  ${t},`)
    .join("\n");

  // Subsystems imports: IncrementalReadBase is a value import (read-primitive
  // only); the rest are types. ReadContext/ReadMode/Ref/ResolvedFilter/
  // IntegrationSubscriptionView are only needed when subclasses are emitted.
  // The list is kept alphabetical to match biome's organize-imports order.
  const subsystemValueImport = rp
    ? `import { IncrementalReadBase } from '${subsystemsSpec}';\n`
    : "";
  // `IAuthStrategy` is the auth subsystem's. In package mode one barrel serves both, so it shares the list; vendored,
  // each subsystem has its own entry and it takes a line of its own.
  const authSpec = subsystemsImport(mode, "auth");
  const sharesEntry = authSpec === subsystemsSpec;
  const authTypeImport = patternStack || sharesEntry ? "" : `import type { IAuthStrategy } from '${authSpec}';\n`;
  const subsystemTypeImports = [
    ...(patternStack || !sharesEntry ? [] : ["IAuthStrategy"]),
    "IChangeSource",
    ...(rp
      ? [
          "IntegrationSubscriptionView",
          "ReadContext",
          "ReadMode",
          "Ref",
          "ResolvedFilter",
        ]
      : []),
  ]
    .map((t) => `  ${t},`)
    .join("\n");

  // Read-primitive: changeSources is assigned in the constructor BODY (not a
  // field initializer) — under useDefineForClassFields, field initializers run
  // before constructor parameter-property assignment, so `this.auth`/`this.client`
  // would be undefined at field-init time.
  const foldsInto = patternStack
    ? `The \`${surface}Adapters\` system folds these into its\n   * \`sources()\` registry, and the \`integrations\` module runs each one.`
    : `The surface aggregator folds these into the\n   * \`IEntityChangeSourceRegistry\` bound under \`${n.entitySourcesToken}\`.`;
  const foldsInto2 = patternStack
    ? `The\n   * \`${surface}Adapters\` system folds these into its \`sources()\` registry, and the\n   * \`integrations\` module runs each one.`
    : `The\n   * surface aggregator folds these into the \`IEntityChangeSourceRegistry\`\n   * bound under \`${n.entitySourcesToken}\`.`;
  const changeSourcesAssign = rp
    ? `\n    this.changeSources = {\n${rp.changeSourceEntries.join("\n")}\n    };\n  `
    : "";
  const changeSourcesDecl = rp
    ? `  /**
   * Per-entity change sources contributed to the ${surface} registry, keyed by
   * entity name. ${foldsInto}
   * Emit-once: edit the \`IncrementalReadBase\` subclasses above, not this map.
   */
  readonly changeSources: Record<string, IChangeSource<unknown>>;`
    : `  /**
   * Per-entity change sources this adapter contributes to the ${surface}
   * registry (ADR-033 \`buildChangeSource\`), keyed by entity name. ${foldsInto2} Author-owned — populate one entry
   * per entity in \`capabilities.entities\`.
   */
  readonly changeSources: Record<string, IChangeSource<unknown>> = {};`;
  const preambleSection = rp ? `\n${rp.preamble}\n` : "";

  // Capabilities literal body: the empty-caps spread, a `true` flag per L2 port
  // (none for interaction surfaces), then the surface-derived entities.
  const capabilityBody = [
    `    ...${spec.noCapsConst},`,
    ...spec.l2Ports.map((p) => `    ${p.capFlag}: true,`),
    `    entities: ${entitiesLiteral},`,
  ].join("\n");

  const l2Members = spec.l2Ports
    .map(
      (p) => `  /** L2 — fill in the provider-specific implementation. */
  readonly ${p.prop}: ${p.type} = {
    ${p.method}: async ${p.params} => {
      throw new Error('not implemented: ${n.adapterClass}.${p.prop}.${p.method}');
    },
  };`,
    )
    .join("\n\n");
  // Only emit the L2 section (with surrounding blank lines) when there are L2
  // ports — interaction surfaces omit it entirely.
  const l2Section = l2Members ? `\n${l2Members}\n` : "";

  // RFC-0003 R5: read-primitive (per-connection) adapters inject AUTH ONLY —
  // there is no provider-level singleton client (the provider module no longer
  // emits `<SLUG>_CLIENT`). The per-connection client is built INSIDE
  // `enumerate`/`hydrate` from `ctx.subscription.externalRef`. CRM (and any
  // non-read-primitive surface) keeps the client injection. Both the client type
  // import and the `<SLUG>_CLIENT` token import are therefore dropped under `rp`.
  const clientTypeImport = rp || patternStack
    ? ""
    : `import type { ${client.exportName} } from '${client.path}';\n`;
  const providerTokenImport = patternStack
    ? `import type { ${providerType} } from '${relativeImport(adapterScaffoldFile("/", surface, def.slug), providerFactoryFile("/", def.slug))}';`
    : rp
      ? `import { ${n.strategyToken} } from '../../../providers/${def.slug}/${def.slug}.provider.module';`
      : `import { ${n.strategyToken}, ${n.clientToken} } from '../../../providers/${def.slug}/${def.slug}.provider.module';`;
  const injectAuth = patternStack ? "" : `@Inject(${n.strategyToken}) `;
  // Under pattern-stack the adapters system passes the client whenever the provider has one, whatever the entities: the
  // scaffold is emit-once, so its constructor can't follow the entity count. A read primitive builds its per-connection
  // client itself and may leave this one unused (public, so the compiler doesn't call it unread).
  const ctorClientParam = patternStack
    ? adapterTakesClient(def)
      ? `\n    ${rp ? "" : "private "}readonly client: ${providerType}['client'],`
      : ""
    : rp
      ? ""
      : `\n    @Inject(${n.clientToken}) private readonly client: ${client.exportName},`;
  const ctorOpen = !ctorClientParam
    ? `  constructor(${injectAuth}readonly auth: ${authType}) {${changeSourcesAssign}}`
    : `  constructor(
    ${injectAuth}readonly auth: ${authType},${ctorClientParam}
  ) {${changeSourcesAssign}}`;

  return `${SCAFFOLD_SENTINEL}
// Scaffolded once by @pattern-stack/codegen, then author-owned. Re-running
// codegen detects the sentinel above and SKIPS this file — your edits are safe.
// Source: definitions/providers/${def.slug}.yaml (surface: ${surface}).
${patternStack ? "" : "import { Inject, Injectable } from '@nestjs/common';\n"}import type {
${surfaceTypeImports}
} from '${spec.packageName}';
import { ${spec.noCapsConst} } from '${spec.packageName}';
${authTypeImport}${subsystemValueImport}import type {
${subsystemTypeImports}
} from '${subsystemsSpec}';
${clientTypeImport}${providerTokenImport}
${preambleSection}
${patternStack ? "" : "@Injectable()\n"}export class ${n.adapterClass} implements ${spec.portType} {
  /** Declared capabilities. \`entities\` derives from \`surface: ${surface}\` entity YAML. */
  readonly capabilities: ${spec.capabilitiesType} = {
${capabilityBody}
  };

${ctorOpen}
${l2Section}
${changeSourcesDecl}

  // surface-only methods (optional on ${spec.portType}): add here
}
`;
}

/**
 * Fully codegen-owned adapter module — provides the adapter and imports its
 * provider module. The adapter is exported so the surface aggregator can inject
 * it and read its `changeSources` for the registry fold (RFC-0001 §3).
 */
export function generateAdapterModule(def: ProviderDefinition, surface: string): string {
  const n = names(def.slug, surface);
  return `${generatedBanner(`definitions/providers/${def.slug}.yaml (surface: ${surface})`)}
import { Module } from '@nestjs/common';
import { ${n.providerModuleClass} } from '../../../providers/${def.slug}/${def.slug}.provider.module';
import { ${n.adapterClass} } from './${def.slug}-${surface}.adapter';

@Module({
  imports: [${n.providerModuleClass}],
  providers: [${n.adapterClass}],
  exports: [${n.adapterClass}],
})
export class ${n.adapterModuleClass} {}
`;
}

/** Auto-generated barrel re-exporting every adapter module for a surface. */
export function generateAdaptersBarrel(
  surface: string,
  providerSlugs: string[],
): string {
  const lines = [...providerSlugs]
    .sort()
    .map((slug) => {
      const n = names(slug, surface);
      return `export { ${n.adapterModuleClass} } from './${slug}/${slug}-${surface}.adapter.module';`;
    })
    .join("\n");
  return `${generatedBanner(`definitions/providers/*.yaml (surface: ${surface})`)}
${lines}
`;
}

/**
 * Per-surface registry tokens + contribution shape (RFC-0001 §3).
 *
 * `<SURFACE>_ADAPTER_CONTRIBUTIONS` is the assembled list of every adapter's
 * contribution (NestJS has no `multi:true`; the surface aggregator — which
 * codegen emits with full knowledge of the surface's adapters — assembles it
 * from the adapters by direct injection). `<SURFACE>_ENTITY_SOURCES` resolves to
 * the folded C7 `IEntityChangeSourceRegistry`.
 */
export function generateSurfaceTokens(
  surface: string,
  mode: RuntimeMode = "package",
): string {
  const n = names("__placeholder__", surface);
  return `${generatedBanner(`surface: ${surface}`)}
import type { IChangeSource } from '${subsystemsImport(mode, "integration")}';

/** The assembled list of every ${surface} adapter's contribution. */
export const ${n.contributionsToken} = Symbol.for('@app/integrations/${surface}.adapter-contributions');

/** Resolved registry token — resolves to a C7 IEntityChangeSourceRegistry. */
export const ${n.entitySourcesToken} = Symbol.for('@app/integrations/${surface}.entity-sources');

/** One provider-adapter's contribution to the surface registry. */
export interface AdapterContribution {
  /** Provider slug. */
  provider: string;
  /** Entities this provider serves on this surface → their change sources. */
  sources: Record<string, IChangeSource<unknown>>;
}
`;
}

/**
 * The thin factory aggregator (RFC-0001 §3). Assembles every adapter's
 * contribution into `<SURFACE>_ADAPTER_CONTRIBUTIONS` and folds them into one
 * `IEntityChangeSourceRegistry` bound under `<SURFACE>_ENTITY_SOURCES`.
 *
 * NestJS has no `multi:true`, so — knowing the full adapter set at emit time —
 * codegen injects each adapter directly and assembles the contributions array
 * here. Two providers serving the same entity is an ambiguous-source boot error
 * (the registry is entity-keyed; one entity resolves to one source).
 */
/**
 * The function that folds every adapter's contribution into one entity-keyed registry — printed by the Nest surface
 * aggregator and the pattern-stack adapters system (S-3), so both say it once.
 */
export function entitySourcesFold(fnName: string, contributionType: string, opts: { globalThis?: boolean } = {}): string {
  const g = opts.globalThis ? "globalThis." : "";
  return `/**
 * Fold every adapter contribution into one entity-keyed registry. Each entity
 * resolves to exactly one change source; two providers serving the same entity
 * is an ambiguous-source boot error.
 */
function ${fnName}(
  contribs: ${contributionType}[],
): IEntityChangeSourceRegistry {
  const merged = new ${g}Map<string, IChangeSource<unknown>>();
  const owner = new ${g}Map<string, string>();
  for (const contrib of contribs ?? []) {
    for (const [entity, source] of ${g}Object.entries(contrib.sources)) {
      const prior = owner.get(entity);
      if (prior !== undefined) {
        throw new ${g}Error(
          \`entity '\${entity}' is served by both '\${prior}' and '\${contrib.provider}' — ambiguous change source\`,
        );
      }
      owner.set(entity, contrib.provider);
      merged.set(entity, source);
    }
  }
  return new MemoryEntityChangeSourceRegistry(merged);
}
`;
}

export function generateSurfaceAggregator(
  surface: string,
  providerSlugs: string[],
  mode: RuntimeMode = "package",
): string {
  const n = names("__placeholder__", surface);
  const slugs = [...providerSlugs].sort();
  const per = slugs.map((slug) => names(slug, surface));
  const moduleClasses = per.map((p) => p.adapterModuleClass);

  const moduleImport = `import {\n  ${moduleClasses.join(",\n  ")},\n} from './adapters';`;
  const adapterImports = slugs
    .map((slug) => {
      const p = names(slug, surface);
      return `import { ${p.adapterClass} } from './adapters/${slug}/${slug}-${surface}.adapter';`;
    })
    .join("\n");

  const contributionEntries = slugs
    .map((slug) => {
      const p = names(slug, surface);
      return `        { provider: '${slug}', sources: ${lowerFirst(p.adapterClass)}.changeSources },`;
    })
    .join("\n");
  const injectParams = slugs
    .map((slug) => {
      const p = names(slug, surface);
      return `${lowerFirst(p.adapterClass)}: ${p.adapterClass}`;
    })
    .join(", ");
  const injectTokens = per.map((p) => p.adapterClass).join(", ");

  return `${generatedBanner(`surface: ${surface}`)}
import { Module } from '@nestjs/common';
import {
  MemoryEntityChangeSourceRegistry,
  type IChangeSource,
  type IEntityChangeSourceRegistry,
} from '${subsystemsImport(mode, "integration")}';
${moduleImport}
${adapterImports}
import {
  ${n.contributionsToken},
  ${n.entitySourcesToken},
  type AdapterContribution,
} from './${surface}-adapters.tokens';

${entitySourcesFold(`provide${n.surfacePascal}EntitySources`, "AdapterContribution")}
@Module({
  imports: [${moduleClasses.join(", ")}],
  providers: [
    {
      provide: ${n.contributionsToken},
      useFactory: (${injectParams}): AdapterContribution[] => [
${contributionEntries}
      ],
      inject: [${injectTokens}],
    },
    {
      provide: ${n.entitySourcesToken},
      useFactory: (contributions: AdapterContribution[]) =>
        provide${n.surfacePascal}EntitySources(contributions),
      inject: [${n.contributionsToken}],
    },
  ],
  exports: [${n.entitySourcesToken}, ${n.contributionsToken}],
})
export class ${n.aggregatorClass} {}
`;
}

/** `HubspotCrmAdapter` → `hubspotCrmAdapter` (DI factory param name). */
function lowerFirst(s: string): string {
  return s.length ? s[0].toLowerCase() + s.slice(1) : s;
}

/**
 * Per-consumer typed view (RFC-0001 §5) — `types.generated.ts`. Surface-scoped
 * provider/entity unions + a (provider, entity) validity map so consumer
 * use-cases get compile-time errors on bad pairings. The typed replacement for
 * ADR-033.2's per-entity tuples. Fully codegen-owned, re-emitted every run.
 */
export function generateTypedView(
  surface: string,
  providerSlugs: string[],
  entities: string[],
): string {
  const surfacePascal = providerPascalCase(surface);
  const slugs = [...providerSlugs].sort();
  const ents = [...entities].sort();
  const providerUnion = slugs.length
    ? slugs.map((s) => `'${s}'`).join(" | ")
    : "never";
  const entityUnion = ents.length ? ents.map((e) => `'${e}'`).join(" | ") : "never";

  // (provider, entity) validity map: each provider serves this surface, so it
  // may source any of the surface's entities. Per-provider entity granularity
  // (which provider actually serves which entity) is detection-config data and
  // can refine this later.
  const mapEntries = slugs
    .map((s) => `  ${jsKey(s)}: ${surfacePascal}Entity;`)
    .join("\n");

  return `${generatedBanner(`surface: ${surface}`)}
/**
 * Per-consumer typed view for the \`${surface}\` surface. Surface-scoped unions
 * + a (provider, entity) validity map for compile-time-checked consumer
 * use-cases. Replaces ADR-033.2's per-entity provider tuples (RFC-0001 §5/§8).
 */

/** Providers whose \`surfaces[]\` include \`${surface}\`. */
export type ${surfacePascal}Provider = ${providerUnion};

/** Entities declared with \`surface: ${surface}\`. */
export type ${surfacePascal}Entity = ${entityUnion};

/** Valid entities per provider on this surface. */
export interface ${surfacePascal}ProviderEntities {
${mapEntries || "  // no providers serve this surface yet"}
}
`;
}

/** Quote an object key only if it isn't a valid bare identifier (e.g. kebab slugs). */
function jsKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : `'${key}'`;
}

// ============================================================================
// Orchestration
// ============================================================================

/**
 * The slice of a parsed entity definition the adapter + assembly + sink
 * emission needs. The CLI passes the full loaded `entityDefs` (which structurally
 * satisfy this) so no extra projection is required at the call site.
 *
 * - `entity.name` / `entity.surface` drive capabilities.entities (RFC-0001).
 * - `entity.pattern` gates assembly+sink emission (`Integrated` only, RFC-0002 §4).
 * - `entity.plural` / `entity.context` drive the entity repo/module import paths.
 * - `fields` → sink copy-through scalars; `relationships` (belongs_to) → FK keys.
 */
export interface EmitAdaptersEntity {
  entity: {
    name: string;
    surface?: string;
    pattern?: string;
    patterns?: string[];
    plural?: string;
    context?: string;
    /** Provider-keyed detection config (ADR-033). Drives the emitted read
     *  primitive's static filter const + cursor divisibility (RFC-0003 R3). */
    detection?: Record<string, DetectionConfig>;
  };
  fields?: Record<string, { type?: string } & FieldNullabilityDeclaration>;
  relationships?: Record<
    string,
    { type?: string; target?: string; foreign_key?: string; nullable?: boolean }
  >;
  /** `inherits:` (RFC-0006) — a family child as a `belongs_to` target resolves through its base
   *  (`parentKeyOf`, src/derived/integration/parent-keys.ts). */
  inherits?: string | { base: string; as?: string };
  /** `tenant_scoped:` (ADR-042, #791) — an adopted tenant column leaves the sink's
   *  write surface, exactly as it leaves `buildIntegrationSurface`'s. */
  tenant_scoped?: TenantScopedDeclaration;
  /** Cross-cutting behavior names for this entity (from the YAML `behaviors:`
   *  block, e.g. `["timestamps", "soft_delete"]`). Used by `buildSinkInput` to
   *  determine whether the projection carries `createdAt`/`updatedAt` — mirrors
   *  the template's `hasTimestamps = behaviorNames.includes('timestamps')`
   *  (`prompt-extension.js:1108`). Optional; absent means no behaviors. */
  behaviors?: Array<string | { name: string; [key: string]: unknown }>;
  /** Integration sink policy knobs (#490). The raw parsed entity definition
   *  carries this after the schema change; `buildSinkInput` reads it to apply
   *  the delete-mode and exclude_fields knobs at the sink derivation. */
  integration?: {
    sink?: {
      delete?: SinkDelete;
      exclude_fields?: string[];
      /** EMIT-CHANGES seam (#emit-changes). When true, the per-entity assembly
       *  binds INTEGRATION_CHANGE_EMITTER to the generated `<Entity>ChangeEmitter`
       *  and a `<entity>.change-emitter.ts` file is emitted next to the sink. The
       *  change-event triad itself is generated through the events pipeline
       *  (desugarEmitChangeEvents). Absent/false ⇒ no emission (back-compat). */
      emit_changes?: boolean;
    };
  };
}

interface EmitAdaptersBaseOptions {
  providers: LoadedProvider[];
  /** Entity definitions carrying `surface:` (for capabilities.entities + the
   *  per-entity assembly/sink emission). */
  entities: EmitAdaptersEntity[];
  /** Output root — `<backend_src>/integrations`. */
  outputRoot: string;
  /** tsconfig path aliases (aliasKey → absolute target dir) for the entity
   *  repo/module imports. Empty/absent ⇒ relative-path imports. */
  aliases?: Record<string, string>;
  /** When true, compute the plan but write nothing. */
  dryRun?: boolean;
  /** Runtime mode (ADR-037) — selects the runtime import specifiers in every
   *  emitted adapter/module/tokens/sink/assembly file. Defaults to `package`. */
  mode?: RuntimeMode;
  /** The project's default tenant column, `tenancy.column` (#791). Required. */
  tenancyColumn: string;
}

/**
 * The consumer tree the assembly loop resolves the entity repo/module imports
 * against — both roots or neither (PATH-1). Omitted ⇒ the assembly loop is
 * skipped (callers that only want the read side, e.g. a plan with no consumer
 * tree).
 */
type EmitAdaptersModuleTree =
  | {
      /** Absolute `<backend_src>` root on disk (locates `<backend_src>/integrations`). */
      backendSrcAbs: string;
      /** Absolute `paths.modules_dir` on disk — the backend module tree
       *  the entity repo/module imports resolve into. */
      modulesAbs: string;
    }
  | { backendSrcAbs?: undefined; modulesAbs?: undefined };

export type EmitAdaptersOptions = EmitAdaptersBaseOptions & EmitAdaptersModuleTree;

export interface EmitAdaptersResult {
  /** @generated files written (modules, barrels, tokens, aggregators, assemblies). */
  written: string[];
  /** New scaffolds written this run (adapter scaffolds + sink scaffolds). */
  scaffoldsWritten: string[];
  /** Existing scaffolds skipped (author-owned). */
  scaffoldsSkipped: string[];
  /** (provider, surface) pairs skipped because the surface has no port package. */
  skippedSurfaces: Array<{ provider: string; surface: string; reason: string }>;
  /** Per-entity assembly modules written this run (RFC-0002 §2, @generated). */
  assembliesWritten: string[];
  /** Per-entity change-emitters written this run for entities that opt into
   *  `integration.sink.emit_changes` (EMIT-CHANGES seam, @generated). */
  changeEmittersWritten: string[];
  /** Surface integration tokens files written this run (RFC-0002 §2, @generated). */
  tokensWritten: string[];
  /** Surface integration aggregator modules written this run — one
   *  `<surface>-integration.module.ts` per surface with ≥1 assembly (RFC-0002
   *  §1, E3, @generated). The AppModule entry point for the surface. */
  integrationAggregatorsWritten: string[];
  /** `surface:` entities skipped for assembly/sink because they are not
   *  `pattern: Integrated` (the only family with the projection/upsert path).
   *  Recorded, not crashed — the read side still emits for them. */
  skippedAssemblies: Array<{ surface: string; entity: string; reason: string }>;
}

/** The provider × surface set both wirings emit from (S-3: one owner of which surfaces and providers count). */
export interface IntegrationSurfaces {
  entitiesBySurface: Map<string, string[]>;
  entityByName: Map<string, EmitAdaptersEntity>;
  /** surface → provider slugs that serve it AND have an emittable port. */
  bySurface: Map<string, string[]>;
  /** The active providers ('planned' ones are catalog-only roadmap stubs). */
  defBySlug: Map<string, ActiveProviderDefinition>;
  skippedSurfaces: Array<{ provider: string; surface: string; reason: string }>;
}

export function integrationSurfaces(
  providers: LoadedProvider[],
  entities: EmitAdaptersEntity[],
): IntegrationSurfaces {
  const entitiesBySurface = collectEntitiesBySurface(entities);
  // Index full entity definitions by name for the assembly/sink emission.
  const entityByName = new Map(entities.map((e) => [e.entity.name, e]));
  // 'planned' providers are catalog-only roadmap stubs — adapters/assemblies
  // are emitted for active providers only.
  const activeProviders = providers.filter((p) => isActiveProvider(p.definition));
  const skippedSurfaces: IntegrationSurfaces["skippedSurfaces"] = [];
  const bySurface = new Map<string, string[]>();
  for (const { definition } of activeProviders) {
    for (const surface of definition.surfaces) {
      if (!SURFACE_REGISTRY[surface]) {
        skippedSurfaces.push({
          provider: definition.slug,
          surface,
          reason: `no surface package for '${surface}' yet — add codegen-${surface} (Track C) to emit its adapters`,
        });
        continue;
      }
      const list = bySurface.get(surface) ?? [];
      list.push(definition.slug);
      bySurface.set(surface, list);
    }
  }
  const defBySlug = new Map(activeProviders.map((p) => [p.definition.slug, p.definition as ActiveProviderDefinition]));
  return { entitiesBySurface, entityByName, bySurface, defBySlug, skippedSurfaces };
}

/**
 * Why a `surface:` entity gets no assembly or default sink, or null when it does. The spine is the composed one
 * (ADR-041 §2) — never `patterns[0]`, so `patterns: [Actor, Integrated]` assembles exactly like
 * `pattern: Integrated`, matching what the repository inherits.
 */
export function notIntegratedReason(def: EmitAdaptersEntity | undefined, surface: string, entityName: string): string | null {
  const declared = def ? declaredPatternNames(def.entity) : [];
  const spine = composePatterns(declared, getPattern, { entity: entityName }).spineName;
  if (spine === "Integrated") return null;
  return (
    `entity '${entityName}' declares surface '${surface}' but is not 'pattern: Integrated'` +
    `${declared.length > 0 ? ` (spine '${spine}')` : " (no pattern declared)"} — ` +
    `the integration assembly + default sink need the Integrated projection/upsert path. ` +
    `Add 'pattern: Integrated' (or provide a hand-authored sink + assembly).`
  );
}

/**
 * Emit the adapter/module/barrel/aggregator layer for every (provider ×
 * emittable surface). Emit-once scaffolds are never overwritten; everything
 * else is re-emitted byte-identically.
 */
export function emitAdapters(opts: EmitAdaptersOptions): EmitAdaptersResult {
  const mode: RuntimeMode = opts.mode ?? "package";
  const result: EmitAdaptersResult = {
    written: [],
    scaffoldsWritten: [],
    scaffoldsSkipped: [],
    skippedSurfaces: [],
    assembliesWritten: [],
    changeEmittersWritten: [],
    tokensWritten: [],
    integrationAggregatorsWritten: [],
    skippedAssemblies: [],
  };
  const { entitiesBySurface, entityByName, bySurface, defBySlug, skippedSurfaces } = integrationSurfaces(
    opts.providers,
    opts.entities,
  );
  result.skippedSurfaces.push(...skippedSurfaces);

  for (const [surface, slugs] of bySurface) {
    const surfaceDir = join(opts.outputRoot, surface);
    const adaptersDir = join(surfaceDir, "adapters");

    // Per-provider adapter scaffold (emit-once) + adapter module (@generated).
    for (const slug of slugs) {
      const def = defBySlug.get(slug)!;
      const providerDir = join(adaptersDir, slug);
      const scaffoldPath = join(providerDir, `${slug}-${surface}.adapter.ts`);
      const modulePath = join(providerDir, `${slug}-${surface}.adapter.module.ts`);

      // Emit-once: never overwrite an existing scaffold.
      if (existsSync(scaffoldPath)) {
        result.scaffoldsSkipped.push(scaffoldPath);
      } else {
        // Resolve each entity's DetectionConfig for THIS provider (RFC-0003 R3):
        // detection is provider-keyed on the entity, so index by the slug.
        const surfaceEntityNames = entitiesBySurface.get(surface) ?? [];
        const entityDetection = adapterDetection(entityByName, surfaceEntityNames, slug);
        const content = generateAdapterScaffold(
          def,
          surface,
          surfaceEntityNames,
          entityDetection,
          mode,
        );
        if (!opts.dryRun) writeGeneratedFile(scaffoldPath, content);
        result.scaffoldsWritten.push(scaffoldPath);
      }

      const moduleContent = generateAdapterModule(def, surface);
      if (!opts.dryRun) writeGeneratedFileIfChanged(modulePath, moduleContent);
      result.written.push(modulePath);
    }

    // Per-surface barrel + tokens + aggregator + typed view (@generated).
    const barrelPath = join(adaptersDir, "index.ts");
    const tokensPath = join(surfaceDir, `${surface}-adapters.tokens.ts`);
    const aggregatorPath = join(surfaceDir, `${surface}-adapters.module.ts`);
    const typedViewPath = join(surfaceDir, "types.generated.ts");
    const files: Array<[string, string]> = [
      [barrelPath, generateAdaptersBarrel(surface, slugs)],
      [tokensPath, generateSurfaceTokens(surface, mode)],
      [aggregatorPath, generateSurfaceAggregator(surface, slugs, mode)],
      [typedViewPath, generateTypedView(surface, slugs, entitiesBySurface.get(surface) ?? [])],
    ];
    for (const [path, content] of files) {
      if (!opts.dryRun) writeGeneratedFileIfChanged(path, content);
      result.written.push(path);
    }

    // ------------------------------------------------------------------
    // RFC-0002 §2/§4 (E2) — per-entity assembly module + sink scaffold +
    // surface integration tokens.
    //
    // Skipped entirely when no `<backend_src>` root is supplied (the read-side
    // emitters are path-agnostic, but the assembly needs to resolve the entity
    // repo/module import specifiers). Per (surface, provider, entity-on-surface
    // with `pattern: Integrated`): emit the sink (emit-once) + assembly module
    // (@generated), collect the (entity, provider) token, then write the surface
    // tokens file once. A `surface:` entity that is NOT `pattern: Integrated` is
    // recorded in `skippedAssemblies` (read side still emitted) — never crashes.
    // ------------------------------------------------------------------
    if (opts.backendSrcAbs !== undefined) {
      const aliases = opts.aliases ?? {};
      const surfaceEntities = entitiesBySurface.get(surface) ?? [];
      const tokenEntries: IntegrationTokenEntry[] = [];
      const assemblyEntries: IntegrationAssemblyEntry[] = [];
      const sinksDir = join(surfaceDir, "sinks");
      const modulesDir = join(surfaceDir, "modules");

      for (const entityName of surfaceEntities) {
        const def = entityByName.get(entityName);
        const notIntegrated = notIntegratedReason(def, surface, entityName);
        if (notIntegrated) {
          // Record once per surface entity (not per provider — the reason is
          // pattern-level, not provider-level).
          result.skippedAssemblies.push({ surface, entity: entityName, reason: notIntegrated });
          continue;
        }

        const plural = def?.entity.plural ?? `${entityName}s`;
        const context = def?.entity.context ?? null;
        const loc = resolveEntityModuleImports({
          entityName,
          entityPlural: plural,
          context,
          surface,
          // The sink+repo import is provider-agnostic; pick any provider's
          // module dir for the relative-path base (all share the same parent).
          provider: slugs[0],
          backendSrcAbs: opts.backendSrcAbs,
          modulesAbs: opts.modulesAbs,
          aliases,
        });

        // Sink (two-file seam, #491) — provider-agnostic; one per entity.
        //
        // Base file (<entity>.sink.generated.ts) — @generated, always regenerated
        // via writeIfChanged (no existsSync gate). A YAML field change reflows the
        // mapping here on every run. Goes onto result.written (the @generated bucket,
        // alongside assembly modules / tokens).
        //
        // Subclass file (<entity>.sink.ts) — emit-once (existsSync-skip). Author
        // overrides survive. Goes onto scaffoldsWritten / scaffoldsSkipped.
        //
        // The adapter scaffold sentinel (adapter-emission-generator.ts:203/562/975-976)
        // is a SEPARATE CONCERN — left untouched here.
        // The sink base + subclass live in `integrations/<surface>/sinks/`, NOT
        // the assembly dir (`…/modules/<provider>/`) — one level shallower. Reusing
        // `loc.repoImportSpecifier` (assembly-relative) emitted a repo import one
        // `../` too deep (`../../../../modules/…` → repo root instead of src/). #528.
        // Recompute the specifier relative to the SINK dir from the resolved repo
        // file path (alias-aware via the same helper the assembly uses).
        const sinkRepoImportSpecifier = toImportSpecifier(
          loc.repoFileAbs,
          sinksDir,
          aliases,
        );
        const sinkInput = buildSinkInput(
          def!,
          surface,
          slugs[0],
          sinkRepoImportSpecifier,
          opts.tenancyColumn,
          (name) => entityByName.get(name) ?? null,
        );
        const basePath = join(sinksDir, `${emittedStem(entityName)}.sink.generated.ts`);
        const baseContent = generateSinkBase({ ...sinkInput, mode });
        if (!opts.dryRun) writeGeneratedFileIfChanged(basePath, baseContent);
        result.written.push(basePath);

        const subclassPath = join(sinksDir, `${emittedStem(entityName)}.sink.ts`);
        if (existsSync(subclassPath)) {
          result.scaffoldsSkipped.push(subclassPath);
        } else {
          const subclassContent = generateSinkSubclass({ ...sinkInput, mode });
          if (!opts.dryRun) writeGeneratedFile(subclassPath, subclassContent);
          result.scaffoldsWritten.push(subclassPath);
        }

        // EMIT-CHANGES seam — when the entity opts into
        // `integration.sink.emit_changes`, emit the fully-@generated
        // change-emitter next to the sink (provider-agnostic; one per entity).
        // The change-event triad itself is generated through the events pipeline
        // (desugarEmitChangeEvents). NOT an emit-once scaffold — the action→event
        // mapping is mechanical, so re-emit byte-identically with writeIfChanged.
        const emitChanges = def?.integration?.sink?.emit_changes === true;
        if (emitChanges) {
          const emitterPath = join(sinksDir, `${emittedStem(entityName)}.change-emitter.ts`);
          const emitterContent = generateChangeEmitter({
            entityName,
            definition: def!,
            entityClass: loc.entityClass,
            surface,
            tenantScoped: rowsHaveTenant(def!, opts.tenancyColumn, (name) => entityByName.get(name) ?? null),
            sourceDesc: `definitions entity '${entityName}' (integration.sink.emit_changes)`,
            mode,
          });
          if (!opts.dryRun) writeGeneratedFileIfChanged(emitterPath, emitterContent);
          result.changeEmittersWritten.push(emitterPath);
        }

        // Per-(entity, provider) assembly module (@generated) + token entry.
        for (const slug of slugs) {
          const assemblyPath = join(
            modulesDir,
            slug,
            `${emittedStem(entityName)}-integration.module.ts`,
          );
          const assemblyContent = generateAssemblyModule({
            surface,
            provider: slug,
            entityName,
            entityClass: loc.entityClass,
            moduleImportSpecifier: loc.moduleImportSpecifier,
            moduleClass: loc.moduleClass,
            repoImportSpecifier: loc.repoImportSpecifier,
            repoClass: loc.repoClass,
            sourceDesc: `definitions/providers/${slug}.yaml`,
            mode,
            emitChanges,
          });
          if (!opts.dryRun) writeGeneratedFileIfChanged(assemblyPath, assemblyContent);
          result.assembliesWritten.push(assemblyPath);
          tokenEntries.push({ entityName, entityClass: loc.entityClass, provider: slug });
          assemblyEntries.push({ entityName, provider: slug });
        }
      }

      // Surface integration tokens (@generated) — one file per surface, all
      // (entity, provider) tokens. Emitted even when empty so the surface tree
      // is consistent (the assembly imports reference it).
      const integrationTokensPath = join(
        surfaceDir,
        `${surface}-integration.tokens.ts`,
      );
      const tokensContent = generateIntegrationTokens(surface, tokenEntries);
      if (!opts.dryRun) writeGeneratedFileIfChanged(integrationTokensPath, tokensContent);
      result.tokensWritten.push(integrationTokensPath);

      // Surface integration aggregator (@generated, E3) — the AppModule entry
      // point. Imports + re-exports every per-entity assembly module so their
      // use-case tokens propagate to the app (RFC-0002 §1, §7 q3). Emitted only
      // when the surface has ≥1 assembly (skip surfaces whose entities were all
      // non-Integrated/skipped) — no empty aggregator on the graph.
      if (assemblyEntries.length > 0) {
        const integrationAggregatorPath = join(
          surfaceDir,
          `${surface}-integration.module.ts`,
        );
        const aggregatorContent = generateIntegrationAggregator(
          surface,
          assemblyEntries,
        );
        if (!opts.dryRun) writeGeneratedFileIfChanged(integrationAggregatorPath, aggregatorContent);
        result.integrationAggregatorsWritten.push(integrationAggregatorPath);
      }
    }
  }

  return result;
}

/** Whether an entity's rows belong to a tenant: its own `tenant_scoped`, or its base's for a family child, which declares none. */
export function rowsHaveTenant(
  def: EmitAdaptersEntity,
  tenancyColumn: string,
  definitionOf: (name: string) => EmitAdaptersEntity | null,
): boolean {
  const base = inheritsOf(def)?.base;
  return memberTenantColumn(def.tenant_scoped, base ? definitionOf(base)?.tenant_scoped : undefined, tenancyColumn) !== null;
}

/**
 * Build the {@link SinkEmitInput} for a `pattern: Integrated` entity — mirrors
 * `buildIntegrationSurface().writeFields`/`writeFkFields` (backend
 * prompt-extension): copy-through scalars are the non-FK `fields:` (camelCased,
 * nullable-aware tsType); FK external keys are one `<relationKey>ExternalId` per
 * `belongs_to`, named by `externalIdKeyOf` (`src/derived/integration/parent-keys.ts`) with `relationKeyName`, the rule
 * the template's write type names its members by, so the two cannot drift.
 * The `generateSinkBase`/`generateSinkSubclass` emitters throw if `pattern` is not
 * `Integrated` — the caller pre-filters, so this is only reached for Integrated.
 */
export function buildSinkInput(
  def: EmitAdaptersEntity,
  surface: string,
  provider: string,
  repoImportSpecifier: string,
  tenancyColumn: string,
  definitionOf: (name: string) => ParentDefinition | null,
): SinkEmitInput {
  // USER-1: `user_tracking`'s `user_id` is a field like any other, declared or not; the write names the row's owner in it.
  const fields = fieldsWithUserColumn(def.entity.name, def);
  const relationships = def.relationships ?? {};

  // #791 — the tenant column the repository stamps. When the entity ADOPTS one
  // it declares (a field, or a belongs_to FK), it leaves the write surface here
  // as it does in `buildIntegrationSurface` (entity-locals.js): the upsert's
  // `set` must never rewrite a row's owning tenant (#715). The projection and
  // the find view keep it.
  const tenancy = resolveTenancy(def.entity.name, def, tenancyColumn);
  const adoptedTenantColumn = tenancy?.adopted ? tenancy.column : null;

  // FK column names (belongs_to foreign_key) — excluded from copy-through.
  const fkColumns = new Set<string>();
  for (const rel of Object.values(relationships)) {
    if (holdsKey(rel) && typeof rel.foreign_key === "string") {
      fkColumns.add(rel.foreign_key);
    }
  }

  // Per-field exclusion (#490): exclude_fields shrinks the WRITE surface only.
  // The find view enumerates the full projection (viewCopyThroughFields) so the
  // canonical type-checks; `compares` names an excluded field `not_compared` (SYNC-DIFF-1).
  // Match on snake_case `name` (the YAML key). Multi-word fields (e.g.
  // `conversation_external_id`) must match here exactly as declared in YAML.
  const excludeSet = new Set(def.integration?.sink?.exclude_fields ?? []);

  // Base predicate: every copy-through scalar (not id, not a FK column).
  const isCopyThrough = ([name]: [string, unknown]) =>
    name !== "id" && !fkColumns.has(name);

  // viewCopyThroughFields — FULL projection copy-through (no excludeSet filter).
  // Used by the find-side view; keeps excluded fields as bare passthroughs so
  // the canonical type (= projection type, which retains all columns) is satisfied.
  const viewCopyThroughFields = Object.entries(fields)
    .filter(isCopyThrough)
    .map(([name, f]) => ({
      camelName: camelCase(name),
      tsType: tsTypeFor(f.type, fieldColumnNullable(f)),
      time: timeValueOf(f),
    }));

  // copyThroughFields — WRITE-SURFACE copy-through (excludeSet applied).
  // Used by the write object; excluded fields omitted → repo never writes them on
  // upsert → no-clobber for segmentation-owned columns (e.g. conversationExternalId).
  const copyThroughFields = Object.entries(fields)
    .filter(
      (entry) =>
        isCopyThrough(entry) && !excludeSet.has(entry[0]) && entry[0] !== adoptedTenantColumn,
    )
    .map(([name, f]) => ({
      camelName: camelCase(name),
      tsType: tsTypeFor(f.type, fieldColumnNullable(f)),
      time: timeValueOf(f),
    }));

  // FK external keys — `<relationKey>ExternalId` (`externalIdKeyOf`); a self-FK is one whose target is this entity.
  //
  // Only for a parent named by its external id (`parentKeyOf(...).lookup` is set, the derivation the repository's
  // `integrationConfig` reads too); a parent that is not integrated is named by its local id, the FK column itself,
  // which the canonical already carries (`localFkWrites`, below).
  const writtenParents = Object.entries(relationships)
    .filter(
      ([, rel]) => holdsKey(rel) && rel.foreign_key !== adoptedTenantColumn,
    )
    .map(([relName, rel]) => {
      const target = rel.target ?? relName;
      return { relName, rel, target, key: parentKeyOf(target, def, definitionOf) };
    });
  const fkExternalKeys = writtenParents
    .filter(({ key }) => key.lookup !== null)
    .map(({ relName, rel, target }) => ({
      writeKey: externalIdKeyOf(relName, rel as { role?: string | null; foreign_key?: string }, target, def.entity.name),
    }));
  // Local FK columns the write carries as given — `homeId: record.homeId` (docs/specs/integration-local-parent-keys.md).
  const localFkWrites = writtenParents
    .filter(({ key }) => key.lookup === null)
    .map(({ relName, rel }) => ({ camelName: camelCase(rel.foreign_key ?? `${relName}_id`) }));

  // USER-1: a user-tracked entity's write names the owner as `userId`, unless a belongs_to onto a synced user names it by
  // that user's external id. The sink fills it from the run when the record leaves it out.
  const user = userColumnOf(def);
  const ownerFromRun =
    user !== null &&
    !writtenParents.some(({ rel, key }) => rel.foreign_key === user.column && key.lookup !== null);

  // Local FK columns — the projection carries the FK column itself (e.g.
  // `accountId`), NOT the external key. Mirrors `projectionFields` in
  // `buildIntegrationSurface` (`prompt-extension.js:940-943`): `rel.camelField`
  // which is camelCase(foreign_key). Enumerated in the find-side view as bare
  // scalar passthroughs after the copy-through fields, before timestamps.
  const localFkColumns = Object.entries(relationships)
    .filter(([, rel]) => holdsKey(rel))
    .map(([relName, rel]) => {
      const foreignKey = rel.foreign_key ?? `${relName}_id`;
      return {
        camelName: camelCase(foreignKey),
        tsType: foreignKeyColumnNullable(rel.nullable, fields[foreignKey])
          ? "string | null"
          : "string",
        time: null,
      };
    });

  // SYNC-DIFF-1: how each key of the record is compared, in the order the view names them.
  const writtenParentColumns = new Map(
    writtenParents.map(({ relName, rel, key }) => [camelCase(rel.foreign_key ?? `${relName}_id`), key.lookup !== null]),
  );
  const ownerColumn = ownerFromRun ? camelCase(user!.column) : null;
  const written = new Set(copyThroughFields.map((f) => f.camelName));
  const comparesOf = (camelName: string, part: RecordPart, type?: string): SinkCompare => ({
    camelName,
    comparison: comparisonOf(camelName === ownerColumn && part !== 'not_written' ? 'owner' : part, type),
  });
  /** A parent's column: a synced parent is named by its external id, and the tenant's column is no parent at all. */
  const parentPart = (camelName: string): RecordPart =>
    writtenParentColumns.get(camelName) === false ? 'local_parent' : 'not_written';

  // Timestamps — mirrors `hasTimestamps = behaviorNames.includes('timestamps')`
  // (prompt-extension.js:1108). Present in the projection when the behavior is
  // declared; the find-side view must enumerate them to satisfy the
  // projection-default canonical (TS requires all members, spread is banned).
  const hasTimestamps = (def.behaviors ?? []).some((b) =>
    typeof b === "string" ? b === "timestamps" : b.name === "timestamps",
  );

  const compares: SinkCompare[] = [
    comparesOf('id', 'not_written'),
    comparesOf('externalId', 'not_written'),
    ...Object.entries(fields)
      .filter(isCopyThrough)
      .map(([name, f]) => comparesOf(camelCase(name), written.has(camelCase(name)) ? 'field' : 'not_written', f.type)),
    ...localFkColumns.map((c) => comparesOf(c.camelName, parentPart(c.camelName))),
    ...(hasTimestamps ? [comparesOf('createdAt', 'not_written'), comparesOf('updatedAt', 'not_written')] : []),
  ];

  return {
    entityName: def.entity.name,
    entityClass: pascalCase(def.entity.name),
    surface,
    pattern: "Integrated",
    provider,
    copyThroughFields,
    viewCopyThroughFields,
    fkExternalKeys,
    localFkWrites,
    ownerFromRun,
    localFkColumns,
    hasTimestamps,
    compares,
    repoImportSpecifier,
  };
}

const TS_TYPE_FOR_SINK: Record<string, string> = {
  string: "string",
  integer: "number",
  decimal: "string",
  boolean: "boolean",
  uuid: "string",
  date: TIME_VALUES.day.ts,
  datetime: TIME_VALUES.moment.ts,
  json: "unknown",
  // A Postgres text[] column (#281) — the entity's `string[]`, so the sink's
  // copy-through member matches the projection it is diffed against.
  string_array: "string[]",
};

function tsTypeFor(type: string | undefined, nullable: boolean | undefined): string {
  const base = TS_TYPE_FOR_SINK[type ?? "string"] ?? "unknown";
  return nullable ? `${base} | null` : base;
}


