import { editorHints, z } from "./zod.js";
import { TENANT_COLUMN_PATTERN } from "./tenancy.js";
import { RELATIONSHIP_TYPES, holdsKey, relationshipKind } from "./relationship-kinds.js";
import { inheritanceIssues } from "./inheritance.js";
import { insertOnlyIssues } from "./insert-only.js";
import { customFieldIssues } from "./custom-fields.js";
import { personIssues } from "./people.js";
import { eavValueTableIssues } from "./eav.js";
import { encryptedPayloadIssue } from "./encrypted-payload.js";
import { ShapesSchema, shapesIssues } from "./shapes.js";
import { TABLE_NAME_IS_NOT_A_KEY, TABLE_NAME_PATTERN, TABLE_PREFIX_PATTERN } from "../config/table-naming.js";
import { exposure } from "../derived/api/exposure.js";
import { EXPOSE_BESIDE_API_FALSE, EXPOSE_BESIDE_COMMANDS_FALSE, ExposeSchema, WAYS_IN_NAMES } from "./expose.js";
import { INTEGRATION_ELECTRIC_IS_SYNC, SyncDeclarationSchema } from "./sync.js";
import { reservedGlobalFor, reservedNameMessage } from "./reserved-entity-names.js";
import { doubledColumnIssues } from "./doubled-columns.js";
import { roleForeignKey } from "../roles/derive.js";
import {
  FK_REQUIRED_FALSE_MESSAGE,
  fieldColumnNullable,
  foreignKeyRequiredFalseWithoutNullable,
  NOT_NULL_WITHOUT_DEFAULT_MESSAGE,
  notNullWithoutDefault,
} from "./field-nullability.js";
import { fieldLengthIssues } from "./field-length.js";
import { DESCRIPTION_EMPTY, DESCRIPTION_MAX_LENGTH, DESCRIPTION_TOO_LONG } from "./description.js";
import { fieldRangeIssues, rangeProblem } from "./field-range.js";
import { MATCH_CHECK_SUFFIX } from "../../runtime/db-constraint-errors";
import { DEFAULT_INDEX_METHOD, INDEX_METHOD_NAMES, INDEX_METHODS } from "../derived/constraints/index-methods.js";
import { exampleMismatchMessage, valueFitsField } from "./field-example.js";
import {
  TIMEZONE_ON_NON_DATETIME_MESSAGE,
  behaviorTimezoneOptionError,
  timezoneOnNonDatetime,
} from "./field-timestamp.js";
import { getAllBehaviorNames, getBehavior, timestampBehaviorNames } from "../behaviors/index.js";
import { DetectionConfigSchema } from "../../runtime/subsystems/integration";

import { BASE_GRANTS_CHILDREN_BY_DEFAULT, SNAKE_NAME_PATTERN } from "./access-rules.js";

/**
 * Entity Definition Schema
 *
 * Generates backend code:
 * - Domain entity + repository interface
 * - Application DTOs, use-cases, queries
 * - Infrastructure Drizzle schema + repository
 * - Presentation controller
 * - NestJS module wiring
 * - Shared Zod schema in packages/db
 *
 * Generates frontend code:
 * - Entity metadata for automatic admin panels
 * - UI type, importance, grouping for fields
 */

// ============================================================================
// Field Types
// ============================================================================

export const FieldTypeSchema = z.enum([
  "string",
  "integer",
  "decimal",
  "boolean",
  "uuid",
  "date",
  "datetime",
  "json",
  "entity_ref", // Polymorphic reference: generates {field}EntityType + {field}EntityId columns
  "string_array", // Array of strings: generates text[] column
  "enum", // Enum type with choices or choices_from
]);

export type FieldType = z.infer<typeof FieldTypeSchema>;

// ============================================================================
// UI Metadata Types
// ============================================================================

const UiTypeSchema = z.enum([
  "text",
  "textarea",
  "number",
  "money",
  "percentage",
  "email",
  "url",
  "date",
  "datetime",
  "boolean",
  "enum",
  "reference",
  "json",
  "badge",
  "password",
]);

export type UiType = z.infer<typeof UiTypeSchema>;

const UiImportanceSchema = z.enum(["primary", "secondary", "tertiary"]);

export type UiImportance = z.infer<typeof UiImportanceSchema>;

/**
 * UI Metadata Schema - Optional field-level UI properties
 *
 * All properties are optional and will be inferred at generation time
 * if not explicitly specified in the YAML definition.
 */
// ============================================================================
// Analytics / Semantic Metadata Types (SEM-1)
// ============================================================================

/**
 * The aggregation vocabulary. Deliberately identical to the semantic-query
 * package's `Agg` union — emitting an aggregation it does not know produces a
 * model it refuses at load. `average`/`median`/`percentile`/`sum_boolean` from
 * the pre-SEM-1 cube vocabulary have no equivalent and are gone (ADR-045).
 */
const AggSchema = z.enum([
  'count',
  'count_distinct',
  'sum',
  'avg',
  'min',
  'max',
]);

export type Agg = z.infer<typeof AggSchema>;

/**
 * Whether a measure may be summed.
 *
 * - `additive` — summable across every dimension.
 * - `semi`     — summable across some dimensions but not the time axis
 *                (a balance: summing it across `time: true` double-counts).
 * - `non`      — never summable (a rate, a percentage, an average).
 *
 * Required on every `role: measure` field. It is not inferable from
 * `type: decimal`, and the consuming package treats the field as the
 * authority — a catalog measure may tighten a field's additivity but never
 * loosen it.
 */
const AdditivitySchema = z.enum(['additive', 'semi', 'non']);

export type Additivity = z.infer<typeof AdditivitySchema>;

/**
 * Field-level analytics tags (SEM-1, ADR-045).
 *
 * The field IS the measure or dimension; aggregation is config on it. These
 * five keys are the whole declared surface — `type`, the physical `column` and
 * `hasDeclaredDomain` are DERIVED at emit time from `type:`, the naming config
 * and `choices` / `choices_from`, and declaring them here would be a second
 * declaration of what the YAML already says.
 */
const AnalyticsFieldSchema = z.object({
  /** `measure` = something you aggregate; `dimension` = something you group or filter by. */
  role: z.enum(['measure', 'dimension']).optional(),
  /** The single aggregation for this measure. Mutually exclusive with `aggs`. */
  agg: AggSchema.optional(),
  /**
   * The allowed aggregations for this measure. Yields one catalog entry per
   * agg, keyed `<field>.<agg>` (`amount.sum`, `amount.avg`). A field declaring
   * the single `agg` instead is keyed by its bare name.
   */
  aggs: z.array(AggSchema).optional(),
  /** Required on measures. See `AdditivitySchema`. */
  additivity: AdditivitySchema.optional(),
  /**
   * Marks the time axis. A semi-additive measure may not be summed across it.
   * Only `date` / `datetime` fields may carry it; grains are query-time.
   */
  time: z.boolean().optional(),
});

const UiMetadataSchema = z.object({
  ui_label: z.string().optional().describe("Display label"),
  ui_type: UiTypeSchema.optional().describe("UI input type"),
  ui_importance: UiImportanceSchema.optional().describe("Field importance for display"),
  ui_group: z.string().optional().describe("UI grouping"),
  ui_sortable: z.boolean().optional().describe("Allow sorting by this field"),
  ui_filterable: z.boolean().optional().describe("Allow filtering by this field"),
  ui_visible: z.boolean().optional().describe("Show in UI by default"),
  ui_placeholder: z.string().optional().describe("Input placeholder text"),
  ui_help: z.string().optional().describe("Help text"),
  ui_format: z.record(z.string(), z.unknown()).optional(),
  // Key-field curation (ADR-040): curated/displayed fields that drive card &
  // preview surfaces. Names mirror qField / EAV `field_definitions`
  // (`isKeyField` / `keyFieldOrder`) — one metadata vocabulary, multiple homes.
  ui_key_field: z.boolean().optional(),
  ui_key_field_order: z.number().optional(),
});

// ============================================================================
// Field Definition
// ============================================================================

/**
 * Field Definition Schema
 *
 * Semantics — `required` is the create contract, `nullable` the column:
 * - `required: true` → must be provided on CREATE; the column is NOT NULL
 * - `required: false` (or undeclared) → optional on CREATE
 * - `nullable: true` → the column allows NULL; reads are `T | null`
 * - `nullable: false` → the column is NOT NULL
 * - `nullable` undeclared → NOT NULL when `required: true`, else NULL allowed.
 *   Deliberately no `.default(false)`: "undeclared" must survive parsing.
 *
 * The four declarations (the rule itself lives in `field-nullability.ts`,
 * which every generator reads — never re-derive it):
 * - `required: true` → NOT NULL, required on create
 * - `required: false, nullable: true` (or neither) → NULL, optional on create
 * - `required: false, nullable: false, default: <v>` → NOT NULL with a DB
 *   default, optional on create, non-null on read (#736)
 * - `required: false, nullable: false` with NO `default:` → INVALID: an insert
 *   that omits it would fail. Say `required: true` instead.
 * - `required: true, nullable: true` → INVALID (a required field cannot be null)
 *
 * A `belongs_to` FK field is the exception: it is NOT NULL unless `nullable:
 * true` (on it or on the relationship), and `required: false` without
 * `nullable:` is INVALID on it (#850, `foreignKeyColumnNullable`).
 */
/** `description:` on an entity or a field: a sentence or two (`./description.ts`). */
const DescriptionSchema = z.string().trim().min(1, DESCRIPTION_EMPTY).max(DESCRIPTION_MAX_LENGTH, DESCRIPTION_TOO_LONG);

/**
 * Base Field Schema - Core database/type properties
 */
const BaseFieldSchema = z.object({
  type: FieldTypeSchema.describe("Field data type"),
  // No `.default(false)`: a written `required: false` must survive parsing, so
  // the FK rule can reject it (`foreignKeyRequiredFalseWithoutNullable`, #850).
  required: z.boolean().optional().describe("Field must be provided on CREATE"),
  nullable: z.boolean().optional().describe("Database column allows NULL. Undeclared: NULL unless required: true; a belongs_to foreign key is NOT NULL unless nullable: true. false (without required: true) needs a default:"),
  // `type: datetime` only (#796): `false` keeps a wall-clock `timestamp without time zone` column;
  // the default is `timestamp with time zone`. The rule lives in `field-timestamp.ts`.
  timezone: z.boolean().optional().describe("type: datetime only. Default: timestamp with time zone. false: wall-clock timestamp without time zone (read through the Date UTC fields)"),

  // String constraints
  max_length: z.number().int().positive().optional().describe("Max string length"),
  min_length: z.number().int().nonnegative().optional().describe("Min string length"),

  // Numeric constraints
  min: z.number().optional().describe("Lowest value, inclusive (integer or decimal): a CHECK in the database and a bound on create/update"),
  max: z.number().optional().describe("Highest value, inclusive (integer or decimal): a CHECK in the database and a bound on create/update"),

  // Enum/choices (inline definition)
  choices: z.array(z.string()).optional().describe("Enum values for this field"),

  // Enum/choices from external file (e.g., "relationship_types.yaml")
  // Mutually exclusive with choices - parser loads file and extracts keys
  choices_from: z.string().optional().describe("Load enum values from external YAML file"),

  // The same choices as another entity's enum field (RFC-0006 §2.4, #875): `<entity>.<field>`.
  // Whether the target exists and holds literal `choices:` is cross-entity
  // (`src/parser/validate-inheritance.ts`).
  choices_of: z
    .string()
    .regex(
      /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/,
      "'choices_of' must be '<entity>.<field>' (snake_case), e.g. 'communication.kind'",
    )
    .optional().describe("'<entity>.<field>': this enum has the choices of that entity's enum field (RFC-0006)"),

  // LADDER-1: a base's discriminator may take its children's kinds, so a kind is added by adding a file. The rule
  // is `src/schema/inheritance.ts`'s (`choicesWithChildren`).
  children_add_choices: z
    .literal(true)
    .optional()
    .describe("On a base's discriminator: its children's kinds join its own `choices`"),

  // Entity reference: allowed entity types for polymorphic refs
  // Required when type is 'entity_ref'
  allowed_types: z.array(z.string()).optional().describe("Allowed entity types for entity_ref"),

  // Default value
  default: z.unknown().optional().describe("Default value"),

  // What it means, where its name doesn't say (`./description.ts`).
  description: DescriptionSchema.optional().describe("What this field means, in a sentence or two. Printed in the API docs and told to MCP clients"),

  // OpenAPI example (src/derived/examples/): what Swagger's "Try it out" prefills for this field. Optional — without
  // it the example is the field's default, else its first choice, else a value made from its type and name.
  example: z
    .unknown()
    .optional()
    .describe("Example value for the API docs (Swagger 'Try it out' prefill); must be a value this field accepts"),

  // Indexing
  index: z.boolean().optional().describe("Create database index"),
  // Single-column unique index (#511): `uniqueIndex('<table>_<col>_uniq')`, tenant-prefixed under `tenant_scoped`.
  unique: z.boolean().optional().describe("Unique constraint"),

  // Foreign key reference (e.g., "accounts.id")
  foreign_key: z.string().optional().describe("Foreign key reference (e.g., 'accounts.id')"),
});

