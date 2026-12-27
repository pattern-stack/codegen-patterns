/**
 * The generated schema modules, by name (SCHEMA-1, #348), all in `paths.generated`: one owner for the names, because the
 * barrels, `project init`, the relations manifest and the semantic model each write or import one.
 */

/** Every table the app has: drizzle-kit's entry point, and what app code imports from. */
export const SCHEMA_MODULE = 'schema';
/** Every entity's and junction's table. The relations manifest enumerates it, so a subsystem's table must not be in it. */
export const ENTITIES_SCHEMA_MODULE = 'entities-schema';
/** Every installed subsystem's tables. */
export const SUBSYSTEMS_SCHEMA_MODULE = 'subsystems-schema';
