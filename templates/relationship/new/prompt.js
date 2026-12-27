/**
 * Hygen prompt.js — Loads relationship YAML and prepares template locals
 *
 * Usage: bunx hygen relationship new --yaml relationships/person_organization.yaml
 *
 * Mirrors the structure of templates/entity/new/prompt.js but adapted for
 * first-class relationship definitions (junction tables with auto-generated
 * FK columns, type enum, temporal/sourced fields).
 */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import pluralizePkg from "pluralize";
import { renderGeneratedBanner } from "../../_shared/generated-banner.mjs";
import {
  entityModuleNaming,
  projectEntityLookup,
  relativeModuleDir,
} from "../../_shared/entity-naming.mjs";
import { emittedStem } from "../../../src/config/file-naming.js";
import { finderName } from "../../../src/derived/api/names.js";
import { loadRuntimeMode, runtimeImport } from "../../../src/config/runtime-mode.mjs";
import { configOrDefaults, loadProjectConfig } from "../../../src/config/project-config.js";
import {
  NOT_NULL_WITHOUT_DEFAULT_MESSAGE,
  fieldColumnNullable,
  hasColumnDefault,
  notNullWithoutDefault,
} from "../../../src/schema/field-nullability.js";
import {
  TIMEZONE_ON_NON_DATETIME_MESSAGE,
  behaviorWithTimezone,
  fieldWithTimezone,
  TIMEZONE_NOT_BOOLEAN_MESSAGE,
  timezoneNotBoolean,
  timezoneOnNonDatetime,
} from "../../../src/schema/field-timestamp.js";
import { fieldLengthIssues, stringLengthBounds } from "../../../src/schema/field-length.js";
// drizzle/postgres directly, not through `target:`: this pipeline keeps its own copy until its cut (TGT-0 § Next 2).
import { renderColumnDefault, timestampColumn, varcharColumn } from "../../../src/targets/drizzle/postgres/columns.js";
import { zodLengthChecks } from "../../entity/new/backend/entity-locals.js";

// ============================================================================
// Naming Helpers (inlined to avoid import issues with Hygen)
// ============================================================================

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const camelCase = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const pascalCase = (s) => capitalize(camelCase(s));
const pluralize = (s) => pluralizePkg.plural(s);

// ============================================================================
// Relationship FK Derivation (mirrors relationship-definition.schema.ts)
// ============================================================================

function deriveRelationshipFKColumns(config) {
  if (config.from === config.to) {
    return {
      fromColumn: `from_${config.from}_id`,
      toColumn: `to_${config.to}_id`,
    };
  }
  return {
    fromColumn: `${config.from}_id`,
    toColumn: `${config.to}_id`,
  };
}

function deriveTableName(config) {
  return config.table ?? pluralize(config.name);
}

function collectTypeNames(types) {
  if (!types) return [];
  if (Array.isArray(types)) return types;
  return Object.keys(types);
}

function deriveUniqueConstraint(config) {
  if (config.unique_on) return config.unique_on;

  const { fromColumn, toColumn } = deriveRelationshipFKColumns(config);
  const columns = [fromColumn, toColumn];

  if (config.types) {
    columns.push("type");
  }
  if (config.temporal && config.types) {
    columns.push("valid_from");
  }

  return columns;
}

function getReservedColumnNames(config) {
  const { fromColumn, toColumn } = deriveRelationshipFKColumns(config);
  const reserved = new Set(["id", "created_at", "updated_at", fromColumn, toColumn]);

  if (config.types) reserved.add("type");
  if (config.temporal !== false) {
    reserved.add("valid_from");
    reserved.add("valid_to");
    reserved.add("is_current");
  }
  if (config.sourced !== false) {
    reserved.add("source");
    reserved.add("confidence");
  }

  return reserved;
}

// ============================================================================
// Drizzle Type Maps
// ============================================================================

const DRIZZLE_TYPE_MAP = {
  string: "text",
  integer: "integer",
  decimal: "numeric",
  boolean: "boolean",
  uuid: "uuid",
  date: "date",
  datetime: "timestamp",
  json: "jsonb",
};