/**
 * Field Definition Schema - Combines base fields with optional UI metadata
 */
export const FieldDefinitionSchema = BaseFieldSchema.merge(UiMetadataSchema)
  .merge(AnalyticsFieldSchema)
  // Strict since SEM-1: a field key we do not declare is an author error, not
  // something to strip silently. Without this, YAML still carrying a removed
  // key (`measure: true`, `dimension_type: time`) parses to a field with no
  // tags at all and the author never learns the key is gone.
  .strict()
  .refine((data) => !(data.required === true && data.nullable === true), {
    message:
      "'required: true' and 'nullable: true' cannot both be set. A required field cannot be null.",
    path: ["required"],
  })
  .refine((data) => !notNullWithoutDefault(data), {
    message: NOT_NULL_WITHOUT_DEFAULT_MESSAGE,
    path: ["nullable"],
  })
  .refine((data) => !timezoneOnNonDatetime(data), {
    message: TIMEZONE_ON_NON_DATETIME_MESSAGE,
    path: ["timezone"],
  })
  // `min_length` / `max_length`: string only, never on an enum, min ≤ max —
  // the one rule in `field-length.ts`.
  // The issue path names the field (`fields.<name>.max_length`).
  .superRefine((data, ctx) => {
    for (const { key, message } of fieldLengthIssues(data)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [key] });
    }
  })
  // `min` / `max`: integer or decimal only, never on an enum, `default:` inside them (`field-range.ts`, DDL-1).
  .superRefine((data, ctx) => {
    for (const { key, message } of fieldRangeIssues(data)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [key] });
    }
  })
  // `example:` must be a value the field's DTO accepts. A `choices_of:` field's choices are another entity's, so
  // its example is checked against them later (src/derived/examples/), where they are resolved.
  .superRefine((data, ctx) => {
    if (data.example === undefined || data.choices_of !== undefined) return;
    const field = {
      type: data.type ?? "string",
      nullable: fieldColumnNullable(data),
      choices: data.choices,
      minLength: typeof data.min_length === "number" ? data.min_length : null,
      maxLength: typeof data.max_length === "number" ? data.max_length : null,
      min: data.min ?? null,
      max: data.max ?? null,
    };
    if (!valueFitsField(field, data.example)) {
      const message = rangeProblem("example", field, data.example) ?? exampleMismatchMessage(field.type);
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["example"] });
    }
  })
  .refine(
    (data) => {
      // entity_ref requires allowed_types
      if (data.type === "entity_ref" && !data.allowed_types?.length) {
        return false;
      }
      return true;
    },
    {
      message: "'entity_ref' type requires 'allowed_types' to be specified",
      path: ["allowed_types"],
    },
  )
  .refine(
    (data) => {
      // allowed_types only valid for entity_ref
      if (data.allowed_types !== undefined && data.type !== "entity_ref") {
        return false;
      }
      return true;
    },
    {
      message: "'allowed_types' can only be used with type 'entity_ref'",
      path: ["allowed_types"],
    },
  )
  .refine(
    (data) => {
      // choices and choices_from are mutually exclusive
      if (data.choices !== undefined && data.choices_from !== undefined) {
        return false;
      }
      return true;
    },
    {
      message: "'choices' and 'choices_from' cannot both be specified",
      path: ["choices_from"],
    },
  )
  .refine(
    (data) => {
      // enum type requires either choices, choices_from or choices_of
      if (
        data.type === "enum" &&
        !data.choices?.length &&
        !data.choices_from &&
        !data.choices_of
      ) {
        return false;
      }
      return true;
    },
    {
      message: "'enum' type requires one of 'choices', 'choices_from' or 'choices_of'",
      path: ["choices"],
    },
  )
  .refine(
    (data) =>
      data.choices_of === undefined ||
      (data.choices === undefined && data.choices_from === undefined),
    {
      message:
        "'choices_of' takes its values from another entity's enum, so it cannot be combined with 'choices' or 'choices_from'",
      path: ["choices_of"],
    },
  )
  .refine((data) => data.choices_of === undefined || data.type === "enum", {
    message: "'choices_of' is only valid on 'type: enum' fields",
    path: ["choices_of"],
  })
  // --------------------------------------------------------------------------
  // Analytics field tags (SEM-1). Rules F1-F7 of docs/specs/SEM-1.md.
  // --------------------------------------------------------------------------
  .refine((data) => !(data.role === 'measure' && !data.agg && !data.aggs), {
    // F1
    message:
      "'role: measure' requires an aggregation — declare 'agg' (one) or 'aggs' (an allowed set)",
    path: ['agg'],
  })
  .refine((data) => !(data.role === 'measure' && !data.additivity), {
    // F2
    message:
      "'role: measure' requires 'additivity' (additive | semi | non). It cannot be inferred from the field type, and the semantic layer reads the field as the authority on whether the measure may be summed.",
    path: ['additivity'],
  })
  .refine((data) => !(data.agg && data.aggs), {
    // F3
    message:
      "'agg' and 'aggs' are mutually exclusive — declare one aggregation or an allowed set, not both. They produce different catalog keys ('amount' vs 'amount.sum').",
    path: ['aggs'],
  })
  .refine((data) => !data.aggs || data.aggs.length > 0, {
    // F4a
    message: "'aggs' must list at least one aggregation",
    path: ['aggs'],
  })
  .refine((data) => !data.aggs || new Set(data.aggs).size === data.aggs.length, {
    // F4b
    message: "'aggs' must not repeat an aggregation",
    path: ['aggs'],
  })
  .superRefine((data, ctx) => {
    // F5 — reported at each dangling key, not at `role`, so the author is
    // pointed at the configuration that has nothing to configure.
    if (data.role === 'measure') return;
    for (const key of ['agg', 'aggs', 'additivity'] as const) {
      if (data[key] === undefined) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `'${key}' is measure configuration — it requires 'role: measure'`,
        path: [key],
      });
    }
  })
  .refine(
    (data) => data.time !== true || data.type === 'date' || data.type === 'datetime',
    {
      // F6
      message:
        "'time: true' marks the time axis and requires a temporal field type ('date' or 'datetime')",
      path: ['time'],
    },
  )
  .refine((data) => !(data.time === true && data.role === 'measure'), {
    // F7
    message:
      "'time: true' is the axis a semi-additive measure may not be summed across — a measure is not that axis. Use 'role: dimension'.",
    path: ['time'],
  });

export type FieldDefinition = z.infer<typeof FieldDefinitionSchema>;

// ============================================================================
// Relationship Definition
// ============================================================================

// The list and what each type is live in one table (`relationship-kinds.ts`, ADR-048 §2 / PART-1).
const RelationshipTypeSchema = z.enum(RELATIONSHIP_TYPES);

/**
 * on_delete — governs database-level FK cascade behaviour for hard-deletes.
 *
 * Applies only to belongs_to relations; ignored on has_many / has_one.
 * Per ADR-021, this has NO effect under soft-delete: the service's delete
 * issues an UPDATE (sets deleted_at), never a DELETE, so Postgres cascade
 * rules never fire for a soft-deleted parent.
 *
 * | Value       | Emitted Drizzle              | Postgres behaviour                    |
 * |-------------|------------------------------|---------------------------------------|
 * | restrict    | { onDelete: 'restrict' }     | Parent DELETE fails if children exist. DEFAULT. |
 * | cascade     | { onDelete: 'cascade' }      | Parent DELETE removes children.       |
 * | set_null    | { onDelete: 'set null' }     | Parent DELETE nulls FK on children. Requires nullable: true. |
 * | no_action   | { onDelete: 'no action' }    | Deferred check (equivalent to restrict in single-statement txns). |
 *
 * See docs/adrs/ADR-021-on-delete-semantics.md for the full decision.
 */
export const OnDeleteSchema = z.enum(["restrict", "cascade", "set_null", "no_action"]);

export type OnDelete = z.infer<typeof OnDeleteSchema>;

/** A reference that may leave its tenant and goes with its target (KEY-1). */
const CROSSING_CASCADE =
  "with 'cross_tenant: true' one tenant's delete would take another tenant's rows with it, or a row every tenant reads: write 'on_delete: restrict', or 'set_null' with 'nullable: true'";
// A relationship's name, and the `inverse:` that names one on the target, are printed as object keys (`relations.ts`, the
// shapes), so each must be a plain identifier. camelCase is allowed: it loads today.
const RELATIONSHIP_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why `name` can't name a relationship, and what to write instead. `what` is how the YAML wrote it. */
const notARelationshipName = (what: string, name: string): string =>
  `${what} is not a plain identifier (letters, digits and '_', not starting with a digit): ` +
  `write '${name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=[0-9])/, "_")}'`;

