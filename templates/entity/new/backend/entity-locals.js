/**
 * backend template locals extension
 *
 * Exports buildBackendLocals(definition, baseLocals) which derives
 * all variables required by the backend template set.
 */

import { RANGE_WORDS } from '../../../../runtime/base-classes/filter-ranges.js';
import * as requestSchemas from '../../../../runtime/http/request.js';
import { TIME_VALUES, timeValueOf } from '../../../../src/schema/field-time.js';
import { rowFor } from '../../../../src/utils/keyed-row.js';
import { nestDecorators, openApiOperations, openApiPath, openApiPathSpec } from '../../../_shared/openapi-operations.mjs';
import { wholeRowAnswers } from '../../../_shared/output.mjs';

/** The files each `target.wiring` writes beside an entity's module, beyond the shared ones (PW-3, H-1a). */
const WIRING_ENTITY_FILES = {
  nest: () => ({ wiring: null, commands: null }),
  'pattern-stack': (naming) => ({ wiring: naming.wiringFile, commands: naming.commandsFile }),
};
/** The service's field for an EAV value table's definition repository (its bodies read `this.<it>.list()`). */
const EAV_DEFINITION_REPO_PROPERTY = 'definitionRepo';
// How a service receives a junction's service it fans out to: Nest injects it as a property (`@Inject(forwardRef(…))`,
// because the junction's service takes this entity's repository back); pattern-stack wiring passes it to the
// constructor, in the class graph's order (PW-3c).
const JUNCTION_SERVICE_INJECTION = {
  nest: 'property',
  'pattern-stack': 'constructor',
};
// How it receives the event bus its writes record on (LAYER-3): Nest injects it as an optional property, so an app with
// no events subsystem boots; pattern-stack wiring passes it, or `null`, to the constructor.
const EVENT_BUS_INJECTION = {
  nest: 'property',
  'pattern-stack': 'constructor',
};
// …and the typed bus, which an entity that publishes a declared event can't do without: a constructor argument in both.
const TYPED_BUS_MODIFIER = {
  nest: '@Inject(TYPED_EVENT_BUS) private readonly',
  'pattern-stack': 'private readonly',
};
import path from 'node:path';
import pluralizePkg from 'pluralize';
import {
  entityLookupFrom,
  entityModuleNaming,
  entityRoutesFile,
  relativeModuleDir,
} from '../../../_shared/entity-naming.mjs';
import { junctionFanOutFor, junctionNaming } from '../../../_shared/junction-fan-out.mjs';
import { TABLE_CALLBACK_PARAM as T } from '../../../_shared/table-callback.mjs';
import {
  familyReads,
  inheritanceFor,
  definitionOfLookup,
  keyContextOf,
  matchColumns,
  resolveEnumChoices,
} from '../../../_shared/inheritance.mjs';
// The patterns barrel has the side effect of pre-registering the five
// library-shipped patterns (Base / Integrated / Activity / Knowledge /
// Metadata). App-defined patterns are loaded separately in the parent
// prompt.js via loadAppPatterns() against `codegen.config.yaml patterns:`
// globs before this helper runs — we only read the registry here, through
// `resolvePatternComposition`.
import { discriminatorKindsOf, inheritanceBaseOf, inheritsOf, naturalKeyIndexOf, withChildrenChoices } from '../../../../src/schema/inheritance.js';
import { withCustomFieldColumns } from '../../../../src/schema/custom-fields.js';
import { customFieldRules, customFieldStoreOf, customFieldTablesOf } from '../../../../src/derived/tables/custom-fields.js';
import { EAV_VALUE_KEY, eavValueTableIssues } from '../../../../src/schema/eav.js';
import { apiReadVocabulary, detectMethodCollisions, versionOperationVocabulary, writeVocabulary } from '../../../../src/patterns/compose.js';
import { forwarderNames } from '../../../../src/patterns/pattern-definition.js';
import { resolvePatternComposition } from '../../../../src/patterns/resolve-composition.js';
import '../../../../src/patterns/library/index.js';
import { deriveEntityApiSurface } from '../../../../src/derived/api/entity.js';
import { createPartsOf, inOwnersCreate, MAX_PARTS_PER_LIST } from '../../../../src/derived/api/parts-in-create.js';
import { isCascadeTarget } from '../../../../src/derived/cascades/index.js';
import { exposure } from '../../../../src/derived/api/exposure.js';
import { projectWaysIn } from '../../../../src/targets/ways-in.js';
import { deriveEntityShapes } from '../../../../src/derived/shapes/index.js';
import { belongsToOptional, checkedReferencesOf, hasSeenThrough, hasUserAxis, referencesConstName, scopeConstName, scopeOfEntity } from '../../../../src/emitters/relations/scope.js';
import { entityAccessLocals } from '../../../_shared/access.mjs';
import { asksRowKind } from '../../../../src/derived/access/requirements.js';
import { shapesLocals } from '../../../_shared/shapes.mjs';
import {
  constructorParts,
  EAV_FIELD_VALUE_ENTITY,
  FIELD_VALUES_DEPS_FIELD,
  SYSTEM_DEPS_FIELD,
  servicesSystems,
  entityClassGraph,
  moduleImports,
} from '../../../../src/derived/wiring/classes.js';
import { isPatternStackWiring } from '../../../../src/targets/apps.js';
import { patternStackHttpLayer } from '../../../../src/targets/http.js';
import { arrayElementType, deriveFieldFacts, isArrayType } from '../../../../src/derived/columns/fields.js';
import { descriptionOf } from '../../../../src/schema/description.js';
import { columnRendererFor } from '../../../../src/targets/columns.js';
import { constraintRendererFor, recordingConstraints } from '../../../../src/targets/constraints.js';
import { renderersFor } from '../../../../src/targets/renderers.js';
import { targetPairRow } from '../../../../src/targets/pairs.js';
import {
  columnIndex,
  tenantIndex,
  tenantIndexColumns,
  declaresValueRules,
  defaultIndexName,
  deriveChecks,
  deriveIndexes,
  indexText,
  keyTarget,
  requireTenant,
  lookupIndexOf,
  lookupOn,
  referencesToIndex,
  servedByAnotherIndex,
  tableSql,
  targetText,
} from '../../../../src/derived/constraints/declared.js';
import { assertKnownChoices } from '../../../../src/derived/constraints/known-choices.js';
import { deriveRanges } from '../../../../src/derived/constraints/range.js';
import { onDeleteAction } from '../../../../src/derived/constraints/on-delete.js';
import { answerColumns, declaredTimes, hiddenColumns, inputColumns, outputColumns } from '../../../../src/derived/tables/columns.js';
import { entityTableColumns } from '../../../../src/derived/tables/entity.js';
import { eavValueNames, identityNames, NO_TENANT_SUFFIX, keysBesideTenant, liveOfRule, personOfRule, uniqueFactsOf, uniqueNames } from '../../../../src/derived/constraints/uniques.js';
import { quoteLiteral, textChoicesColumn } from '../../../../src/targets/drizzle/postgres/columns.js';
import { quoteSql } from '../../../../src/derived/constraints/choices.js';
import { renderSqliteTable } from '../../../../src/targets/drizzle/sqlite/table.js';
import { renderSqliteDdl } from '../../../../src/targets/sqlite/ddl.js';
import {
  familyConstName,
  familyHelperName,
  dtoFileStem,
  dtoSchemaNames,
  finderName,
  fkFinderName,
  moduleClassName,
  registerSchemasName,
  repositoryClassName,
  repositoryFactoryName,
  repositoryPortName,
  repositoryPropertyName,
  serviceClassName,
  servicesFactoryName,
  pascalCase,
  relationKeyName,
  routePath,
  useCaseKey,
  customFieldsConstName,
} from '../../../../src/derived/api/names.js';
import {
  createExample,
  EXAMPLE_GUID,
  exampleEntries,
  exampleLiteral,
  foreignKeyDescription,
  idParamDescription,
  outputExample,
  updateExample,
} from '../../../../src/derived/examples/index.js';
import { includePathKey } from '../../../../src/emitters/relations/relation-key.js';
import { camelCase, emittedStem } from '../../../../src/config/file-naming.js';
import { resolvedBehaviorNames as resolveBehaviorNames } from '../../../../src/patterns/implied-behaviors.js';
import { foreignKeyColumnNullable } from '../../../../src/schema/field-nullability.js';
import { behaviorWithTimezone } from '../../../../src/schema/field-timestamp.js';
import { SYNC_MODES } from '../../../../src/schema/sync.js';
import { resolveTenancy } from '../../../../src/schema/tenancy.js';
import { TENANT_ENTITY_COLUMN } from '../../../../src/schema/tenant-entity.js';
import { fieldsWithUserColumn, userColumnOf } from '../../../../src/schema/user-column.js';
import { parentKeyOf } from '../../../../src/derived/integration/parent-keys.js';
import { asksForFeed } from '../../../../src/derived/sync/mode.js';
import { holdsKey, onDeleteOf, ownsTarget } from '../../../../src/schema/relationship-kinds.js';
import { partsOf } from '../../../../src/schema/parts.js';
import { deriveEntityKeys, familyKeys, keyName, neededColumnCheckName, tenantColumnIn, uniqueTargetName } from '../../../../src/derived/constraints/keys.js';
import {
  versionFields,
  versionRelationshipOf,
  versionTreeConstName,
  versionTreesOf,
  versionTreeWith,
} from '../../../../src/schema/versions.js';
import { deriveVersionConstraints } from '../../../../src/derived/constraints/versions.js';
import { versionOperation } from '../../../../src/derived/api/versions.js';
import { sqlTableName } from '../../../../src/config/table-naming.js';
import { rewriteSharedImport, runtimeImport, subsystemsImport } from '../../../../src/config/runtime-mode.mjs';
import { DEFAULT_CODEGEN_CONFIG } from '../../../../src/config/project-config.js';
import {
  ACTOR_CAPABILITY,
  COMMUNICATION_CAPABILITY,
} from '../../../../src/roles/derive.js';

// ============================================================================
// Pattern registry resolution
// ============================================================================


/**
 * Serialize a plain object as an idiomatic TypeScript object literal.
 * Unlike JSON.stringify, this emits bare identifier keys when legal
 * (matching the ADR-031 §4 example) and single-quoted strings. Only
 * the shapes that actually appear in validated pattern configs are
 * supported — strings, numbers, booleans, nulls, nested objects, and
 * arrays of the same. Anything else falls through to JSON.stringify
 * to stay safe.
 */
function renderPatternConfigLiteral(value, indent = '  ', initialIndent = '') {
  // `currentIndent` is the indent applied to the closing brace of the
  // outermost value; nested lines add one more level of `indent`.
  // Templates that emit this helper inside an already-indented block
  // (e.g. a class body indented by 2 spaces) should pass the block's
  // indent as `initialIndent` so the closing brace and child lines line
  // up correctly with the surrounding code.
  return _renderLiteral(value, indent, initialIndent);
}

/**
 * A config value that is a TypeScript identifier rather than a string — a
 * Drizzle table handle a library capability's resolved config carries
 * (`via: { table: meetingContacts }`, ADR-041.1). `_renderLiteral` writes it
 * bare; the resolver that produced it also returns the import.
 *
 * The marker is a module-private Symbol key, so no value parsed from YAML (an
 * app capability's verbatim `config:`) can ever be mistaken for one.
 */
const IDENTIFIER_REF = Symbol('codegen.identifierRef');

export function identifierRef(name) {
  return { [IDENTIFIER_REF]: name };
}

function isIdentifierRef(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value[IDENTIFIER_REF] === 'string'
  );
}