// Array field types → their ELEMENT type (#281): a Postgres array of the
// element column, `z.array(<element>)`, `<element>[]` — the entity pipeline's
// rule (templates/entity/new/backend/entity-locals.js).
const ARRAY_ELEMENT_TYPE = {
  string_array: "string",
};
const isArrayType = (type) => Object.prototype.hasOwnProperty.call(ARRAY_ELEMENT_TYPE, type);

/** A field value's Zod schema before nullability/optionality. */
function zodValueFor({ type, hasChoices, choices }) {
  const elementType = ARRAY_ELEMENT_TYPE[type] ?? type;
  const element = hasChoices
    ? `z.enum([${choices.map((c) => `'${c}'`).join(", ")}])`
    : ZOD_TYPE_MAP[elementType] || "z.unknown()";
  return isArrayType(type) ? `z.array(${element})` : element;
}

const DRIZZLE_IMPORT_MAP = {
  text: "text",
  integer: "integer",
  numeric: "numeric",
  boolean: "boolean",
  uuid: "uuid",
  date: "date",
  timestamp: "timestamp",
  jsonb: "jsonb",
  varchar: "varchar",
};

const ZOD_TYPE_MAP = {
  string: "z.string()",
  integer: "z.number().int()",
  decimal: "z.number()",
  boolean: "z.boolean()",
  uuid: "z.guid()",
  date: "z.coerce.date()",
  datetime: "z.coerce.date()",
  json: "z.record(z.string(), z.unknown())",
};

const TS_TYPE_MAP = {
  string: "string",
  integer: "number",
  decimal: "number",
  boolean: "boolean",
  uuid: "string",
  date: "Date",
  datetime: "Date",
  json: "unknown",
};

// ============================================================================
// Field Processing
// ============================================================================

function buildDrizzleChain(fieldName, field, drizzleType, maxLength) {
  // `datetime` is timestamptz unless `timezone: false` (#796); `max_length` is
  // `varchar(n)` (#772) — the entity pipeline's rules.
  let chain = field.type === "datetime"
    ? timestampColumn(fieldName, fieldWithTimezone(field))
    : drizzleType === "varchar"
      ? varcharColumn(fieldName, maxLength)
      : `${drizzleType}('${fieldName}')`;
  if (isArrayType(field.type)) chain += ".array()";
  // The entity pipeline's rule and default rendering (#736): a NOT NULL column
  // with a DB default must carry that default, or every insert omitting it fails.
  if (!fieldColumnNullable(field)) chain += ".notNull()";
  if (hasColumnDefault(field)) chain += renderColumnDefault(field.default, drizzleType);

  return chain;
}

function processFields(fields) {
  const processed = [];

  for (const [fieldName, field] of Object.entries(fields)) {
    if (fieldName === "id") continue;

    // Relationship `fields:` are not parsed by FieldDefinitionSchema, so the
    // schema's refusal is repeated here, with the same message.
    if (notNullWithoutDefault(field)) {
      throw new Error(`[codegen] relationship field '${fieldName}': ${NOT_NULL_WITHOUT_DEFAULT_MESSAGE}`);
    }
    const type = field.type || "string";
    if (timezoneNotBoolean(field)) {
      throw new Error(`[codegen] relationship field '${fieldName}': ${TIMEZONE_NOT_BOOLEAN_MESSAGE}`);
    }
    if (timezoneOnNonDatetime({ ...field, type })) {
      throw new Error(`[codegen] relationship field '${fieldName}': ${TIMEZONE_ON_NON_DATETIME_MESSAGE}`);
    }
    const nullable = fieldColumnNullable(field);
    const required = field.required ?? false;
    const hasDefault = hasColumnDefault(field);
    const choices = field.choices;
    const hasChoices = Array.isArray(choices) && choices.length > 0;

    // Relationship `fields:` are not parsed by FieldDefinitionSchema, so the
    // length-key rule it applies is read here from the same module (#772).
    const [lengthIssue] = fieldLengthIssues({ ...field, type });
    if (lengthIssue) {
      throw new Error(`[codegen] relationship field '${fieldName}': ${lengthIssue.message}`);
    }
    const elementType = ARRAY_ELEMENT_TYPE[type] ?? type;
    const isArray = isArrayType(type);
    const { minLength, maxLength } = stringLengthBounds(field, type, hasChoices);
    const drizzleType = maxLength !== null ? "varchar" : DRIZZLE_TYPE_MAP[elementType] || "text";
    const elementTsType = hasChoices
      ? choices.map((c) => `'${c}'`).join(" | ")
      : TS_TYPE_MAP[elementType] || "unknown";
    const tsType = !isArray ? elementTsType : hasChoices ? `(${elementTsType})[]` : `${elementTsType}[]`;
    const zodType = zodValueFor({ type, hasChoices, choices });

    const drizzleChain = buildDrizzleChain(fieldName, field, drizzleType, maxLength);
    const enumName = hasChoices ? camelCase(fieldName) + "Enum" : null;

    processed.push({
      name: fieldName,
      camelName: camelCase(fieldName),
      type,
      drizzleType,
      zodType,
      tsType,
      nullable,
      required,
      hasDefault,
      // The declared `default:` value: the create DTO's `.default(…)` prints it (it printed `false` without it).
      default: field.default,
      isPrimaryKey: false,
      drizzleChain,
      choices,
      hasChoices,
      enumName,
      isArray,
      minLength,
      maxLength,
      foreignKey: field.foreign_key,
    });
  }

  return processed;
}