const RelationshipSchema = z
  .object({
    type: RelationshipTypeSchema.describe("Relationship type"),
    target: z.string().describe("Target entity name (e.g., 'account')"),
    foreign_key: z.string().describe("FK field name (e.g., 'account_id')"),
    through: z.string().optional(), // For transitive: "owned_opportunities.updates"
    inverse: z.string().optional(), // Name of inverse relationship on target entity
    nullable: z.boolean().optional(), // Whether the FK column allows NULL
    // FK cascade action (key-holding types only; hard-delete only). No default here: an absent key means the type's
    // default, read through `onDeleteOf` (`relationship-kinds.ts`), so a `part_of` can refuse a written one.
    on_delete: OnDeleteSchema.optional(),
    // Composite FK (RFC-0006 §2.4, #787's explicit form): `{ <local column>: <target column> }`,
    // or a list of names as shorthand for same-name pairs. The cross-entity rules
    // (M1-M5) are in `src/parser/validate-inheritance.ts`.
    match: z
      .union([
        z.array(z.string().min(1)).min(1, "'match' needs at least one column"),
        z
          .record(z.string().min(1), z.string().min(1))
          .refine((m) => Object.keys(m).length > 0, "'match' needs at least one column pair"),
      ])
      .optional().describe("The key also matches these columns: { <local column>: <target column> }, or a list of names as shorthand for same-name pairs. A local column the entity declares is held to the target's; one it doesn't is derived from it"),
    // KEY-1: a reference between two tenant-scoped entities is held to the tenant. The way out.
    cross_tenant: z
      .literal(true, "'cross_tenant' is 'true' or left out: a reference stays inside its tenant unless it says otherwise")
      .optional().describe("true: this reference may point outside its row's tenant (or, on an entity that is not tenant_scoped, into one). Default: the database refuses it"),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.cross_tenant === undefined) return;
    const kind = relationshipKind(data.type);
    const message = !kind.holdsKey
      ? `a '${data.type}' holds no key, so 'cross_tenant' says nothing here: write it on the belongs_to in '${data.target}'`
      : kind.owns
        ? "a part lives in its owner's tenant: remove 'cross_tenant', or use belongs_to if this is not a part"
        : null;
    if (message !== null) ctx.addIssue({ code: 'custom', message, path: ['cross_tenant'] });
    else if (data.on_delete === 'cascade') ctx.addIssue({ code: 'custom', message: CROSSING_CASCADE, path: ['on_delete'] });
  })
  .refine((data) => data.match === undefined || relationshipKind(data.type).holdsKey, {
    // M1 (single-file half)
    message:
      "'match' is only valid on a 'belongs_to', 'part_of' or 'version_of' relationship (it makes the foreign key composite)",
    path: ["match"],
  })
  .superRefine((data, ctx) => {
    if (data.inverse && !RELATIONSHIP_NAME.test(data.inverse)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: notARelationshipName(`'inverse: ${data.inverse}'`, data.inverse),
        path: ["inverse"],
      });
    }
    // PART-1: what a `part_of` implies, the YAML does not write (ADR-048 §2). Each refusal reads the type's row.
    const kind = relationshipKind(data.type);
    if (kind.holdsKey && !kind.nullableAllowed && data.nullable === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `a part always has its owner: a '${data.type}' key is required, so 'nullable' cannot be set`,
        path: ["nullable"],
      });
    }
    if (kind.holdsKey && !kind.onDeleteWritable && data.on_delete !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `a part is deleted with its owner: a '${data.type}' is always 'on_delete: ${kind.onDelete}', so 'on_delete' cannot be set`,
        path: ["on_delete"],
      });
    }
    if (kind.owns && data.through !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `'${data.type}' is a direct edge to the owner: 'through' cannot be set`,
        path: ["through"],
      });
    }
    if (kind.inverseRequired && (data.inverse === undefined || data.inverse.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `a '${data.type}' must name its 'inverse': the owner's relation to its parts (e.g. 'inverse: ` +
          `${kind.versions ? "versions" : "line_items"}')`,
        path: ["inverse"],
      });
    }
  })
  .refine(
    (data) => {
      // set_null requires nullable: true — Postgres cannot null a NOT NULL column
      if (data.on_delete === "set_null" && data.nullable !== true) {
        return false;
      }
      return true;
    },
    {
      message:
        "'on_delete: set_null' requires 'nullable: true' — Postgres cannot null a NOT NULL FK column.",
      path: ["on_delete"],
    },
  );

export type Relationship = z.infer<typeof RelationshipSchema>;

// Not a key pattern on the record: Zod reports that as "Invalid key in record", with no name and no remedy.
const RelationshipsSchema = z.record(z.string(), RelationshipSchema).superRefine((relationships, ctx) => {
  for (const name of Object.keys(relationships)) {
    if (RELATIONSHIP_NAME.test(name)) continue;
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: notARelationshipName(`relationship '${name}'`, name) });
  }
  // One column holds one key: printed twice, the table has the column twice and the first target gets no foreign key.
  const holders = new Map<string, string>();
  for (const [name, rel] of Object.entries(relationships)) {
    if (!holdsKey(rel) || typeof rel.foreign_key !== 'string') continue;
    const first = holders.get(rel.foreign_key);
    if (first === undefined) {
      holders.set(rel.foreign_key, name);
      continue;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name, 'foreign_key'],
      message:
        `'${rel.foreign_key}' already holds the key of relationship '${first}', and one column can only point at one entity: ` +
        `give '${name}' a column of its own (foreign_key: ${name}_id)`,
    });
  }
});

// ============================================================================
// Roles (CAP-2, ADR-041)
// ============================================================================

/**
 * One `roles:` entry — a named, typed edge from a communication-style entity to
 * an actor entity.
 *
 * `cardinality: one` derives a `belongs_to` (see `src/roles/derive.ts`), so the
 * three keys it may carry beyond `target` are exactly the ones a `belongs_to`
 * carries. `cardinality: many` points at a junction that already owns the edge,
 * so it carries `via:` and nothing else — the junction's own YAML is where its
 * columns are configured.
 *
 * `.strict()`: a `via:` on a `one` role, or a `column:` on a `many` role, is a
 * statement about a mechanism that will not run. Silently ignoring it is how
 * an author ends up believing an edge exists that does not.
 */
const RoleSchema = z
  .object({
    /** Actor entity this role points at (must declare the `Actor` capability). */
    target: z.string(),
    cardinality: z.enum(["one", "many"]),
    /** `one` only — FK column override; default `<role>_<target>_id`. */
    column: z.string().optional(),
    /** `many` only — the junction between this entity and the target. */
    via: z.string().optional(),
    /** `one` only — FK nullability; default NOT NULL (#850). */
    nullable: z.boolean().optional(),
    /** `one` only — FK cascade action; default `restrict` (ADR-021). */
    on_delete: OnDeleteSchema.optional(),
    /** `one` only — the reference may point outside its row's tenant (KEY-1). */
    cross_tenant: z.literal(true, "'cross_tenant' is 'true' or left out: a reference stays inside its tenant unless it says otherwise").optional(),
  })
  .strict();

const ONE_ONLY_ROLE_KEYS = ["column", "nullable", "on_delete", "cross_tenant"] as const;

/**
 * `roles:` — keyed by role name (snake_case, the name a measure or a
 * `findByRole` call uses).
 */
const RolesSchema = z
  .record(
    z
      .string()
      .regex(
        /^[a-z][a-z0-9_]*$/,
        "role names must be lowercase snake_case (e.g. 'host', 'attendees')",
      ),
    RoleSchema,
  )
  .superRefine((roles, ctx) => {
    for (const [role, def] of Object.entries(roles)) {
      if (def.cardinality === "many") {
        if (!def.via) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [role, "via"],
            message:
              `role '${role}' is 'cardinality: many' and must declare 'via:' — ` +
              `the junction between this entity and '${def.target}'. A many-role ` +
              `names an existing junction; it does not create one.`,
          });
        }
        for (const key of ONE_ONLY_ROLE_KEYS) {
          if (def[key] !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [role, key],
              message:
                `'${key}' is meaningless on a 'cardinality: many' role — the ` +
                `junction named by 'via:' owns its own columns. Configure it in ` +
                `the junction's YAML.`,
            });
          }
        }
        continue;
      }

      // cardinality: one
      if (def.via !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [role, "via"],
          message:
            `'via:' is meaningless on a 'cardinality: one' role — it derives a ` +
            `foreign key on this entity, not a junction.`,
        });
      }

      // The derived belongs_to must itself be valid. Running it through
      // RelationshipSchema is what keeps role FK rules and relationship FK
      // rules from drifting apart (e.g. `on_delete: set_null` requiring
      // `nullable: true` — Postgres cannot null a NOT NULL column).
      const derived = RelationshipSchema.safeParse({
        type: "belongs_to",
        target: def.target,
        foreign_key: roleForeignKey(role, def.target, def.column),
        ...(def.nullable === undefined ? {} : { nullable: def.nullable }),
        ...(def.on_delete === undefined ? {} : { on_delete: def.on_delete }),
        ...(def.cross_tenant === undefined ? {} : { cross_tenant: def.cross_tenant }),
      });
      if (!derived.success) {
        for (const issue of derived.error.issues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [role, ...issue.path],
            message: `role '${role}' derives an invalid belongs_to: ${issue.message}`,
          });
        }
      }
    }
  });

export type RolesBlock = z.infer<typeof RolesSchema>;

// ============================================================================
// Behavior Configuration
// ============================================================================

/**
 * Behavior configuration can be:
 * - A simple string: "timestamps"
 * - An object with options: { name: "sluggable", options: { source: "title" } }
 *
 * Built-in behaviors:
 * - timestamps: Adds created_at, updated_at fields
 * - soft_delete: Adds deleted_at field, filters deleted records
 * - user_tracking: Adds user_id (unless declared), stamps it on create, scopes reads and writes to it
 * - temporal_validity: Adds valid_from, valid_to, is_active fields
 *   with deactivate() method and validity-aware query filtering
 *
 * `options: { timezone: false }` on a behavior that emits a timestamp column
 * (`timestamps`, `soft_delete`) makes its columns `timestamp without time zone`
 * for this entity, overriding the project's `behaviors.timezone`. The rule is
 * `behaviorWithTimezone` in `src/schema/field-timestamp.ts`.
 */
/**
 * The behavior names an editor offers: the behavior registry's own names and descriptions (`src/behaviors/`). The
 * parse itself takes any string; this is an editor hint only.
 */
const behaviorNameHint = {
  type: "string",
  anyOf: getAllBehaviorNames().map((name) => ({ const: name, description: getBehavior(name)!.description })),
};

const BehaviorConfigSchema = z
  .union([
    z.string().register(editorHints, { jsonSchema: behaviorNameHint }),
    z.object({
      name: z.string().register(editorHints, { jsonSchema: { description: "Behavior name", ...behaviorNameHint } }),
      options: z.record(z.string(), z.unknown()).optional().describe("Behavior options"),
    }),
  ])
  .superRefine((declaration, ctx) => {
    const message = behaviorTimezoneOptionError(declaration, timestampBehaviorNames());
    if (message !== null) {
      ctx.addIssue({ code: "custom", path: ["options", "timezone"], message });
    }
  });

export type BehaviorConfig = z.infer<typeof BehaviorConfigSchema>;

// ============================================================================
// Entity Configuration
// ============================================================================

