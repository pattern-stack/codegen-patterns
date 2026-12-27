/**
 * A column name as the generated code names its property: `project_id` → `projectId`, `address_2` → `address_2`.
 *
 * The same rule as the generator's (`src/config/file-naming.ts` `camelCase`), which the runtime cannot import: only an
 * underscore before a lower-case letter is folded. The tables, DTOs and routes print their keys by it, so anything here
 * that names a property from a column must too. A test holds the two to the same answers.
 */
export function camelCase(column: string): string {
  return column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}