// ============================================================================
// Zod chain helpers for DTOs
// ============================================================================

// Whether the create chain fills a value when the field is omitted; the update DTO restates exactly these fields
// without it (ZOD-1a). See the backend copy (`createChainAppliesDefault` in entity-locals.js) for the rationale.
function createChainAppliesDefault(field) {
  return field.type === "boolean" && field.hasDefault;
}

function zodChainForCreate(field) {
  const { type, nullable, required, hasDefault, hasChoices, choices } = field;

  // Nullability and optionality are independent — see the backend copy of
  // this function for the rationale (nullable-and-optional fields must get both
  // `.nullable()` and `.optional()`, not just `.nullable()`).
  let base = zodValueFor({ type, hasChoices, choices });
  base += zodLengthChecks(field);
  if (createChainAppliesDefault(field)) {
    base += `.default(${field.default ?? false})`;
    return base;
  }
  if (nullable) base += ".nullable()";
  if (!required) base += ".optional()";
  return base;
}

// The update chain: the create chain made optional, without its default (ZOD-1a).
function zodChainForUpdate(field) {
  let base = zodValueFor({ type: field.type, hasChoices: field.hasChoices, choices: field.choices });
  base += zodLengthChecks(field);
  if (field.nullable && !createChainAppliesDefault(field)) base += ".nullable()";
  return base + ".optional()";
}

function zodChainForOutput(field) {
  const { type, nullable, hasChoices, choices } = field;
  const base = zodValueFor({ type, hasChoices, choices });
  return nullable ? base + ".nullable()" : base;
}

// ============================================================================
// Query Processing
// ============================================================================

function processQueries(queriesBlock, allFieldsMap, entityNamePascal) {
  if (!queriesBlock || !Array.isArray(queriesBlock) || queriesBlock.length === 0) {
    return [];
  }

  return queriesBlock.map((q) => {
    const byFields = Array.isArray(q.by) ? q.by : [];
    const selectFields = Array.isArray(q.select) ? q.select : [];
    const isUnique = q.unique ?? false;

    const params = byFields.map((f) => ({
      name: f,
      camelName: camelCase(f),
      tsType: allFieldsMap[f] || allFieldsMap[camelCase(f)] || "string",
    }));

    let orderBy = null;
    let orderDirection = null;
    if (q.order) {
      const parts = q.order.trim().split(/\s+/);
      orderBy = camelCase(parts[0]);
      orderDirection = parts[1] || "asc";
    }

    // The finder's name is the derivation's (ADR-046, #711) — `src/derived/api/names.ts`.
    const methodName = finderName({ by: byFields, select: selectFields });

    let returnType;
    if (isUnique) {
      returnType = `${entityNamePascal} | null`;
    } else if (selectFields.length > 0) {
      const camelFields = selectFields.map((f) => camelCase(f));
      returnType =
        selectFields.length === 1
          ? `${allFieldsMap[selectFields[0]] || allFieldsMap[camelFields[0]] || "string"}[]`
          : `globalThis.Pick<${entityNamePascal}, ${camelFields.map((f) => `'${f}'`).join(" | ")}>[]`;
    } else {
      returnType = `${entityNamePascal}[]`;
    }

    const methodPascal = pascalCase(methodName);
    const useCaseClassName =
      methodPascal.replace(/^Find/, `Find${entityNamePascal}`) + "UseCase";

    return {
      by: byFields,
      unique: isUnique,
      select: selectFields,
      order: q.order ?? null,
      limit: q.limit ?? null,
      methodName,
      returnType,
      params,
      isUnique,
      orderBy,
      orderDirection,
      selectFields: selectFields.map((f) => camelCase(f)),
      useCaseClassName,
      hasSelect: selectFields.length > 0,
      hasOrder: q.order != null,
      hasLimit: q.limit != null,
      hasMultipleParams: params.length > 1,
    };
  });
}