const EntityConfigSchema = z
  .object({
    name: z
      .string()
      .regex(
        /^[a-z][a-z0-9_]*$/,
        "Entity name must be lowercase with underscores (e.g., 'opportunity')",
      )
      .superRefine((name, ctx) => {
        const reserved = reservedGlobalFor(name);
        if (reserved) {
          ctx.addIssue({
            code: "custom",
            message: reservedNameMessage(name, reserved),
          });
        }
      }).describe("Entity name in snake_case (e.g., 'opportunity')"),
    plural: z.string().regex(/^[a-z][a-z0-9_]*$/, "Plural must be lowercase").describe("Plural form in snake_case (e.g., 'opportunities')"),
    // What it is (`./description.ts`).
    description: DescriptionSchema.optional().describe("What this entity is, in a sentence or two. Printed in the API docs and told to MCP clients"),
    // The SQL table name (TABLE-0) — `src/config/table-naming.ts`
    // is the one rule. Both keys are optional; with neither, the table is
    // `<tables.prefix><plural>` and the output is what it was before the split.
    //   table         the literal SQL name, used VERBATIM (no prefix) — adopt a
    //                 host table whose name differs from the code vocabulary
    //                 (`name: ticket, plural: tickets, table: issues`).
    //                 `table: <plural>` is byte-identical to omitting it.
    //   table_prefix  overrides the project's `tables.prefix` for this table;
    //                 `''` opts out. Composes with `plural`, never with `table`.
    // Only SQL-facing names follow it (pgTable, index/constraint names, Electric
    // shapes, the semantic model's tableName, `foreign_key:` targets). The
    // export, `db.query` key, folder and classes stay on `plural`/`name`.
    table: z
      .string()
      .regex(TABLE_NAME_PATTERN, "table must be a lowercase snake_case SQL table name")
      .optional().describe("Literal SQL table name, used verbatim (default: <tables.prefix><plural>)"),
    // Not a key. Declared so writing it fails naming `table:` — `.strict()`
    // alone reports an unrecognized key with no pointer (as `generate.analytics`).
    table_name: z.never({ error: TABLE_NAME_IS_NOT_A_KEY }).optional(),
    table_prefix: z
      .string()
      .regex(TABLE_PREFIX_PATTERN, "table_prefix must be empty or lowercase snake_case (e.g. 'crm__')")
      .optional().describe("Overrides the project's tables.prefix for this table; '' opts out. Exclusive with table"),

    // Which ways in the entity has (ADR-051 §2, `./expose.ts`). Absent: every way in the project generates. The key has
    // one reader, `exposure` (`src/derived/api/exposure.ts`), with `api:` and `generate.commands`.
    expose: ExposeSchema.optional().describe(
      `Which ways in the entity has: ${WAYS_IN_NAMES.join(", ")}. Default: every one the project generates`,
    ),

    // App-defined patterns (ADR-031, supersedes ADR-005 family:).
    // `pattern:` and `patterns:` are mutually exclusive — use `pattern:`
    // for a single pattern and `patterns:` for multi-pattern composition.
    // Pattern names resolve against the registry at codegen time.
    pattern: z.string().optional(),
    patterns: z.array(z.string()).optional(),
    // Per-pattern config, keyed by pattern name. Each value is validated
    // against the pattern's `configSchema` in composition validation
    // (src/patterns/validate-composition.ts — PATTERN-4).
    config: z.record(z.string(), z.unknown()).optional(),

    // Removed by JOBS-3: it drove ADR-022's ScopeEntityType union for job scoping, which
    // `@pattern-stack/jobs` doesn't have. Declared so the error names the key.
    scopeable: z
      .never({
        error:
          "'entity.scopeable' was removed by JOBS-3 (@pattern-stack/jobs has no job scopes) — delete it; see docs/MIGRATION-jobs-engine.md",
      })
      .optional(),

    // RFC-0001 §1/§8: the integration *surface* this entity belongs to
    // (e.g. 'calendar', 'mail', 'crm'). Surfaces span provider contexts
    // (ADR-0006) — one Google OAuth feeds calendar+mail+transcript. The union
    // of `surface:` values across all entity YAML is the closed set that a
    // provider's `surfaces:` must be a subset of (cross-checked in
    // src/parser/validate-providers.ts). Optional: entities without an
    // integration surface omit it. The surface-package *emission* convention
    // is Track C (#329); this field is only the declarative input both tracks
    // read. Lives inside the `entity:` block (next to `pattern:`/`name:`/`plural:`).
    surface: z.string().optional(),

    // Bounded-context declaration (ADR-0004) — "which bounded context this
    // entity belongs to". This is the DURABLE decision; it is a plain
    // bounded-context slug, NOT a folder knob. Different features consume it:
    //
    //   - #403 (the FIRST consumer): drives the generated code's
    //     module output folder. backend nests the entity's module under
    //     `<modules>/<context>/<entity>/` so same-context entities group
    //     together; untagged entities stay flat (`<modules>/<entity>/`).
    //   - ADR-0004 (deferred): a later knob reads this SAME field to drive the
    //     Postgres physical layout — `prefix` → `pgTable('<context>__<table>')`
    //     (a derived `table_prefix: '<context>__'`, TABLE-0), then the flip to
    //     `schema` → `pgSchema('<context>').table('<table>')`. NOT wired here;
    //     its seam is `src/config/table-naming.ts`.
    //
    // Sibling to `surface:` and orthogonal to it (ADR-0006): context = model
    // cohesion (which domain), surface = vendor composition (which integration).
    // Lives inside the `entity:` block (next to `pattern:`/`name:`/`plural:`).
    context: z
      .string()
      .regex(
        /^[a-z][a-z0-9_]*$/,
        "context must be lowercase snake_case (e.g. 'integration')",
      )
      .optional(),

    // ADR-038, SYNC-1: how this entity's rows reach the browser. The one key that says so; what it resolves to when
    // absent (the project's `frontend.sync.mode`, or `api`) is `src/derived/sync/`'s.
    //   'api'      → queryCollectionOptions (REST via TanStack Query)
    //   'electric' → a feed: electricCollectionOptions in the browser, and its tables in `<generated>/sync/electric.sql`
    //   { mode: electric, load: on_demand } → a feed whose rows are loaded as screens ask for them
    // 'offline' (Electric + Dexie) is deferred — see
    // docs/specs/2026-06-04-frontend-pipeline-rebuild.md OQ-6.
    // Sibling to `surface:`/`context:`; lives inside the `entity:` block.
    sync: SyncDeclarationSchema.optional().describe("How this entity's rows reach the browser: api, electric, or { mode: electric, load: on_demand }"),
  })
  .strict()
  .refine((d) => !(d.pattern && d.patterns), {
    message: "'pattern' and 'patterns' are mutually exclusive",
  })
  .refine((d) => !(d.table !== undefined && d.table_prefix !== undefined), {
    message:
      "'table' and 'table_prefix' are mutually exclusive — table is the literal SQL name " +
      "and takes no prefix; fold the prefix into it, or drop table and let plural carry the name",
    path: ["table_prefix"],
  });

export type EntityConfig = z.infer<typeof EntityConfigSchema>;

// ============================================================================
// Query Declaration
// ============================================================================

/**
 * Query Declaration Schema - Declarative query generation (ADR-005)
 *
 * Each declaration generates repository + service + use case methods.
 *
 * Examples:
 *   { by: ["user_id"] }
 *   { by: ["email"], unique: true }
 *   { by: ["account_id"], order: "created_at desc", limit: true }
 *   { by: ["opportunity_id"], select: ["email"], via: "opportunity_contact_link" }
 */
const QueryDeclarationSchema = z.object({
  by: z.array(z.string()).min(1),
  unique: z.boolean().optional(),
  select: z.array(z.string()).optional(),
  order: z.string().optional(),
  limit: z.boolean().optional(),
  via: z.string().optional(),
});

export type QueryDeclaration = z.infer<typeof QueryDeclarationSchema>;

/**
 * Search Query Declaration — the list endpoint, filtered.
 *
 * Emits:
 *   - `GET /xs/search` — the list's `ListQuery` (page / pageSize / cursor /
 *     sort_by / sort_order) extended with one optional param per filter
 *   - `SearchXsUseCase` — ANDs the filters (and the optional ilike) into a
 *     `where` and pages through `ListXsUseCase`, so the response is the same
 *     `Page<T>` envelope the list returns (#744). There is one pagination
 *     envelope per generated API, and it ships with the runtime.
 *
 * Example:
 *   - name: search
 *     filters: [user_id, is_visible, canonical_state, is_closed]
 *     search: name              # optional ilike on a single text column
 *
 * Each names a column an answer holds: a search over one that stays on the server (`provider`), or that is not there, is
 * refused, and so is one its key can't take, and a second search on the entity (`searchIssues`, HIDDEN-1).
 *
 * `.strict()`: search pages and sorts the way the list does — by the request's
 * `page` / `pageSize` / `sort_by` / `sort_order` — so there is no `paginate:` or
 * `order:` key to declare.
 */
const SearchQueryDeclarationSchema = z
  .object({
    name: z.literal('search'),
    filters: z
      .array(z.string())
      .min(1)
      .describe(
        "The columns a caller may filter by, each an optional parameter. Only columns an answer holds: one that stays on the server ('provider', a tenant column codegen adds, a 'match:' copy) is refused, because whoever can search by a value finds it out. Not JSON and not a list: a filter compares one value. An entity has one search.",
      ),
    search: z
      .string()
      .optional()
      .describe("The one text column the free-text 'search' parameter looks in: a 'string' column, not an id, an enum or a time. A column an answer holds, as in 'filters'."),
  })
  .strict();

export type SearchQueryDeclaration = z.infer<typeof SearchQueryDeclarationSchema>;

/**
 * Discriminated union: query declarations can be either the legacy
 * by-column findByX form or the named-search form. The two shapes are
 * disjoint (no `name` vs required `name: 'search'`), so consumers can
 * mix them in the same `queries:` block.
 */
const AnyQueryDeclarationSchema = z.union([
  SearchQueryDeclarationSchema,
  QueryDeclarationSchema,
]);

// ============================================================================
// Integration Configuration
// ============================================================================

/**
 * Direction of integration with an external provider
 */
export const IntegrationDirectionSchema = z.enum([
  'inbound',
  'outbound',
  'bidirectional',
]);

export type IntegrationDirection = z.infer<typeof IntegrationDirectionSchema>;

/**
 * Per-provider integration configuration
 */
export const ProviderIntegrationSchema = z.object({
  remote_entity: z.string(),
  direction: IntegrationDirectionSchema,
  cdc: z.boolean().optional().default(false),
  field_mapping: z.record(z.string(), z.string()).optional(),
  read_only_fields: z.array(z.string()).optional(),
});

export type ProviderIntegration = z.infer<typeof ProviderIntegrationSchema>;

// ============================================================================
// Sink Policy (per-entity, lives under integration.sink)
// ============================================================================

/**
 * Per-entity sink policy knobs (schema → parser → emitter, #490).
 *
 * Attached to the `integration:` block as `integration.sink` so the knobs live
 * alongside the provider/surface config that drives the same integration layer.
 *
 * - `delete` — tri-state delete policy:
 *   - `soft`      → repo `softDelete: true`  (set deletedAt)
 *   - `tombstone` → repo `softDelete: false` (null externalId/provider)
 *   - `noop`      → sink short-circuits, returns null; repo config left at !!hasSoftDelete default.
 *   Absent (no `.default`) → preserves current behavior: `!!hasSoftDelete`.
 *   DO NOT add a `.default()` here — it would silently flip every soft_delete-free entity.
 *
 * - `exclude_fields` — string array of field names to drop from the copy-through
 *   write surface (writeColumns/writeFields AND copyThroughFields). Validated by
 *   superRefine on EntityDefinitionSchema: must be declared copy-through scalars
 *   (not FK columns, not user_id). Excluded fields are absent from the write
 *   surface entirely (no-clobber by construction) and from the #488 find view
 *   (shared copyThroughFields input — symmetrically absent on both sides so the
 *   differ never compares them; see spec §Find-side).
 *
 * - `emit_changes` — opt-in post-upsert change-event emission (EMIT-CHANGES seam).
 *   When `true`, codegen (a) desugars the entity into three change events
 *   `<entity>_created` / `<entity>_edited` / `<entity>_deleted` (merged into the
 *   generated events registry exactly like a hand-authored `events/*.yaml`), and
 *   (b) binds an `INTEGRATION_CHANGE_EMITTER` in the per-entity integration
 *   assembly so `ExecuteIntegrationUseCase` publishes the typed event after every
 *   sink write/soft-delete. Absent/false ⇒ no emission (back-compat default).
 *   The verb is `_edited`, NOT `_updated` (swe-brain ADR-0009 B1 vocabulary).
 */
const SinkPolicySchema = z.object({
  delete: z
    .enum(['soft', 'tombstone', 'noop'])
    .optional(), // NO .default() — see default fence in spec §Goal
  exclude_fields: z.array(z.string()).optional(),
  emit_changes: z.boolean().optional(), // NO .default() — absent ⇒ no emission
}).strict();

export type SinkPolicy = z.infer<typeof SinkPolicySchema>;

/**
 * Top-level integration block: named provider configs
 */