function _renderLiteral(value, baseIndent, currentIndent) {
  if (value === null) return 'null';
  if (isIdentifierRef(value)) return value[IDENTIFIER_REF];
  if (typeof value === 'string') {
    // Single-quoted TS string with \\ + ' escapes. Matches ADR-031 example style.
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const next = currentIndent + baseIndent;
    const items = value.map((v) => `${next}${_renderLiteral(v, baseIndent, next)}`);
    return `[\n${items.join(',\n')},\n${currentIndent}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    const next = currentIndent + baseIndent;
    const lines = entries.map(([k, v]) => {
      const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : `'${k}'`;
      return `${next}${key}: ${_renderLiteral(v, baseIndent, next)}`;
    });
    return `{\n${lines.join(',\n')},\n${currentIndent}}`;
  }
  // Anything else — fall back to a safe JSON serialization.
  return JSON.stringify(value);
}

/**
 * Resolve a library capability's repository config (ADR-041.1, CAP-3).
 *
 * CAP-1's hand-off renders a capability's `config:` block verbatim. The two
 * library capabilities need more: their mixins read Drizzle tables and column
 * keys, and the YAML names neither — it names roles, junctions and has_many
 * relationships. This resolves those names, once, at generation:
 *
 *   - `Communication` → `{ roles: { <role>: edge } }` from the `roles:` block.
 *     A one-role's column is its `belongsTo` entry's `camelField` — the FK
 *     CAP-2 already derived, not a second derivation. A many-role's junction is
 *     the manifest's `SCOPES.<table>`, which carries the table and the scope its
 *     rows are read under (LINK-1); its name is the one junction naming rule's
 *     (`junctionNaming`, `templates/_shared/junction-fan-out.mjs` — table
 *     `camelCase(pluralize(via))`, FK columns `<entity>_id`), which has no YAML
 *     override.
 *   - `Actor` → `{ kind }`, plus for a group the FK of the `has_many` that
 *     `members:` names, and the member entity's `SCOPES.<table>`.
 *
 * Returns `null` for any other capability (its config stays verbatim), else
 * `{ config, imports }`. Throws — a generation error, ADR-041 §4's posture — on
 * a missing or invalid `Actor` config, a `members:` that is not a has_many, or
 * a `Communication` entity with no roles.
 *
 * Exported for unit-testing.
 */
export function resolveLibraryCapabilityConfig(cap, ctx) {
  const {
    entityName,
    definition,
    relationships,
    belongsTo,
    modulesDir,
    entityLookup,
    relationsImport,
  } = ctx;

  if (cap.name === COMMUNICATION_CAPABILITY) {
    const declared = definition.roles || {};
    const roles = {};
    const imports = [];
    for (const [role, def] of Object.entries(declared)) {
      if (def.cardinality === 'one') {
        const fk = belongsTo.find((r) => r.role === role);
        if (!fk) {
          throw new Error(
            `[codegen] '${entityName}' role '${role}': no derived belongs_to — was the roles: block merged?`,
          );
        }
        roles[role] = { cardinality: 'one', target: def.target, column: fk.camelField };
        continue;
      }
      roles[role] = {
        cardinality: 'many',
        target: def.target,
        via: {
          scope: identifierRef(`SCOPES.${junctionNaming(def.via, modulesDir).tableVar}`),
          self: camelCase(`${entityName}_id`),
          target: camelCase(`${def.target}_id`),
        },
      };
      imports.push({ name: 'SCOPES', importPath: relationsImport });
    }
    if (Object.keys(roles).length === 0) {
      throw new Error(
        `[codegen] '${entityName}' declares the '${COMMUNICATION_CAPABILITY}' capability but no roles: — ` +
          `the two imply each other.`,
      );
    }
    return { config: { roles }, imports };
  }

  if (cap.name === ACTOR_CAPABILITY) {
    const parsed = cap.configSchema ? cap.configSchema.safeParse(cap.config ?? undefined) : null;
    if (!parsed || !parsed.success) {
      const detail = parsed
        ? parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join(', ')
        : 'no config schema';
      throw new Error(
        `[codegen] '${entityName}' declares the '${ACTOR_CAPABILITY}' capability, whose config is ` +
          `required: config: { ${ACTOR_CAPABILITY}: { kind: individual } } or ` +
          `{ kind: group, members: <has_many relationship> } (${detail}).`,
      );
    }
    const config = parsed.data;
    if (config.kind === 'individual') return { config: { kind: 'individual' }, imports: [] };
    const members = relationships[config.members];
    if (!members || members.type !== 'has_many') {
      throw new Error(
        `[codegen] '${entityName}' ${ACTOR_CAPABILITY} members: '${config.members}' must name one of ` +
          `its has_many relationships.`,
      );
    }
    // The member entity's table export comes from ITS YAML (`plural:`) — never
    // re-pluralized here (charter I1). A group's members may be its own kind.
    const target = members.target === entityName ? definition.entity : entityLookup ? entityLookup(members.target) : null;
    if (!target) {
      throw new Error(
        `[codegen] '${entityName}' ${ACTOR_CAPABILITY} members: '${config.members}' targets ` +
          `'${members.target}', which has no entity YAML in the entities directory.`,
      );
    }
    return {
      config: {
        kind: 'group',
        members: {
          scope: identifierRef(`SCOPES.${entityModuleNaming(target, modulesDir).plural}`),
          foreignKey: camelCase(members.foreign_key),
        },
      },
      imports: [{ name: 'SCOPES', importPath: relationsImport }],
    };
  }

  return null;
}

/** A spine's comma-separated inherited-method lines, as single names. Exported for unit-testing. */
export function splitMethodList(lines) {
  return (lines ?? []).flatMap((line) =>
    line.split(',').map((m) => m.trim()).filter(Boolean),
  );
}

// `resolvePatternComposition` lives in `src/patterns/resolve-composition.ts` — one function for hygen and the
// CLI's derivation (ADR-046). Re-exported here for the callers that reach it through this module.
export { resolvePatternComposition };

// ============================================================================
// Helper utilities
// ============================================================================

const pluralize = (s) => pluralizePkg.plural(s);

// ============================================================================
// Zod type mapping
// ============================================================================

/** A value a write and a read take by the same schema. */
const same = (schema) => ({ request: schema, row: schema });

/**
 * The Zod schema of each type, by `time` where it has one: `request` for what a write sends, `row` for what a row holds.
 * A name that is no `z.` expression is an export of `runtime/http/request.ts`.
 */
const VALUE_SCHEMAS = {
  string: same('z.string()'),
  integer: { request: 'requestInteger', row: 'z.number().int()' },
  // PG numeric is returned by Drizzle as a string (precision preservation): a request's number comes out as text too,
  // so the DTO type aligns with the entity type. Do arithmetic at the consumer via Number(value) or a BigNumber library.
  decimal: { request: 'requestDecimal', row: 'z.coerce.string<string | number>()' },
  boolean: same('z.boolean()'),
  uuid: same('z.guid()'),
  day: { request: TIME_VALUES.day.request, row: TIME_VALUES.day.row },
  moment: { request: TIME_VALUES.moment.request, row: TIME_VALUES.moment.row },
  wallClock: { request: TIME_VALUES.wallClock.request, row: TIME_VALUES.wallClock.row },
  // jsonb has no schema guarantees and routinely holds arrays, objects, or
  // scalars — z.unknown() preserves that. Use z.record(...) shaping in refine
  // code at the consumer if stricter validation is needed.
  json: same('z.unknown()'),
};

/**
 * The Zod schema of a field's VALUE, before nullability/optionality: the enum
 * of its choices or its type's schema, wrapped in `z.array()` for an array
 * type. The one place processFields and every DTO chain read it from. Zod is
 * shared by every target (TGT-0): it reads the field's facts, never a target's
 * column text.
 */
function zodValueFor({ type, time, hasChoices, choices }, side) {
  const element = arrayElementType(type);
  // A time field with no time value would be taken for any text.
  if (!time && timeValueOf({ type: element })) throw new Error(`[codegen] a ${element} field came without its time value.`);
  const value = hasChoices
    ? `z.enum([${choices.map(quoteLiteral).join(', ')}])`
    : (VALUE_SCHEMAS[time ?? element]?.[side] ?? 'z.unknown()');
  return isArrayType(type) ? `z.array(${value})` : value;
}

/** The exports of `runtime/http/request.ts` these printed schemas start with, sorted: what the file printing them imports. */
function requestImportsOf(schemas) {
  const heads = schemas.map((schema) => /^\w+/.exec(schema)?.[0]);
  return [...new Set(heads.filter((name) => Object.hasOwn(requestSchemas, name)))].sort();
}

// Fields injected by external_id_tracking behavior — only behavior-managed when
// that behavior is enabled (otherwise 'provider' etc. could be a legitimate
// user-declared field, e.g. on field_definition).
const EXTERNAL_ID_TRACKING_FIELDS = new Set([
  'external_id',
  'provider',
  'provider_metadata',
]);

// ============================================================================
// Field processors
// ============================================================================

/** The Zod checks a field's length bounds add to its write-DTO value (#772). */
export function zodLengthChecks({ minLength, maxLength }) {
  return (minLength != null ? `.min(${minLength})` : '') + (maxLength != null ? `.max(${maxLength})` : '');
}

/** A decimal's range in words, by which bounds it has. */
function decimalRangeWords(min, max) {
  if (min == null) return `number of at most ${max}`;
  if (max == null) return `number of at least ${min}`;
  return `number from ${min} to ${max}`;
}

/**
 * What a numeric field's range adds to its write-DTO value (DDL-1), by field type: the comparisons, and what the API docs
 * must be told in words (null where JSON Schema already says it). That the value is a number, and an integer one that a
 * column holds, is its type's schema (`requestDecimal`, `requestInteger`), range or not.
 * A decimal is a string in the DTO, and only the comparison is a float. Rounding never reorders two numbers, so a value
 * inside the range is never refused; one past a bound by less than a float can tell is refused by the CHECK, which is
 * exact. The API docs drop a `.refine`, so the range is also in the field's description there.
 */
const ZOD_RANGE = {
  integer: ({ min, max }) => ({ checks: (min == null ? '' : `.min(${min})`) + (max == null ? '' : `.max(${max})`), sentence: null }),
  decimal: ({ min, max }) => {
    const tests = [
      ...(min == null ? [] : [`globalThis.Number(v) >= ${min}`]),
      ...(max == null ? [] : [`globalThis.Number(v) <= ${max}`]),
    ];
    const words = decimalRangeWords(min, max);
    return { checks: `.refine((v) => ${tests.join(' && ')}, { error: 'must be a ${words}' })`, sentence: `A ${words}.` };
  },
};

function zodRange({ name, type, min, max }) {
  if (min == null && max == null) return { checks: '', sentence: null };
  return rowFor(`field '${name}' range on type`, ZOD_RANGE, type)({ min, max });
}

/**
 * The range's checks, described by its own sentence where the author wrote no `description:`. A schema keeps one
 * description, so beside an author's the two are joined (`zodWriteDescription`).
 */
export function zodRangeChecks(field) {
  const { checks, sentence } = zodRange(field);
  return sentence === null || field.description != null ? checks : `${checks}.meta({ description: '${sentence}' })`;
}

/** The text a write DTO's field ends its chain with: the author's `description:`, then the range's sentence. */
function zodWriteDescription(field) {
  const { description } = field;
  const { sentence } = zodRange(field);
  if (description === null || sentence === null) return description;
  // A full stop, unless the text already ends a sentence (inside a bracket or a quote too).
  const stop = /[.!?…]["'”’)\]]*$/.test(description) ? '' : '.';
  return `${description}${stop} ${sentence}`;
}

/**
 * Process entity fields into ProcessedField[]: each field's facts
 * (`deriveFieldFacts`, `src/derived/columns/`), its column as the project's
 * target renders it (`columns`, `src/targets/columns.ts`), and its Zod value.
 * One record per field, the shape every backend template reads (TGT-0).
 *
 * `enumResolver` resolves a `choices_of:` field to its owner's choices
 * (RFC-0006 §2.4); `null` where there is no lookup.
 */
export function processFields(fields, { entityName, enumResolver, columns }) {
  if (!columns) throw new Error(`processFields(${entityName}): columns (the target's column renderer) is required.`);
  return deriveFieldFacts(fields, enumResolver).map((f) => {
    const { drizzleType, drizzleChain, tsType } = columns.render(f);
    return {
      name: f.name,
      camelName: f.camelName,
      type: f.type,
      drizzleType,
      zodType: zodValueFor(f, 'request'),
      tsType,
      // Which time value it is (DATE-1), or null.
      time: f.time,
      nullable: f.nullable,
      required: f.required,
      hasDefault: f.hasDefault,
      // The declared `default:` value: the create DTO's `.default(…)` prints it (it printed `false` without it).
      default: f.default,
      // The declared `example:`, which the DTOs' prefill shows (src/derived/examples/).
      example: f.example,
      isPrimaryKey: false,
      drizzleChain,
      choices: f.choices,
      hasChoices: f.hasChoices,
      minLength: f.minLength,
      maxLength: f.maxLength,
      min: f.min,
      max: f.max,
      // What the field means, on one line, or null (MCP-1): the DTOs end its chain with it.
      description: f.description,
    };
  });
}

/**
 * Resolve a referenced entity's naming from ITS YAML (NAME-0, #630): table
 * export, module folder, and the folder's import path from this entity's own
 * module folder. A self-reference is this entity's own naming.
 *
 * `naming` is `{ entityName, ownNaming, modulesDir, entityLookup }`. A target
 * with no entity YAML is a generation error: every caller emits the target's
 * table unconditionally, and there is nothing else to read that name from.
 */
function resolveTargetNaming(target, naming) {
  const { entityName, ownNaming, modulesDir, entityLookup } = naming;
  let targetNaming;
  if (target === entityName) {
    targetNaming = ownNaming;
  } else {
    const block = entityLookup ? entityLookup(target) : null;
    if (!block) {
      const why = entityLookup ? entityLookup.missingEntity(target) : 'no entity lookup was supplied';
      throw new Error(
        `[codegen] '${entityName}' references '${target}', which has no entity YAML — ${why}. ` +
          `Its table and module folder are read from that YAML.`,
      );
    }
    targetNaming = entityModuleNaming(block, modulesDir);
  }
  return {
    plural: targetNaming.plural,
    moduleDir: targetNaming.moduleDir,
    importDir: relativeModuleDir(ownNaming.moduleDir, targetNaming.moduleDir),
  };
}

/**
 * Process belongs_to relationships into BelongsToRelation[]
 *
 * `fields` is the raw `fields:` map (snake_case keyed). When the FK column is
 * ALSO declared as a field (e.g. `conversation_id: { type: uuid, required:
 * true, index: true }`), the belongs_to column must inherit that field's
 * `required`/`nullable` (→ `.notNull()`) and `index: true` (→ a single-column
 * index). The FK field's
 * `unique: true` is NOT carried on the rel: `fieldUniqueEntries` reads the raw
 * `fields:` map (#511). The relationship moves the column out of `processedFields`, so
 * those declarations would otherwise be silently dropped. An explicit
 * `nullable:` on the relationship (or role) outranks the field declaration
 * (`foreignKeyColumnNullable`).
 */
function processBelongsTo(relationships, naming, fields, keys) {

  const result = [];

  for (const [relName, rel] of Object.entries(relationships)) {
    if (!holdsKey(rel)) continue;

    const target = rel.target;
    const field = rel.foreign_key;
    // Precedence: explicit relationship `nullable:` → the FK field's own
    // declaration → nullable. One rule, shared with the parser and REL-1.
    const fieldDef = fields[field];
    const nullable = foreignKeyColumnNullable(rel.nullable, fieldDef);
    const resolved = resolveTargetNaming(target, naming);
    const relatedPlural = resolved.plural;
    const isSelfFk = target === naming.entityName;

    // An absent on_delete is the type's default (ADR-021 `restrict`; a part_of is always `cascade`, ADR-048).
    const onDeleteYaml = onDeleteOf(rel);
    const onDelete = onDeleteAction(onDeleteYaml);

    // Relation key — names this edge's per-relationship members (the Integrated
    // write key `<relationKey>ExternalId`). For self-FKs derive from the FK
    // column name (parent_account_id → parentAccount) to avoid colliding with
    // the table's own snake_case name. Otherwise it is the RELATIONSHIP name,
    // verbatim, never the target's: two belongs_to onto one target
    // (`home_team` / `away_team` → `nba_team`) are two edges, and keying by
    // target gave them one write key between them (#731). Casing is #494 /
    // #697's, not changed here. A role names its own edge (CAP-2), so
    // `host: contact` and `organizer: contact` stay two. The rule is the
    // derivation's (`relationKeyName`, ADR-046).
    const relationKey = relationKeyName({
      name: relName,
      role: rel.role,
      foreignKey: field,
      isSelf: isSelfFk,
    });

    const key = keys.find((k) => k.relationship === relName);

    result.push({
      // The YAML key — joins this entry to the derived method its origin names.
      name: relName,
      field,
      role: rel.role ?? null,
      camelField: camelCase(field),
      relatedEntity: target,
      relatedEntityPascal: pascalCase(target),
      relatedTable: relatedPlural,
      relatedPlural,
      relatedImportDir: resolved.importDir,
      nullable,
      index: fieldDef?.index,
      importPath: `${resolved.importDir}/${emittedStem(target)}.entity`,
      relationKey,
      isSelfFk,
      onDelete,
      onDeleteYaml,
      // PART-2: a part's key. Its owner's soft delete hides it (`ownerScope`), so the soft-delete warning skips it.
      owns: ownsTarget(rel),
      // The relationship's key (`deriveEntityKeys`). One with columns beside the reference is a composite FK in the
      // extra-config list, so its column carries no `.references()`.
      hasOwnReference: key.beside.length === 0,
      keyColumns: [key.column, ...key.beside.map(([local]) => local)],
      relName,
    });
  }

  return result;
}

/**
 * Field-level `foreign_key:` + `index:` emission (#354, #355).
 *
 * Distinct from `relationships:`-driven belongs_to FKs (processBelongsTo),
 * which own their own column + import. This handles features declared
 * directly on a column field:
 *
 *   - `foreign_key: <table>.<column>` → append
 *     `.references((): AnyPgColumn => <table>.<column>)` to the column's Drizzle
 *     chain (every FK callback is annotated — #631, see `hasFk`)
 *     and record the cross-module import. The table segment is the Drizzle table
 *     export name (plural, e.g. `conversations`); the import comes from the
 *     entity whose YAML declares that plural, at its own folder (NAME-0).
 *
 *     **Host-owned tables (#636).** A `<table>` that no entity YAML generates
 *     belongs to the host application — a tenants table, a users table from an
 *     auth provider. That is a legitimate declaration, not an error: the
 *     reference is real, it is simply not codegen's to enforce. The column is
 *     emitted PLAIN — no `.references()`, no import — because the alternative
 *     is an import of a module codegen never writes. Referential integrity for
 *     a host-owned table is the host's, in its own migration. This is the same
 *     shape as the `tenant_id` column `tenant_scoped: true` emits (ADR-042):
 *     a bare `uuid`, pointing at a table codegen does not own.
 *   - `index: true` → emit a named single-column index in the pgTable
 *     extra-config callback (`<table>_<column>_idx`).
 *
 * Mutates each processed field's `drizzleChain` in place (the same objects are
 * later rendered via processedFields). Returns the imports + index
 * expressions the template needs.
 *
 * @param {object[]} renderedFields  the fields actually emitted as columns
 *                                   (nonFkFields — belongs_to FK columns excluded)
 * @param {object}   fields          raw field map keyed by snake_case name
 * @param {object}   naming          `resolveTargetNaming` context (this entity + the lookup)
 * @param {Set<string>|string[]} [ownedTables] table names codegen generates; a
 *   `foreign_key` outside this set is host-owned and emits no DB-level FK.
 *   Absent → every target is treated as owned (the pre-#636 behaviour), which
 *   only happens when a caller builds locals without prompt.js.
 * @param {Set<string>} [suppressedIndexNames] names of fields whose `index: true`
 *   is suppressed because another index already serves them: their unique index
 *   (#511) leads with the column, or they are the adopted tenant column (the
 *   tenant index is that index). Absent or empty → suppress nothing: an extra index is harmless, a
 *   silently dropped one is not.
 * @param {object}   constraints     the target's constraint renderer (`constraintRendererFor`, TGT-1): writes the
 *   `.references(…)` suffix and the index entry from their facts. Required.
 */
export function processFieldFeatures(renderedFields, fields, naming, ownedTables, suppressedIndexNames, constraints) {
  if (!constraints) {
    throw new Error(`processFieldFeatures(${naming?.entityName}): the target's constraint renderer is required (TGT-1).`);
  }
  // TABLE-0: a `foreign_key: <table>.<column>` names a SQL TABLE, and index
  // names are SQL identifiers — both read `entityTableName`. The `.references()`
  // callback and the import name the target's Drizzle EXPORT (its `plural`),
  // which differs from the table once `table` / a prefix is in play.
  const entityNamePlural = naming.ownNaming.plural;
  const entityTableName = naming.entityTableName;
  const owned = ownedTables === undefined
    ? null
    : (ownedTables instanceof Set ? ownedTables : new Set(ownedTables));
  const fkImports = [];
  const indexExpressions = [];
  const references = [];
  const seenImports = new Set();
  let hasFieldFk = false;

  for (const pf of renderedFields) {
    const field = fields[pf.name];
    if (!field) continue;

    // --- foreign_key (#354) ---
    if (typeof field.foreign_key === 'string' && field.foreign_key.includes('.')) {
      const [relatedTable, fkColumn] = field.foreign_key.split('.');
      const isSelfFk = relatedTable === entityTableName;
      // #636 — a target codegen does not generate is host-owned: emit the
      // column with no DB-level FK and no import rather than an import that
      // cannot resolve. Self-FKs are owned by definition.
      const isOwned = isSelfFk || owned === null || owned.has(relatedTable);
      if (isOwned) {
        // The segment names a TABLE: the entity that owns it is the one whose
        // SQL table name it is (NAME-0, TABLE-0) — not `singularize(table)`.
        let relatedExport = entityNamePlural;
        if (!isSelfFk) {
          const owner = naming.entityLookup?.byTable
            ? naming.entityLookup.byTable(relatedTable)
            : null;
          if (!owner) {
            const why = naming.entityLookup?.missingTable
              ? naming.entityLookup.missingTable(relatedTable)
              : 'no entity lookup was supplied';
            throw new Error(
              `[codegen] '${naming.entityName}' field '${pf.name}' foreign_key: '${field.foreign_key}' — ` +
                `the table '${relatedTable}' is not owned by any entity YAML (${why}). ` +
                `Either declare that entity (a YAML whose SQL table is '${relatedTable}'), or drop the ` +
                `column-level \`foreign_key:\` and keep '${pf.name}' a plain column; codegen ` +
                `cannot import a table it does not generate.`,
            );
          }
          const resolved = resolveTargetNaming(owner.name, naming);
          relatedExport = resolved.plural;
          if (!seenImports.has(relatedExport)) {
            seenImports.add(relatedExport);
            fkImports.push({
              relatedTable: relatedExport,
              importPath: `${resolved.importDir}/${emittedStem(owner.name)}.entity`,
            });
          }
        }
        // Every FK callback is annotated (#631): see `hasFk`. The suffix is the target's text (TGT-1).
        pf.drizzleChain += constraints.columnReference({
          column: pf.name,
          targetExport: relatedExport,
          targetTable: relatedTable,
          targetColumn: fkColumn,
          targetProp: fkColumn,
        });
        hasFieldFk = true;
        // `index: true` prints below, as any field's.
        if (field.index !== true) references.push({ column: pf.name, prop: pf.camelName, keyColumns: [pf.name], index: field.index, source: `field '${pf.name}' (foreign_key)` });
      }
      // else: host-owned target — plain column, no FK, no import. `index: true`
      // below still applies; a host-owned reference is usually worth indexing.
    }

    // --- index: true (#355) ---
    if (field.index === true && !(suppressedIndexNames && suppressedIndexNames.has(pf.name))) {
      const fact = columnIndex(defaultIndexName(entityTableName, [pf.name]), { column: pf.name, prop: pf.camelName });
      indexExpressions.push(indexRecord(constraints, fact, `field '${pf.name}' (index: true)`));
    }
  }

  return { fkImports, indexExpressions, references, hasFieldFk };
}

/** The `source` of a tenant's own index: on a table's own tenant column, and on a family child's copy of its base's. */
const TENANT_INDEX_SOURCES = new Set(['tenant_scoped', 'inherits: tenant column']);

/** An index fact as an extra-config entry. `fact` is kept: two entries that cover the same thing are refused by it. */
export function indexRecord(constraints, fact, source, comment = null) {
  return { comment, expr: constraints.index(fact, T), name: fact.name, builder: 'index', source, fact };
}

/** A CHECK entry of the extra-config list, whatever fact it renders. */
function checkRecord(expr, name, source, comment = null) {
  return { comment, expr, name, builder: 'check', source };
}

/**
 * Unique constraint emission (#356, #511, #784, IDENT-1). The input is every unique an entity has: field-level
 * `unique: true` lowered by `fieldUniqueEntries` (#511), the top-level `unique_indexes:` entries, then the ones the
 * generator declares: a custom-field value table's key (`eavValueEntries`) and the `external_id_tracking` identity
 * (`identityEntries`). Each entry is
 * `{ fields, name?, where?, nulls_not_distinct?, tenant?, user?, after_delete?, natural_key?, names?, note?, source }`; `names`
 * and `note` are the generator's own.
 *
 * What an entry becomes, one constraint or two, and what they are called is `uniqueFactsOf` / `uniqueNames`
 * (`src/derived/constraints/uniques.ts`, the one owner of when two empty values collide). The builder and its text are
 * the target's (`constraints.unique`, TGT-1). What is decided here is what is refused, as a generation error:
 * - C1 a listed name that is not a column of the table;
 * - C2 the tenant column listed (a tenant_scoped entity adds it, and a global rule leaves it out), except as the one field
 *   of a rule that says one per tenant (`keysBesideTenant`), or a key listed twice;
 * - C6 a `natural_key` whose upsert could never conflict for a row with no tenant (`nulls_not_distinct: false` over a
 *   tenant column that can be empty; the schema's R11 covers the listed columns);
 * - what any raw SQL over a table refuses (`tableSql`, DDL-1).
 *
 * `table` is the entity's `RuledTable`: its column facts (a column's nullability is read there) and the column that carries
 * the row's tenant, its own or a family child's copy of its base's; `null` when neither is tenant_scoped.
 */
function processUniqueIndexes(
  entries,
  { table, userColumn, softDelete, constraints },
) {
  const { entityName, tableName, columns: tableColumns, tenantColumn } = table;
  const columnByName = new Map(tableColumns.map((c) => [c.name, c]));
  const tenant = tenantColumn === null ? null : columnByName.get(tenantColumn);
  if (tenant === undefined) throw new Error(`[codegen] '${entityName}': the tenant column '${tenantColumn}' is not a column of '${tableName}'.`);
  // UNIQUE-1: the column that says whose row it is, when the entity has one of its own.
  const person = userColumn === null ? null : columnByName.get(userColumn);
  if (person === undefined) throw new Error(`[codegen] '${entityName}': the user column '${userColumn}' is not a column of '${tableName}'.`);

  // UNIQUE-1: the column that says the row is deleted, when the entity's own table has one.
  const deleted = softDelete ? columnByName.get('deleted_at') : null;
  if (deleted === undefined) throw new Error(`[codegen] '${entityName}': soft_delete, and '${tableName}' has no deleted_at.`);

  return entries.flatMap((ui) => {
    const label = `[codegen] '${entityName}' ${ui.source}`;
    // DDL-1 (#820): `tenant: false` is a global rule. ADR-042 says what that gives away.
    const isGlobal = ui.tenant === false;
    if (isGlobal) requireTenant(table, label);
    const seen = new Set();
    const listed = keysBesideTenant(ui, tenant?.name ?? null);
    // With no key of its own, a partial rule would need an index over nothing for the rows with no tenant.
    if (listed.length === 0 && ui.where !== undefined && ui.nulls_not_distinct === undefined && tenant.nullable && personOfRule(ui, person) === null) {
      throw new Error(
        `${label}: a 'where:' over the tenant column alone can't count the rows with no tenant as one, and '${tenant.name}' can be empty. ` +
          `Write 'nulls_not_distinct: false' to leave those rows free, or drop 'where:'.`,
      );
    }
    const targets = listed.map((raw, i) => {
      const key = typeof raw === 'string' ? { field: raw } : raw;
      if (tenant !== null && key.field === tenant.name) {
        throw new Error(
          isGlobal
            ? `${label}: with the tenant column '${key.field}' the rule is per tenant again. Remove '${key.field}' for a global rule, or 'tenant: false' for one per tenant.`
            : `${label}: '${key.field}' must not be listed in fields — it is the tenant column, and a tenant_scoped entity prefixes it automatically. ` +
              `It is listed only as the one field of a rule that is not a natural_key: one per tenant.`,
        );
      }
      const on = keyTarget(key, table, key.expression === undefined ? label : `${label} fields[${i}]`);
      if (seen.has(targetText(on))) throw new Error(`${label}: ${'column' in on ? `field '${on.column}'` : targetText(on)} is listed twice.`);
      seen.add(targetText(on));
      return on;
    });
    if (ui.natural_key === true && ui.nulls_not_distinct === false && tenant?.nullable) {
      throw new Error(
        `${label}: natural_key with nulls_not_distinct: false, and the tenant column '${tenant.name}' can be empty. ` +
          `Rows with no tenant would never conflict, so each upsert would insert another one. Drop nulls_not_distinct.`,
      );
    }

    const where = ui.where === undefined ? null : tableSql(ui.where, table, `${label} where`);
    if (where !== null) assertKnownChoices(where, table.columns, `${label} where`);
    const facts = uniqueFactsOf({
      keys: targets.map((on) => ('column' in on ? columnByName.get(on.column) : on)),
      tenant: isGlobal ? 'global' : tenant,
      person: personOfRule(ui, person),
      live: liveOfRule(ui, deleted),
      where,
      nullsNotDistinct: ui.nulls_not_distinct,
      names:
        ui.names ??
        uniqueNames(tableName, targets.flatMap((on) => ('column' in on ? [on.column] : [])), isGlobal || tenant === null ? null : tenant.name, ui.name),
    });
    return facts.map((fact) => {
      const { expr, builder, comment } = constraints.unique(fact, T);
      return {
        name: fact.name,
        comment: [ui.note, comment, fact.person ? 'user_tracking: each person has their own' : null].filter(Boolean).join('; ') || null,
        expr,
        builder,
        // A rule the author narrowed, or its second index: what the generator narrowed to the live rows is still the same rule.
        partial: where !== null || fact.tenant === 'none',
        fact,
        columns: fact.keys.map(targetText),
        source: ui.source,
        noTenant: fact.tenant === 'none',
        authorName: ui.name,
      };
    });
  });
}

/**
 * The identity's unique (`external_id_tracking`): the ON CONFLICT target of `integrationUpsertOne`, as one more entry of
 * the table's uniques. Both columns can be empty (a row made by hand, or detached), so on a tenant-scoped entity it is
 * an index per tenant and, when the tenant column can be empty, one for the rows with no tenant.
 */
function identityEntries({ hasExternalIdTracking, tableName, tenantColumn }) {
  if (!hasExternalIdTracking) return [];
  return [
    {
      fields: ['provider', 'external_id'],
      user: false, // UNIQUE-1: the identity is not per person here; a sync's own step adds that.
      after_delete: 'taken', // and a deleted row keeps it: a sync would otherwise bring back what a person deleted.
      names: identityNames(tableName, tenantColumn !== null),
      note: 'external_id_tracking behavior — ON CONFLICT target for integrationUpsert',
      source: 'external_id_tracking',
    },
  ];
}

/**
 * The unique of a custom-field value table (`eav_value_table`, UPSERT-1): one current value per owner and field, the ON
 * CONFLICT target of `upsertCurrentValues`. Its columns are NOT NULL (`eavValueTableIssues`), so it is always one
 * constraint.
 */
function eavValueEntries({ eavValueTable, tableName }) {
  if (!eavValueTable) return [];
  return [
    {
      fields: [...EAV_VALUE_KEY],
      user: false,
      after_delete: 'taken',
      names: eavValueNames(tableName),
      note: 'eav_value_table: one current value per owner and field — ON CONFLICT target for upsertCurrentValues',
      source: 'eav_value_table',
    },
  ];
}

/** Postgres keeps 63 bytes of an identifier and truncates the rest without a word. */
export const PG_IDENTIFIER_MAX_BYTES = 63;

/** What a numeric column's CHECK is there for, by its type, as a message names it. */
const RANGE_SOURCES = { decimal: 'its database check: a number, within min / max', integer: 'min / max' };

/** An entry of a YAML list that has a `name:` key, so a message may tell its author to write one. */
const TAKES_A_NAME = /^(unique_)?indexes\[/;

/** What to do about a reference's index whose default name is too long: the author's own entry, before the table's name. */
function ownEntryFix(ref, tenantColumn) {
  const entry = `indexes: [{ fields: [${ref.column}]${tenantColumn === null ? '' : ', tenant: false'}, name: a_shorter_one }]`;
  const instead = ref.index === true ? ', in place of its `index: true`' : '';
  return `Declare the index yourself, with a shorter name: ${entry}${instead}. Or shorten the table name with \`entity.table:\` (TABLE-0), which renames the table.`;
}

/** Where the author of a rule with a too long name can write another, by what declared it; `''` where no YAML can. */
function nameHint(source) {
  if (TAKES_A_NAME.test(source)) return ', or give the entry a `name:`';
  if (source.endsWith('(unique: true)')) return ', or declare it under `unique_indexes:` instead, with a `name:`';
  return '';
}

/**
 * C3, C4 (#784) and C5: every name in the extra-config callback is distinct and at most
 * 63 bytes (C5; explicit FK names are #921's), and no
 * two non-partial uniques cover the same column set. Partial entries are exempt
 * from C4 — two partial entries over the same columns with different
 * predicates are the documented use. Nor are two indexes the same but for their name (DDL-1).
 */
export function assertDistinctConstraints(tableConstraints, entityName, { identifierMaxBytes, databaseName }) {
  if (identifierMaxBytes === undefined || !databaseName) {
    throw new Error(`assertDistinctConstraints(${entityName}): the pair's identifierMaxBytes and databaseName are required (TGT-2b).`);
  }
  const names = new Map();
  const colSets = new Map();
  const indexes = new Map();
  for (const c of tableConstraints) {
    // Two names that differ only after byte 63 are one name to Postgres: a silent collision (or a
    // constraint the author cannot find by the name they read). Only the names the entity table's extra-config
    // callback declares pass through here; a single-column `.references()` FK is named by Drizzle and a
    // junction's table never calls this (a known gap, filed for a decision).
    // The limit is the database's (TGT-2b: `identifierMaxBytes` on the pair's row; SQLite has none).
    if (identifierMaxBytes !== null && Buffer.byteLength(c.name) > identifierMaxBytes) {
      // An author's own `name:` is refused past 63 by the schema, so what overflows here is what codegen added to it.
      const fix =
        c.fix !== undefined
          ? c.fix
          : c.noTenant && c.authorName !== undefined
          ? `It is that entry's own \`name:\` with '${NO_TENANT_SUFFIX}' added, for the rows with no tenant: shorten that ` +
            `\`name:\` to ${identifierMaxBytes - Buffer.byteLength(NO_TENANT_SUFFIX)} bytes or fewer.`
          : `A name starts with the SQL table name, so shorten that with \`entity.table:\` (TABLE-0), or rename the ` +
            `entity or relationship` +
            `${nameHint(c.source)}.`;
      throw new Error(
        `[codegen] '${entityName}': the name '${c.name}' (${c.source}) is ${Buffer.byteLength(c.name)} bytes; ` +
          `${databaseName} keeps ${identifierMaxBytes} and would truncate it. ${fix}`,
      );
    }
    // One rule said twice before a name used twice: the rule is the cause, and a name it shares only a symptom.
    if (c.builder === 'index') {
      const text = indexText(c.fact);
      if (indexes.has(text)) {
        const first = indexes.get(text);
        // Nobody can take the tenant's own index away, so the other entry is the one to remove.
        throw new Error(
          `[codegen] '${entityName}': ${first} and ${c.source} are the same index` +
            (TENANT_INDEX_SOURCES.has(first)
              ? `. The tenant's own index is this one already: remove ${c.source}.`
              : ': declare it once.'),
        );
      }
      indexes.set(text, c.source);
    }
    if ((c.builder === 'unique' || c.builder === 'uniqueIndex') && !c.partial) {
      const key = [...c.columns].sort().join(',');
      if (colSets.has(key)) {
        throw new Error(
          `[codegen] '${entityName}': ${colSets.get(key)} and ${c.source} declare the same unique over (${c.columns.join(', ')}). Declare it once.`,
        );
      }
      colSets.set(key, c.source);
    }
    // The second index of a rule has a name its author never wrote, so a clash says which index it is.
    const user = c.noTenant ? `${c.source} (its index for the rows with no tenant)` : c.source;
    if (names.has(c.name)) {
      const both = [names.get(c.name), user];
      throw new Error(
        `[codegen] '${entityName}': constraint name '${c.name}' is used by both ${both.join(' and ')}.` +
          `${both.some((source) => TAKES_A_NAME.test(source)) ? ' Give one of them another `name:`.' : ''}`,
      );
    }
    names.set(c.name, user);
  }
}

/**
 * Lower each raw `fields:` entry with `unique: true` into a single-field entry
 * for `processUniqueIndexes` (#511), in declaration order. `id` is skipped (the
 * primary key is unique by definition). Reads the raw map so a `belongs_to` FK
 * column declared in `fields:` is covered too.
 */
function fieldUniqueEntries(fields, tenantColumn) {
  return Object.entries(fields || {})
    .filter(([name, def]) => name !== 'id' && def && def.unique === true)
    .map(([name]) => ({
      // `unique: true` on the tenant column means one row per tenant: the
      // builder prefixes the tenant column itself, so the entry lists no field
      // and lowers to `unique(<tenant column>)`.
      fields: name === tenantColumn ? [] : [name],
      source: `field '${name}' (unique: true)`,
    }));
}

/**
 * Collect drizzle imports needed for entity fields
 */
function collectDrizzleImports(columns, processedFields, belongsTo, hasTimestamps, hasSoftDelete, hasExternalIdTracking, extraImports = []) {
  const imports = new Set(['pgTable', 'uuid']);

  for (const field of processedFields) {
    // The builder's import is the target's (TGT-0, ADR-047 §5): never a map read here.
    const importName = columns.importFor(field.drizzleType);
    if (importName) imports.add(importName);
  }

  // FK uuid columns from belongs_to
  if (belongsTo.length > 0) {
    imports.add('uuid');
  }

  // Behavior imports
  if (hasTimestamps || hasSoftDelete) {
    imports.add('timestamp');
  }

  // external_id_tracking behavior injects varchar + jsonb columns plus a
  // unique index over (provider, external_id) — the ON CONFLICT target the
  // integration sink's integrationUpsert relies on.
  if (hasExternalIdTracking) {
    imports.add('varchar');
    imports.add('jsonb');
  }

  // Caller-supplied extras: the pg-core builders the extra-config callback
  // actually calls (`index`, `uniqueIndex`, `unique`), derived by use (#784) —
  // see processFieldFeatures / processUniqueIndexes.
  for (const extra of extraImports) {
    imports.add(extra);
  }

  return Array.from(imports).sort();
}

/**
 * Whether the field's create chain fills a value when the field is omitted (`.default(…)`). Today: a boolean with a
 * YAML `default:`. The one owner of that rule: the create chain applies it, and the update DTO overrides exactly these
 * fields (ZOD-1a), because an update built as `Create.partial()` would carry the default along. On Zod 4 an
 * `.optional()` around a `.default()` applies it, so a PATCH that omits the field would reset it.
 */
function createChainAppliesDefault(field) {
  return field.type === 'boolean' && field.hasDefault;
}

/**
 * A field's value as a write DTO takes it, before nullability and optionality: its type, its length bounds (#772) and its
 * range (DDL-1). Create and update both start from it; reads are not re-checked.
 */
function zodWriteValue(field) {
  return zodValueFor(field, 'request') + zodLengthChecks(field) + zodRangeChecks(field);
}

/**
 * Derive Zod chain for a field in create DTO context
 */
function zodChainForCreate(field) {
  const { nullable, required } = field;

  // Apply nullability and optionality INDEPENDENTLY. A nullable column accepts
  // null (`.nullable()`); a field without `required: true` may be omitted from
  // the create payload (`.optional()`). A field that is both gets
  // `.nullable().optional()`. Previously the `nullable` branch returned early,
  // so a nullable-and-optional field never got `.optional()` — forcing callers
  // to send an explicit `null` for every optional column (e.g. POST /accounts
  // rejecting a body that omits `domain`/`industry`).
  let base = zodWriteValue(field);

  if (createChainAppliesDefault(field)) {
    // `.default()` already makes the input optional in Zod.
    base += `.default(${field.default ?? false})`;
    return base;
  }

  if (nullable) base += '.nullable()';
  if (!required) base += '.optional()';
  return base;
}

/**
 * Derive Zod chain for a field in update DTO context: the create chain made optional, without its default (ZOD-1a).
 * It accepts exactly what `Create.partial()` accepts for the field, and an omitted field is left as it is.
 */
function zodChainForUpdate(field) {
  let base = zodWriteValue(field);
  // The create chain does not add `.nullable()` when it applies a default; neither does its update.
  if (field.nullable && !createChainAppliesDefault(field)) base += '.nullable()';
  return base + '.optional()';
}

/**
 * Derive Zod chain for a field in output DTO context
 */
function zodChainForOutput(field) {
  const base = zodValueFor(field, 'row');
  return field.nullable ? base + '.nullable()' : base;
}

// ============================================================================
// Query processing
// ============================================================================

/**
 * Process declarative queries from YAML queries: block.
 * Produces typed query metadata for template generation.
 */
function processQueries(queriesBlock, processedFields, entityNamePascal) {
  if (!queriesBlock || !Array.isArray(queriesBlock) || queriesBlock.length === 0) {
    return [];
  }

  // Build field name → TS type lookup
  const fieldTypeMap = {};
  for (const pf of processedFields) {
    fieldTypeMap[pf.name] = pf.tsType;
    fieldTypeMap[pf.camelName] = pf.tsType;
  }

  return queriesBlock.map((q) => {
    const byFields = Array.isArray(q.by) ? q.by : [];
    const selectFields = Array.isArray(q.select) ? q.select : [];
    const isUnique = q.unique ?? false;
    const viaTable = q.via ?? null;

    const params = byFields.map((f) => ({
      name: f,
      camelName: camelCase(f),
      tsType: fieldTypeMap[f] || fieldTypeMap[camelCase(f)] || 'string',
    }));

    let returnType;
    if (isUnique) {
      returnType = `${entityNamePascal} | null`;
    } else if (selectFields.length > 0) {
      const camelFields = selectFields.map((f) => camelCase(f));
      returnType = selectFields.length === 1
        ? `${fieldTypeMap[selectFields[0]] || fieldTypeMap[camelFields[0]] || 'string'}[]`
        : `globalThis.Pick<${entityNamePascal}, ${camelFields.map((f) => `'${f}'`).join(' | ')}>[]`;
    } else {
      returnType = `${entityNamePascal}[]`;
    }

    return {
      by: byFields,
      unique: isUnique,
      select: selectFields,
      order: q.order ?? null,
      limit: q.limit ?? null,
      via: viaTable,
      returnType,
      params,
      isUnique,
      viaTable,
      viaTableCamel: viaTable ? camelCase(viaTable) : null,
      selectFields: selectFields.map((f) => camelCase(f)),
      hasVia: viaTable != null,
      hasSelect: selectFields.length > 0,
      hasOrder: q.order != null,
      hasLimit: q.limit != null,
      hasMultipleParams: params.length > 1,
    };
  });
}

// ============================================================================
// Search query processing
// ============================================================================

/**
 * What the templates print of an entity's search. Whether it has one, and whether it takes custom fields, is the
 * derivation's to say; its filters by column are the `queries: - name: search` declaration's.
 *
 * A search compiles down to:
 *   - The service's `search`, which ANDs the filters (and the optional
 *     ilike search) into a `where` and pages through its `page`, so search
 *     returns the list's own `Page<T>` (#744), and a `SearchXsUseCase` class
 *     that calls it.
 *   - A thin `@Get('search')` controller route that runs the request
 *     querystring through a Zod schema before delegating.
 *   - A `searchUseCase` / output-path entry so the module/controller
 *     templates can emit imports + provider entries.
 *
 * An entity has one search: a second is refused before anything is
 * written (`searchIssues`, `src/derived/api/searches.ts`).
 */
function processSearchQueries(apiSurface, queriesBlock, columns, entityName, entityNamePascal, entityNamePlural, entityNamePluralPascal) {
  if (!apiSurface.service.methods.some((m) => m.kind === 'search')) return null;
  const customFields = apiSurface.repository.methods.some((m) => m.kind === 'fields_search');
  const search = (queriesBlock ?? []).find((q) => q && q.name === 'search') ?? {};
  const filters = search.filters ?? [];
  const searchField = typeof search.search === 'string' ? search.search : null;

  // The filters schema's fields, one line each: the Nest search controller and the pattern-stack search command (H-1)
  // both print the schema from these lines, so they can't drift.
  // One row per kind of column a filter can take, read from the column's own fact, so a column codegen adds has its type
  // too (HIDDEN-1). An id is any uuid; an enum its choices; a decimal is text that is a number. JSON and a list have no
  // row, and are refused by name.
  // A querystring carries strings and a command's caller may send the value itself, so numbers and booleans take both.
  // Not a bare `z.coerce`: it reads the text 'false' as true and an empty one as 0, and a filter that is misread answers
  // with rows nobody asked for. And what a row lets through reaches the database, which answers a text it can't read as
  // the column's type with an error, a 500: so a row refuses what its column can't hold.
  // `document` is what the API document says of the same key (HTTP-1), beside the chain that reads it; `tsType` is what the
  // service takes.
  // A decimal and the three time values are read by a schema of `runtime/http/request.ts` (`request` names its export).
  // The time values are filtered as a body sends them, so a day is no moment and a moment no day, and the document's form
  // of each is the schema's own.
  // `ordered`: its filter takes a range too (`amount.over`). Nothing else says which kinds do.
  const timeKind = (value) => {
    const { ts, request } = TIME_VALUES[value];
    return { ordered: true, tsType: () => ts, request, chain: () => request, document: () => requestSchemas[request].meta().sentAs };
  };
  const FILTER_KINDS = {
    uuid: { ordered: false, tsType: () => 'string', chain: () => 'z.guid()', document: () => ({ type: 'string', format: 'uuid' }) },
    enum: {
      ordered: false,
      tsType: (f) => f.choices.map(quoteLiteral).join(' | '),
      chain: (f) => `z.enum([${f.choices.map(quoteLiteral).join(', ')}])`,
      document: (f) => ({ enum: f.choices }),
    },
    boolean: {
      ordered: false,
      tsType: () => 'boolean',
      chain: () => "z.union([z.boolean(), z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] })], 'expected true or false')",
      document: () => ({ type: 'boolean' }),
    },
    // The one number type, a 32-bit column.
    integer: {
      ordered: true,
      tsType: () => 'number',
      chain: () => "z.union([z.int32(), z.string().regex(/^-?\\d+$/).transform(globalThis.Number).pipe(z.int32())], 'expected a whole number')",
      document: () => ({ type: 'integer' }),
    },
    string: { ordered: false, tsType: () => 'string', chain: () => 'z.string()', document: () => ({ type: 'string' }) },
    decimal: {
      ordered: true,
      tsType: () => 'string',
      request: 'requestDecimal',
      chain: () => 'requestDecimal',
      document: () => requestSchemas.requestDecimal.meta().sentAs,
    },
    day: timeKind('day'),
    moment: timeKind('moment'),
    wallClock: timeKind('wallClock'),
  };
  const filterRow = (f) => rowFor(`'${entityName}' search filter '${f.camelName}': type`, FILTER_KINDS, f.kind);
  const resolvedFilters = filters.map((name) => {
    const column = columns.find((c) => c.prop === camelCase(name));
    if (!column) throw new Error(`'${entityName}': its search filters by '${name}', and '${entityName}' has no such column.`);
    const kind = column.isArray ? `${column.kind}[]` : (column.time ?? column.kind);
    const f = { name, camelName: column.prop, kind, choices: column.choices };
    return { ...f, tsType: filterRow(f).tsType(f), ordered: filterRow(f).ordered };
  });
  const ranged = resolvedFilters.some((f) => f.ordered);
  const chain = (f) => (f.ordered ? `ranged(${filterRow(f).chain(f)})` : filterRow(f).chain(f));
  // How both HTTP layers read the query, where a name in it may have a dot: the call of `queryReader` they print.
  const columnNames = `[${resolvedFilters.map((f) => `'${f.camelName}'`).join(', ')}]`;
  // With no filter that takes a range, no column's name has a dot to take out.
  const queryReader = ranged || customFields ? `queryReader(${ranged ? columnNames : '[]'}${customFields ? '' : ', false'})` : null;
  const filtersSchemaFields = [
    ...resolvedFilters.map((f) => `  ${f.camelName}: ${chain(f)}.optional(),`),
    ...(searchField ? ['  search: z.string().optional(),'] : []),
    // FIELDS-2: every custom field its tenant has is a filter. Which ones there are, the store looks up.
    ...(customFields ? ['  fields: customFieldsFilterSchema.optional(),'] : []),
  ];

  const rangeWords = Object.entries(RANGE_WORDS).map(([word, { says }]) => `${word} (${says})`).join(', ');

  return {
    filters: resolvedFilters,
    // The keys a caller filters by, as the list's refusal of an unknown key names them (HTTP-1).
    filterKeys: [...resolvedFilters.map((f) => f.camelName), ...(searchField ? ['search'] : []), ...(customFields ? ['fields.<key>'] : [])],
    // The same keys as the API document lists them.
    filterParams: [
      ...resolvedFilters.flatMap((f) => [
        { name: f.camelName, ...filterRow(f).document(f), description: `Only rows whose ${f.camelName} is this.` },
        ...(f.ordered ? Object.entries(RANGE_WORDS).map(([word, { says }]) => ({ name: `${f.camelName}.${word}`, ...filterRow(f).document(f), description: `Only rows whose ${f.camelName} is ${says}.` })) : []),
      ]),
      ...(searchField ? [{ name: 'search', type: 'string', description: `Only rows whose ${camelCase(searchField)} contains this, in any case.` }] : []),
      // In words: the document is the same for everybody, and each tenant has its own keys.
      ...(customFields ? [{ name: 'fields.{key}', type: 'string', description: `Only rows whose custom field {key} is this: fields.stage=won. An option is its key; a field with several options takes the parameter more than once, and only rows with all of them match. A number, a day or a moment also takes a range, as fields.budget.over=100, with ${rangeWords}. GET /${entityNamePlural}/custom-fields lists the keys.` }] : []),
    ],
    customFields,
    ranged,
    queryReader,
    filtersSchemaFields,
    requestImports: [...new Set(resolvedFilters.map((f) => filterRow(f).request).filter(Boolean))].sort(),
    searchField,
    searchFieldCamel: searchField ? camelCase(searchField) : null,
    useCaseClassName: `Search${entityNamePluralPascal}UseCase`,
    filtersSchemaName: `${entityNamePascal}FiltersSchema`,
    inputTypeName: `Search${entityNamePluralPascal}Input`,
  };
}

// ============================================================================
// Integration write-surface derivation (#374)
// ============================================================================

/**
 * Shared delete-knob → softDelete boolean mapping rule (#490).
 *
 * Applied at BOTH derivations (repo config + sink body) so the two always agree:
 *   soft      → true  (set deletedAt)
 *   tombstone → false (null externalId/provider)
 *   absent    → !!hasSoftDelete  (preserve today's default)
 *   noop      → !!hasSoftDelete  (repo config irrelevant for noop — sink short-circuits)
 *
 * The sink only needs 'delegate' | 'noop' for its body decision; this helper
 * is for the REPO config boolean. Mirrored verbatim in buildSinkInput caller
 * (adapter-emission-generator.ts) for the contract test (spec Tests §3d).
 *
 * @param {'soft'|'tombstone'|'noop'|undefined} deleteKnob
 * @param {boolean} hasSoftDelete
 * @returns {boolean}
 */
export function resolveSoftDeleteBoolean(deleteKnob, hasSoftDelete) {
  if (deleteKnob === 'soft') return true;
  if (deleteKnob === 'tombstone') return false;
  return !!hasSoftDelete; // absent OR noop → preserve current default
}

/**
 * What each lookup of a resolved parent key emits (`lookup` on a `PARENT_KEYS` row, src/derived/integration/
 * parent-keys.ts, which alone decides which kinds resolve), one row per lookup — the runtime's `FK_LOOKUPS` reads the
 * same names. `ref` is the entity (its table export) whose table AND scope the lookup reads, printed as the relations
 * manifest's one entry for it, `SCOPES.<ref>` (IDENT-1); `via` is a table var name the template emits as a live
 * identifier. `null`: not emitted. A `local_id` parent has no lookup: the write carries the FK column itself (a local FK).
 */
const PARENT_KEY_RESOLVERS = {
  self: { ref: () => null, via: () => null },
  parent: { ref: (rel) => rel.relatedTable, via: () => null },
  base: { ref: (_rel, key) => key.base.table, via: (rel) => rel.relatedTable },
};

/**
 * Pre-compute the inbound-integration write surface for a `pattern: Integrated` entity.
 * Keeps the EJS thin + unit-testable: the template hand-emits the integrationConfig
 * literal (so a resolver can name its parent's scope and table, live values
 * renderPatternConfigLiteral cannot express) using these locals.
 *
 * Returns null when the entity is not Integrated.
 *
 * @param {string} patternName     resolved pattern name
 * @param {object[]} processedFields  nonFkFields (camel + tsType + nullable)
 * @param {object[]} belongsTo      belongsTo entries
 * @param {boolean} hasTimestamps
 * @param {boolean} eavEnabled
 * @param {boolean} hasSoftDelete
 * @param {object} [sinkPolicy]       integration.sink knobs {delete?, exclude_fields?}
 * @param {object|null} [tenancy]    `resolveTenancy`'s result (ADR-042, #791) —
 *   prefixes the ON CONFLICT target with the tenant column, and keeps an
 *   ADOPTED tenant column (a field or a belongs_to) out of the write surface:
 *   the runtime stamps it, and the upsert `set` must never rewrite it (#715).
 * @param {(rel: object) => { kind: string, lookup: string | null, base: { table: string } | null }} parentKeyFor
 *   each `belongs_to`'s parent key (`parentKeyOf`, src/derived/integration/parent-keys.ts), with the base's table
 *   export resolved for a `base_external_id` parent. Required for an Integrated entity.
 * @param {boolean} [noTenantIndex]   the identity has a second unique index, for the rows with no tenant (IDENT-1).
 *   Required with `tenancy`: read as "it has none", an absent one would aim an upsert with no tenant at the wrong index.
 * @param {{ prop: string } | null} [userColumn]   `userColumnOf`'s result (USER-1) — the write may name the row's owner,
 *   and a conflict never moves the row to another user, so it is no copy-through column.
 */
export function buildIntegrationSurface(patternName, processedFields, belongsTo, hasTimestamps, eavEnabled, hasSoftDelete, sinkPolicy, tenancy = null, parentKeyFor = null, noTenantIndex, userColumn = null) {
  if (patternName !== 'Integrated') return null;
  if (tenancy && typeof noTenantIndex !== 'boolean') {
    throw new Error('buildIntegrationSurface: a tenant-scoped surface must be told whether the identity has an index for the rows with no tenant.');
  }
  const tenantProp = tenancy ? tenancy.prop : null;
  const isStamped = (prop) => prop === tenantProp || prop === userColumn?.prop;

  // Per-field exclusion (#490): drop declared-excluded fields from copy-through.
  // Exclusion targets copy-through scalars only (FK columns and user_id are
  // rejected at schema validation — the schema superRefine guards both).
  // Match on snake_case `name` (how processedFields.name is keyed) so a
  // multi-word field like `conversation_external_id` matches correctly.
  const excludeSet = new Set(sinkPolicy?.exclude_fields ?? []);

  // Copy-through columns: every non-FK declared field. external_id_tracking
  // columns (external_id/provider/provider_metadata) are injected by the
  // behavior, NOT present in processedFields, so they're already excluded.
  // Excluded fields (#490) are also dropped here — they are removed from the
  // copy-through write surface so integrationUpsertOne never clobbers them.
  const writeColumns = processedFields
    .filter((f) => !excludeSet.has(f.name) && !isStamped(f.camelName))
    .map((f) => f.camelName);

  // Each belongs_to's parent key (docs/specs/integration-local-parent-keys.md): an integrated parent (or a family
  // child whose base is integrated) is named by its external id and resolved — an FK resolver, writeKey
  // `${relationKey}ExternalId` (Decision 4); a parent that is not integrated is named by the FK column itself, written
  // as given — a local FK. Strictness is the FK COLUMN's nullability either way: a NOT NULL key that is missing (or,
  // for a resolver, unresolved) fails the item, since writing null there would fail the insert anyway; a nullable
  // one stays opportunistic. `rel.nullable` is the column's resolved nullability (`foreignKeyColumnNullable`). (#374, #613)
  const parents = belongsTo
    .filter((rel) => rel.camelField !== tenantProp)
    .map((rel) => ({ rel, key: parentKeyFor(rel) }));
  const fkResolvers = parents
    .filter(({ key }) => key.lookup !== null)
    .map(({ rel, key }) => ({ rel, key, write: rowFor(`'${rel.relatedEntity}' parent lookup`, PARENT_KEY_RESOLVERS, key.lookup) }))
    .map(({ rel, key, write }) => ({
      column: rel.camelField,
      writeKey: `${rel.relationKey}ExternalId`,
      lookup: key.lookup,
      // The entity whose table holds (provider, external_id), and the parent's own table when that is a base's (else null).
      ref: write.ref(rel, key),
      via: write.via(rel),
      isSelfFk: rel.isSelfFk,
      nullable: rel.nullable,
      strict: !rel.nullable,
      relatedTable: rel.relatedTable,
      relatedEntity: rel.relatedEntity,
      importPath: rel.importPath,
    }));
  const localFks = parents
    .filter(({ rel, key }) => key.lookup === null && !isStamped(rel.camelField))
    .map(({ rel }) => ({ column: rel.camelField, strict: !rel.nullable }));

  // Projection columns: id + externalId + ALL copy-through columns + local FK
  // columns + timestamps. Omits provider/provider_metadata.
  // Projection keeps excluded fields (#490) — exclusion is write-surface only.
  // The find VIEW also keeps them (bare passthroughs); the sink's `compares`
  // names them `not_compared` (SYNC-DIFF-1).
  const projectionColumns = [
    'id',
    'externalId',
    ...processedFields.map((f) => f.camelName),
    ...belongsTo.map((rel) => rel.camelField),
    ...(hasTimestamps ? ['createdAt', 'updatedAt'] : []),
  ];

  // The integrationConfig object literal the template hand-emits.
  // softDelete: use resolveSoftDeleteBoolean (delete knob takes precedence over
  // !!hasSoftDelete default; noop/absent both preserve !!hasSoftDelete, spec §Delete).
  const integrationConfig = {
    // A tenant-scoped entity upserts on (<tenant column>, provider, external_id),
    // and a row with no tenant on the index of its own where the table has one:
    // the generated config states both, so the runtime never has to introspect
    // the table to find out (charter I1). They match the emitted uniques.
    conflictTarget: tenantProp
      ? [tenantProp, 'provider', 'externalId']
      : ['provider', 'externalId'],
    noTenantIndex: noTenantIndex === true,
    writeColumns,
    projectionColumns,
    eav: !!eavEnabled,
    softDelete: resolveSoftDeleteBoolean(sinkPolicy?.delete, hasSoftDelete),
  };

  // TIntegrationProjection fields: id + externalId + copy-through (typed) + each local
  // FK column (typed string, nullable per rel) + createdAt/updatedAt.
  const projectionFields = [
    { camelName: 'id', tsType: 'string' },
    { camelName: 'externalId', tsType: 'string' },
    ...processedFields.map((f) => ({
      camelName: f.camelName,
      tsType: f.nullable ? `${f.tsType} | null` : f.tsType,
    })),
    ...belongsTo.map((rel) => ({
      camelName: rel.camelField,
      tsType: rel.nullable ? 'string | null' : 'string',
    })),
    ...(hasTimestamps
      ? [
          { camelName: 'createdAt', tsType: 'Date' },
          { camelName: 'updatedAt', tsType: 'Date' },
        ]
      : []),
  ];

  // TIntegrationWrite fields: externalId:string, copy-through (typed, nullable-aware),
  // one `<writeKey>?: string | null` per FK, fields?: Record<string, unknown>.
  // Excluded fields (#490) are dropped from writeFields too — same exclusion set
  // as writeColumns. The projection keeps them (projectionFields below).
  const writeFields = processedFields
    .filter((f) => !excludeSet.has(f.name) && !isStamped(f.camelName))
    .map((f) => ({
      camelName: f.camelName,
      tsType: f.nullable ? `${f.tsType} | null` : f.tsType,
    }));
  const writeFkFields = [
    ...fkResolvers.map((fk) => ({ name: fk.writeKey, tsType: 'string | null' })),
    ...localFks.map((fk) => ({ name: fk.column, tsType: 'string | null' })),
    // USER-1: the row's owner, named by the record. Left out, the acting user (or the sink's run) is the owner. A
    // `belongs_to` onto a synced user names it by that user's external id instead (its resolver, above).
    ...(userColumn !== null && !fkResolvers.some((fk) => fk.column === userColumn.prop)
      ? [{ name: userColumn.prop, tsType: projectionFields.find((f) => f.camelName === userColumn.prop).tsType }]
      : []),
  ];

  // The tables a resolver names itself, deduped (#368): a family child's own (`via`). The looked-up table comes with
  // its scope from the relations manifest (`SCOPES`), so it needs no import; a self-FK and a local FK need none either.
  const parentTableImports = [
    ...new Map(fkResolvers.filter((fk) => fk.via !== null).map((fk) => [fk.via, { table: fk.via, importPath: fk.importPath }])).values(),
  ];

  return {
    integrationConfig,
    fkResolvers,
    localFks,
    writeFields,
    writeFkFields,
    projectionFields,
    parentTableImports,
  };
}

// ============================================================================
// Main export
// ============================================================================

/**
 * The behaviors an entity HAS: those it declares plus those its pattern(s) imply (ADR-031), explicit first. The ONE
 * derivation for an entity's own behaviors and for its base's (`familyReads`, a child's `baseScope`). The relations
 * emitter's `behaviorNames` (`src/emitters/relations/build-graph.ts`) states the same rule with the throwing
 * `requireImpliedBehaviors`, deliberately: a manifest that silently dropped an unregistered pattern's behavior would
 * narrow a scope, where a template call has registered its patterns already.
 */
function resolvedBehaviorNames(def) {
  return resolveBehaviorNames(def.behaviors ?? [], def.entity);
}

/**
 * Build backend template locals from entity definition and base locals
 *
 * @param {object} definition - Parsed entity YAML
 * @param {object} baseLocals - Locals from main prompt.js
 * @returns {object} Merged locals with all backend variables
 */
/** The class graph's EAV definition owner must be the one the EAV block prints (both read `eav_definition_table`). */
function eavDefinitionOf(entityName, owner, expected, what) {
  if (owner !== expected) {
    throw new Error(
      `[codegen] '${entityName}': the class graph's ${what} takes '${owner}' (eav_definition), but the EAV block ` +
        `names '${expected}' — the two derivations disagree.`,
    );
  }
  return owner;
}

/**
 * Where each module a module imports lives (ADR-002: a class that takes another module's class gets it from that
 * class's home module, which exports it). WHICH modules, in what order, is the class graph's answer
 * (`moduleImports`, PW-1); this maps an edge's owner to the import its local block prints, and refuses an owner that
 * block does not name. Every such import prints `forwardRef(() => …)`: an ES-module cycle can close through a
 * junction's module or the EAV block's import, and `forwardRef` on an import that is not in a cycle changes nothing
 * at runtime.
 *
 * Exported for its refusals' tests (`class-graph-agreement.test.ts`): the class graph and the locals are derived
 * from one YAML, so no YAML reaches them.
 */
export function resolveModuleImport(owner, reason, ctx) {
  const { entityName } = ctx;
  if (reason === 'junction_fan_out') {
    const fan = ctx.junctionFanOut.find((f) => f.junction.name === owner);
    if (!fan) throw new Error(`[codegen] '${entityName}': the class graph fans out to junction '${owner}', which no fan-out block names.`);
    return { moduleClass: fan.junction.moduleClass, importPath: fan.junctionModuleImport };
  }
  if (reason === 'parts') {
    const part = ctx.partModules.find((p) => p.entity === owner);
    if (part) return { moduleClass: part.moduleClass, importPath: part.importPath };
  }
  if (reason === 'eav_field_values' && ctx.eavFieldValueModule) return ctx.eavFieldValueModule;
  if (reason === 'eav_definition' && ctx.eavDefinition) {
    eavDefinitionOf(entityName, owner, ctx.eavDefinition.entity, 'module');
    return { moduleClass: ctx.eavDefinition.moduleClass, importPath: ctx.eavDefinition.importPath };
  }
  if (reason === 'inherits' && ctx.baseModule?.entity === owner) {
    return { moduleClass: ctx.baseModule.moduleClass, importPath: ctx.baseModule.importPath };
  }
  throw new Error(`[codegen] '${entityName}': the class graph reaches '${owner}' (${reason}), whose module folder is unknown here.`);
}

/**
 * What the service's constructor takes (L1, the LAYER-1 review), read from the class graph (`constructorParts`), as
 * the use cases' are: `service.ejs.t` prints the parameters, `<entity>.wiring.ts` the arguments (`deps.<depsField>`),
 * and the composition passes the same edges' owners, so the three cannot disagree on a class. Each row maps an edge
 * to its parameter through the local block that prints the class's import; an edge whose owner that block does not
 * name is a generation error naming both. A junction's service and the event bus are parameters only under
 * pattern-stack wiring (`JUNCTION_SERVICE_INJECTION`, `EVENT_BUS_INJECTION`); Nest injects them as properties.
 *
 * Exported for its refusals' tests (`class-graph-agreement.test.ts`).
 */
export function resolveServiceConstructorParams(graph, ctx) {
  const { entityName } = ctx;
  const SERVICE_PARAM = {
    own: () => ({ property: 'repository', modifier: 'protected override readonly', type: ctx.repositoryClass, depsField: 'repository' }),
    eav_field_values: () => ({
      property: 'fieldValues',
      modifier: 'private readonly',
      type: serviceClassName(EAV_FIELD_VALUE_ENTITY),
      depsField: FIELD_VALUES_DEPS_FIELD,
    }),
    eav_definition: (p) => {
      const owner = eavDefinitionOf(entityName, p.toOwner, ctx.eavDefinitionEntity, 'service');
      return { property: EAV_DEFINITION_REPO_PROPERTY, modifier: 'private readonly', type: repositoryClassName(owner), depsField: repositoryPropertyName(owner) };
    },
    junction_fan_out: (p) => {
      const fan = ctx.junctionFanOut.find((f) => f.junction.name === p.toOwner);
      if (!fan) throw new Error(`[codegen] '${entityName}': the class graph fans out to junction '${p.toOwner}', which no fan-out block names.`);
      return {
        property: fan.junction.serviceProperty,
        modifier: 'private readonly',
        type: fan.junction.serviceClass,
        depsField: fan.junction.serviceProperty,
        injection: rowFor('target.wiring', JUNCTION_SERVICE_INJECTION, ctx.wiring),
      };
    },
  };
  const SERVICE_SYSTEM_PARAM = {
    event_bus: () => ({
      property: SYSTEM_DEPS_FIELD.event_bus,
      modifier: 'protected override readonly',
      type: 'ServiceEventBus | null',
      depsField: SYSTEM_DEPS_FIELD.event_bus,
      injection: rowFor('target.wiring', EVENT_BUS_INJECTION, ctx.wiring),
    }),
    typed_event_bus: () => ({
      property: SYSTEM_DEPS_FIELD.typed_event_bus,
      modifier: rowFor('target.wiring', TYPED_BUS_MODIFIER, ctx.wiring),
      type: 'TypedEventBus',
      depsField: SYSTEM_DEPS_FIELD.typed_event_bus,
    }),
  };
  return constructorParts(graph, ctx.serviceClass)
    .map((p) => {
      const row = p.kind === 'class' ? SERVICE_PARAM[p.reason] : SERVICE_SYSTEM_PARAM[p.system];
      if (!row) {
        const what = p.kind === 'class' ? `${p.to} (${p.reason})` : `the '${p.system}' system`;
        throw new Error(`[codegen] '${entityName}': ${ctx.serviceClass} takes ${what}, which service.ejs.t prints no parameter for.`);
      }
      return row(p);
    })
    .filter((param) => (param.injection ?? 'constructor') === 'constructor');
}

export function buildBackendLocals(ownDefinition, baseLocals) {
  // LADDER-1 / FIELDS-1: this entity's own document, as the set's loader completes every other one.
  const entitySet = baseLocals.entityLookup?.definitions ? [...baseLocals.entityLookup.definitions()] : [];
  const definition = withCustomFieldColumns(withChildrenChoices(ownDefinition, entitySet), entitySet);
  const entity = definition.entity;
  // USER-1: `user_tracking`'s `user_id` is a field like any other from here on, declared or not; what must not write it
  // asks `userColumn`.
  const userColumn = userColumnOf(definition);
  const fields = fieldsWithUserColumn(entity.name, definition);
  const relationships = definition.relationships || {};
  const behaviors = definition.behaviors || [];
  const queriesBlock = definition.queries || null;
  // TGT-0: the project's data-access target renders every field column
  // (`src/targets/columns.ts`). Required: prompt.js reads `target` from the
  // parsed config, whose schema owns the default (ADR-047).
  const columns = columnRendererFor(baseLocals.target, `buildBackendLocals(${entity.name})`);
  // FIELDS-1: refused before anything renders for a pair with no value tables.
  const customFieldRenderer = renderersFor(baseLocals.target, `buildBackendLocals(${entity.name})`).customFields;
  if (customFieldRenderer === null && (definition.custom_fields || definition.defines_custom_fields)) {
    throw new Error(
      `[codegen] '${entity.name}': custom fields need Postgres (its checks and partial indexes hold the rules); ` +
        `this project's database is SQLite.`,
    );
  }
  // TGT-1: and its constraints (`src/targets/constraints.ts`). TGT-2a: every constraint this table renders is also
  // recorded as a fact (`recordedConstraints`), so the table's constraint facts are exactly what it renders — the
  // SQLite DDL reads them (`tableFacts`).
  const recordedConstraints = [];
  const constraints = recordingConstraints(
    constraintRendererFor(baseLocals.target, `buildBackendLocals(${entity.name})`),
    recordedConstraints,
  );
  // The ways in an entity has (ADR-051) and REL-2 §2.5's typed include are decided once, in
  // the derivation (`exposure` / `hasTypedInclude`, `src/derived/api/`); the templates read its answers as `apiSurface.http.enabled` /
  // `apiSurface.repository.typedInclude`.

  // The module tree's root: the resolved `paths.modules_dir` (PATH-1, #645) —
  // prompt.js threads BASE_PATHS.modulesDir here. Callers that build locals by
  // hand (unit tests) get the schema's one default (PATH-0, #642).
  const modulesDir = baseLocals.modulesDir || DEFAULT_CODEGEN_CONFIG.paths.modules_dir;

  const entityName = entity.name;
  const entityNamePascal = pascalCase(entityName);
  // One naming rule for this entity and for any entity that references it
  // (`entityModuleNaming`, `src/config/module-tree.ts`).
  const ownNaming = entityModuleNaming(entity, modulesDir);
  // Every OTHER entity this one references is named from its own YAML through
  // the same function (NAME-0) — `resolveTargetNaming` reads this context.
  const entityLookup = baseLocals?.entityLookup ?? null;
  // TABLE-0: the SQL table name — the `pgTable('…')` argument and the stem of
  // every index / constraint name. One rule (`src/config/table-naming.ts`);
  // everything that is TypeScript (the export, `db.query` key, folder, classes)
  // stays on `ownNaming.plural`. `baseLocals.tablePrefix` is the project's
  // `tables.prefix` that prompt.js reads from the config; absent (locals built
  // by hand in a unit test) means the schema default.
  const projectTablePrefix = baseLocals.tablePrefix ?? DEFAULT_CODEGEN_CONFIG.tables.prefix;
  const projectTenancyColumn = baseLocals.tenancyColumn ?? DEFAULT_CODEGEN_CONFIG.tenancy.column;
  const entityTableName = sqlTableName(entity, projectTablePrefix);
  // TGT-2b: another entity's SQL table name, from its own YAML — a reference fact carries it so a table's facts stand
  // alone (the per-entity DDL needs no other table's facts).
  const sqlTableOf = (name) => {
    if (name === entity.name) return entityTableName;
    const block = entityLookup ? entityLookup(name) : null;
    if (!block) throw new Error(`[codegen] '${entity.name}': no entity YAML for '${name}', so its SQL table is unknown.`);
    return sqlTableName(block, projectTablePrefix);
  };
  const targetNaming = { entityName, ownNaming, entityTableName, modulesDir, entityLookup };
  const entityNamePlural = ownNaming.plural;
  // NAME-2: the emitted file stems. `entityName` / `entityNamePlural` stay the
  // YAML snake_case names — they are the class-name and DB-identifier source.
  const entityFileStem = emittedStem(entityName);
  const entityPluralFileStem = emittedStem(entityNamePlural);
  const entityNamePluralPascal = pascalCase(entityNamePlural);

  // #403: bounded-context folder grouping. `entity.context:` nests this
  // entity's module folder under that segment so same-context entities group
  // together (`<modules>/<context>/<plural>/`); no context → flat
  // (`<modules>/<plural>/`, byte-identical to pre-#403). Emit-folder-only —
  // every intra-module import is folder-relative and therefore unaffected, and
  // the generated barrel recomputes its import paths from the full file paths
  // below. The module-folder base used by every outputPaths entry:
  const entityContext = entity.context || null;
  const moduleDir = ownNaming.moduleDir;

  // REL-2 (#587): import specifiers for the two whole-set generated files the
  // emitted repository and controller depend on — the relation manifest and the
  // HTTP include allowlist. Both are relative to this entity's module folder
  // (`<modules>/[<context>/]<plural>/`), so a `context:`-tagged entity gets one
  // more `../` without anything else changing.
  //
  // The generated directory comes from `paths.generated` via prompt.js, the same
  // value the emitters write into. A hard-coded `src/generated` here would break
  // every project that moves it (#612 is the equivalent bug in the init scaffold).
  const generatedDirRel = baseLocals.generatedDir || 'src/generated';
  const relativeFrom = (fromDir, target) => {
    const spec = path.posix.relative(
      path.posix.normalize(fromDir),
      path.posix.normalize(target),
    );
    return spec.startsWith('.') ? spec : `./${spec}`;
  };
  const relativeFromModule = (target) => relativeFrom(moduleDir, target);
  // One value for the folder the use cases are written into: the `outputPaths`
  // entries and the specifiers computed from it agree.
  const useCasesDir = `${moduleDir}/use-cases`;
  const relationsImport = relativeFromModule(`${generatedDirRel}/relations`);
  const apiIncludesImport = relativeFromModule(`${generatedDirRel}/api-includes`);
  const permissionsImport = relativeFromModule(`${generatedDirRel}/permissions`);
  const publicImport = relativeFromModule(`${generatedDirRel}/public`);


  // EAV (ADR-13) — when true, emit paired reads + transactional compound
  // writes. Consumer must provide `@shared/eav-helpers` and `FieldValueService`.
  const eavEnabled = definition.eav === true;
  // The field-value entity that owns `FieldValueService` / its module is named
  // from ITS YAML (#647, NAME-0) — `plural:` and `context:` place its folder,
  // never a hand-built '../field_values/'.
  const eavFieldValueNaming = eavEnabled
    ? resolveTargetNaming(EAV_FIELD_VALUE_ENTITY, targetNaming)
    : null;
  const eavFieldValueImportDir = eavFieldValueNaming ? eavFieldValueNaming.importDir : null;
  // The create/update use cases live one folder down (`<moduleDir>/use-cases/`,
  // outputPaths below); their specifier is computed from that folder, not by
  // prefixing `../` onto the module-level one.
  const eavFieldValueUseCaseImportDir = eavFieldValueNaming
    ? relativeModuleDir(useCasesDir, eavFieldValueNaming.moduleDir)
    : null;
  const eavFieldValuePlural = eavFieldValueNaming ? eavFieldValueNaming.plural : null;
  const eavFieldValueModulePascal = eavFieldValuePlural ? pascalCase(eavFieldValuePlural) : null;
  // NAME-2: the emitted file stem for the EAV value-table module.
  const eavFieldValuePluralStem = eavFieldValuePlural ? emittedStem(eavFieldValuePlural) : null;
  // NAME-2: the field-value entity's own file stem. Its name is the fixed
  // `field_value`; only its FOLDER comes from its YAML (#647).
  const eavFieldValueStem = eavEnabled ? emittedStem(EAV_FIELD_VALUE_ENTITY) : null;

  // EAV value-table shape (task #23) — when true, this entity IS the value
  // table. Templates emit compound methods (upsertFieldsTransactional,
  // findMergedByEntity) on the service, upsertCurrentValues on the repo,
  // and auto-wire the paired field-definitions module for DI.
  const eavValueTable = definition.eav_value_table === true;
  const eavDefinitionEntity = eavValueTable
    ? (definition.eav_definition_table || null)
    : null;
  const eavDefinitionNaming = eavDefinitionEntity
    ? resolveTargetNaming(eavDefinitionEntity, targetNaming)
    : null;
  const eavDefinitionEntityPlural = eavDefinitionNaming ? eavDefinitionNaming.plural : null;
  const eavDefinitionImportDir = eavDefinitionNaming ? eavDefinitionNaming.importDir : null;
  const eavDefinitionPascal = eavDefinitionEntity
    ? pascalCase(eavDefinitionEntity)
    : null;
  // NAME-2: emitted file stems for the EAV definition entity's files.
  const eavDefinitionEntityStem = eavDefinitionEntity ? emittedStem(eavDefinitionEntity) : null;
  const eavDefinitionEntityPluralStem = eavDefinitionEntityPlural
    ? emittedStem(eavDefinitionEntityPlural)
    : null;
  const eavDefinitionPluralPascal = eavDefinitionEntityPlural
    ? pascalCase(eavDefinitionEntityPlural)
    : null;

  // Pattern resolution — registry-driven (ADR-031, PATTERN-5) and composed
  // (ADR-041): one inherited spine + N layered capabilities.
  //
  // The prior PATTERN-3 bridge that lowercased the pattern name to index
  // FAMILY_MAP is gone; the registry returns the canonical record. The
  // shape returned by `resolvePatternComposition` matches the legacy
  // FAMILY_MAP entries verbatim for the five library patterns so the
  // emitted output is byte-identical for every entity that declares no
  // capability.
  const patternBase = resolvePatternComposition(entity);
  const { patternName } = patternBase;
  // Runtime mode (ADR-037) — rewrite library base-class imports authored as
  // `@shared/base-classes/…` to the mode-correct form (package mode →
  // `@pattern-stack/codegen/runtime/base-classes/…`). App-defined pattern
  // aliases (non-`@shared/`) pass through untouched.
  const runtimeMode = baseLocals?.runtimeMode === 'vendored' ? 'vendored' : 'package';
  // #814: the TypedEventBus CLASS the service injects. The package barrel
  // exports the token only (its own class is typed to the package's event
  // union), so in package mode the class is the project's generated bus, by a
  // path relative to the module folder. It depends on the module folder
  // (`context:`, `paths.modules_dir`) and `paths.generated`, so it cannot live
  // in the mode-keyed `runtimeImportLocals` table. Vendored: the vendored
  // barrel exports both, and the templates keep their single combined line.
  // Under pattern-stack wiring (S-1) the vendored barrel re-exports the Nest module, so the service imports the
  // generated bus itself (Nest-free there), type-only: the `events` system constructs it.
  const typedEventBusImport =
    runtimeMode === 'vendored'
      ? isPatternStackWiring(baseLocals.target)
        ? `${subsystemsImport('vendored', 'events')}/generated/bus`
        : subsystemsImport('vendored', 'events')
      : relativeFromModule(`${generatedDirRel}/events/bus`);
  // FAMILY_MAP is gone (PATTERN-5); `patternConfigClasses` is the structural
  // equivalent — repository + service class names + import paths + inherited
  // method comment lists, sourced directly from the pattern registry.
  // A base class the entity's own class has the name of (an entity `base` beside `BaseRepository`) is imported as
  // `Runtime<Name>`: `…BaseClass` is what the file calls it, `…BaseSpecifier` what it imports.
  const inherited = (name) =>
    [entityNamePascal, `${entityNamePascal}Repository`, `${entityNamePascal}Service`].includes(name)
      ? { local: `Runtime${name}`, specifier: `${name} as Runtime${name}` }
      : { local: name, specifier: name };
  const repositoryBase = inherited(patternBase.repositoryBaseClass);
  const serviceBase = inherited(patternBase.serviceBaseClass);
  const patternConfigClasses = {
    repositoryBaseClass: repositoryBase.local,
    repositoryBaseSpecifier: repositoryBase.specifier,
    serviceBaseClass: serviceBase.local,
    serviceBaseSpecifier: serviceBase.specifier,
    repositoryBaseImport: rewriteSharedImport(runtimeMode, patternBase.repositoryBaseImport),
    serviceBaseImport: rewriteSharedImport(runtimeMode, patternBase.serviceBaseImport),
    repositoryInheritedMethods: patternBase.repositoryInheritedMethods,
    serviceInheritedMethods: patternBase.serviceInheritedMethods,
    libraryServiceReads: patternBase.libraryServiceReads,
    appServiceBase: patternBase.appServiceBase,
  };
  // Per-entity pattern config: resolve the matching block from
  // `config: { <PatternName>: {...} }`. When the pattern has no
  // configSchema OR the entity doesn't provide one, this stays null and
  // templates emit no `patternConfig` property.
  const patternConfigBlock =
    (definition.config && definition.config[patternName]) ||
    (definition.entity && definition.entity.config && definition.entity.config[patternName]) ||
    null;
  const hasPatternConfig =
    patternConfigBlock != null &&
    typeof patternConfigBlock === 'object' &&
    Object.keys(patternConfigBlock).length > 0;

  // Capability layering (ADR-041). Declaration order is nesting order with the
  // RIGHTMOST outermost, so `patterns: [Integrated, A, B]` emits `B(A(Spine))`.
  //
  // `mixinImport` gets the same runtime-mode rewrite as the base-class imports:
  // a library capability authors `@shared/base-classes/…`, an app capability's
  // own alias (`@modules/…`, `@/patterns/…`) passes through untouched.
  const capabilityMixins = [];
  for (const cap of patternBase.capabilities) {
    const capConfigBlock =
      (definition.config && definition.config[cap.name]) ||
      (definition.entity && definition.entity.config && definition.entity.config[cap.name]) ||
      null;
    const hasCapConfig =
      capConfigBlock != null &&
      typeof capConfigBlock === 'object' &&
      Object.keys(capConfigBlock).length > 0;
    // A `config:` block is only meaningful against a `configSchema` — without
    // one the mixin declares no `<cap>Config` property for the emitted
    // `override` to fill, and nothing validates the block (#688).
    if (hasCapConfig && !cap.configSchema) {
      throw new Error(
        `[codegen] entity '${entityName}' supplies a \`config: { ${cap.name}: ... }\` block, but ` +
        `capability '${cap.name}' declares no \`configSchema\` — it takes no config. ` +
        `Remove the block, or give the capability a configSchema (and its mixin the config property).`,
      );
    }
    if (cap.mixin) {
      capabilityMixins.push({
        name: cap.name,
        mixin: cap.mixin,
        importPath: rewriteSharedImport(runtimeMode, cap.mixinImport),
        // The property the concrete repository fills with this capability's
        // `config:` block. The mixin declares it; the generated property is
        // emitted with `override`.
        configProperty: cap.configProperty || `${camelCase(cap.name.charAt(0).toLowerCase() + cap.name.slice(1))}Config`,
        config: capConfigBlock,
        hasConfig: hasCapConfig,
        // Read by `resolveLibraryCapabilityConfig` to validate at generation.
        configSchema: cap.configSchema,
      });
    }
  }

  // Process entity fields.
  const fieldEnumResolver = (fieldName, field) =>
    resolveEnumChoices({ lookup: entityLookup, entityName, fieldName, field });
  const processedFields = processFields(fields, { entityName, enumResolver: fieldEnumResolver, columns });
  // The same fields as FACTS, for the rules a number must keep (DDL-1): a processed record is the template's shape and
  // leaves facts out. The table's own columns come from `entityTableColumns`.
  const fieldFactsByName = new Map(deriveFieldFacts(fields, fieldEnumResolver).map((f) => [f.name, f]));

  // Behavior flags (re-read from behaviors array for backend use).
  //
  // Fold in the resolved pattern's `impliedBehaviors` (ADR-031): an entity
  // declaring e.g. `pattern: Integrated` need not re-declare the
  // `external_id_tracking` behavior — the pattern contributes it. Deduped
  // with any explicit `behaviors:` entries, explicit-first so order is
  // stable for pre-existing fixtures. Mirrors the dedup in
  // src/patterns/validate-composition.ts.
  const behaviorNames = resolvedBehaviorNames(definition);
  const hasTimestamps = behaviorNames.includes('timestamps');
  const hasSoftDelete = behaviorNames.includes('soft_delete');
  const hasUserTracking = behaviorNames.includes('user_tracking');
  const hasExternalIdTracking = behaviorNames.includes('external_id_tracking');

  // #845 (#796 follow-up): whether each timestamp behavior's columns are
  // timestamptz — the behavior's own `options: { timezone }`, else the project's
  // `behaviors.timezone`. The rule is `behaviorWithTimezone`
  // (src/schema/field-timestamp.ts); entity.ejs.t passes these to
  // `timestampColumn`, the one place the column literal is written.
  // Required: prompt.js reads it from the parsed config, whose schema owns the
  // default. An absent value must not silently become `true` and drop a
  // project's `behaviors.timezone: false`.
  // SYNC-2: what an entity with no `sync:` of its own resolves to. Required: without it a feed's repository would quietly
  // lose the guard that keeps the feed and the repository to the same rows.
  const projectMode = baseLocals.syncMode;
  if (!SYNC_MODES.includes(projectMode)) {
    throw new Error(`buildBackendLocals(${entity.name}): baseLocals.syncMode must be the project's (projectSyncMode, src/derived/sync/mode.ts), got ${projectMode}.`);
  }
  const projectBehaviorsTimezone = baseLocals.behaviorsTimezone;
  if (typeof projectBehaviorsTimezone !== 'boolean') {
    throw new Error(
      `buildBackendLocals(${entity.name}): baseLocals.behaviorsTimezone must be the project's ` +
        `behaviors.timezone (a boolean); got ${String(projectBehaviorsTimezone)}.`,
    );
  }
  const timestampsWithTimezone = behaviorWithTimezone(behaviors, 'timestamps', projectBehaviorsTimezone);
  const softDeleteWithTimezone = behaviorWithTimezone(behaviors, 'soft_delete', projectBehaviorsTimezone);

  // ==========================================================================
  // Tenant scoping (ADR-042 / TEN-1). One YAML flag drives the column, the
  // index, the uniqueness prefix and the BehaviorConfig field — one declaration,
  // four emissions (charter I1).
  //
  // #791: the column is configurable (`tenancy.column` in codegen.config.yaml,
  // or `tenant_scoped: { column }`), and a column the entity already declares —
  // a field or a belongs_to FK — is ADOPTED rather than emitted twice. The rule
  // is `resolveTenancy` (src/schema/tenancy.ts), shared with the relations
  // emitter. `baseLocals.tenancyColumn` is the project default prompt.js reads
  // from the config; absent means the schema default.
  // ==========================================================================
  const tenancy = resolveTenancy(
    entityName,
    definition,
    projectTenancyColumn,
  );
  const tenantScoped = tenancy !== null;
  // The tenant block in entity.ejs.t emits the column only when nothing adopts it.
  const tenantColumnEmitted = tenantScoped && tenancy.adopted === null;
  // The BehaviorConfig key — ALWAYS emitted for a scoped entity (the runtime's
  // `BehaviorConfig` requires it when `tenantScoped`); `null` only when unscoped.
  const behaviorTenantColumn = tenantScoped ? tenancy.prop : null;

  // The schema refuses these too. A definition can reach here without it, and what a value table needs is one rule.
  const valueTableIssues = eavValueTableIssues(definition);
  if (valueTableIssues.length > 0) {
    throw new Error(`Entity '${entityName}': ${valueTableIssues.map((issue) => issue.message).join(' ')}`);
  }

  // `version_of` gives the entity its columns (`src/schema/versions.ts`), printed as any field's are.
  const versionRelationship = versionRelationshipOf(definition);
  const versionColumnFields =
    versionRelationship === null
      ? []
      : // A time codegen adds is a moment, stored with a zone or not: it holds UTC.
        processFields(versionFields(projectBehaviorsTimezone), { entityName, enumResolver: null, columns }).map((f) =>
          f.time === null ? f : { ...f, time: 'moment' },
        );

  // Process declarative queries
  // Filter out search-named entries — they're handled by
  // processSearchQueries below. processQueries only understands the
  // by-column shape.
  const byColumnQueries = Array.isArray(queriesBlock)
    ? queriesBlock.filter((q) => q && 'by' in q)
    : queriesBlock;
  // A query may name a column codegen adds: a version's own, or `created_at` / `updated_at`.
  const typedColumns = [
    ...processedFields,
    ...versionColumnFields,
    ...(hasTimestamps ? ['created_at', 'updated_at'].map((name) => ({ name, camelName: camelCase(name), tsType: 'Date' })) : []),
  ];
  const processedQueries = processQueries(byColumnQueries, typedColumns, entityNamePascal);

  const hasDeclarativeQueries = processedQueries.length > 0;
  const hasMultiFieldQuery = processedQueries.some((q) => q.hasMultipleParams);
  const hasOrderedQuery = processedQueries.some((q) => q.hasOrder);
  const hasViaQuery = processedQueries.some((q) => q.hasVia);

  // Process belongs_to relationships. Pass the raw fields map so a FK column
  // also declared as a field inherits its `required`/`nullable` (→ .notNull())
  // and `index: true` (→ a single-column index emitted below).
  const targetRow = targetPairRow(baseLocals.target);
  // KEY-1: which columns each relationship's key carries beside the reference, derived once over the entity set.
  const keyContext = keyContextOf(entityLookup, projectTenancyColumn, definition);
  const entityKeys = deriveEntityKeys(definition, keyContext);
  const ownTenantColumn = tenantColumnIn(definition, keyContext);
  const compositeKeys = entityKeys.filter((k) => k.beside.length > 0);
  const belongsTo = processBelongsTo(relationships, targetNaming, fields, entityKeys);
  // TGT-1: each single-column belongs_to FK's `.references(…)` suffix is the target's text, keyed by the FK column. A
  // composite key has none: it is one FK over several columns (the constraints block). The template reads it
  // through `belongsToReference`, which throws on a missing one — never a silently FK-less column.
  const belongsToReferenceByField = Object.fromEntries(
    belongsTo
      .filter((rel) => rel.hasOwnReference)
      .map((rel) => [
        rel.field,
        constraints.columnReference({
          column: rel.field,
          targetExport: rel.relatedTable,
          targetTable: sqlTableOf(rel.relatedEntity),
          targetColumn: 'id',
          targetProp: 'id',
          onDelete: rel.onDelete,
        }),
      ]),
  );

  // JUNC-0 (#678): every junction naming this entity in `between:` is mirrored
  // onto its service + module here, from the junction YAML set — the parent's
  // own templates render the fan-out; nothing injects into them. A counterparty
  // type a first junction already imports is not imported again for a second
  // junction onto the same counterparty.
  const junctionFanOut = junctionFanOutFor(entityName, {
    junctions: baseLocals.junctions ?? [],
    modulesDir,
    entityLookup,
    selfModuleDir: moduleDir,
  });
  const importedEntityTypes = new Set();
  for (const block of junctionFanOut) {
    block.importCounterparty = !importedEntityTypes.has(block.counterpartyEntityImport);
    importedEntityTypes.add(block.counterpartyEntityImport);
  }

  // ADR-041.1 — the two library capabilities' configs are RESOLVED, not copied:
  // `Communication`'s comes from `roles:` (never authored), `Actor`'s `members:`
  // names a has_many whose table + FK codegen looks up. The result replaces the
  // verbatim `config:` block on the matching `capabilityMixins` entry, and the
  // tables it references become repository imports.
  const capabilityConfigImports = [];
  for (const cap of capabilityMixins) {
    const resolved = resolveLibraryCapabilityConfig(cap, {
      entityName,
      definition,
      relationships,
      belongsTo,
      modulesDir,
      entityLookup,
      relationsImport,
    });
    if (!resolved) continue;
    cap.config = resolved.config;
    cap.hasConfig = true;
    for (const imp of resolved.imports) {
      if (!capabilityConfigImports.some((i) => i.name === imp.name)) {
        capabilityConfigImports.push(imp);
      }
    }
  }

  // Issue #41 — warn when a soft-delete entity declares non-restrict on_delete on any
  // belongs_to relation. The FK constraint applies to hard-delete only;
  // developers expecting soft-delete cascade must use activeParentFilter() instead.
  // A part_of's implied cascade does not count: a part follows its owner's soft delete on every read (PART-2,
  // `ownerScope`), which is what that cascade promises.
  const nonRestrict = belongsTo.filter((rel) => rel.onDeleteYaml !== 'restrict' && !rel.owns);
  if (hasSoftDelete && nonRestrict.length > 0) {
    const affectedRels = nonRestrict
      .map((rel) => `${rel.field} (on_delete: ${rel.onDeleteYaml})`)
      .join(', ');
    console.warn(
      `[codegen] WARNING: ${entityName} has soft_delete behavior but has a non-restrict on_delete on: ${affectedRels}. ` +
      `on_delete is a no-op for soft-delete — only hard-DELETE triggers Postgres cascade rules. ` +
      `See ADR-021: docs/adrs/ADR-021-on-delete-semantics.md`,
    );
  }

  // Filter FK fields that are already emitted by the belongsTo loop
  const fkFieldNames = new Set(belongsTo.map((r) => r.field));
  const nonFkFields = processedFields.filter((f) => !fkFieldNames.has(f.name));

  // Field-level foreign_key + index emission (#354, #355). Mutates the
  // drizzleChain of the rendered (non-belongs_to) columns in place. Skip FK
  // imports for tables belongs_to already imports to avoid duplicate import
  // lines.
  // A field's `unique: true` on a soft_delete entity covers the live rows alone, so it serves no lookup (UNIQUE-1).
  const partialUniques = new Set(hasSoftDelete ? fieldUniqueEntries(fields).flatMap((entry) => entry.fields) : []);
  const suppressedIndexNames = servedByAnotherIndex(Object.entries(fields || {}), ownTenantColumn, partialUniques);
  const fieldFeatures = processFieldFeatures(
    nonFkFields,
    fields,
    targetNaming,
    baseLocals?.ownedTableNames,
    suppressedIndexNames,
    constraints,
  );
  const belongsToTables = new Set(belongsTo.map((r) => r.relatedTable));
  const fieldFkImports = fieldFeatures.fkImports.filter(
    (imp) => !belongsToTables.has(imp.relatedTable),
  );
  // The entity file's parent-table imports for its belongs_to columns: one per
  // TABLE, not one per edge — two belongs_to onto one target reference the
  // same table export, and importing it twice is TS2300 (#731). The entity's
  // own table is declared in the file, never imported.
  const belongsToTableImports = [];
  for (const rel of belongsTo) {
    if (rel.relatedTable === entityNamePlural) continue;
    if (belongsToTableImports.some((imp) => imp.relatedTable === rel.relatedTable)) continue;
    belongsToTableImports.push({ relatedTable: rel.relatedTable, importPath: rel.importPath });
  }

  // ==========================================================================
  // Joined-table inheritance and `match:` (RFC-0006 §2, #875). Cross-entity:
  // a child's table reads its base's discriminator + tenant column, and a base /
  // `match:` target carries the unique(id, …) its referrers' composite FKs
  // point at — each rendered by this entity's OWN template from the other
  // side's YAML (`_shared/inheritance.mjs`).
  // ==========================================================================
  const inheritance = inheritanceFor({
    entityName,
    definition,
    // Locals built by hand (a unit test) carry no lookup: they have no cross-entity YAML to read.
    lookup: entityLookup ?? entityLookupFrom([]),
    ownNaming,
    modulesDir,
    tenancyColumn: projectTenancyColumn,
    tablePrefix: projectTablePrefix,
  });
  const inheritedChild = inheritance.child;
  const isChild = inheritedChild !== null;

  // RFC-0006 §3, §6 (S3): the READ half of a family. A child's reads are scoped
  // by its base's tenant column and (through `baseScope`) the base's
  // `soft_delete` / `user_tracking`, which the child does not declare (R5); a
  // base reads across its kinds.
  const familyBaseBehaviors = isChild ? resolvedBehaviorNames(entityLookup.definition(inheritedChild.base)) : [];
  const family = familyReads({
    entityName,
    definition,
    lookup: entityLookup,
    ownNaming,
    modulesDir,
    baseBehaviors: familyBaseBehaviors,
  });
  // The import path of each module this module imports (ADR-002: a class that takes another module's class gets it
  // from that class's home module, which exports it — the only place its own dependencies are wired). WHICH modules,
  // in what order, is the class graph's answer (`moduleImports`, PW-1), computed below once the
  // surface exists; this only says where each one is.
  // Every such import prints `forwardRef(() => …)`: an ES-module cycle can close through a junction's module or the
  // EAV block's import, and `forwardRef` on an import that is not in a cycle changes nothing at runtime.
  const moduleImportPath = (owner, reason) =>
    resolveModuleImport(owner, reason, {
      entityName,
      junctionFanOut,
      // PART-4: the module of each entity that is `part_of` this one.
      partModules: partsOf(entityName, wholeSet).map((part) => {
        const naming = entityModuleNaming(entityLookup(part.name), modulesDir);
        return {
          entity: part.name,
          moduleClass: moduleClassName(naming.plural),
          importPath: `${relativeModuleDir(ownNaming.moduleDir, naming.moduleDir)}/${emittedStem(naming.plural)}.module`,
        };
      }),
      eavFieldValueModule: eavEnabled
        ? { moduleClass: `${eavFieldValueModulePascal}Module`, importPath: `${eavFieldValueImportDir}/${eavFieldValuePluralStem}.module` }
        : null,
      eavDefinition: eavDefinitionEntity
        ? { entity: eavDefinitionEntity, moduleClass: `${eavDefinitionPluralPascal}Module`, importPath: `${eavDefinitionImportDir}/${eavDefinitionEntityPluralStem}.module` }
        : null,
      baseModule: family.child
        ? (() => {
            const depNaming = entityModuleNaming(entityLookup(family.child.baseName), modulesDir);
            return {
              entity: family.child.baseName,
              moduleClass: moduleClassName(depNaming.plural),
              importPath: `${family.child.baseModuleDir}/${emittedStem(depNaming.plural)}.module`,
            };
          })()
        : null,
    });

  // The entities that `inherits:` this one — the derivation's input (`inheritanceChildren`): a base's cross-kind
  // reads and a family member's typed include both follow from it (`apiSurface.repository.methods` / `.typedInclude`).
  // From `familyReads` — the one enumeration of the set (it throws where a base cannot enumerate); a base with no
  // `discriminator:` has no children (R1).
  const familyChildren = (family.base?.children ?? []).map((c) => ({ name: c.name, as: c.as }));
  // The write half's input (S4): a child's base — the natural-key upsert it writes through. The derivation
  // (`apiSurface.repository.methods` / `.service.methods`) decides which writes exist; nothing here does.
  const inheritanceBase = inheritanceBaseOf(definition, entityLookup?.definitions ? entityLookup.definitions() : []);
  // REL-1's scope derivation over the whole set (`scopeOfEntity`, `src/emitters/relations/scope.ts`): the shapes'
  // reference nullability reads it, and so does a part's owner scope below.
  const scopeInput = {
    // A family base's children, and which entity is the tenant itself (TEN-2). Unguarded: "no lookup" must not read as neither.
    definitions: () => entityLookup.definitions(),
    definitionOf: (name) => (name === entityName ? definition : entityLookup?.definition ? entityLookup.definition(name) : null),
    pluralOf: (name) => {
      const block = name === entityName ? entity : entityLookup ? entityLookup(name) : null;
      return block ? entityModuleNaming(block, modulesDir).plural : undefined;
    },
    tenancyColumn: projectTenancyColumn,
    tablePrefix: projectTablePrefix,
  };
  // RFC-0006 §2.3 / PART-2: the rows this entity's rows follow — a child's base (`baseScope`), a part's owner
  // (`ownerScope`), a base's children's owners (`children`, FAM-2), a person's memberships (`seenThrough`, PEOPLE-1). The relations manifest prints each once, in this
  // table's `<TABLE>_SCOPE`; the repository's `behaviors` read them from there. `null` when there is none (or only rows
  // that cannot be dropped).
  // Locals built by hand (a unit test) carry no lookup, and have nothing to follow.
  const ownScope = entityLookup ? scopeOfEntity(entityName, scopeInput) : null;
  // The column a repository's tenant filter is on, from the same scope the manifest prints: the entity's own tenant column, a
  // child's copy of its base's, or the `id` of the tenant's own table (TEN-2).
  const scopeTenantColumn = entityLookup ? (ownScope?.tenantColumn ?? null) : tenantScoped ? tenancy.prop : null;
  const scopeTenantScoped = scopeTenantColumn !== null;
  const isTheTenant = scopeTenantColumn === TENANT_ENTITY_COLUMN;
  const followedScopes = ownScope?.baseScope || ownScope?.ownerScope || ownScope?.children || ownScope?.seenThrough
    ? {
        scopeConst: scopeConstName(entityNamePlural),
        baseScope: !!ownScope.baseScope,
        ownerScope: !!ownScope.ownerScope,
        ownerIsTheTenant: ownScope.ownerScope?.scope.tenantColumn === TENANT_ENTITY_COLUMN,
        children: !!ownScope.children,
        seenThrough: !!ownScope.seenThrough,
      }
    : null;
  // REF-2: the constant of the keys this repository's writes are checked over, printed in the manifest; `null` when none is.
  const references = entityLookup && checkedReferencesOf(entityName, scopeInput).length > 0 ? referencesConstName(entityNamePlural) : null;
  // USER-1: whether an upsert's conflict can find a row its caller can't read, by any level of the scope: somebody else's, or a
  // person who shares no tenant with them (PEOPLE-1).
  const scopeHasUserAxis = hasUserTracking || hasUserAxis(ownScope) || hasSeenThrough(ownScope);

  // FAM-1: this entity's rows are what some key cascades from, and its delete is a real DELETE of its own row (a child's is
  // its base's). Its repository then walks the manifest's `CASCADES`. Decided by the entity's own YAML and its direct
  // referrers', never by what lies further down: the manifest says that, and it is rewritten by every `entity new`.
  const walksCascades = !hasSoftDelete && !isChild && entityLookup?.definitions !== undefined
    && isCascadeTarget(entityName, entityLookup.definitions());

  // VERSION-1: the version this entity is, or is under. Its tree (what freezes and is copied together) is printed once
  // in the relations manifest; every repository in it names it in its `behaviors`, which is what makes the base
  // repository refuse a write to a frozen version. `null` for an entity under no version.
  const versionTreeFacts = entityLookup?.definitions ? versionTreeWith(entityName, versionTreesOf(entityLookup.definitions())) : null;
  const versionTree = versionTreeFacts
    ? {
        treeConst: versionTreeConstName(scopeInput.pluralOf(versionTreeFacts.version)),
        version: versionTreeFacts.version,
        isVersion: versionTreeFacts.version === entityName,
      }
    : null;
  // The columns a child carries from its base, right after `id`: the kind (text
  // of this one kind, fixed by DEFAULT + CHECK) and the tenant column (NOT
  // NULL). Both are copies the base row owns, pinned by the two composite FKs.
  // A base that is the tenant itself has no tenant column to copy (TEN-2).
  const inheritedKeyColumns = [];
  if (isChild) {
    // This kind and no other, so that a sibling kind added later changes nothing here.
    const kind = textChoicesColumn(inheritedChild.kind.column, [inheritedChild.as]);
    inheritedKeyColumns.push({
      column: inheritedChild.kind.column,
      prop: inheritedChild.kind.prop,
      line: `${inheritedChild.kind.prop}: ${kind}.notNull().default(${quoteLiteral(inheritedChild.as)})`,
      drizzleType: 'text',
    });
    if (inheritedChild.tenant) {
      inheritedKeyColumns.push({
        column: inheritedChild.tenant.column,
        prop: inheritedChild.tenant.prop,
        line: `${inheritedChild.tenant.prop}: uuid('${inheritedChild.tenant.column}').notNull()`,
        drizzleType: 'uuid',
      });
    }
  }

  // `match:` — one derived local column per distinct local name the table doesn't have (`matchedColumns`,
  // `src/derived/tables/entity.ts`).
  const derivedColumns = matchColumns({
    definition,
    lookup: entityLookup,
    tenancyColumn: projectTenancyColumn,
  });
  const matchDerivedColumns = derivedColumns.map((d) => {
    let chain;
    let drizzleType;
    if (d.kind === 'fk') {
      drizzleType = 'uuid';
      chain = `uuid('${d.column}')${d.nullable ? '' : '.notNull()'}`;
    } else if (d.enumRef) {
      drizzleType = 'text';
      chain = `${textChoicesColumn(d.column, d.enumRef.choices)}${d.nullable ? '' : '.notNull()'}`;
    } else {
      // The target column's own type, none of its constraints (default / unique / index / FK).
      const { type, max_length, min_length, timezone } = d.field;
      const [pf] = processFields(
        { [d.column]: { type, max_length, min_length, timezone, ...(d.nullable ? {} : { required: true }) } },
        { entityName: d.targetEntity, enumResolver: null, columns },
      );
      drizzleType = pf.drizzleType;
      chain = pf.drizzleChain;
    }
    return { column: d.column, prop: camelCase(d.column), line: `${camelCase(d.column)}: ${chain}`, drizzleType };
  });

  // TGT-2a: every column of the table, as facts, from the YAML (`src/derived/tables/entity.ts`, the one owner of the
  // column list). The template prints each group's own text; every column lookup reads this list, and the SQLite DDL
  // renders it whole.
  const definitionOf = definitionOfLookup(entityLookup);
  const columnFactsOf = (def) =>
    entityTableColumns({ definition: def, definitionOf, tenancyColumn: projectTenancyColumn, behaviorsTimezone: projectBehaviorsTimezone });
  const tableColumnFacts = columnFactsOf(definition);
  // Every column of the row a write returns, by name, and its `time`: a family child's is flat, its base's columns included. What a typed
  // event's payload may read (LAYER-3).
  const baseColumnFacts = family.child ? columnFactsOf(definitionOf(family.child.baseName, `'${entityName}' inherits '${family.child.baseName}'`)) : [];
  const rowColumns = new Map([...tableColumnFacts, ...baseColumnFacts].map((c) => [c.name, c.time]));
  // The columns no answer holds and no caller sorts by (HTTP-1): this table's, and for a family child its base's too.
  const hidden = { own: hiddenColumns(tableColumnFacts), base: hiddenColumns(baseColumnFacts) };
  const tableColumns = tableColumnFacts.map((c) => ({ column: c.name, prop: c.prop }));
  // The table an author's rules are about (DDL-1): every column it has. A family child's own table holds a copy of its
  // base's tenant column, so its indexes and uniques take that one in front.
  const ruledTable = {
    entityName,
    tableName: entityTableName,
    columns: tableColumnFacts,
    tenantColumn: ownTenantColumn,
    baseName: inheritedChild?.base ?? null,
  };
  // Field-level `unique: true` (#511) and composite unique indexes (#356),
  // through one builder.
  const uniqueIndexExpressions = processUniqueIndexes(
    [
      ...fieldUniqueEntries(fields, ownTenantColumn),
      ...(definition.unique_indexes ?? []).map((ui, i) => ({ ...ui, source: `unique_indexes[${i}]` })),
      ...eavValueEntries({ eavValueTable, tableName: entityTableName }),
      ...identityEntries({ hasExternalIdTracking, tableName: entityTableName, tenantColumn: ownTenantColumn }),
    ],
    { table: ruledTable, userColumn: userColumnOf(definition)?.column ?? null, softDelete: hasSoftDelete, constraints },
  );

  // FIELDS-1: what the entity that defines custom fields, and the one holding their options, must keep true.
  const fieldRules = customFieldRules(entityName, { definitions: entitySet, tenancyColumn: projectTenancyColumn, tablePrefix: projectTablePrefix });

  // RFC-0006 §2.4 (S4): the columns this table DERIVES from a parent row, and the parents each is read from — in
  // relationship declaration order, the first that resolves wins. The generated repository fills them in the same
  // statement as the write (`fillDerivedColumns`). M2's discriminator exception derives nothing, so it has no entry.
  const matchFills = matchDerivedColumns.map((dc) => ({
    key: dc.prop,
    column: dc.column,
    anyValue: fieldRules.anyValues[dc.column],
    sources: compositeKeys.flatMap((key) => {
      const pair = key.beside.find(([local]) => local === dc.column);
      const rel = pair && belongsTo.find((r) => r.relName === key.relationship);
      if (!rel) return [];
      // KEY-1: the parent is looked up in the tenant its key carries, so another tenant's row reads as no row.
      const tenantPair = key.beside.find(([local]) => local === ownTenantColumn);
      return [
        {
          fkKey: rel.camelField,
          parentTable: rel.relatedTable,
          parentImportPath: rel.importPath,
          parentProp: camelCase(pair[1]),
          tenant: tenantPair ? { prop: camelCase(tenantPair[0]), parentProp: camelCase(tenantPair[1]) } : null,
        },
      ];
    }),
  }));

  // `natural_key: true` (R11): the conflict target of `upsertByNaturalKey` — the declared columns, tenant-prefixed
  // and person-suffixed exactly as the unique is. A rule per person whose tenant can be empty is two indexes (UNIQUE-1):
  // the first is the key, and `noTenantIndex` says the other is there. A child declares none (R11); it uses its base's.
  const naturalKeyIndex = naturalKeyIndexOf(definition);
  const naturalKeyEntries =
    naturalKeyIndex < 0 ? [] : uniqueIndexExpressions.filter((u) => u.source === `unique_indexes[${naturalKeyIndex}]`);
  // Whether a unique has a second index, for the rows with no tenant (IDENT-1): an upsert's target depends on it.
  const hasNoTenantIndex = (source) => uniqueIndexExpressions.some((u) => u.source === source && u.noTenant);
  // A unique as the runtime's `ConflictKey` (UPSERT-1), its columns as it has them: the tenant's first.
  const conflictKeyOf = (u) => ({
    conflictTarget: u.fact.keys.map((key) => key.prop),
    noTenantIndex: hasNoTenantIndex(u.source),
    emptyValuesEqual: u.fact.nullsNotDistinct,
  });
  const naturalKey = naturalKeyEntries.length > 0 ? conflictKeyOf(naturalKeyEntries[0]) : null;

  // The key of `upsertCurrentValues`: the value table's own unique.
  const eavValueUnique = uniqueIndexExpressions.find((u) => u.source === 'eav_value_table');
  const eavValueKey = eavValueUnique ? conflictKeyOf(eavValueUnique) : null;
  // The uniques a batch upsert may name (`upsertMany`, UPSERT-1), each by its columns without the tenant's, which the
  // repository adds. A joined-table child has none: its row is written with its base's. Left out, as R11 refuses each for a
  // natural key:
  // - a partial one, and one over an expression: its columns don't name it;
  // - a global one (`tenant: false`): it can find another tenant's row;
  // - one over a `match:` column that can be empty: the value is a subquery's, so no row can be refused for leaving it empty,
  //   and each run would insert it again.
  // And under a version, one that doesn't name what the row is under (VERSION-1): it can find a row of another version.
  const canBeEmptyUnseen = new Set(tableColumnFacts.filter((c) => c.origin === 'match' && c.nullable).map((c) => c.name));
  const mayBeNamed = ({ where, tenant, keys, nullsNotDistinct }) =>
    where === null &&
    tenant !== 'global' &&
    keys.every((key) => 'column' in key && (nullsNotDistinct || !canBeEmptyUnseen.has(key.column)));
  const keyAbove = versionTreeFacts === null
    ? null
    : (versionTreeFacts.parts.find((p) => p.entity === entityName)?.key ?? versionTreeFacts.ownerKey);
  const staysInVersion = ({ keys }) => keyAbove === null || keys.some((key) => key.column === keyAbove);
  const uniqueKeys = isChild
    ? []
    : uniqueIndexExpressions
        .filter((u) => mayBeNamed(u.fact) && staysInVersion(u.fact))
        .map(conflictKeyOf)
        .map((key) => ({ ...key, conflictTarget: key.conflictTarget.filter((prop) => prop !== tenancy?.prop) }));

  const declaredIndexes = deriveIndexes(definition.indexes ?? [], ruledTable, targetRow).map(({ fact, source }) =>
    indexRecord(constraints, fact, source),
  );

  // VERSION-1's own constraints: read here because one of its uniques serves the key to the owner.
  const versionKey = versionRelationship === null ? null : belongsTo.find((r) => r.relName === versionRelationship.name);
  const versionConstraints = versionKey === null ? null : deriveVersionConstraints({
    table: entityTableName,
    owner: versionRelationship.target,
    key: { column: versionKey.field, prop: versionKey.camelField },
  });
  const tenantColumns = tenantScoped ? tenantIndexColumns(tenancy, { timestamps: hasTimestamps, softDelete: hasSoftDelete }, targetRow) : [];
  const referenceIndexExpressions = referencesToIndex(
    [
      ...belongsTo
        .filter((rel) => !suppressedIndexNames.has(rel.field))
        .map((rel) => ({
          column: rel.field,
          prop: rel.camelField,
          keyColumns: rel.keyColumns,
          index: rel.index,
          source: `belongs_to '${rel.field}' index`,
        })),
      ...fieldFeatures.references,
    ],
    [
      // A child's own tenant index is the tenant alone, and it has no reference behind a tenant (its key is its `id`).
      ...(ownTenantColumn === null ? [] : [lookupOn(tenantScoped ? tenantColumns.map((c) => c.column) : [ownTenantColumn])]),
      ...[...declaredIndexes, ...uniqueIndexExpressions, ...(versionConstraints?.uniques ?? []), ...fieldRules.uniques].map(({ fact }) => lookupIndexOf(fact, targetRow)),
    ],
    ownTenantColumn,
  ).map((ref) => ({
    ...indexRecord(constraints, columnIndex(defaultIndexName(entityTableName, [ref.column]), ref), ref.source),
    // Nobody wrote this name, so there is no `name:` to shorten: the author's own entry takes its place. `user_tracking`
    // indexes its column whatever the YAML says, so only the table's name can go.
    fix: ref.column === userColumn?.column ? undefined : ownEntryFix(ref, ownTenantColumn),
  }));

  // pgTable extra-config callback entries, in emission order: the tenant index
  // (tenant_scoped, unshifted below), belongs_to FK indexes, single-column field
  // indexes, `indexes:` entries, field `unique: true` uniques (in `fields:` order, #511), then
  // `unique_indexes:` entries (each one or two, `uniqueFactsOf`, IDENT-1), then the ones the generator declares: the
  // value table's key and the external_id_tracking identity (the ON CONFLICT targets their upserts rely on). Field ranges
  // and `checks:` entries come last of all.
  const tableConstraints = [
    ...referenceIndexExpressions,
    ...fieldFeatures.indexExpressions,
    ...declaredIndexes,
    ...uniqueIndexExpressions,
  ];
  if (tenantScoped) {
    // Every scoped read filters on this column, so it is indexed unconditionally.
    tableConstraints.unshift(
      indexRecord(
        constraints,
        tenantIndex(entityTableName, tenantColumns),
        'tenant_scoped',
        `tenant_scoped behavior (ADR-042) — every scoped read filters on ${tenancy.column}` +
          (tenantColumns.length > 1 ? ', and a list with no sort_by is in this order' : ''),
      ),
    );
  }

  // VERSION-1: one draft, one waiting and one live version per owner, a number used once, and no row in no state.
  if (versionConstraints !== null) {
    const { uniques, checks } = versionConstraints;
    for (const { fact, columns: covered, comment } of uniques) {
      const { expr, builder } = constraints.unique(fact, T);
      tableConstraints.push({ comment, expr, builder, name: fact.name, partial: fact.where !== null, columns: covered, source: 'version_of' });
    }
    for (const { fact, comment } of checks) {
      tableConstraints.push({ comment, expr: constraints.check(fact, T), name: fact.name, builder: 'check', source: 'version_of' });
    }
  }

  for (const { fact, columns: covered, comment } of fieldRules.uniques) {
    const { expr, builder } = constraints.unique(fact, T);
    tableConstraints.push({ comment, expr, builder, name: fact.name, partial: fact.where !== null, columns: covered, source: 'defines_custom_fields' });
  }
  for (const { fact, comment } of fieldRules.checks) {
    tableConstraints.push({ comment, expr: constraints.check(fact, T), name: fact.name, builder: 'check', source: 'defines_custom_fields' });
  }

  // RFC-0006 constraints (§2.1, §2.2, §2.4), appended after every other entry. Facts here; text from the target's
  // constraint renderer (TGT-1).
  const propOf = (column) => camelCase(column);
  const fkExpr = (name, columns, targetExport, targetTable, targetColumns, { onDelete, onUpdate, clears = null }) =>
    constraints.foreignKey(
      {
        name,
        props: columns.map(propOf),
        columns,
        targetExport,
        targetTable,
        targetProps: targetColumns.map(propOf),
        targetColumns,
        onDelete,
        onUpdate,
        clears,
      },
      T,
    );
  // The targets of other tables' composite FKs: unique(id, <cols>), one per column set.
  const uniqueTargetEntry = (name, columns) => {
    const { expr, builder } = constraints.unique(
      {
        name,
        keys: ['id', ...columns].map((column) => ({ column, prop: propOf(column) })),
        where: null,
        nullsNotDistinct: false,
        referenced: true,
        person: false,
        tenant: null,
      },
      T,
    );
    return { expr, builder };
  };
  for (const u of inheritance.uniqueTargets) {
    const name = uniqueTargetName(entityTableName, u.columns, targetRow.identifierMaxBytes);
    tableConstraints.push({
      comment: `the target of a key in another table: (id, ${u.columns.join(', ')})`,
      ...uniqueTargetEntry(name, u.columns),
      name,
      partial: false,
      columns: ['id', ...u.columns],
      source: `the target of a key in another table: unique(id, ${u.columns.join(', ')})`,
    });
  }
  // A composite key — one FK per relationship, in place of the column's single-column FK: the reference, then the columns
  // beside it (`deriveEntityKeys`).
  for (const key of compositeKeys) {
    const rel = belongsTo.find((r) => r.relName === key.relationship);
    const name = keyName(entityTableName, key, targetRow.identifierMaxBytes);
    const columns = [key.column, ...key.beside.map(([l]) => l)];
    const targetColumns = ['id', ...key.beside.map(([, t]) => t)];
    tableConstraints.push({
      comment: key.clears
        ? `set null: database.sql, applied after the schema, makes this empty ${key.clears.join(', ')} alone`
        : null,
      expr: fkExpr(name, columns, rel.relatedTable, sqlTableOf(key.target), targetColumns, key),
      name,
      builder: 'foreignKey',
      source: `the key of relationship '${key.relationship}'`,
    });
  }
  // MATCH SIMPLE does not check a row with a NULL in any key column, so a column beside an optional reference that can be
  // NULL would let a set reference skip its key: a set reference needs it (RFC-0006 §2.4). The reverse (such a column with
  // no reference) is harmless, and another nullable reference may be the one using it.
  for (const key of compositeKeys) {
    for (const needed of key.needs) {
      const name = neededColumnCheckName(entityTableName, key.column, needed, targetRow.identifierMaxBytes);
      const expression = [
        { column: key.column, prop: camelCase(key.column) },
        { text: ' IS NULL OR ' },
        { column: needed, prop: camelCase(needed) },
        { text: ' IS NOT NULL' },
      ];
      tableConstraints.push(
        checkRecord(
          constraints.check({ name, expression }, T),
          name,
          `the key of relationship '${key.relationship}' (it is skipped when ${needed} is NULL)`,
          `a set ${key.column} needs ${needed}: a key with a NULL in it is not checked`,
        ),
      );
    }
  }
  // A child: tenant index, the two composite FKs to the base row, the kind CHECK.
  if (isChild) {
    const baseName = inheritedChild.base;
    const disc = inheritedChild.discriminator;
    if (inheritedChild.tenant) {
      const t = inheritedChild.tenant;
      tableConstraints.unshift(
        indexRecord(
          constraints,
          // A child's `created_at` is on its base, so its list sorts the base's rows.
          tenantIndex(entityTableName, tenantIndexColumns(t, { timestamps: false, softDelete: false }, targetRow)),
          'inherits: tenant column',
          `inherits: the tenant column comes from the base (${baseName}), indexed like any tenant-scoped table`,
        ),
      );
    }
    const familyNotes = {
      kind: `this row sits only under a ${baseName} row whose ${disc} is ${inheritedChild.as}`,
      tenant: `the tenant of this row is the tenant of its ${baseName} row`,
    };
    for (const key of familyKeys(definition, entityTableName, keyContext)) {
      tableConstraints.push({
        comment: `inherits ${baseName}: ${familyNotes[key.holds]}`,
        expr: fkExpr(key.name, key.columns, inheritedChild.baseTable, sqlTableOf(baseName), key.targetColumns, { onDelete: 'cascade', onUpdate: key.onUpdate }),
        name: key.name,
        builder: 'foreignKey',
        source: `inherits: ${key.holds} FK`,
      });
    }
    const checkName = `${entityTableName}_${disc}_check`;
    tableConstraints.push(
      checkRecord(
        constraints.check(
          {
            name: checkName,
            expression: [{ column: disc, prop: inheritedChild.kind.prop }, { text: ` = ${quoteSql(inheritedChild.as)}` }],
          },
          T,
        ),
        checkName,
        'inherits: kind CHECK',
        `inherits ${baseName}: the kind is fixed (DEFAULT + CHECK, not a generated column)`,
      ),
    );
  }

  // ENUM-1: each enum column is text, held to its choices by a CHECK (on SQLite the table renderer adds it).
  for (const { column, fact } of constraints.columnChecks(entityTableName, tableColumnFacts, targetRow.identifierMaxBytes)) {
    tableConstraints.push(checkRecord(constraints.check(fact, T), fact.name, `field '${column}' (its choices)`));
  }

  // The rules a caller's values can break (DDL-1): each numeric field's `min` / `max`, then the `checks:` entries.
  const valueRules = [
    ...deriveRanges(nonFkFields.map((f) => fieldFactsByName.get(f.name)), entityTableName, targetRow.identifierMaxBytes).map((fact) =>
      checkRecord(constraints.range(fact, T), fact.name, `field '${fact.column}' (${RANGE_SOURCES[fact.type]})`),
    ),
    ...deriveChecks(definition.checks ?? [], ruledTable).map(({ fact, source }) =>
      checkRecord(constraints.check(fact, T), fact.name, source),
    ),
  ];
  tableConstraints.push(...valueRules);

  for (const c of tableConstraints) {
    if (!c.name || !c.builder) {
      throw new Error(
        `[codegen] '${entityName}': internal error — extra-config entry '${c.expr}' lacks a name or builder.`,
      );
    }
  }
  assertDistinctConstraints(tableConstraints, entityName, targetRow);

  // The import of the other entity's table the inheritance DDL needs: a child's base
  // table. Never a name the belongs_to / field-FK imports already bring (TS2300).
  const alreadyImported = new Set([
    entityNamePlural,
    ...belongsToTableImports.map((i) => i.relatedTable),
    ...fieldFkImports.map((i) => i.relatedTable),
  ]);
  const inheritanceImports =
    isChild && !alreadyImported.has(inheritedChild.baseTable)
      ? [{ importPath: inheritedChild.baseImportPath, names: [inheritedChild.baseTable] }]
      : [];
  // Drizzle imports needed, derived by use (#784): the pg-core builders the
  // extra-config callback actually calls, plus `sql` (drizzle-orm) when an
  // entry's text has one (a predicate, an expression, a CHECK).
  const extraDrizzleImports = [...new Set(tableConstraints.map((c) => c.builder))];
  const drizzleOrmImports = tableConstraints.some((c) => c.expr.includes('sql`')) ? ['sql'] : [];
  // The columns this file renders beyond `processedFields`: the child's kind and tenant, `match:` locals.
  const inheritanceColumnFields = [...inheritedKeyColumns, ...matchDerivedColumns].map((c) => ({ drizzleType: c.drizzleType }));
  const drizzleEntityImports = collectDrizzleImports(columns, [...processedFields, ...versionColumnFields, ...inheritanceColumnFields], belongsTo, hasTimestamps, hasSoftDelete, hasExternalIdTracking, extraDrizzleImports);

  // ADR-046 — the generated API surface, derived once (`src/derived/api/`). Every
  // method name the repository prints, and whether it is emitted at all, comes
  // from here; the templates loop over it and choose a body by `kind`. Built
  // from what this function already holds: the definition, the junction set,
  // the resolved composition and the cross-entity lookup.
  const wholeSet = [...(entityLookup?.definitions ? entityLookup.definitions().filter((d) => d.entity.name !== entityName) : []), definition];
  const apiInput = {
    definition,
    junctions: baseLocals.junctions ?? [],
    composition: patternBase,
    inheritanceChildren: familyChildren,
    // ADR-048 / PART-1: the parts that name this entity as owner, from the whole set (the owner's YAML never lists them).
    parts: partsOf(definition.entity.name, entityLookup?.definitions ? entityLookup.definitions() : []),
    inheritanceBase,
    discriminatorKinds: discriminatorKindsOf(definition, entityLookup?.definitions ? entityLookup.definitions() : []),
    asksRowKind: asksRowKind(definition, wholeSet),
    // PART-4: a part some way in takes in its owner's create gets `createWithOwner`.
    inOwnersCreate: inOwnersCreate(entityName, { definitions: wholeSet, tenancyColumn: projectTenancyColumn }),
    createParts: createPartsOf(entityName, { definitions: wholeSet, tenancyColumn: projectTenancyColumn }),
    entityLookup: (name) => (entityLookup ? entityLookup(name) : null),
  };
  const apiSurface = deriveEntityApiSurface(apiInput);
  const searchQuery = processSearchQueries(apiSurface, queriesBlock, tableColumnFacts, entityName, entityNamePascal, entityNamePlural, entityNamePluralPascal);
  // ACCESS-2c-2 — what each service method asks for, over the whole set: a part's permission is its owner's.
  const serviceAccess = entityAccessLocals({
    definitions: wholeSet,
    entityName,
    methods: apiSurface.service.methods,
    children: family.base ? family.base.children : [],
  });
  // PW-3 — `target.wiring: pattern-stack`: no decorators, no Nest module (TARGET_APPS, src/targets/apps.ts).
  const patternStackWiring = isPatternStackWiring(baseLocals.target);
  // PW-1 — the classes this entity emits and what each one's constructor takes (`src/derived/wiring/`). The module
  // template prints its module imports, providers and controllers from it.
  const classGraph = entityClassGraph(apiInput, apiSurface);
  const wiring = {
    moduleImports: moduleImports(classGraph, entityName).map((m) => ({ ...moduleImportPath(m.owner, m.reason), owner: m.owner, reason: m.reason })),
    providers: classGraph.nodes.filter((n) => n.role !== 'controller'),
    controllers: classGraph.nodes.filter((n) => n.role === 'controller').map((n) => n.id),
  };
  // Whether writes are emitted is the derivation's answer (ADR-046): `generate.writes: false`; a base with a child for every kind has no create (RFC-0006 §4.1, S5).
  const hasUseCase = (kind) => apiSurface.useCases.some((u) => u.kind === kind);

  // EAV stamps every custom-field value with its owner, read from this entity's `user_id`. Where the generated code
  // reads it, its type must hold a string, or the use case fails to compile far from the cause: refused here, by
  // name, for exactly the code that is emitted.
  //   - `eav: true` create and update pass the saved row's `userId`: `user_id` must be NOT NULL;
  //   - `eav_value_table: true` writes the column in its upsert: `user_id` must exist.
  // (A family member can't be EAV: the schema refuses it, R9.)
  const eavReadsUserId = eavValueTable || (eavEnabled && (hasUseCase('create') || hasUseCase('update')));
  if (eavReadsUserId) {
    const userId = tableColumnFacts.find((c) => c.name === 'user_id');
    const flag = eavEnabled ? '`eav: true`' : '`eav_value_table: true`';
    const why = !userId
      ? 'it has none'
      : eavEnabled && userId.nullable
        ? "its use cases pass the row's userId, and `user_id` is nullable"
        : null;
    if (why) {
      throw new Error(
        `[codegen] '${entityName}': ${flag} stamps each custom-field value with its owner's \`user_id\`, and ${why}. ` +
          (eavEnabled ? 'Declare the `user_tracking` behavior, or ' : 'Declare ') +
          `\`user_id: { type: uuid, required: true }\` under fields: (or a required belongs_to whose foreign key is user_id).`,
      );
    }
  }

  // Output paths
  const tableFacts = { name: entityTableName, export: entityNamePlural, columns: tableColumnFacts, constraints: recordedConstraints };
  // The import of every other table a SQLite module references: a belongs_to / field FK target, or the joined-table
  // base (the composite FKs). The paths are the ones the Postgres template imports from.
  const sqliteTableImportsFor = (exportsNeeded) => {
    const paths = new Map([
      ...belongsToTableImports.map((i) => [i.relatedTable, i.importPath]),
      ...fieldFkImports.map((i) => [i.relatedTable, i.importPath]),
      ...(isChild ? [[inheritedChild.baseTable, inheritedChild.baseImportPath]] : []),
    ]);
    return exportsNeeded.map((name) => {
      const importPath = paths.get(name);
      if (!importPath) throw new Error(`[codegen] '${entityName}': no import path for the referenced table '${name}'.`);
      return { name, importPath };
    });
  };

  // H-1b: the pattern-stack target's HTTP layer (`HTTP_LAYERS`, src/targets/http.ts), or null for none.
  const httpLayer = patternStackHttpLayer(baseLocals.target);
  const httpRuntimeImport = httpLayer ? runtimeImport(runtimeMode, httpLayer.runtimeModule) : null;
  // FIELDS-1: the value tables of an entity with `custom_fields:`, written whole by the pair's renderer.
  const customFieldTables = customFieldTablesOf(entityName, { definitions: entitySet, tenancyColumn: projectTenancyColumn, tablePrefix: projectTablePrefix });
  const customFieldFile =
    customFieldTables.length === 0
      ? null
      : customFieldRenderer.file(customFieldTables, (target) => {
          const { importDir } = resolveTargetNaming(target, { entityName, ownNaming, modulesDir, entityLookup });
          return `${importDir}/${emittedStem(target)}.entity`;
        });

  // FIELDS-2: what reads and writes them, for the store in the runtime.
  const customFieldFacts = customFieldStoreOf(entityName, { definitions: entitySet, tenancyColumn: projectTenancyColumn, tablePrefix: projectTablePrefix });
  const customFieldStore =
    customFieldFacts === null
      ? null
      : {
          ...customFieldFacts,
          tablesConst: `${entityNamePascal}FieldTables`,
          extrasConst: customFieldsConstName(entityName),
          imports: [
            ...new Map(
              [customFieldFacts.record, customFieldFacts.definitions, customFieldFacts.options, ...customFieldFacts.references].map((t) => {
                const { importDir } = resolveTargetNaming(t.entity, { entityName, ownNaming, modulesDir, entityLookup });
                return [t.export, { export: t.export, from: `${importDir}/${emittedStem(t.entity)}.entity` }];
              }),
            ).values(),
          ],
        };

  const outputPaths = {
    entity: `${ownNaming.entityFile}.ts`,
    fieldValues: customFieldStore === null ? null : `${ownNaming.fieldValuesFile}.ts`,
    customFields: customFieldFile === null ? null : `${ownNaming.customFieldsFile}.ts`,
    repository: ownNaming.repositoryFile,
    service: `${moduleDir}/${emittedStem(entityName)}.service.ts`,
    controller: `${moduleDir}/${emittedStem(entityName)}.controller.ts`,
    module: ownNaming.moduleFile,
    index: `${moduleDir}/index.ts`,
    // SHAPES-1: the reference leaf and the shapes (every entity has both).
    reference: `${ownNaming.referenceFile}.ts`,
    shapes: `${ownNaming.shapesFile}.ts`,
    findByIdUseCase: `${useCasesDir}/${emittedStem('find', entityName, 'by-id')}.use-case.ts`,
    listUseCase: `${useCasesDir}/${emittedStem('list', entityNamePlural)}.use-case.ts`,
    findByIdWithFieldsUseCase: eavEnabled
      ? `${useCasesDir}/${emittedStem('find', entityName, 'by-id-with-fields')}.use-case.ts`
      : null,
    customFieldsUseCase: customFieldStore === null ? null : `${useCasesDir}/${emittedStem('list', entityName, 'custom-fields')}.use-case.ts`,
    listWithFieldsUseCase: eavEnabled
      ? `${useCasesDir}/${emittedStem('list', entityNamePlural, 'with-fields')}.use-case.ts`
      : null,
    createUseCase: hasUseCase('create')
      ? `${useCasesDir}/${emittedStem('create', entityName)}.use-case.ts`
      : null,
    updateUseCase: hasUseCase('update')
      ? `${useCasesDir}/${emittedStem('update', entityName)}.use-case.ts`
      : null,
    deleteUseCase: hasUseCase('delete')
      ? `${useCasesDir}/${emittedStem('delete', entityName)}.use-case.ts`
      : null,
    createDto: `${moduleDir}/dto/${dtoFileStem(entityName, 'create')}.dto.ts`,
    updateDto: `${moduleDir}/dto/${dtoFileStem(entityName, 'update')}.dto.ts`,
    outputDto: `${moduleDir}/dto/${dtoFileStem(entityName, 'output')}.dto.ts`,
    // RFC-0006 §5: a base with child tables also emits the cross-kind output (`<Base>OfKindSchema`).
    ofKindDto: family.base !== null && family.base.children.length > 0
      ? `${moduleDir}/dto/${dtoFileStem(entityName, 'ofKind')}.dto.ts`
      : null,
    // Pagination-by-default: the universal list query DTO (page/cursor/pageSize
    // + sort). Always emitted — the list endpoint is unconditional.
    listQueryDto: `${moduleDir}/dto/${emittedStem('list', entityNamePlural)}.query.ts`,
    searchUseCase: searchQuery
      ? `${useCasesDir}/${emittedStem('search', entityNamePlural)}.use-case.ts`
      : null,
    searchController: searchQuery
      ? `${moduleDir}/${emittedStem(entityName, 'search')}.controller.ts`
      : null,
    declarativeQueries: hasDeclarativeQueries
      ? `${useCasesDir}/declarative-queries.ts`
      : null,
    // ADR-041 — the generated `<Entity>ComposedBase` that applies the mixin
    // chain. Emitted only when TWO OR MORE capabilities stack; one capability
    // is wrapped inline in the repository's `extends` clause, and none leaves
    // the repository byte-identical to its pre-CAP-1 shape.
    composedBase: capabilityMixins.length >= 2
      ? `${moduleDir}/${emittedStem(entityName)}.composed-base.ts`
      : null,
    // ADR-033.1 §8 — integration-source module emission for backend. Co-located
    // with the entity feature module under <modules_dir>/<plural>/. Closes #267.
    // #403: routed through moduleDir so a `context:`-tagged entity nests the
    // integration-source module under its context segment (untagged → flat,
    // `<modules_dir>/<plural>/…`).
    integrationSourceModule: `${moduleDir}/${emittedStem(entityName, 'integration-source')}.module.ts`,
    // ADR-033.2's per-entity provider tuples (`<entity>-integration-source.providers.ts`)
    // are removed by RFC-0001 §8 (D4). The surface-scoped typed view
    // (`src/integrations/<surface>/types.generated.ts`) is the single source of
    // provider truth now — see src/cli/shared/adapter-emission-generator.ts.
    // TGT-2b: a SQLite pair's table module and its `.sql`; null on Postgres.
    sqliteEntity: null,
    sqliteDdl: null,
    // PW-3 / H-1a: the files each wiring writes beside the module, one row per `target.wiring` value: pattern-stack's
    // wiring factories and commands (the naming record's), none under nest.
    ...rowFor('target.wiring', WIRING_ENTITY_FILES, baseLocals.target?.wiring ?? 'nest')(ownNaming),
    // ID-1: no commands file when the derivation says its commands are off (`generate.commands: false`).
    ...(apiSurface.commandsDisabledBy ? { commands: null } : {}),
    // H-1b: its HTTP routes, when the pattern-stack target has an HTTP layer (`HTTP_LAYERS`, src/targets/http.ts) and
    // the entity has commands to view (`generate.commands: false` ⇒ none).
    routes: httpLayer && apiSurface.http.routesFunction ? entityRoutesFile(moduleDir, entityName, httpLayer.routesFileSuffix) : null,
  };

  // PW-3: pattern-stack wiring (`target: { wiring: pattern-stack, http: none }`) emits the same table, DTOs, repository, service and use
  // cases without decorators, and no Nest-only file: the controllers, the Nest module and the integration-source
  // module are skipped by name (printed, never silent). The per-context composition is the whole-set post-step's.
  // An integration `surface:` is the integration post-step's (S-3); a `detection:` entity's integration-source module
  // is Nest's, so it is skipped too.
  if (patternStackWiring) {
    const nestOnly = ['controller', 'searchController', 'module', 'integrationSourceModule'];
    // `integrationSourceModule` always has a path; its template writes only for a `detection:` entity, so it is named
    // only then.
    const skipped = nestOnly.filter(
      (k) => outputPaths[k] !== null && outputPaths[k] !== undefined && (k !== 'integrationSourceModule' || definition.detection),
    );
    for (const k of nestOnly) outputPaths[k] = null;
    console.log(
      `[codegen] '${entityName}': wiring pattern-stack — skipped ${skipped.length} Nest-only files (${skipped.join(', ')}); ` +
        'the per-context composition replaces the Nest module.',
    );
  }

  // PW-3: what `<entity>.wiring.ts` constructs — the use cases in the surface's order, each with its file (relative to
  // the module folder) and its key in the returned object (a fixed kind's camelCased name; a declarative query's
  // service method). The constructor arguments are the templates' own: the repository takes `db` (and a child its
  // base's repository); the service takes its repository only (LAYER-1), plus the EAV and junction fan-out classes
  // the class graph names; a use case its service.
  const useCaseFiles = {
    find_by_id: outputPaths.findByIdUseCase,
    list: outputPaths.listUseCase,
    create: outputPaths.createUseCase,
    update: outputPaths.updateUseCase,
    delete: outputPaths.deleteUseCase,
    search: outputPaths.searchUseCase,
    query: outputPaths.declarativeQueries,
    find_by_id_with_fields: outputPaths.findByIdWithFieldsUseCase,
    list_with_fields: outputPaths.listWithFieldsUseCase,
    custom_fields: outputPaths.customFieldsUseCase,
  };
  const fromModuleDir = (file) => `./${file.slice(moduleDir.length + 1).replace(/\.ts$/, '')}`;
  // The composition (`emitComposition`) passes the service the junction services it fans out to from the class
  // graph's service edges; `<entity>.wiring.ts` declares them from `junctionFanOut`. One set, or the generated code
  // fails to compile: held here, naming both, under pattern-stack (where the composition reads them). (PW-3c)
  if (patternStackWiring) {
    const serviceNode = classGraph.nodes.find((n) => n.role === 'service');
    const graphJunctions = classGraph.edges
      .filter((e) => e.from === serviceNode?.id && e.reason === 'junction_fan_out')
      .map((e) => e.toOwner)
      .sort();
    const localJunctions = junctionFanOut.map((f) => f.junction.name).sort();
    if (graphJunctions.join(',') !== localJunctions.join(',')) {
      throw new Error(
        `[codegen] '${entityName}': the class graph fans out to [${graphJunctions.join(', ')}] but the service takes ` +
          `[${localJunctions.join(', ')}] — the two derivations disagree (PW-3c).`,
      );
    }
  }
  // L1 (LAYER-1 review): what the service's constructor takes, read from the class graph (`constructorParts`), as the
  // use cases' are below. `service.ejs.t` prints the parameters from it and `<entity>.wiring.ts` its arguments, and
  // the composition passes the same edges' owners, so the three cannot disagree on a class. Each row maps an edge to
  // its parameter through the local block that prints the class's import; an edge whose owner that block does not
  // name is a generation error naming both (the EAV definition's half of the agreement check LAYER-1 deleted).
  const serviceConstructorParams = resolveServiceConstructorParams(classGraph, {
    entityName,
    serviceClass: apiSurface.service.className,
    repositoryClass: apiSurface.repository.className,
    eavDefinitionEntity,
    junctionFanOut,
    wiring: baseLocals.target?.wiring ?? 'nest',
  });
  // PW-EAV: what each use case's constructor takes, as `<entity>.wiring.ts` passes it — read from the class graph
  // (`constructorParts`: its edges, then its systems), each mapped to its argument here. The template prints the list.
  const USE_CASE_ARG = {
    own: () => 'service',
    parts: (p) => {
      const part = apiSurface.createParts.find((c) => c.entity === p.toOwner);
      return `deps.${part.property}`;
    },
    eav_field_values: () => `deps.${FIELD_VALUES_DEPS_FIELD}`,
  };
  const useCaseArgs = (className) =>
    constructorParts(classGraph, className).map((p) => {
      if (p.kind === 'system') return `deps.${SYSTEM_DEPS_FIELD[p.system]}`;
      const arg = USE_CASE_ARG[p.reason];
      if (!arg) {
        throw new Error(`[codegen] '${entityName}': ${className} takes ${p.to} (${p.reason}), which <entity>.wiring.ts passes no argument for.`);
      }
      return arg(p);
    });
  // Each system the services deps carry: its TypeScript type, and what it is for.
  const SYSTEM_DEPS = {
    db: { type: 'DrizzleClient<Relations>', about: "The one transaction an EAV entity's create and update write in." },
    event_bus: {
      type: 'ServiceEventBus | null',
      about: "The `events` system's bus, for each write's lifecycle events; `null` when the events subsystem isn't installed.",
    },
    typed_event_bus: { type: 'TypedEventBus', about: "The `events` system's typed bus, for the events `emits:` declares." },
  };
  const patternStackWiringParts = patternStackWiring
    ? {
        repositoryFactory: repositoryFactoryName(entityName),
        servicesFactory: servicesFactoryName(entityName),
        useCases: apiSurface.useCases.map((u) => {
          const file = useCaseFiles[u.kind];
          if (!file) throw new Error(`[codegen] '${entityName}': no file for the ${u.kind} use case under wiring: pattern-stack.`);
          return {
            className: u.className,
            kind: u.kind,
            // One key rule for the wiring and the commands (H-1a): a declarative query's is its finder.
            key: u.kind === 'query' ? u.calls.method : useCaseKey(u.kind),
            importPath: fromModuleDir(file),
            args: useCaseArgs(u.className),
          };
        }),
        // PW-3c: each fanned-out junction's service, a constructor argument.
        junctionServices: junctionFanOut.map((f) => ({
          property: f.junction.serviceProperty,
          serviceClass: f.junction.serviceClass,
          importPath: f.junctionServiceImport,
        })),
        // EAV: the repository, the service and the create / update use cases take FieldValueService (and those use
        // cases `db`, for the transaction their two calls share); the value table's service takes its definition entity's repository,
        // after FieldValueService.
        eav: eavEnabled
          ? {
              serviceClass: serviceClassName(EAV_FIELD_VALUE_ENTITY),
              importPath: `${eavFieldValueImportDir}/${eavFieldValueStem}.service`,
            }
          : null,
        // PART-4: the service of each part the create takes, which its use case is built with.
        partServices: (apiSurface.createParts ?? []).map((part) => ({
          property: part.property,
          serviceClass: part.serviceClass,
          importPath: `${relativeModuleDir(ownNaming.moduleDir, entityModuleNaming(entityLookup(part.entity), modulesDir).moduleDir)}/${emittedStem(part.entity)}.service`,
        })),
        eavDefinition:
          eavDefinitionEntity
            ? {
                property: repositoryPropertyName(eavDefinitionEntity),
                repositoryClass: repositoryClassName(eavDefinitionEntity),
                importPath: `${eavDefinitionImportDir}/${eavDefinitionEntityStem}.repository`,
              }
            : null,
        // The service's constructor arguments, in the class graph's order (`serviceConstructorParams`).
        serviceArgs: serviceConstructorParams.map((param) => `deps.${param.depsField}`),
        repositoryPort: repositoryPortName(entityName),
        registerSchemas: registerSchemasName(entityName),
        // The services-deps fields: FieldValueService's (EAV), and each system the service or a use case takes.
        fieldValuesField: FIELD_VALUES_DEPS_FIELD,
        systemDeps: servicesSystems(classGraph, entityName).map((s) => ({ field: SYSTEM_DEPS_FIELD[s], ...SYSTEM_DEPS[s] })),
      }
    : null;

  // TGT-2b: a SQLite target emits its storage layer only — the `sqliteTable` module and `<entity>.sql` from the same
  // facts. The Nest layers (repository, service, controller, module, DTOs, use cases) are `node-postgres`-typed through
  // runtime/base-classes; a SQLite project's stores come from `wiring: pattern-stack` (G7). Every other path is null, so hygen
  // writes nothing else, and the skip is printed (never silent).
  const isSqlite = targetPairRow(baseLocals.target).layers === 'storage';
  if (isSqlite) {
    const skipped = Object.keys(outputPaths).filter((k) => k !== 'entity' && outputPaths[k] !== null);
    for (const k of Object.keys(outputPaths)) outputPaths[k] = null;
    outputPaths.sqliteEntity = `${ownNaming.entityFile}.ts`;
    outputPaths.sqliteDdl = `${moduleDir}/${emittedStem(entityName)}.sql`;
    console.log(
      `[codegen] '${entityName}': target sqlite writes the storage layer (sqliteTable module, .sql); ` +
        `skipped ${skipped.length} Nest-layer files — they come with wiring: pattern-stack (G7).`,
    );
  }

  // Architecture-specific imports for backend. The integration-source module
  // imports the entity type sibling-style (`./<entity>.entity`) since the
  // module file lives next to the entity file in the same feature folder.
  const imports = {
    integrationSourceToEntity: `./${entityFileStem}.entity`,
  };

  // Class names
  const classNames = {
    entity: entityNamePascal,
    entityTable: entityNamePlural,
    repository: `${entityNamePascal}Repository`,
    service: `${entityNamePascal}Service`,
    controller: `${entityNamePascal}Controller`,
    module: moduleClassName(entityNamePlural),
    findByIdUseCase: `Find${entityNamePascal}ByIdUseCase`,
    searchUseCase: `Search${entityNamePluralPascal}UseCase`,
    searchController: `${entityNamePascal}SearchController`,
    listUseCase: `List${entityNamePluralPascal}UseCase`,
    findByIdWithFieldsUseCase: `Find${entityNamePascal}ByIdWithFieldsUseCase`,
    listWithFieldsUseCase: `List${entityNamePluralPascal}WithFieldsUseCase`,
    customFieldsUseCase: `List${entityNamePascal}CustomFieldsUseCase`,
    createUseCase: `Create${entityNamePascal}UseCase`,
    updateUseCase: `Update${entityNamePascal}UseCase`,
    deleteUseCase: `Delete${entityNamePascal}UseCase`,
    createDto: `Create${entityNamePascal}Dto`,
    updateDto: `Update${entityNamePascal}Dto`,
    outputDto: `${entityNamePascal}OutputDto`,
    // RFC-0006 §5: a child's own columns alone, and a base's output across its kinds — one owner of every schema
    // name, which a child's import of its base's schema reads too.
    ...dtoSchemaNames(entityName),
    ofKindDto: `${entityNamePascal}OfKindDto`,
    // Pagination-by-default: list query DTO + schema (`listQuerySchema`). Named per-entity so the controller import
    // is unambiguous.
    listQueryDto: `List${entityNamePluralPascal}QueryDto`,
    listQuerySchema: `List${entityNamePluralPascal}QuerySchema`,
  };
  // SHAPES-1 (ADR-048 §3) — the entity's shapes, derived once (`src/derived/shapes/`), printed by `reference.ejs.t`
  // and `shapes.ejs.t`; the service's `get` and `page` default to `detailed` / `summary`.
  const shapes = shapesLocals({
    facts: deriveEntityShapes({
      definition,
      parts: apiInput.parts,
      answerColumns: answerColumns(tableColumnFacts),
      lookup: (name) => (entityLookup?.definition ? entityLookup.definition(name) : null),
      // REL-1's rule for whether a to-one hop can read back null (`belongsToOptional` over the two scopes), so the
      // HTTP schema's `.nullable()` agrees with the manifest's `optional`.
      referenceOptional: (_relName, rel) => {
        return belongsToOptional(
          { fields: definition.fields ?? {} },
          rel,
          scopeOfEntity(entityName, scopeInput),
          scopeOfEntity(rel.target, scopeInput),
        );
      },
      // The table's real columns (`deriveTableColumns`), the one list a shape may name from.
      columns: tableColumns,
      pagingColumn: hasTimestamps ? 'created_at' : null,
    }),
    entityName,
    entityBlock: entity,
    modulesDir,
    entityLookup: (name) => (entityLookup ? entityLookup(name) : null),
    outputSchema: dtoSchemaNames(entityName).outputSchema,
    extrasConst: customFieldStore?.extrasConst ?? null,
    outputDto: classNames.outputDto,
  });
  // What a write answers with, and the file that declares it: a family child's flat row, one with its custom fields, or the plain row.
  const savedRow = family.child
    ? { type: `${classNames.entity}Flat`, file: 'repository' }
    : customFieldStore !== null
      ? { type: `${classNames.entity}WithFields`, file: 'repository' }
      : { type: classNames.entity, file: 'entity' };
  // PW-3b: the DTO schemas the entity registers with the OpenAPI registry, in registration order, one row each. The
  // Nest module's constructor and `<entity>.wiring.ts`'s register function both print this list; the create DTO is
  // left out when the derivation removed the base's create (`createDisabledBy`), the update DTO when rows are only added. None for an `api: false` entity: it
  // has no route to describe, and a registered schema would publish every column it has.
  const openApiSchemas = !apiSurface.http.enabled ? [] : [
    ...(apiSurface.createDisabledBy
      ? []
      : [{ kind: 'create', dtoName: classNames.createDto, schemaName: classNames.createSchema, importFile: `./dto/${dtoFileStem(entityName, 'create')}.dto` }]),
    ...(apiSurface.changesDisabledBy
      ? []
      : [{ kind: 'update', dtoName: classNames.updateDto, schemaName: classNames.updateSchema, importFile: `./dto/${dtoFileStem(entityName, 'update')}.dto` }]),
    { kind: 'output', dtoName: classNames.outputDto, schemaName: classNames.outputSchema, importFile: `./dto/${dtoFileStem(entityName, 'output')}.dto` },
    ...((apiSurface.createParts ?? []).length === 0
      ? []
      : [{ kind: 'created', dtoName: dtoSchemaNames(entityName).createdDto, schemaName: dtoSchemaNames(entityName).createdSchema, importFile: `./dto/${dtoFileStem(entityName, 'output')}.dto` }]),
    // SHAPES-1: the read routes' bodies (none of its own for a family child, which reads flat, S6).
    ...shapes.readBodies.openApiSchemas,
  ];
  // The module imports each provider and controller by its `classNames` / `searchQuery` name and registers it by the
  // graph's id: one set of names, or the module fails to compile. Held here until #894 moves the class names.
  const knownClassNames = new Set([
    ...Object.values(classNames),
    ...(searchQuery ? [searchQuery.useCaseClassName] : []),
  ]);
  for (const n of classGraph.nodes) {
    if (n.useCaseKind === 'query' || knownClassNames.has(n.id)) continue;
    throw new Error(`[codegen] '${entityName}': the class graph names ${n.id} (${n.role}), which classNames does not — the two class-name sources disagree (#894).`);
  }

  // What a create may set (`inputColumns`, which the browser client's input types read too): never the id, a behavior's or
  // a version's own column (but its `label`, VERSION-1), nor the tenant (#791) and user (USER-1) columns, which the
  // repository stamps from the requester.
  const input = inputColumns(tableColumnFacts, [tenantScoped ? tenancy.column : null, userColumn?.column]);
  const inputNames = new Set(input.map((c) => c.name));
  const createDtoFields = [...nonFkFields, ...versionColumnFields].filter((f) => inputNames.has(f.name));

  // FK fields from belongs_to for the entity's output DTO (every belongs_to)
  // A `description:` as the end of a field's chain (MCP-1), or nothing: OpenAPI and MCP read it from the schema.
  const describedAs = (text) => (text === null ? '' : `.describe(${exampleLiteral(text)})`);
  const fkDescription = (rel) => descriptionOf((definition.fields ?? {})[rel.field]);
  // A request's FK carries a description: its OpenAPI example is a placeholder id, which no example can avoid. What the
  // author wrote on its `fields:` entry comes first.
  // It names the route that lists the target, when this project has REST and the target is exposed to it (ADR-051).
  const hasRest = projectWaysIn({ target: baseLocals.target, generate: {} }).includes('rest');
  const listPathOf = (rel) => {
    const target = rel.relatedEntity === entityName ? definition : (entityLookup?.definition?.(rel.relatedEntity) ?? null);
    return hasRest && target !== null && exposure(target, 'rest').exposed ? routePath(rel.relatedPlural) : null;
  };
  const fkMeta = (rel) => {
    const said = [fkDescription(rel), foreignKeyDescription(rel.relatedEntity, listPathOf(rel))].filter((t) => t !== null);
    return `.meta({ description: ${exampleLiteral(said.join(' '))} })`;
  };
  const belongsToFkFields = belongsTo.map((rel) => ({
    camelName: rel.camelField,
    zodChainCreate: (rel.nullable ? 'z.guid().nullable().optional()' : 'z.guid()') + fkMeta(rel),
    zodChainUpdate: (rel.nullable ? 'z.guid().nullable().optional()' : 'z.guid().optional()') + fkMeta(rel),
    zodChainOutput: (rel.nullable ? 'z.guid().nullable()' : 'z.guid()') + describedAs(fkDescription(rel)),
    nullable: rel.nullable,
  }));

  // ...and for the create DTO: an adopted tenant or user FK is stamped, not input.
  const inputProps = new Set(input.map((c) => c.prop));
  const createFkFields = belongsToFkFields.filter((fk) => inputProps.has(fk.camelName));

  // The kinds with no child table — the only ones a base's own create accepts (RFC-0006 §4.1, §5).
  const baseOnlyKinds = family.base === null ? [] : family.base.baseOnlyKinds;

  // Build zodChain for each create DTO field
  // RFC-0006 §5: a base's discriminator accepts only its base-only kinds (`z.never()` when every kind has a child:
  // the field stays so a child's `.omit({ kind: true })` has something to omit, and the base has no create route).
  // A column the server numbers when a create leaves it out (FIELDS-1: an option's `position`). One entry here says it
  // for the create DTO, its example and the repository. The column stays NOT NULL; an update takes it as any other.
  const [numberedName, numberedDef] = Object.entries(fields).find(([, f]) => f.numbered_within) ?? [];
  const numbered = numberedName === undefined
    ? null
    : {
        key: camelCase(numberedName),
        within: camelCase(numberedDef.numbered_within),
        owner: belongsTo.find((r) => r.field === numberedDef.numbered_within).relatedTable,
      };
  const numberedSays = "Its place among the field's options. Left out: after the last one.";

  const createDtoFieldsWithZod = createDtoFields.map((f) => ({
    ...f,
    zodChainCreate:
      (family.base !== null && f.name === family.base.discriminator
        ? baseOnlyKinds.length === 0
          ? 'z.never()'
          : `z.enum([${baseOnlyKinds.map(quoteLiteral).join(', ')}])`
        : zodChainForCreate(f.name === numberedName ? { ...f, required: false } : f)) +
      describedAs(f.name === numberedName ? numberedSays : zodWriteDescription(f)),
    zodChainUpdate: zodChainForUpdate(f) + describedAs(zodWriteDescription(f)),
    // What the create's schema says of a field and its update's must not: a default, or how a number left out is given.
    restatedInUpdate: createChainAppliesDefault(f) || f.name === numberedName,
  }));

  // What the DTO files import from the request module. A child's create extends its base's schema, so it needs no
  // `requestSchema`; an update prints chains only for a child's fields and for a create's defaulted ones.
  const createChains = [...createFkFields, ...createDtoFieldsWithZod].map((f) => f.zodChainCreate);
  const updateChains = family.child
    ? [...createFkFields, ...createDtoFieldsWithZod].map((f) => f.zodChainUpdate)
    : createDtoFieldsWithZod.filter((f) => f.restatedInUpdate).map((f) => f.zodChainUpdate);
  const dtoRequestImports = {
    create: [...(family.child ? [] : ['requestSchema']), ...requestImportsOf(createChains)].sort(),
    update: requestImportsOf(updateChains),
  };

  // The output DTO has the columns that leave the server (`outputColumns`), the list the entity's live feed reads too:
  // the declared ones here, and which of its behaviors' the template adds. A field a behavior also makes is the behavior's.
  const outputFacts = outputColumns(tableColumnFacts);
  const outputs = (origin) => outputFacts.some((c) => c.origin === origin);
  const outputBehaviors = {
    externalId: outputs('behavior:external_id_tracking'),
    timestamps: outputs('behavior:timestamps'),
    softDelete: outputs('behavior:soft_delete'),
  };
  const declaredOutput = new Set(outputFacts.filter((c) => c.origin === 'field').map((c) => c.name));
  const outputDtoFields = [
    ...nonFkFields.filter((f) => declaredOutput.has(f.name) && !(hasExternalIdTracking && EXTERNAL_ID_TRACKING_FIELDS.has(f.name))),
    // VERSION-1: a version's own columns, printed as declared fields are.
    ...(outputs('version') ? versionColumnFields : []),
  ].map((f) => ({ ...f, zodChainOutput: zodChainForOutput(f) + describedAs(f.description) }));

  // OpenAPI examples (src/derived/examples/): what Swagger's "Try it out" prefills. Each is a JS expression the
  // DTO templates print into `.meta({ example })`. A child's composes its base's (`exampleOf`, the runtime's
  // `openapi/examples.ts`): the base's schema owns the base fields, as it owns their Zod.
  const discriminatorCamel = family.base !== null ? camelCase(family.base.discriminator) : null;
  const createExampleOverrides = {};
  const createExampleOmit = new Set();
  // A prefilled number would give every try of the create the same one.
  if (numbered !== null) createExampleOmit.add(numbered.key);
  if (discriminatorCamel !== null) {
    if (baseOnlyKinds.length > 0) createExampleOverrides[discriminatorCamel] = baseOnlyKinds[0];
    else createExampleOmit.add(discriminatorCamel);
  }
  const ownCreateExample = createExample(createDtoFields, createFkFields, createExampleOverrides, createExampleOmit);
  const ownUpdateExample = updateExample(
    createDtoFields,
    discriminatorCamel !== null ? new Set([discriminatorCamel]) : new Set(),
  );
  const ownOutputExample = outputExample(outputDtoFields, belongsToFkFields, outputBehaviors);
  if (customFieldStore !== null) {
    // Which fields a tenant has isn't known here: an example that named one would be refused.
    ownCreateExample.fields = {};
    ownOutputExample.fields = { budget: '1200.50', tags: ['food'] };
  }
  const fc = family.child;
  // PART-4: a base's create may take parts, which a kind's create doesn't.
  const basePartKeys = fc
    ? createPartsOf(fc.baseName, { definitions: wholeSet, tenancyColumn: projectTenancyColumn }).map((p) => camelCase(p.inverse))
    : [];
  const spread = (obj) => (Object.keys(obj).length === 0 ? '' : `, ${exampleEntries(obj)}`);
  const dtoExamples = fc
    ? {
        create: `{ ...exampleOf(${fc.baseCreateSchema}, ${[fc.discriminatorProp, ...basePartKeys].map((k) => `'${k}'`).join(', ')})${spread(ownCreateExample)} }`,
        update:
          Object.keys(ownUpdateExample).length > 0
            ? exampleLiteral(ownUpdateExample)
            : `exampleOf(${fc.baseUpdateSchema})`,
        ownOutput: exampleLiteral(ownOutputExample),
        output: `{ ...exampleOf(${fc.baseOutputSchema}), ${fc.discriminatorProp}: '${fc.as}', ...exampleOf(${dtoSchemaNames(entityName).ownOutputSchema}, 'id') }`,
      }
    : {
        create: exampleLiteral(ownCreateExample),
        update: exampleLiteral(ownUpdateExample),
        ownOutput: null,
        output: exampleLiteral(ownOutputExample),
      };
  // PART-4: the lists of parts this entity's create body takes, with what each file imports for one. `dir` is the
  // part's module as this one's sees it; `dto/` and `use-cases/` are one folder deeper.
  const createParts = (apiSurface.createParts ?? []).map((part) => {
    const naming = entityModuleNaming(entityLookup(part.entity), modulesDir);
    const dir = relativeModuleDir(ownNaming.moduleDir, naming.moduleDir);
    const names = dtoSchemaNames(part.entity);
    return {
      ...part,
      createSchema: names.createWithOwnerSchema,
      createImport: `../${dir}/dto/${dtoFileStem(part.entity, 'create')}.dto`,
      outputSchema: names.outputSchema,
      outputImportPath: `../${dir}/dto/${dtoFileStem(part.entity, 'output')}.dto`,
      serviceImport: `../${dir}/${emittedStem(part.entity)}.service`,
      serviceImportFromModule: `${dir}/${emittedStem(part.entity)}.service`,
    };
  });
  const inOwners = apiInput.inOwnersCreate;
  // A part's create inside its owner's: less the owner's key, which the owner gives, and less its own parts (one
  // level). The tenant is in no create's keys.
  const withOwner = inOwners?.inBody
    ? {
        schema: dtoSchemaNames(entityName).createWithOwnerSchema,
        omit: [inOwners.keyProperty, ...createParts.map((p) => p.key)],
      }
    : null;
  dtoExamples.partOutputs = createParts.map((p) => `${p.key}: [exampleOf(${p.outputSchema})]`).join(', ');
  const created = createParts.length === 0
    ? null
    : { schema: dtoSchemaNames(entityName).createdSchema, dto: dtoSchemaNames(entityName).createdDto };

  // The controller's parameter examples: `:id` is a placeholder guid (with the same caveat as a FK), and `?include=`
  // shows the route's first allowlisted path — only where the route has an allowlist, since any value elsewhere is
  // a 400.
  const firstIncludePath = (route) => {
    // The raw YAML (`api` may be absent, `false`, or a block): the whole-set pass validates the paths.
    const api = definition.api;
    const declared = api !== null && typeof api === 'object' ? api.includes?.[route]?.paths?.[0] : undefined;
    return declared === undefined ? null : includePathKey(declared);
  };
  const paramExamples = {
    id: EXAMPLE_GUID,
    idDescriptionLiteral: exampleLiteral(idParamDescription(entityName, routePath(entityNamePlural))),
    // H-1b2: the same description as a value, for the Hono app's OpenAPI document.
    idDescription: idParamDescription(entityName, routePath(entityNamePlural)),
    page: 1,
    pageSize: 50,
    include: { list: firstIncludePath('list'), find_by_id: firstIncludePath('find_by_id') },
  };
  // The column a list is sorted by when none is asked for. A child's default list is its base's (RFC-0006 §8).
  const defaultSort = (family.child ? family.child.baseTimestamps : hasTimestamps) ? 'created_at' : 'id';
  // The entity's own `description:`, beside the example in each body's `.meta({ … })`.
  const entityDescription = descriptionOf(definition.entity);
  const descriptionMeta = entityDescription === null ? '' : `, description: ${exampleLiteral(entityDescription)}`;
  // Which DTO files read a base's example (and so import `exampleOf`).
  dtoExamples.importsExampleOf = {
    create: dtoExamples.create.includes('exampleOf('),
    update: dtoExamples.update.includes('exampleOf('),
    output: dtoExamples.output.includes('exampleOf('),
  };
  dtoExamples.importsExampleOf.create ||= createParts.length > 0 || withOwner !== null;
  // PART-4: the body's example has one part in each list. Every `create` example is an object literal.
  if (createParts.length > 0) {
    const lists = createParts.map((p) => `${p.key}: [exampleOf(${p.createSchema})]`).join(', ');
    dtoExamples.create = `${dtoExamples.create.slice(0, -1).trimEnd().replace(/\{$/, '{ ')}${dtoExamples.create.replace(/\s/g, '') === '{}' ? '' : ', '}${lists} }`;
  }
  dtoExamples.importsExampleOf.output ||= createParts.length > 0;

  // Integration write-surface derivation (#374) — null unless pattern: Integrated.
  // Pass sinkPolicy (#490) so the delete knob and exclude_fields knob are applied
  // at this derivation (repo config) as well as buildSinkInput (sink derivation).
  const sinkPolicy = definition.integration?.sink ?? null;
  const integrationSurface = buildIntegrationSurface(
    patternName,
    nonFkFields,
    belongsTo,
    hasTimestamps,
    eavEnabled,
    hasSoftDelete,
    sinkPolicy,
    tenancy,
    // The parent key of each belongs_to (docs/specs/integration-local-parent-keys.md), read from the parent's YAML; a
    // `base_external_id` parent resolves on its base's table, named as any target is.
    (rel) => {
      const key = parentKeyOf(rel.relatedEntity, definition, (name) => entityLookup?.definition(name) ?? null);
      return {
        kind: key.kind,
        lookup: key.lookup,
        base: key.base === null ? null : { table: resolveTargetNaming(key.base, targetNaming).plural },
      };
    },
    hasNoTenantIndex('external_id_tracking'),
    userColumn,
  );

  // ── ADR-041 emission ──────────────────────────────────────────────────────
  //
  // The repository's `extends` clause, by how many capabilities layer:
  //    0  → `Spine<…>`               — byte-identical to the pre-CAP-1 output
  //    1  → `WithX(Spine<…>)`        — inline (ADR-041 §6)
  //   ≥2  → `<Entity>ComposedBase`   — a generated file, for readability
  //
  // The spine expression is built here rather than in the template because the
  // integrated form carries four type arguments over five lines; keeping both
  // forms in one place is what makes "no capability ⇒ no diff" checkable.
  // REL-2 (#587): `Relations` is the THIRD type argument of every spine base.
  // Threading it here rather than in the template is what makes a composed base
  // (ADR-041 §6) carry the relation manifest exactly as a bare spine does.
  const spineTypeArgs = integrationSurface !== null
    ? [
        classNames.entity,
        `typeof ${entityNamePlural}`,
        'Relations',
        `${classNames.entity}IntegrationWrite`,
        `${classNames.entity}IntegrationProjection`,
      ]
    : [classNames.entity, `typeof ${entityNamePlural}`, 'Relations'];
  // The integrated spine's four arguments have always been emitted one per
  // line; the two-argument form has always been inline. Both are reproduced
  // byte-for-byte so an entity with no capability sees no diff.
  const spineIsMultiline = integrationSurface !== null;
  // Every renderer below leaves its FIRST line unpadded — the caller has
  // already written the indent (or the `extends ` keyword) — and pads only the
  // continuation lines.
  const renderSpine = (depth) => {
    if (!spineIsMultiline) {
      return `${patternConfigClasses.repositoryBaseClass}<${spineTypeArgs.join(', ')}>`;
    }
    const pad = '  '.repeat(depth);
    const argPad = '  '.repeat(depth + 1);
    return (
      `${patternConfigClasses.repositoryBaseClass}<\n` +
      spineTypeArgs.map((a) => `${argPad}${a}`).join(',\n') +
      `\n${pad}>`
    );
  };
  // Rightmost capability outermost (ADR-041 §6). A chain over a single-line
  // spine stays on one line; over the multi-line integrated spine each layer
  // gets its own indent level, which is the readability ADR-041 §6 asks for
  // when it sends two-or-more capabilities to their own file.
  const renderChain = (outermostFirst, depth) => {
    if (outermostFirst.length === 0) return renderSpine(depth);
    const [head, ...rest] = outermostFirst;
    if (!spineIsMultiline) {
      return `${head.mixin}(${renderChain(rest, depth)})`;
    }
    const inner = renderChain(rest, depth + 1);
    return `${head.mixin}(\n${'  '.repeat(depth + 1)}${inner},\n${'  '.repeat(depth)})`;
  };
  const capabilityChain = renderChain([...capabilityMixins].reverse(), 0);
  const composedBaseClass =
    capabilityMixins.length >= 2 ? `${entityNamePascal}ComposedBase` : null;
  const composedBaseImport = composedBaseClass
    ? `./${entityName}.composed-base`
    : null;
  const repositoryExtendsClause = composedBaseClass ?? capabilityChain;

  // Generation-time collision check (ADR-041 §4). Codegen can only see the
  // vocabularies it generates or that a pattern declares — including the
  // spine's declared `repositoryInheritedMethods` / `serviceInheritedMethods`
  // (#688); a clash against an undeclared method of an opaque spine base still
  // surfaces as a consumer compile error, which ADR-041 §4 accepts as
  // irreducible.
  //
  // Only collisions INVOLVING a capability, or one of the service's own API reads (LAYER-2), are errors here — the `queries:` ×
  // FK-traversal overlap is pre-existing and resolved by the precedence rule
  // derived in src/derived/api/entity.ts (ADR-046), not an undetected clash.
  const compositionCollisions = detectMethodCollisions([
    ...patternBase.capabilities
      .filter((cap) => (cap.forwarderMethods ?? []).length > 0)
      .map((cap) => ({
        source: `capability '${cap.name}'`,
        methods: forwarderNames(cap),
        capability: true,
      })),
    {
      source: "the entity's `queries:` block",
      methods: processedQueries.map((q) => finderName(q)),
      capability: false,
    },
    {
      // repository.ejs.t's FK-traversal methods, one per belongs_to.
      source: 'an FK-traversal method',
      methods: belongsTo.map((rel) => fkFinderName(rel.field)),
      capability: false,
    },
    // The two spine sides stay SEPARATE vocabularies so the error names the one
    // that actually clashes (#688 review nit 1). A capability's
    // `forwarderMethods` reach both: the service emits the forwarder, and the
    // mixin has to carry the method it forwards to, so either side is a real
    // collision.
    {
      source: `the spine '${patternBase.patternName}' (repository)`,
      methods: splitMethodList(patternBase.repositoryInheritedMethods),
      capability: false,
      layer: 'repository',
    },
    {
      source: `the spine '${patternBase.patternName}' (service)`,
      methods: splitMethodList(patternBase.serviceInheritedMethods),
      capability: false,
      layer: 'service',
    },
    // LAYER-2, LAYER-3b: the names the generated service defines itself, whoever else contributes one.
    apiReadVocabulary(!!searchQuery),
    writeVocabulary(),
    versionOperationVocabulary(versionRelationship !== null),
  ]);
  if (compositionCollisions.length > 0) {
    throw new Error(
      `[codegen] pattern composition failed for '${entityName}':\n  ` +
      compositionCollisions.map((e) => e.message).join('\n  '),
    );
  }

  // The TS text a `queries:` finder prints beside the derivation's names (PLAN
  // §4.3), keyed by the DERIVED method name: per `by:` column its param type and the
  // return type. Type text, not names — slice 2 absorbs it. The order a finder sorts
  // by is the derivation's (`m.order`).
  const queryTypes = Object.fromEntries(
    processedQueries.map((q) => [
      finderName(q),
      {
        params: q.params.map((p) => ({ tsType: p.tsType })),
        returnType: q.returnType,
      },
    ]),
  );

  const backendLocals = {
    // NAME-2 — emitted file stems (kebab-case). The `*Name*` locals beside
    // them stay snake_case: they are the class-name and DB-identifier source.
    entityFileStem,
    entityPluralFileStem,
    eavDefinitionEntityStem,
    eavDefinitionEntityPluralStem,
    eavFieldValuePluralStem,
    eavFieldValueStem,

    // backend identity
    entityName,
    entityNamePascal,
    entityNamePlural,
    entityNamePluralPascal,
    // TABLE-0: the SQL table name (pgTable argument); never a TS identifier.
    entityTableName,

    // Pattern — registry-driven (ADR-031)
    patternName,
    hasPatternConfig,
    patternConfig: patternConfigBlock,
    renderPatternConfigLiteral,
    // The one place a timestamp column's options are spelled (#796) — entity.ejs.t's behavior columns. The target's
    // text (TGT-1), so it comes from the pair's renderer.
    timestampColumn: columns.timestampColumn,
    ...patternConfigClasses,

    // Capability composition (ADR-041). `capabilityMixins` is empty for every
    // entity that declares no capability, and then `repositoryExtendsClause` is
    // exactly the string the template used to build inline.
    capabilityMixins,
    capabilityConfigImports,
    composedBaseClass,
    composedBaseImport,
    repositoryExtendsClause,
    composedBaseExtendsClause: composedBaseClass ? capabilityChain : null,

    // Integration write-surface (#374) — emitted only for pattern: Integrated. The
    // template hand-emits the integrationConfig literal (live scope and table handles) +
    // TIntegrationWrite/TIntegrationProjection from these.
    hasIntegrationSurface: integrationSurface !== null,
    integrationConfig: integrationSurface?.integrationConfig ?? null,
    integrationFkResolvers: integrationSurface?.fkResolvers ?? [],
    integrationLocalFks: integrationSurface?.localFks ?? [],
    integrationWriteFields: integrationSurface?.writeFields ?? [],
    integrationWriteFkFields: integrationSurface?.writeFkFields ?? [],
    integrationProjectionFields: integrationSurface?.projectionFields ?? [],
    integrationParentTableImports: integrationSurface?.parentTableImports ?? [],

    // Behavior flags (also exposed at top level for template use)
    hasTimestamps,
    hasSoftDelete,
    timestampsWithTimezone,
    softDeleteWithTimezone,
    hasUserTracking,
    hasExternalIdTracking,

    // Tenant scoping (ADR-042 / TEN-1; configurable column, #791)
    tenantScoped,
    tenantColumnEmitted,
    tenantColumnName: tenancy ? tenancy.column : null,
    tenantColumnProp: tenancy ? tenancy.prop : null,
    // #868: whether the table can hold rows that belong to no tenant. The column's `.notNull()`, and the repository's
    // `tenantNullable` (a family child's copy is always NOT NULL, R10).
    tenantColumnNullable: tenancy ? tenancy.nullable : false,
    behaviorTenantColumn,

    // EAV (ADR-13)
    eavEnabled,
    eavFieldValueImportDir,
    eavFieldValueUseCaseImportDir,
    eavFieldValuePlural,
    eavFieldValueModulePascal,

    // EAV value-table (task #23) — this entity IS the value table.
    eavValueTable,
    eavValueKey,
    eavDefinitionEntity,
    eavDefinitionEntityPlural,
    eavDefinitionImportDir,
    eavDefinitionPascal,
    eavDefinitionPluralPascal,
    // Search query (#16)
    searchQuery,
    hasSearchQuery: !!searchQuery,


    // FIELDS-1: the whole text of the entity's value tables, or null.
    customFieldFile,
    customFieldStore,
    savedRow,

    // #403: bounded-context segment (null when untagged). Drives the
    // module-folder nesting reflected in outputPaths above.
    context: entityContext,

    // REL-2 (#587): the two whole-set generated files the emitted repository and
    // controller import, relative to this entity's module folder.
    relationsImport,
    apiIncludesImport,
    permissionsImport,
    serviceAccess,
    typedEventBusImport,
    baseServiceImport: runtimeImport(runtimeMode, 'base-classes/base-service'),
    rowColumns: [...rowColumns],
    // Output paths
    outputPaths: outputPaths,
    // The DTO file stems the module's own index and of-kind file import (one owner: `dtoFileStem`).
    outputDtoStem: dtoFileStem(entityName, 'output'),
    ofKindDtoStem: dtoFileStem(entityName, 'ofKind'),

    // Architecture-specific imports (ADR-033.1 §8 — integration-source closes #267)
    imports,

    // Class names
    classNames,
    openApiSchemas,

    // A controller imports `@nestjs/common`'s names beside the entity's own class. Where the two are one (an entity
    // `post` beside `@Post`), Nest's is imported as `Http<Name>`: `nestImport` in the import, `nestName` at each use.
    nestName: (name) => (name === classNames.entity ? `Http${name}` : name),
    nestImport: (name) => (name === classNames.entity ? `${name} as Http${name}` : name),

    // Field data
    processedFields: nonFkFields,
    createDtoFields: createDtoFieldsWithZod,
    dtoRequestImports,
    dtoExamples,
    createParts,
    maxPartsPerList: MAX_PARTS_PER_LIST,
    withOwner,
    basePartKeys,
    created,
    descriptionMeta,
    paramExamples,
    defaultSort,
    hiddenColumns: hidden,
    // What the service's events hold although a system column has the name. A family child's row has its base's too.
    declaredTimes: declaredTimes([...tableColumnFacts, ...baseColumnFacts]),
    // How an answer that is a whole row is printed (`templates/_shared/output.mjs`): picked, where a column is hidden.
    answers: wholeRowAnswers({
      picksOutput: hidden.own.length + hidden.base.length > 0,
      publicName: `public${classNames.entity}`,
    }),
    publicImport,
    // H-1b2: every routed command's OpenAPI operation (`templates/_shared/openapi-operations.mjs`): the Nest
    // controller's decorators and the Hono app's `registerPath` calls both print from it.
    // PART-4: the create of an owner that takes parts answers with them, through its own schema.
    createAnswers: wholeRowAnswers({
      // A part may keep a column back where its owner keeps none: `public<Owner>` goes into each list by the part's entry.
      picksOutput: hidden.own.length + hidden.base.length > 0 || created !== null,
      publicName: `public${classNames.entity}`,
    }),
    openApiOperations: openApiOperations({
      apiSurface,
      paramExamples,
      defaultSort,
      sortsByCustomFields: searchQuery?.customFields ?? false,
      filterParams: searchQuery?.filterParams ?? [],
      outputDto: classNames.outputDto,
      // PART-4: the create of an owner that takes parts answers with them.
      createdDto: created?.dto ?? classNames.outputDto,
      createDto: classNames.createDto,
      updateDto: classNames.updateDto,
      // SHAPES-1: the read routes' bodies (`shapes.readBodies`).
      summaryDto: shapes.readBodies.summaryDto,
      detailedDto: shapes.readBodies.detailedDto,
      // DDL-1: a write whose values break a rule of the table is a 422 too. A child's write is its base's as well.
      hasValueRules: declaresValueRules(definition) || (isChild && declaresValueRules(entityLookup.definition(inheritedChild.base))),
    }),
    openApiDocs: { nestDecorators, openApiPathSpec, openApiPath },
    // ZOD-1a: the create fields whose chain applies a default; the update DTO restates them without it.
    updateRestated: createDtoFieldsWithZod.filter((f) => f.restatedInUpdate),
    outputDtoFields: outputDtoFields,
    outputBehaviors,
    belongsTo: belongsTo,
    belongsToReference: (field) => {
      const reference = belongsToReferenceByField[field];
      if (reference === undefined) {
        throw new Error(`[codegen] '${entityName}': internal error — no .references() for belongs_to column '${field}'.`);
      }
      return reference;
    },
    belongsToFkFields: belongsToFkFields,
    createFkFields,

    // Drizzle
    drizzleImports: drizzleEntityImports,
    // drizzle-orm (not pg-core) value imports: `sql` when a partial unique renders a predicate (#784).
    drizzleOrmImports,
    tableColumns,
    // TGT-2a: the table as facts — its columns and every constraint it renders. No template reads it; the SQLite DDL
    // renders it (TGT-2b writes the file), and the DDL golden pins it.
    tableFacts,
    // TGT-2b: the SQLite table module's body, its cross-table imports, and its DDL; null on Postgres.
    sqliteTable: isSqlite ? renderSqliteTable(tableFacts, T) : null,
    sqliteTableImports: isSqlite ? sqliteTableImportsFor(renderSqliteTable(tableFacts, T).referencedExports) : [],
    sqliteDdl: isSqlite ? renderSqliteDdl([tableFacts]).trimEnd() : null,
    // Every FK `references()` callback carries a `: AnyPgColumn` return-type
    // annotation (#631). An unannotated callback whose target table is on an
    // FK cycle with this one — a self-FK, or A → B → A across files — makes
    // TypeScript's strict mode flag the table const with TS7022/TS7024
    // (circular initializer). Annotating every callback is one rule with no
    // cycle detection; the annotation is type-only and does not change the
    // column's inferred type. `true` whenever this table has an FK column.
    // A composite key is a `foreignKey(...)`, not a `.references()`.
    hasFk: belongsTo.some((r) => r.hasOwnReference) || fieldFeatures.hasFieldFk,
    // KEY-1: a composite key names its target's columns in the table callback, so on a cycle (a self-reference, two
    // entities that refer to each other) that callback needs its return type written down for the same reason.
    hasCompositeFk: tableConstraints.some((c) => c.builder === 'foreignKey'),

    // Field-level foreign_key imports (#354) and pgTable extra-config
    // entries: single-column indexes (#355) + unique constraints (#356, #511,
    // #784: unique_indexes entries and field unique: true) + the
    // external_id_tracking unique.
    fieldFkImports,
    belongsToTableImports,
    tableConstraints,
    tableCallbackParam: T,

    // RFC-0006 (#875): joined-table inheritance and `match:` DDL.
    inheritanceImports,
    inheritedKeyColumns,
    matchDerivedColumns,
    isInheritanceChild: isChild,

    // ADR-046: the derived API surface, and the finder type text keyed by it
    apiSurface,
    shapes,
    queryTypes,
    // The property a column the derivation names is read by (`m.order.column`), as a plain finder's is.
    columnProperty: camelCase,

    // RFC-0006 (#875) S3: a family member's scope. Its read surface is `apiSurface.repository.methods` /
    // `.service.methods` (the derivation), not a flag here; the base-edge and kind-union text is keyed below.
    familyChild: family.child,
    // The constant names the repository and service share (`<EU>_BASE_KEYS`, `<EU>_CHILD_CREATE_PATH`, …): one derivation.
    familyConstName: (suffix) => familyConstName(entityName, suffix),
    familyHelperName: (suffix) => familyHelperName(entityName, suffix),
    familyBase: family.base,
    matchFills,
    naturalKey,
    // `insert_only: true` (VERSION-1): the repository refuses an update and a delete.
    insertOnly: definition.insert_only === true,
    uniqueKeys,
    // The child's tenant column (a copy of the base row's, written by the pair write), or null.
    childTenantProp: isChild && inheritedChild.tenant ? inheritedChild.tenant.prop : null,
    scopeTenantScoped,
    followedScopes,
    numbered,
    references,
    walksCascades,
    versionTree,
    versionColumnFields,
    // An operation's row by its derived name: its sentence, what it returns and what the service announces.
    versionOperation,
    scopeHasUserAxis,
    scopeTenantColumn,
    isTheTenant,

    // Declarative queries
    processedQueries,
    hasDeclarativeQueries,
    hasMultiFieldQuery,
    hasOrderedQuery,
    hasViaQuery,

    wiring,
    patternStackWiring,
    patternStackWiringParts,
    // SYNC-2: whether this entity is a live feed, which its repository's guard is printed for.
    hasFeed: asksForFeed(definition, projectMode),
    httpRuntimeImport,
    // JUNC-0 (#678): the junction fan-out this entity's service + module carry
    junctionFanOut: junctionFanOut,
    // The EAV value table's definition repository: the property the service's
    // EAV methods address it by.
    eavDefinitionRepoProperty: EAV_DEFINITION_REPO_PROPERTY,
    serviceConstructorParams,
  };
  assertNoUndefinedLocals(backendLocals, entity.name);
  // The complete local set the backend templates render with: the
  // prompt's own locals (banner, runtime import specifiers, EVT-7 emits, …)
  // plus the backend ones — what `prompt.js` holds after merging. No
  // prompt-owned local is defaulted here: a missing one is a ReferenceError in
  // the template (#638).
  return { ...baseLocals, ...backendLocals };
}

/**
 * A backend local set to `undefined` is a bug in this extension: the
 * template would treat it as falsy and silently emit nothing. `null` is a real
 * value (e.g. no composed base) and passes (#638).
 */
export function assertNoUndefinedLocals(locals, entityName) {
  const missing = Object.keys(locals).filter((k) => locals[k] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `backend locals for '${entityName}' are undefined: ${missing.sort().join(', ')}`,
    );
  }
}