// ============================================================================
// On-Delete Action Mapping
// ============================================================================

const ON_DELETE_MAP = {
  restrict: "restrict",
  cascade: "cascade",
  set_null: "set null",
  no_action: "no action",
};

// ============================================================================
// Main Export
// ============================================================================

export default {
  prompt: async ({ args }) => {
    const yamlPath = args.yaml;
    if (!yamlPath) {
      throw new Error(
        "Missing --yaml argument. Usage: bunx hygen relationship new --yaml relationships/person_organization.yaml"
      );
    }

    // Load and parse YAML
    const fullPath = path.resolve(process.cwd(), yamlPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`File not found: ${fullPath}`);
    }

    const content = fs.readFileSync(fullPath, "utf-8");
    const definition = yaml.parse(content);

    if (!definition.relationship) {
      throw new Error(
        `Not a relationship definition — expected top-level 'relationship:' key in ${yamlPath}`
      );
    }

    const config = definition.relationship;
    const fields = definition.fields || {};
    const queriesBlock = definition.queries || null;

    // ======================================================================
    // Derive auto-generated metadata
    // ======================================================================

    const { fromColumn, toColumn } = deriveRelationshipFKColumns(config);
    const tableName = deriveTableName(config);
    const uniqueOn = deriveUniqueConstraint(config);
    const typeNames = collectTypeNames(config.types);
    const hasTypes = typeNames.length > 0;
    const selfReferential = config.from === config.to;
    const temporal = config.temporal !== false; // default true
    const sourced = config.sourced !== false; // default true

    // On-delete actions
    const onDeleteFrom = config.on_delete_from ?? "restrict";
    const onDeleteTo = config.on_delete_to ?? "restrict";
    const onDeleteFromSql = ON_DELETE_MAP[onDeleteFrom] || "restrict";
    const onDeleteToSql = ON_DELETE_MAP[onDeleteTo] || "restrict";

    // ======================================================================
    // Name variations
    // ======================================================================

    const name = config.name; // person_organization
    const entityNamePascal = pascalCase(name); // PersonOrganization
    const entityNameCamel = camelCase(name); // personOrganization
    const entityNamePlural = tableName; // person_organizations
    const tableVarName = camelCase(entityNamePlural); // personOrganizations
    const entityNamePluralPascal = pascalCase(entityNamePlural);
    // NAME-2 — emitted file stems (kebab); `name` / `entityNamePlural` stay snake.
    const entityFileStem = emittedStem(name);
    const entityPluralFileStem = emittedStem(entityNamePlural); // person-organizations

    // From/to entity name variations
    const fromEntityPascal = pascalCase(config.from);
    const toEntityPascal = pascalCase(config.to);
    const fromColumnCamel = camelCase(fromColumn);
    const toColumnCamel = camelCase(toColumn);

    // ======================================================================
    // Process custom fields
    // ======================================================================

    const processedFields = processFields(fields);
    const enumFields = processedFields.filter((f) => f.hasChoices);

    // Build a lookup of ALL fields (auto-generated + custom) for query resolution
    const allFieldsTypeMap = {};

    // Auto-generated FK fields
    allFieldsTypeMap[fromColumn] = "string";
    allFieldsTypeMap[fromColumnCamel] = "string";
    allFieldsTypeMap[toColumn] = "string";
    allFieldsTypeMap[toColumnCamel] = "string";

    // Type field
    if (hasTypes) {
      const typeUnion = typeNames.map((t) => `'${t}'`).join(" | ");
      allFieldsTypeMap["type"] = typeUnion;
    }

    // Temporal fields
    if (temporal) {
      allFieldsTypeMap["valid_from"] = "Date";
      allFieldsTypeMap["validFrom"] = "Date";
      allFieldsTypeMap["valid_to"] = "Date";
      allFieldsTypeMap["validTo"] = "Date";
      allFieldsTypeMap["is_current"] = "boolean";
      allFieldsTypeMap["isCurrent"] = "boolean";
    }

    // Sourced fields
    if (sourced) {
      allFieldsTypeMap["source"] = "string";
      allFieldsTypeMap["confidence"] = "number";
    }

    // Custom fields
    for (const pf of processedFields) {
      allFieldsTypeMap[pf.name] = pf.tsType;
      allFieldsTypeMap[pf.camelName] = pf.tsType;
    }

    // ======================================================================
    // Process declarative queries
    // ======================================================================

    const processedQueries = processQueries(
      queriesBlock,
      allFieldsTypeMap,
      entityNamePascal
    );
    const hasDeclarativeQueries = processedQueries.length > 0;
    const declarativeQueryClasses = processedQueries.map((q) => q.useCaseClassName);
    const hasMultiFieldQuery = processedQueries.some((q) => q.hasMultipleParams);
    const hasOrderedQuery = processedQueries.some((q) => q.hasOrder);

    // ======================================================================
    // Drizzle imports
    // ======================================================================

    const drizzleImportsNeeded = new Set(["pgTable", "uuid"]);

    // FK columns need uuid
    drizzleImportsNeeded.add("uuid");

    // Type enum
    if (hasTypes) {
      drizzleImportsNeeded.add("pgEnum");
    }

    // Custom field enums
    if (enumFields.length > 0) {
      drizzleImportsNeeded.add("pgEnum");
    }

    // Sourced — source is also an enum
    if (sourced) {
      drizzleImportsNeeded.add("pgEnum");
    }

    // Temporal fields
    if (temporal) {
      drizzleImportsNeeded.add("date");
      drizzleImportsNeeded.add("boolean");
    }

    // Sourced fields
    if (sourced) {
      drizzleImportsNeeded.add("numeric");
    }

    // Timestamps (always present on relationships)
    drizzleImportsNeeded.add("timestamp");

    // Custom field types
    for (const field of processedFields) {
      const importName = DRIZZLE_IMPORT_MAP[field.drizzleType];
      if (importName) drizzleImportsNeeded.add(importName);
    }

    // Unique constraint
    drizzleImportsNeeded.add("uniqueIndex");

    const drizzleImports = Array.from(drizzleImportsNeeded).sort();

    // ======================================================================
    // Zod chains for DTO fields
    // ======================================================================

    const createDtoFields = processedFields.map((f) => ({
      ...f,
      zodChainCreate: zodChainForCreate(f),
      zodChainUpdate: zodChainForUpdate(f),
    }));
    // ZOD-1a: the create fields whose chain applies a default; the update DTO restates them without it.
    const updateDefaultOverrides = createDtoFields.filter(createChainAppliesDefault);

    const outputDtoFields = processedFields.map((f) => ({
      ...f,
      zodChainOutput: zodChainForOutput(f),
    }));

    // ======================================================================
    // Module tree — `paths.modules_dir`, resolved (PATH-0 #642, PATH-1 #645)
    // ======================================================================

    const projectConfig = configOrDefaults(loadProjectConfig(process.cwd()));
    const modulesDir = projectConfig.paths.modules_dir;
    // #845: created_at / updated_at follow the project's `behaviors.timezone`
    // through the one rule entity behavior columns use (`behaviorWithTimezone`);
    // a relationship has no `behaviors:` list, so the project default decides.
    const generatedTimeWithTimezone = behaviorWithTimezone([], "timestamps", projectConfig.behaviors.timezone);

    // ======================================================================
    // Endpoint naming — from each endpoint's OWN YAML (NAME-1, #633)
    // ======================================================================
    // An endpoint's table export and module folder are its `plural:` and
    // `context:`, read through the same function its own emission uses —
    // never `pluralize(name)` here (NAME-0; CLAUDE.md › Template System).
    const entityLookup = projectEntityLookup(process.cwd());
    const endpointNaming = (endpoint) => {
      const block = entityLookup(endpoint);
      if (!block) {
        throw new Error(
          `[relationship/new] ${yamlPath}: endpoint '${endpoint}' has no entity YAML — ` +
          `${entityLookup.missingEntity(endpoint)}. The relationship reads its table and module folder from that YAML.`
        );
      }
      return entityModuleNaming(block, modulesDir);
    };
    const fromNaming = endpointNaming(config.from);
    const toNaming = selfReferential ? fromNaming : endpointNaming(config.to);
    const fromEntityPlural = fromNaming.plural;
    const toEntityPlural = toNaming.plural;

    // The relationship's own folder is flat (a relationship has no `context:`),
    // but it still goes through the module tree — NAME-0's rule, which this one
    // site used to hand-roll (NAME-2).
    const ownNaming = entityModuleNaming({ name, plural: entityNamePlural }, modulesDir);
    const relationshipModuleDir = ownNaming.moduleDir;
    const fromEntityImport = `${relativeModuleDir(relationshipModuleDir, fromNaming.moduleDir)}/${emittedStem(config.from)}.entity`;
    const toEntityImport = `${relativeModuleDir(relationshipModuleDir, toNaming.moduleDir)}/${emittedStem(config.to)}.entity`;

    // ======================================================================
    // Output paths (mirrors backend layout)
    // ======================================================================

    // REL-2 (#587): the generated relation manifest, imported by the emitted
    // repository to bind `BaseRepository`'s third type parameter. This pipeline
    // hard-codes `srcRoot = 'src'` (above) and therefore the generated dir too;
    // #612 tracks honouring `paths.generated` across the emitted imports.
    const relationsImport = `../../generated/relations`;

    const outputPaths = {
      entity: `${ownNaming.entityFile}.ts`,
      repository: ownNaming.repositoryFile,
      service: `${relationshipModuleDir}/${emittedStem(name)}.service.ts`,
      controller: `${relationshipModuleDir}/${emittedStem(name)}.controller.ts`,
      module: ownNaming.moduleFile,
      createDto: `${relationshipModuleDir}/dto/${emittedStem('create', name)}.dto.ts`,
      updateDto: `${relationshipModuleDir}/dto/${emittedStem('update', name)}.dto.ts`,
      outputDto: `${relationshipModuleDir}/dto/${emittedStem(name, 'output')}.dto.ts`,
      index: `${relationshipModuleDir}/index.ts`,
      findByIdUseCase: `${relationshipModuleDir}/use-cases/${emittedStem('find', name, 'by-id')}.use-case.ts`,
      listUseCase: `${relationshipModuleDir}/use-cases/${emittedStem('list', entityNamePlural)}.use-case.ts`,
      declarativeQueries: hasDeclarativeQueries
        ? `${relationshipModuleDir}/use-cases/declarative-queries.ts`
        : null,
    };

    // ======================================================================
    // Class names
    // ======================================================================

    const classNames = {
      entity: entityNamePascal,
      entityTable: entityNamePlural,
      repository: `${entityNamePascal}Repository`,
      service: `${entityNamePascal}Service`,
      controller: `${entityNamePascal}Controller`,
      module: `${entityNamePluralPascal}Module`,
      findByIdUseCase: `Find${entityNamePascal}ByIdUseCase`,
      listUseCase: `List${entityNamePluralPascal}UseCase`,
      createDto: `Create${entityNamePascal}Dto`,
      updateDto: `Update${entityNamePascal}Dto`,
      outputDto: `${entityNamePascal}OutputDto`,
      createSchema: `Create${entityNamePascal}Schema`,
      updateSchema: `Update${entityNamePascal}Schema`,
      outputSchema: `${entityNamePascal}OutputSchema`,
    };

    // ======================================================================
    // Unique constraint columns with camelCase names
    // ======================================================================

    const uniqueOnCamel = uniqueOn.map((col) => camelCase(col));

    // ======================================================================
    // Type enum details
    // ======================================================================

    const typeEnumName = hasTypes ? `${entityNameCamel}TypeEnum` : null;
    const typeEnumValues = typeNames;

    // Source enum (if sourced)
    const sourceEnumName = sourced ? `${entityNameCamel}SourceEnum` : null;
    const sourceEnumValues = sourced
      ? ["manual", "system", "import", "integration", "ai"]
      : [];

    // ======================================================================
    // Return all template locals
    // ======================================================================

    // Package-owned runtime imports resolve by `runtime:` mode (ADR-037, #624)
    // through the entity pipeline's resolver: `@shared/<relpath>` vendored,
    // `@pattern-stack/codegen/runtime/<relpath>` under the package default.
    // `@shared/database/database.module` is consumer-local in both modes.
    const runtimeMode = loadRuntimeMode(process.cwd());
    const drizzleTokenImport = runtimeImport(runtimeMode, 'constants/tokens');
    const drizzleTypeImport = runtimeImport(runtimeMode, 'types/drizzle');
    const baseRepositoryImport = runtimeImport(runtimeMode, 'base-classes/base-repository');
    const withAnalyticsImport = runtimeImport(runtimeMode, 'base-classes/with-analytics');
    const baseServiceImport = runtimeImport(runtimeMode, 'base-classes/base-service');
    const signedInGuardImport = runtimeImport(runtimeMode, 'nest-signed-in.guard');

    // @generated DO-NOT-EDIT banner — stamped at the top of every
    // force-overwritten relationship output. `yamlPath` is the
    // consumer-relative source definition.
    const generatedBanner = renderGeneratedBanner({
      // Relative to cwd so the banner is portable across machines.
      source: path.relative(process.cwd(), fullPath),
      generator: 'relationship',
      seam: 'the relationship YAML',
    });

    return {
      // @generated DO-NOT-EDIT banner (see renderGeneratedBanner)
      generatedBanner,

      // Runtime-mode import specifiers (#624)
      drizzleTokenImport,
      drizzleTypeImport,
      baseRepositoryImport,
      withAnalyticsImport,
      baseServiceImport,
      signedInGuardImport,

      // Identity
      name,
      entityNamePascal,
      entityNameCamel,
      entityNamePlural,
      entityNamePluralPascal,
      entityFileStem,
      entityPluralFileStem,
      tableName,
      tableVarName,

      // Relationship config
      from: config.from,
      to: config.to,
      fromEntityPascal,
      toEntityPascal,
      fromEntityPlural,
      toEntityPlural,
      selfReferential,

      // FK columns
      fromColumn,
      toColumn,
      fromColumnCamel,
      toColumnCamel,

      // Type taxonomy
      hasTypes,
      typeNames,
      typeEnumName,
      typeEnumValues,

      // Behavioral flags
      temporal,
      sourced,

      // On-delete
      onDeleteFrom,
      onDeleteTo,
      onDeleteFromSql,
      onDeleteToSql,

      // Unique constraint
      uniqueOn,
      uniqueOnCamel,

      // Source tracking
      sourceEnumName,
      sourceEnumValues,

      // Custom fields
      processedFields,
      enumFields,
      hasCustomFields: processedFields.length > 0,

      // DTO fields
      createDtoFields,
      updateDefaultOverrides,
      outputDtoFields,

      // Declarative queries
      processedQueries,
      hasDeclarativeQueries,
      declarativeQueryClasses,
      hasMultiFieldQuery,
      hasOrderedQuery,

      // Drizzle
      drizzleImports,
      timestampColumn,
      generatedTimeWithTimezone,

      // Output paths
      outputPaths,

      // REL-2 (#587): the relation manifest specifier for the repository file.
      relationsImport,

      // Class names
      classNames,

      // The module tree's root (`paths.modules_dir`)
      modulesDir,

      // Endpoint table exports (for FK .references()) and their entity-file
      // imports from the relationship's folder — from each endpoint's YAML.
      fromTable: fromEntityPlural,
      toTable: toEntityPlural,
      fromEntityImport,
      toEntityImport,
    };
  },
};