export const IntegrationConfigSchema = z.object({
  // Not a key. Declared so writing it fails naming `sync:`; `.strict()` alone reports an unrecognized key with no pointer.
  electric: z.never({ error: INTEGRATION_ELECTRIC_IS_SYNC }).optional(),
  providers: z.record(z.string(), ProviderIntegrationSchema).optional(),
  sink: SinkPolicySchema.optional(),
}).strict();

export type IntegrationConfig = z.infer<typeof IntegrationConfigSchema>;

// ============================================================================
// Event Declaration
// ============================================================================

/**
 * Event Declaration Schema - Domain event declarations (CODEGEN-EVOLUTION-PLAN Phase 2)
 *
 * Each declaration generates typed event classes, handlers, and queue registration.
 *
 * Example:
 *   name: opportunity_stage_changed
 *   queue: domain-events
 *   body:
 *     opportunity_id: uuid
 *     old_stage: string
 *   generate_handler: true
 */
const EventDeclarationSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/, "Event name must be snake_case"),
    queue: z.string(),
    body: z.record(z.string(), z.string()),
    generate_handler: z.boolean().optional().default(false),
  })
  .superRefine((event, ctx) => {
    for (const [field, type] of Object.entries(event.body)) {
      const message = encryptedPayloadIssue(event.name, "body", field, type);
      if (message) ctx.addIssue({ code: "custom", message, path: ["body", field] });
    }
  });

export type EventDeclaration = z.infer<typeof EventDeclarationSchema>;

// ============================================================================
// Analytics Block (entity-level) — the composite metric catalog (SEM-1)
// ============================================================================

/**
 * One node of a derived metric's expression tree.
 *
 * `{ ref }` names an ATOMIC measure (a `role: measure` field's catalog key);
 * `{ lit }` is a finite numeric weight; `{ op, left, right }` is one of the
 * closed four arithmetic operators. The tree is authored directly rather than
 * parsed from a string: this is the exact shape the semantic layer validates
 * and lowers, so a string form would mean maintaining a parser whose only job
 * is to rebuild it.
 */
export type DerivedExpr =
  | { ref: string }
  | { lit: number }
  | { op: '+' | '-' | '*' | '/'; left: DerivedExpr; right: DerivedExpr };

const DerivedExprSchema: z.ZodType<DerivedExpr> = z.lazy(() =>
  z.union([
    z.object({ ref: z.string().min(1) }).strict(),
    z
      .object({
        lit: z
          .number()
          .refine(Number.isFinite, { message: "'lit' must be a finite number" }),
      })
      .strict(),
    z
      .object({
        op: z.enum(['+', '-', '*', '/']),
        left: DerivedExprSchema,
        right: DerivedExprSchema,
      })
      .strict(),
  ]),
);

/** Does this expression tree reference at least one atomic measure? (Rule E1.) */
function derivedExprHasRef(node: DerivedExpr): boolean {
  if ('ref' in node) return true;
  if ('op' in node) return derivedExprHasRef(node.left) || derivedExprHasRef(node.right);
  return false;
}

/**
 * Ratio metric — numerator / denominator, each naming an atomic measure.
 * Computed as arithmetic over the two collapsed legs, so it inherits
 * fan-out safety from them. Always non-additive.
 */
const RatioMetricSchema = z
  .object({
    type: z.literal('ratio'),
    numerator: z.string().min(1),
    denominator: z.string().min(1),
    label: z.string().optional(),
  })
  .strict();

/**
 * Derived metric — an arithmetic expression over atomic measure legs
 * (`gross_profit = revenue - cost`). Always non-additive.
 */
const DerivedMetricSchema = z
  .object({
    type: z.literal('derived'),
    expr: DerivedExprSchema,
    label: z.string().optional(),
  })
  .strict();

/**
 * Cumulative metric — a running total over an atomic measure, ordered by a
 * time or sequence column and optionally restarting per partition. It
 * preserves rows rather than collapsing them, so the semantic layer enumerates
 * it but routes it to its windowed query path.
 */
const CumulativeMetricSchema = z
  .object({
    type: z.literal('cumulative'),
    measure: z.string().min(1),
    order_by: z.string().min(1),
    partition_by: z.string().min(1).optional(),
    label: z.string().optional(),
  })
  .strict();

/**
 * A composite metric. There is no `simple` kind: a simple metric IS a
 * `role: measure` field, and the atomic catalog is derived from those tags.
 */
const MetricDefinitionSchema = z.discriminatedUnion('type', [
  RatioMetricSchema,
  DerivedMetricSchema,
  CumulativeMetricSchema,
]);

export type MetricDefinition = z.infer<typeof MetricDefinitionSchema>;

/**
 * Entity-level `analytics:` block — the composite half of the measure catalog.
 *
 * The block is an AUTHORING HOME, not a scope: the emitted catalog is one flat
 * namespace, so a metric declared here may name legs that live on another
 * entity. That is why metric-name uniqueness and leg resolution are
 * cross-entity checks (`src/parser/validate-semantic.ts`), not Zod rules.
 */
const AnalyticsBlockSchema = z
  .object({
    metrics: z.record(z.string(), MetricDefinitionSchema).optional(),
  })
  .strict()
  .superRefine((block, ctx) => {
    // E1 — lives here rather than on DerivedMetricSchema because the metric
    // NAME is only in scope at this level. (It was also forced by Zod 3, whose
    // discriminated union could not hold a refined member; Zod 4's can.)
    for (const [name, metric] of Object.entries(block.metrics ?? {})) {
      if (metric.type === 'derived' && !derivedExprHasRef(metric.expr)) {
        ctx.addIssue({
          code: 'custom',
          path: ['metrics', name, 'expr'],
          message: `derived metric '${name}': the expression must reference at least one measure — a pure-literal metric is meaningless`,
        });
      }
    }
  });

export type AnalyticsBlock = z.infer<typeof AnalyticsBlockSchema>;

// ============================================================================
// Full Entity Definition
// ============================================================================

// ============================================================================
// Generation Toggles
// ============================================================================

/**
 * Per-entity opt-outs for code generation.
 *
 * - `writes`: when `false`, suppresses create/update/delete use cases,
 *   matching controller routes, and module providers, and the service has no
 *   `create`, `update`, `delete` or `upsertByNaturalKey` (LAYER-3b). The
 *   repository keeps every write. Defaults to `true`.
 * - `commands`: when `false`, the entity gets no generated commands (H-1): no
 *   `<entity>.commands.ts`, no entry in `<generated>/commands.ts`, so no way in
 *   (HTTP, MCP, a CLI) reaches its use cases generically. For entities whose
 *   only ways in are hand-written, rights-checked commands (identity's, ID-1).
 *   Defaults to `true`.
 * - `lifecycle_events`: when `false`, a write through the entity's service
 *   records no lifecycle or field-change events (LAYER-3). For an entity whose
 *   rows hold what an event must not: a credential, a secret. A family child
 *   follows its base. Typed events (`emits:`) are not affected. Defaults to
 *   `true`.
 */
const GenerateConfigSchema = z
  .object({
    writes: z
      .boolean()
      .optional()
      .default(true)
      .describe('false: no create, update or delete, as a route, a use case or a method of the service. The repository keeps them'),
    commands: z
      .boolean()
      .optional()
      .default(true)
      .describe('false: no generated commands for this entity (its only commands are hand-written ones)'),
    lifecycle_events: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "false: a write records no lifecycle events (`<entity>.created`, `.field_changed`, …), whose payload is the row. " +
          'For a row that holds a credential. A family child follows its base; `emits:` is not affected',
      ),
  })
  .strict();

export type GenerateConfig = z.infer<typeof GenerateConfigSchema>;

/**
 * One HTTP read route's include allowlist (REL-2 §5, charter I6).
 *
 * `paths` are DOT PATHS over relations (`contacts`, `opportunities.account`); each segment
 * may be the YAML relationship name or the relation key, normalised by REL-1's `camelCase`
 * (REL-2 §5.1, #742).
 * They are not queries: the allowlist exposes SHAPES. A client asks for a path by
 * name and the generated controller looks up a compile-time literal fragment —
 * it never constructs a tree from client input.
 *
 * `max_depth` is an explicit cap with no default. A declared path longer than it
 * is a GENERATION error, so it can never be requested at runtime; a silent trim
 * would make the cap a suggestion.
 */
const ApiIncludeRouteSchema = z
  .object({
    max_depth: z.number().int().positive(),
    paths: z.array(z.string().min(1)).min(1),
  })
  .strict();

export type ApiIncludeRoute = z.infer<typeof ApiIncludeRouteSchema>;

/**
 * The routes `api.includes` can open: the generated reads that take an `?include=` (HTTP-1). A `queries:` finder has no
 * route, so nothing could ask for one of its own; the code that calls it passes `with`.
 */
export const INCLUDE_ROUTES = ["find_by_id", "list"] as const;
export type IncludeRoute = (typeof INCLUDE_ROUTES)[number];

/**
 * The expanded form of the top-level `api:` key.
 *
 * `api: false` / `api: true` stay legal and mean exactly what ADR-043 §6 says.
 * The object form adds the include allowlist, keyed by {@link INCLUDE_ROUTES}.
 *
 * `enabled: false` together with `includes:` is a GENERATION error — an entity
 * with no data plane cannot expose includes over it, and quietly ignoring the
 * block would hide the misunderstanding.
 */
const ApiConfigSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    includes: z
      .partialRecord(z.enum(INCLUDE_ROUTES), ApiIncludeRouteSchema, {
        // Zod's type for a record's error leaves out the code it raises for a key outside the enum.
        error: (issue: z.core.$ZodRawIssue) =>
          issue.code === "unrecognized_keys"
            ? `${issue.keys.map((k) => `'${k}'`).join(", ")}: not a route that takes an include (${INCLUDE_ROUTES.join(", ")}). ` +
              "A queries: finder has no route, so pass `with` where you call it."
            : undefined,
      })
      .optional(),
  })
  .strict();

export type ApiConfig = z.infer<typeof ApiConfigSchema>;

/**
 * What a project that still has the `relationship:` kind is told (PART-3), whether the leftover is a file under
 * `relationships/` (`src/cli/shared/removed-relationship-kind.ts`) or the root key in an entity file, below.
 */
export const RELATIONSHIP_KIND_REMOVED =
  "The `relationship:` kind is gone: a link is an entity. Write it under `entities/`, with a `part_of` the side that " +
  "owns it and a `belongs_to` the other, or two `belongs_to` where neither does. `types:` is an enum field, `temporal:` " +
  "and `sourced:` are fields you declare, and the pair is a `unique_indexes:` entry with `natural_key: true`. Say " +
  "whose its rows are: write `tenant_scoped` and `user_tracking` as its ends have them. Before and after, and what the " +
  "table needs first: node_modules/@pattern-stack/codegen/consumer-skills/entities/links.md";

// ============================================================================
// Indexes and checks (DDL-1)
// ============================================================================

const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** The name an author gives an index or a CHECK: a SQL identifier Postgres keeps whole. */
const ruleName = (key: string) =>
  z
    .string()
    .regex(SQL_IDENTIFIER, `${key} name must be a lowercase snake_case identifier`)
    .max(63, `${key} name is at most 63 characters (Postgres truncates longer names)`);

