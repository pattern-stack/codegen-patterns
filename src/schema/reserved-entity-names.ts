/**
 * Entity names that cannot be generated: a TypeScript global's (#813), and a name that a generated file of the entity
 * itself imports.
 *
 * An entity's PascalCase name is emitted as a *type* (`export type Date = …`) in
 * every file that reads the entity. That binding shadows the lib global of the
 * same name for the whole file. Emitted code writes every other lib type as
 * `globalThis.<Name>`, but `Promise`, `Array` and `Date` appear in nearly every
 * emitted signature, so they are written bare, and an entity may not take them.
 *
 * `test/_emitted-name-hygiene.ts` allows exactly this list unqualified, so a
 * template that writes another bare lib type fails the lint until it is either
 * qualified or added here.
 *
 * Shipped with the package: imports only the naming rule, which imports nothing.
 */

import { camelCase } from '../config/file-naming.js';

/** A lib global that emitted code writes unqualified, so no entity may take its name. */
export interface ReservedTypeName {
  /** The TypeScript global, e.g. 'Date'. Always one PascalCase word (asserted by test). */
  readonly global: string;
  /** Completes "…which generated code ___." */
  readonly usedFor: string;
}

export const RESERVED_ENTITY_TYPE_NAMES: readonly ReservedTypeName[] = [
  { global: 'Promise', usedFor: 'uses in every async method signature' },
  { global: 'Array', usedFor: 'uses for every list result' },
  { global: 'Date', usedFor: 'uses for every date and timestamp column' },
];

/** The emitted type name for a snake_case definition name (same rule as entity-locals.js). */
export function generatedTypeName(snakeName: string): string {
  const camel = camelCase(snakeName);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

/** The reserved global this name would shadow, or null. */
export function reservedGlobalFor(snakeName: string): ReservedTypeName | null {
  const type = generatedTypeName(snakeName);
  return RESERVED_ENTITY_TYPE_NAMES.find((r) => r.global === type) ?? null;
}

export function reservedNameMessage(name: string, reserved: ReservedTypeName): string {
  return (
    `Entity name '${name}' is reserved: its generated type '${reserved.global}' would shadow ` +
    `the TypeScript global '${reserved.global}', which generated code ${reserved.usedFor}. ` +
    `Rename the entity.`
  );
}

/**
 * What the generated files of an entity import, by the file that does. An entity whose class or table has one of these
 * names would be declared beside the import of the same name, and the file wouldn't compile. All are rare as entities;
 * the likely ones (`post`, `query`, `base`) are imported under another name instead. `own-names.test.ts` finds a name
 * that is missing here, and one that nothing imports any more.
 */
const IMPORTED_TYPE_NAMES: Record<string, string> = {
  controller: `ApiBearerAuth ApiBody ApiOperation ApiParam ApiQuery ApiResponse ApiTags IncludeNotAllowedError JsonBodyGuard
    RuntimeIncludeQuery RuntimePage RuntimePublicRow SignedInGuard ZodValidationPipe`,
  repository: `BehaviorConfig ChangeById ColumnsOf CustomFieldStore DerivedColumn DrizzleClient DrizzleTx Flattened IncludeOf
    Inject Injectable IntegrationUpsertConfig KindImmutableError KindMismatchError ListOptions OutOfScopeWriteError PairWrite
    ReadOptions Relations ResultOf RowFilter RuntimeCustomFieldDescription RuntimeCustomFieldInputs RuntimeCustomFieldSearch
    RuntimeCustomFieldsFound RuntimeFieldsRead RuntimeIncludedOf RuntimeReadsCustomFields RuntimeWithCustomFields VersionSwap
    WithActor WithCommunication`,
  service: `AppPermission BadRequestError Optional RuntimeAccess RuntimeListQuery RuntimeRowFilter RuntimeSortTerm
    ServiceEventBus WithAnalytics`,
  table: 'AnyPgColumn InferSelectModel PgTableExtraConfigValue',
};
const IMPORTED_VALUE_NAMES: Record<string, string> = {
  table: 'boolean check date index integer jsonb numeric sql text timestamp unique uuid varchar',
  repository: 'and eq or',
  service: 'ilike',
};

const byName = (table: Record<string, string>): Map<string, string> =>
  new Map(Object.entries(table).flatMap(([file, names]) => names.split(/\s+/).map((name) => [name, file] as const)));

/** The class names, and the names of a table's export, that an entity can't have, each with the file that imports it. */
export const IMPORTED_NAMES = { types: byName(IMPORTED_TYPE_NAMES), values: byName(IMPORTED_VALUE_NAMES) } as const;

/** Why an entity can't be called this, or null: its class would have the name of something its own files import. */
export function importedTypeProblem(name: string): string | null {
  const type = generatedTypeName(name);
  if (type === 'T') return `Entity name '${name}' is taken: its columns' type would be 'TColumns', a type parameter of every generated repository. Rename the entity.`;
  const file = IMPORTED_NAMES.types.get(type);
  if (file === undefined) return null;
  return `Entity name '${name}' is taken: its class would be '${type}', which the generated ${file} file imports. Rename the entity.`;
}

/** The same for its plural, which its table is exported as. */
export function importedValueProblem(plural: string): string | null {
  const table = camelCase(plural);
  const file = IMPORTED_NAMES.values.get(table);
  if (file === undefined) return null;
  return `Plural '${plural}' is taken: the table would be exported as '${table}', which the generated ${file} file imports. Give the entity another \`plural:\`.`;
}