/** One key of an `indexes:` entry: a column name, or an object that also says how the key is kept. */
const IndexKeySchema = z.union([
  z.string(),
  z
    .object({
      field: z.string().optional().describe("The column this key covers"),
      expression: z.string().trim().min(1, "expression must not be blank").optional().describe("One SQL expression over this table's columns, e.g. lower(email); the entry then needs `name`"),
      order: z.enum(["asc", "desc"]).optional().describe("Default asc"),
      nulls: z.enum(["first", "last"]).optional().describe("Where NULLs go. Default: where the database puts them for this order, which is what a plain ORDER BY asks for"),
      opclass: z.string().regex(SQL_IDENTIFIER, "opclass must be a lowercase snake_case identifier").optional().describe("A Postgres operator class, e.g. text_pattern_ops"),
    })
    .strict()
    .superRefine((key, ctx) => {
      if ((key.field === undefined) === (key.expression === undefined)) {
        ctx.addIssue({
          code: "custom",
          path: [key.field === undefined ? "field" : "expression"],
          message: "give 'field' (a column name) or 'expression' (SQL over this table's columns), exactly one of them",
        });
      }
    }),
]);

const IndexEntrySchema = z
  .object({
    fields: z.array(IndexKeySchema).min(1, "indexes entries need at least one field").describe("The keys, in order: column names, or { field | expression, order, nulls, opclass }"),
    using: z.enum(INDEX_METHOD_NAMES).optional().describe("Index method. Default btree; gin for an array or a jsonb column"),
    where: z.string().trim().min(1, "indexes where must not be blank").optional().describe("Raw SQL predicate making this a partial index, e.g. deleted_at IS NULL; needs `name`"),
    name: ruleName("indexes").optional().describe("Index name, lowercase snake_case, max 63 (default <table>_<cols>_idx); required with `where` or an expression"),
    tenant: z.literal(false, { error: "indexes tenant takes only 'false' (no tenant column in front); leave it out otherwise" }).optional().describe("false: do not put the tenant column in front (a tenant_scoped entity's btree index has it by default)"),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const expression = entry.fields.some((key) => typeof key !== "string" && key.expression !== undefined);
    if (entry.name === undefined && (entry.where !== undefined || expression)) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: `'name' is required with ${entry.where !== undefined ? "'where'" : "an expression"}: write one that says what the index is for`,
      });
    }
    const method = entry.using ?? DEFAULT_INDEX_METHOD;
    if (INDEX_METHODS[method].ordered) return;
    entry.fields.forEach((key, i) => {
      if (typeof key === "string") return;
      for (const option of ["order", "nulls"] as const) {
        if (key[option] === undefined) continue;
        ctx.addIssue({
          code: "custom",
          path: ["fields", i, option],
          message: `a ${method} index keeps no order: remove '${option}', or remove 'using: ${method}'`,
        });
      }
    });
  });

/**
 * One key of a `unique_indexes:` entry: a column name or `{ expression }`, the form `indexes:` has. The options that only
 * order an index are refused by name, since they change nothing about what is unique.
 */
const UniqueKeySchema = z.union([
  z.string(),
  z
    // `expression` is required, but by the check below: a missing key inside a union reads only "Invalid input".
    .object({ expression: z.string().optional() })
    .catchall(z.unknown())
    .superRefine((key, ctx) => {
      if ((key.expression ?? "").trim() === "") {
        const instead = typeof key.field === "string" ? `: write the name itself, ${key.field}` : ", and an expression is SQL text over this table's columns";
        ctx.addIssue({ code: "custom", message: `a unique key is a column name or { expression }${instead}` });
        return;
      }
      for (const option of Object.keys(key).filter((k) => k !== "expression")) {
        ctx.addIssue({
          code: "custom",
          path: [option],
          message: `a unique key is a column name or { expression }: '${option}' says nothing about what is unique. For an ordered read add an 'indexes:' entry`,
        });
      }
    })
    .register(editorHints, {
      jsonSchema: {
        type: "object",
        properties: { expression: { type: "string", minLength: 1, description: "One SQL expression over this table's columns, e.g. lower(email); the entry then needs `name`" } },
        required: ["expression"],
        additionalProperties: false,
      },
    }),
]);

const CheckEntrySchema = z
  .object({
    name: ruleName("checks")
      .refine((name) => !name.endsWith(MATCH_CHECK_SUFFIX), {
        message: `a checks name can't end in '${MATCH_CHECK_SUFFIX}': the generator names a reference's 'match:' rule that way. Choose another name`,
      })
      .describe("Constraint name, lowercase snake_case, max 63: what a refused write names, so say the rule (invoices_paid_has_a_date)"),
    sql: z.string().trim().min(1, "checks sql must not be blank").describe("One SQL condition over this table's columns that every row must keep; NULL passes"),
  })
  .strict();

export const EntityDefinitionSchema = z
  .object({
    // Not a key. Declared, and first, so a relationship file moved here is told what to write before anything else.
    relationship: z.never({ error: RELATIONSHIP_KIND_REMOVED }).optional(),
    entity: EntityConfigSchema.describe("Entity configuration"),
    fields: z.record(z.string(), FieldDefinitionSchema).describe("Field definitions"),
    relationships: RelationshipsSchema.optional().describe("Entity relationships"),

    // CAP-2 (ADR-041): named, typed edges to actor entities. A top-level
    // SIBLING of `relationships:` rather than an annotation on it — a role is a
    // different statement (who participates, in what capacity), and annotating
    // would make every consumer of `relationships:` learn to ignore a key it
    // does not understand. `cardinality: one` roles are merged INTO
    // `relationships` downstream (`src/roles/derive.ts`), so the FK column,
    // index and on-delete action ride the existing path.
    roles: RolesSchema.optional(),
    // Behaviors add cross-cutting concerns (timestamps, soft_delete, user_tracking, etc.)
    behaviors: z.array(BehaviorConfigSchema).optional().default([]).describe("Cross-cutting behaviors"),

    // Joined-table inheritance (RFC-0006, #875). Top-level siblings of
    // `relationships:` and `roles:`: each is a statement about how this entity
    // relates to another. `inherits:` is on the child (`<entity>`, or
    // `{ base, as }` when the kind value is not the entity name);
    // `discriminator:` is on the base and names its kind enum field.
    // Rules R1-R11 / M1-M5: the single-file ones in `inheritanceIssues` below,
    // the cross-entity ones in `src/parser/validate-inheritance.ts`.
    inherits: z
      .union([
        z.string().regex(SNAKE_NAME_PATTERN, "'inherits' must name an entity in snake_case"),
        z
          .object({
            base: z.string().regex(SNAKE_NAME_PATTERN, "'inherits.base' must name an entity in snake_case"),
            as: z
              .string()
              .regex(SNAKE_NAME_PATTERN, "'inherits.as' must be a snake_case kind value")
              .optional(),
          })
          .strict(),
      ])
      .optional().describe("Child of a joined-table family: '<base entity>', or { base, as } when the kind value is not the entity name (RFC-0006)"),
    discriminator: z
      .string()
      .regex(SNAKE_NAME_PATTERN, "'discriminator' must name a snake_case field")
      .optional().describe("Base of a joined-table family: the enum field that holds each row's kind (RFC-0006)"),

    // ADR-048 §3 (SHAPES-1): how this entity looks when read. `reference` and `summary` are written; `detailed` is
    // derived (`src/derived/shapes/`). Rules S1–S6: `src/schema/shapes.ts`.
    shapes: ShapesSchema.optional(),

    // Per-entity generation toggles (e.g. disable write-side emission)
    generate: GenerateConfigSchema.optional(),

    // ADR-049 §4 (ACCESS-1): the actions this entity adds to the built-in ones (`ACTIONS`: read, create, update,
    // delete), each giving the permission `<entity>.<action>` for a hand-written method to check. On a part, naming a
    // built-in action gives the part its own permission for it instead of its owner's. Read by `src/derived/access/`.
    permissions: z
      .array(
        z.union([
          z.string().regex(SNAKE_NAME_PATTERN, "a 'permissions' entry must be a snake_case action name"),
          z
            .object({
              name: z.string().regex(SNAKE_NAME_PATTERN, "'permissions[].name' must be a snake_case action name"),
              about: z.string().min(1).describe("What the action lets someone do, in plain words"),
            })
            .strict(),
        ]),
      )
      .optional()
      .describe("Actions beyond read / create / update / delete: each gives the permission <entity>.<action> (ADR-049)"),
    // ADR-049 §4: on a base (`discriminator:`), whether a grant on it covers the same action on each of its kinds.
    access: z
      .object({
        grant_children_automatically: z
          .boolean()
          .default(BASE_GRANTS_CHILDREN_BY_DEFAULT)
          .describe("true (default): a grant on this base also covers the same action on each of its kinds"),
      })
      .strict()
      .optional()
      .describe("Access rules of a base entity (ADR-049)"),

    // HTTP surface emission (ADR-043 §6, #557). When `false`, codegen emits NO
    // HTTP-facing surface for this entity — no REST controller, no Electric
    // controller, no tRPC router, and no routes. The entity, repository,
    // service, and use-cases are still generated, so the entity stays reachable
    // IN-PROCESS (other modules can inject its service) — it simply has no
    // data-plane presence. The correct posture for secret entities (credentials,
    // internal join tables) that must never traverse HTTP, rather than emitting
    // a route that is merely guarded. The backend analogue of the frontend
    // exclude knob (#556). Defaults to `true`.
    //
    // REL-2 (#587) adds the OBJECT form — `api: { enabled?, includes? }` — which
    // carries the per-route include allowlist (charter I6). `api: false` is
    // `{ enabled: false }`; absent is `{ enabled: true }` with no includes, which
    // is what makes every entity that exists today closed by default.
    api: z.union([z.boolean(), ApiConfigSchema]).optional().default(true),

    // EAV (entity-attribute-value) dual-write + paired reads (ADR-13).
    // When `true`, codegen emits:
    //   - FindXWithFieldsUseCase + ListXWithFieldsUseCase (paired reads)
    //   - CreateX / UpdateX use cases in transactional compound-write shape
    //     (composes entity service + FieldValueService in one db.transaction,
    //     splits `{ fields, ...core }` from the DTO)
    //   - GET /:id/with-fields + GET /with-fields controller routes
    //   - Service with injected FieldValueRepository + findByIdWithFields /
    //     listWithFields paired read methods
    //
    // It needs an entity named `field_value` with `eav_value_table: true`, whose service (`FieldValueService`) the
    // generated code calls, and its own `user_id` where a write stamps it. Nothing is written by hand.
    //
    // Defaults to `false` — opt in per entity that needs dynamic/custom fields.
    eav: z.boolean().optional().default(false),

    // FIELDS-1: the typed custom fields a tenant adds while the app runs. Their values have two tables of this
    // entity's own (`src/derived/tables/custom-fields.ts`), one row per value in a column of the value's type.
    custom_fields: z
      .union([
        z.literal(true),
        z
          .object({
            references: z.array(z.string()).optional().describe("Entities a custom field may point at"),
          })
          .strict(),
      ])
      .optional()
      .describe("Typed custom fields: true, or { references: [<entity>] }"),

    // FIELDS-1: this entity defines the project's custom fields; `options:` names the part that holds a choice's
    // options. Codegen adds `entity_type`, `key` and `type` here, and `key` and `position` to the option.
    defines_custom_fields: z
      .object({
        options: z.string().describe("The entity holding the options, a part of this one"),
      })
      .strict()
      .optional()
      .describe("This entity defines the project's custom fields"),

    // Rows are only ever added (VERSION-1, part 2): no update or delete use case, route, command or mutation, and the
    // repository refuses both. A row still goes with its owner, or by a cascade.
    insert_only: z.boolean().optional(),

    // Declare this entity IS an EAV value table. When `true`, codegen emits
    // the compound EAV methods (upsertFieldsTransactional, findMergedByEntity)
    // on the service and the upsertCurrentValues method on the repository —
    // no hand extension required. Companion flag `eav_definition_table`
    // identifies the sibling entity that stores the field-key ↔ id lookup.
    //
    // The table's rows are current by (entity_type, entity_id, field_definition_id): the generator makes the three
    // unique, and each must be declared and NOT NULL (`eavValueTableIssues`, src/schema/eav.ts; UPSERT-1).
    //
    // Mutually exclusive with `eav: true` in practice — a value table holds
    // OTHER entities' dynamic fields, it isn't itself an EAV-opt-in entity.
    //
    // Assumption (v1): value tables have a `user_id` column. Future
    // `eav_user_scoped: false` flag will relax this for audit/system EAV.
    eav_value_table: z.boolean().optional().default(false),

    // Singular entity name of the field-definitions entity that pairs with
    // this value table (matches the `target:` convention in relationship
    // YAMLs). Required when `eav_value_table: true`; ignored otherwise.
    eav_definition_table: z.string().optional(),


    // v2: Declarative query generation (ADR-005)
    // Generates repository + service + use case methods from declarations
    queries: z.array(AnyQueryDeclarationSchema).optional(),

    // v2: Integration integration configuration (CODEGEN-EVOLUTION-PLAN Phase 2)
    // Provider integration (Salesforce, HubSpot, etc.)
    integration: IntegrationConfigSchema.optional(),

    // ADR-033.1: Provider-keyed change-source detection.
    //
    // Map of provider name → DetectionConfig. Single-provider entities use
    // a one-key map; multi-provider entities list each provider as a
    // separate key. Each value is an independent `DetectionConfig` (its
    // own mode/cursor/mapping/filters) sourced from the canonical schema
    // in `runtime/subsystems/integration` so this validator and the runtime
    // parser stay in lockstep.
    //
    // Within-file cross-check (ADR-033.1 §6): every key here must also
    // appear in `integration.providers` — see the superRefine on
    // `EntityDefinitionSchema` below.
    detection: z.record(z.string(), DetectionConfigSchema.describe("Change detection for this provider: 'mode: poll' (with a 'poll:' cursor block) or 'mode: webhook', and 'mapping:' from provider fields onto the canonical record (ADR-033.1)")).optional(),

    // NOTE: `surface:` and `context:` moved INTO EntityConfigSchema (the
    // `entity:` block) in 0.12.2 — consumers write them next to
    // `pattern:`/`name:`/`plural:`, which is the natural place. They are
    // read via `entity.surface` / `entity.context`. Clean break: no
    // root-level placement is accepted.

    // v2: Domain event declarations (CODEGEN-EVOLUTION-PLAN Phase 2)
    // Generates typed event classes, handlers, and queue registration
    events: z.array(EventDeclarationSchema).optional(),

    // EVT-7: Opt-in typed event emission. Each entry names an `EventDefinition`
    // (top-level `events/<type>.yaml` or an inline `events:` block entry) that
    // the generated use-cases should publish via `TypedEventBus.publish(...)`
    // inside a Drizzle transaction.
    //
    //   emits: [contact_created, contact_updated]
    //
    // Cross-validated in `validateEntityEmits()` against the merged event
    // registry. `undefined` ⇒ fallback to untyped lifecycle-events + warning;
    // `[]` ⇒ explicit opt-out, no warning, no typed emission.
    emits: z
      .array(
        z
          .string()
          .regex(/^[a-z][a-z0-9_]*$/, 'emits entries must be snake_case event type names'),
      )
      .optional(),

    // Analytics / semantic layer (SEM-1, ADR-045): the composite metric
    // catalog. Atomic measures are the `role: measure` field tags, not
    // entries here.
    analytics: AnalyticsBlockSchema.optional(),

    // Repository-level tenant isolation (ADR-042 / TEN-1). When `true` (or the
    // object form below), codegen:
    //   (a) scopes the entity on its TENANT COLUMN — `tenant_id` unless the
    //       project's `tenancy.column` or this entity's `{ column: … }` names
    //       another (#791). If the entity already declares that column — a
    //       field, or a `belongs_to` foreign key — the behavior ADOPTS it
    //       (keeping its type, FK and nullability; it leaves the create/update
    //       DTOs). Otherwise it emits a NOT NULL `uuid` column under that name.
    //       Either way the column gets a `<table>_<column>_idx` index. One rule,
    //       `src/schema/tenancy.ts`.
    //   (b) sets `tenantScoped: true` and `tenantColumn` in the generated
    //       `BehaviorConfig`, so a missing ambient tenant THROWS rather than
    //       reading the union of every tenant (charter I3),
    //   (c) prefixes the tenant column onto every field `unique: true` and
    //       `unique_indexes:` entry and onto the `external_id_tracking` conflict
    //       target, so two tenants may hold the same natural key.
    //
    // An emitted column is NOT NULL (#868): every row belongs to a tenant, and a
    // composite foreign key holds nothing when its tenant column is NULL. An
    // entity with rows that belong to no tenant says `{ nullable: true }`. The
    // column carries no `.references()`: the tenants table is host-owned, and
    // codegen emits a DB-level FK only for tables it generates (#636; a
    // `references:` key is #792). An adopted column keeps its own declaration,
    // and a tenant field must say `required: true` or `nullable: true`.
    //
    // REL-2 (#587) is the flag's second reader: it tells the RELATION GRAPH that a
    // hop into this entity must carry the tenant predicate, on its tenant column.
    // Deciding that per hop by inspecting the table's columns would be
    // re-deriving what this declaration already says (charter I1), so the answer
    // travels as generated data — a per-entity constant in the emitted manifest.
    // No default: `false` is an answer, and saying nothing on an entity that names the tenant is warned about (TEN-2).
    tenant_scoped: z
      .union([
        z.boolean(),
        z
          .object({
            column: z
              .string()
              .regex(TENANT_COLUMN_PATTERN, 'tenant_scoped.column must be a snake_case column name')
              .optional().describe("Scope on this column instead of the project's tenancy.column"),
            nullable: z.literal(true).optional().describe("Some rows belong to no tenant, so the emitted column can be NULL. Default: NOT NULL"),
          })
          .strict()
          .refine((d) => d.column !== undefined || d.nullable !== undefined, "tenant_scoped: write 'true', '{ column: … }' or '{ nullable: true }'"),
      ])
      .optional(),

    // PEOPLE-1: rows no one tenant holds, read by whoever shares one with them. `src/schema/people.ts` has the rules on this
    // file, `src/parser/validate-people.ts` those on the membership it names.
    seen_through: z
      .string()
      .regex(SNAKE_NAME_PATTERN, "'seen_through' must name an entity in snake_case")
      .optional()
      .describe("On the entity of a person: the entity whose rows say who is a member of which tenant (PEOPLE-1). A person is read by whoever shares a tenant with them, and a reference to one is shown by its shapes.reference"),

    // Plain indexes beyond a field's `index: true` (DDL-1, #819): several columns, an order, an expression, live rows only,
    // gin. What an entry can't say on its own (does the column exist, does the database have the method) is checked where
    // the facts are derived (`src/derived/constraints/declared.ts`).
    indexes: z.array(IndexEntrySchema).optional().describe("Indexes over 1+ columns or expressions, optionally partial (where), ordered or gin"),

    // Rules about a row (DDL-1, #786): each entry is one CHECK constraint.
    checks: z.array(CheckEntrySchema).optional().describe("Rules every row must keep, one CHECK constraint each: { name, sql }"),

    // Unique constraints (#356, #784). Field-level `unique: true` (#511) goes through the same builder.
    // Two empty values never collide, except that rows with no tenant count as one tenant; `nulls_not_distinct: true`
    // makes every empty value equal, `false` none. What each entry becomes, one constraint or two, is `uniqueFactsOf`
    // (`src/derived/constraints/uniques.ts`, IDENT-1). An entry has four shapes:
    //   { fields }                         1+ columns
    //   { fields, nulls_not_distinct }     the author's own word on empty values
    //   { fields, where, name }            a partial rule. `where` is raw SQL; this table's column names in it are
    //                                      rewritten to Drizzle column references. `name` is required.
    //   { fields, natural_key: true }      the upsert's ON CONFLICT target (below)
    //   { fields, user: false }            one value for everybody, where each person would have their own (UNIQUE-1)
    //   { fields, after_delete: taken }    a soft-deleted row keeps its value (UNIQUE-1)
    // `where` and `nulls_not_distinct: true` are exclusive: drizzle-orm 1.0.0-rc.5 has no NULLS
    // option on a partial index. `name` defaults to <table>_<col1>_<col2>_uniq.
    unique_indexes: z
      .array(
        z
          .object({
            fields: z
              .array(UniqueKeySchema)
              .min(1, 'unique_indexes entries need at least one field').describe("What must be unique together (1+): column names, or { expression }"),
            name: z
              .string()
              .regex(
                /^[a-z_][a-z0-9_]*$/,
                'unique_indexes name must be a lowercase snake_case identifier',
              )
              .max(63, 'unique_indexes name is at most 63 characters (Postgres truncates longer names)')
              .optional().describe("Constraint name, lowercase snake_case, max 63 (default <table>_<col1>_<col2>_uniq); required with `where` or an expression. At most 53 where the rule needs a second index for the rows with no tenant, named <name>_no_tenant"),
            where: z.string().trim().min(1, 'unique_indexes where must not be blank').optional().describe("Raw SQL predicate making this a partial unique index; needs `name`, exclusive with nulls_not_distinct: true"),
            nulls_not_distinct: z.boolean().optional().describe("Two empty values never collide, except that rows with no tenant count as one tenant. true: every empty value is equal (UNIQUE NULLS NOT DISTINCT, PostgreSQL 15+); false: none is, the tenant's included"),
            // RFC-0006 §4.2, R11: this entry is the `ON CONFLICT` target of the
            // pair upsert. At most one per entity; checked in the entity superRefine.
            tenant: z
              .literal(false, { error: "unique_indexes tenant takes only 'false' (one value across every tenant); leave it out otherwise" })
              .optional()
              .describe("false: unique across every tenant of a tenant_scoped entity, not per tenant. A value another tenant holds is then refused, which tells the caller it exists"),
            user: z
              .literal(false, { error: "unique_indexes user takes only 'false' (one value for everybody); leave it out otherwise" })
              .optional()
              .describe("false: one value for everybody, on a user_tracking entity or on rows that are one person's by their owner or base. Left out, each person has their own values"),
            after_delete: z
              .literal('taken', { error: "unique_indexes after_delete takes only 'taken' (a deleted row keeps its value); leave it out otherwise" })
              .optional()
              .describe("taken: a soft-deleted row keeps its value, so it is never used twice. Left out, the rule covers the live rows alone on a soft_delete entity (a natural_key always stays taken)"),
            natural_key: z.boolean().optional().describe("The ON CONFLICT target of the pair upsert. At most one per entity; every column NOT NULL, unless nulls_not_distinct: true makes an empty value a value; a child declares none (RFC-0006 R11)"),
          })
          .strict()
          .superRefine((entry, ctx) => {
            if (entry.where !== undefined && entry.nulls_not_distinct === true) {
              ctx.addIssue({
                code: 'custom',
                path: ['nulls_not_distinct'],
                message:
                  '`where` and `nulls_not_distinct: true` cannot be combined: drizzle-orm 1.0.0-rc.5 has no NULLS NOT DISTINCT option on a partial index',
              });
            }
            const expression = entry.fields.some((key) => typeof key !== 'string' && key.expression !== undefined);
            if (expression && entry.nulls_not_distinct === true) {
              ctx.addIssue({
                code: 'custom',
                path: ['nulls_not_distinct'],
                message:
                  "an expression and 'nulls_not_distinct: true' cannot be combined: drizzle-orm 1.0.0-rc.5 has no NULLS NOT DISTINCT option on an index over one",
              });
            }
            if (entry.where !== undefined && entry.name === undefined) {
              ctx.addIssue({
                code: 'custom',
                path: ['name'],
                message: '`name` is required when `where` is set (a partial index needs a stable, explicit name)',
              });
            } else if (expression && entry.name === undefined) {
              ctx.addIssue({
                code: 'custom',
                path: ['name'],
                message: "'name' is required with an expression: write one that says what is unique",
              });
            }
          }),
      )
      .optional().describe("Unique constraints: 1+ fields, optional where (partial) and nulls_not_distinct"),
  })
  .strict()
  .refine(
    (data) => !data.eav_value_table || typeof data.eav_definition_table === 'string',
    {
      message:
        "`eav_definition_table` is required when `eav_value_table: true` — " +
        "declare the singular entity name of the paired field-definitions entity " +
        "(e.g. `eav_definition_table: 'field_definition'`).",
      path: ['eav_definition_table'],
    },
  )
  .superRefine((entity, ctx) => {
    // ADR-049 §4: `access:` says how a grant on a base reaches its kinds, so only a base has it.
    if (entity.access && typeof entity.discriminator !== 'string') {
      ctx.addIssue({
        code: 'custom',
        path: ['access'],
        message:
          "`access:` belongs on a base entity (one with `discriminator:`): it says whether a grant on the base covers its kinds. " +
          "A context's rule is `contexts.<name>.grant_children_automatically` in codegen.config.yaml.",
      });
    }
    const seen = new Set<string>();
    (entity.permissions ?? []).forEach((entry, i) => {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (seen.has(name)) {
        ctx.addIssue({ code: 'custom', path: ['permissions', i], message: `permissions: '${name}' is listed twice` });
      }
      seen.add(name);
    });
  })
  .superRefine((entity, ctx) => {
    // ADR-051 §2: `expose:` beside a line that leaves no way in is two answers to one question.
    if (!entity.entity.expose) return;
    const without = exposure({ entity: { name: entity.entity.name }, api: entity.api, generate: entity.generate }, 'rest');
    if (without.exposed) return;
    const message = without.at[0] === 'api' ? EXPOSE_BESIDE_API_FALSE : EXPOSE_BESIDE_COMMANDS_FALSE;
    ctx.addIssue({ code: 'custom', path: ['entity', 'expose'], message });
  })
  .superRefine((entity, ctx) => {
    if (!entity.detection) return;
    const declared = new Set(Object.keys(entity.integration?.providers ?? {}));
    for (const provider of Object.keys(entity.detection)) {
      if (!declared.has(provider)) {
        ctx.addIssue({
          code: 'custom',
          path: ['detection', provider],
          message: `Provider '${provider}' used in detection: but not declared in integration.providers. Known providers: ${[...declared].join(', ')}`,
        });
      }
    }
  })
  .superRefine((entity, ctx) => {
    // Validate integration.sink.exclude_fields: every name must be a declared
    // copy-through scalar field — not a FK column and not user_id.
    // Both are author errors that silently corrupt the write surface — reject loud.
    const excludeFields = entity.integration?.sink?.exclude_fields;
    if (!excludeFields || excludeFields.length === 0) return;

    const declaredFields = new Set(Object.keys(entity.fields ?? {}));

    // Collect FK column names (belongs_to foreign_key values).
    const fkColumns = new Set<string>();
    for (const rel of Object.values(entity.relationships ?? {})) {
      if (holdsKey(rel) && typeof rel.foreign_key === 'string') {
        fkColumns.add(rel.foreign_key);
      }
    }

    for (let i = 0; i < excludeFields.length; i++) {
      const name = excludeFields[i];

      if (!declaredFields.has(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['integration', 'sink', 'exclude_fields', i],
          message: `exclude_fields: '${name}' is not a declared field. Declared fields: ${[...declaredFields].join(', ')}`,
        });
        continue;
      }

      if (fkColumns.has(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['integration', 'sink', 'exclude_fields', i],
          message: `exclude_fields: '${name}' is a FK column (belongs_to foreign_key). Excluding FK columns corrupts the FK-resolver path — exclude FK columns is not supported. Declare it in exclude_fields only for copy-through scalars.`,
        });
        continue;
      }

      if (name === 'user_id') {
        ctx.addIssue({
          code: 'custom',
          path: ['integration', 'sink', 'exclude_fields', i],
          message: `exclude_fields: 'user_id' cannot be excluded. It is used for user-scoping and EAV dual-write; excluding it would break those mechanisms.`,
        });
      }
    }
  })
  .superRefine((entity, ctx) => {
    // #850: a belongs_to FK is NOT NULL unless `nullable: true` says otherwise.
    // `required: false` was the old spelling of an optional reference; left
    // alone it would now emit NOT NULL without a word, so it is refused.
    const fkColumns = new Set<string>();
    for (const rel of Object.values(entity.relationships ?? {})) {
      if (holdsKey(rel)) fkColumns.add(rel.foreign_key);
    }
    for (const [role, def] of Object.entries(entity.roles ?? {})) {
      if (def.cardinality === 'one') fkColumns.add(roleForeignKey(role, def.target, def.column));
    }
    for (const fk of fkColumns) {
      if (foreignKeyRequiredFalseWithoutNullable(entity.fields?.[fk])) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', fk, 'required'],
          message: FK_REQUIRED_FALSE_MESSAGE,
        });
      }
      // DDL-1: the column is a uuid whatever its field says, so a range on it would print nowhere.
      for (const key of ['min', 'max'] as const) {
        if (entity.fields?.[fk]?.[key] === undefined) continue;
        ctx.addIssue({
          code: 'custom',
          path: ['fields', fk, key],
          message: `'${key}' does not apply to '${fk}': it is the key of a reference and holds another row's id — remove '${key}'`,
        });
      }
    }
    // PART-1: a key whose type allows no NULL (a part's) cannot be made nullable through its field either; the
    // relationship-level refusal alone leaves `fields: { <fk>: { nullable: true } }` open.
    for (const [name, rel] of Object.entries(entity.relationships ?? {})) {
      if (!holdsKey(rel) || relationshipKind(rel.type).nullableAllowed) continue;
      if (entity.fields?.[rel.foreign_key]?.nullable === true) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', rel.foreign_key, 'nullable'],
          message:
            `a part always has its owner: '${rel.foreign_key}' is the key of '${rel.type}' relationship '${name}', ` +
            `so its field cannot be 'nullable: true'`,
        });
      }
    }
  })
  .superRefine((entity, ctx) => {
    // SHAPES-1: S2–S6, what a shape may name.
    for (const issue of shapesIssues(entity)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  })
  .superRefine((entity, ctx) => {
    for (const issue of personIssues(entity)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    for (const issue of insertOnlyIssues(entity)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  })
  .superRefine((entity, ctx) => {
    for (const issue of customFieldIssues(entity)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  })
  .superRefine((entity, ctx) => {
    // UPSERT-1: the columns a custom-field value table's upsert conflicts on.
    for (const issue of eavValueTableIssues(entity)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  })
  .superRefine((entity, ctx) => {
    for (const issue of doubledColumnIssues(entity)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  })
  .superRefine((entity, ctx) => {
    // RFC-0006 (#875): R1 (own-file half), R3, R5, R9, R11 and the v1 refusals.
    for (const issue of inheritanceIssues(entity)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  })
  .superRefine((entity, ctx) => {
    // CAP-2: a role and a declared relationship cannot share a name. Both
    // become relation keys on the same entity — the generated service would
    // declare one method twice, and the relation graph would carry two edges
    // under one name.
    const roles = entity.roles;
    if (!roles) return;
    const declared = new Set(Object.keys(entity.relationships ?? {}));
    const fkColumns = new Map<string, string>();
    for (const [name, rel] of Object.entries(entity.relationships ?? {})) {
      if (holdsKey(rel)) fkColumns.set(rel.foreign_key, `relationship '${name}'`);
    }

    for (const [role, def] of Object.entries(roles)) {
      if (declared.has(role)) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', role],
          message:
            `role '${role}' collides with the relationship of the same name. ` +
            `Both become relation keys on this entity — rename one.`,
        });
      }
      if (def.cardinality !== 'one') continue;

      // The derived FK column must not already be claimed. A declared field of
      // the same name is the documented way to control `required` / `index` on
      // a role FK, so only relationship-owned columns collide.
      const fk = roleForeignKey(role, def.target, def.column);
      const owner = fkColumns.get(fk);
      if (owner) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', role, 'column'],
          message:
            `role '${role}' derives the foreign key '${fk}', which is already ` +
            `the foreign key of ${owner}. Set an explicit 'column:' on the role, ` +
            `or drop the relationship and let the role own the edge.`,
        });
      }
      fkColumns.set(fk, `role '${role}'`);
    }
  });

export type EntityDefinition = z.infer<typeof EntityDefinitionSchema>;

// ============================================================================
// Validation Helpers
// ============================================================================

export function validateEntityDefinition(data: unknown): EntityDefinition {
  return EntityDefinitionSchema.parse(data);
}

export function safeValidateEntityDefinition(data: unknown): {
  success: boolean;
  data?: EntityDefinition;
  error?: z.ZodError;
} {
  const result = EntityDefinitionSchema.safeParse(data);
  if (result.success) {
    return { success: true, data: result.data };
  }
  return { success: false, error: result.error };
}

// ============================================================================
// Type Mapping Utilities (for code generation)
// ============================================================================

/**
 * Maps YAML field types to TypeScript types
 *
 * Note: 'entity_ref' is handled specially in templates as it generates
 * two fields: {field}EntityType (EntityType enum) and {field}EntityId (string)
 */
export const fieldTypeToTypeScript: Record<FieldType, string> = {
  string: "string",
  integer: "number",
  decimal: "number",
  boolean: "boolean",
  uuid: "string",
  date: "Date",
  datetime: "Date",
  json: "unknown",
  entity_ref: "EntityRef", // Placeholder - templates handle specially
  string_array: "string[]",
  enum: "string", // Actual enum type generated from choices
};

/**
 * Maps YAML field types to Zod schema methods
 *
 * Note: 'entity_ref' generates two fields in Zod schema
 * Note: 'enum' uses z.enum() with choices
 */
export const fieldTypeToZod: Record<FieldType, string> = {
  string: "z.string()",
  integer: "z.number().int()",
  // Drizzle maps PG `numeric` to a JS string to preserve precision.
  // Using z.coerce.string() — not z.coerce.number() — prevents silent
  // precision loss on large decimal values. Matches backend (PR #42).
  decimal: "z.coerce.string()",
  boolean: "z.boolean()",
  uuid: "z.string().uuid()",
  date: "z.date()",
  datetime: "z.date()",
  json: "z.unknown()",
  entity_ref: "entity_ref", // Placeholder - templates handle specially
  string_array: "z.array(z.string())",
  enum: "z.enum()", // Placeholder - templates add choices
};

// ============================================================================
// `api:` accessors (REL-2 §5)
// ============================================================================

// Which ways in an entity has (`api:`, `expose:`, `generate.commands`) has one reader,
// `exposure` in `src/derived/api/exposure.ts` (ADR-046, ADR-051) — it accepts raw YAML as well as this schema's output.

/** The declared include allowlist, keyed by route. Absent ⇒ nothing exposed. */
export function apiIncludes(
	def: Pick<EntityDefinition, 'api'>,
): Partial<Record<IncludeRoute, ApiIncludeRoute>> | undefined {
	const api = def.api;
	if (typeof api === 'boolean') return undefined;
	return api.includes;
}
