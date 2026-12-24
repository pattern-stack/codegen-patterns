/**
 * What an answer holds (HTTP-1, `docs/specs/HTTP-1.md`): the columns its output schema has, and no other. Most reads ask
 * the database for those alone (`<Entity>Shapes.http`, an allowlisted include). A row that comes back whole, a write's, a
 * family child's or one with its custom fields, goes through here before it leaves, on a route and on a command.
 *
 * Framework-free. Generated code calls it only for an entity that keeps a column back.
 */
import type { z } from 'zod';

/** The part of a row that its output schema has. */
export type OutputOf<TRow, TOutput> = Pick<TRow, keyof TRow & keyof TOutput>;

/**
 * What an include adds to a row, each relation optional. A related row holds what that entity's own answer does, so a
 * column may be missing at any depth.
 */
export type IncludedOf<T> = T extends Date
  ? T
  : T extends readonly (infer TRow)[]
    ? IncludedOf<TRow>[]
    : T extends object
      ? { [K in keyof T]?: IncludedOf<T[K]> }
      : T;

/** Every relation some allowlisted include names. */
type IncludedKey<TInclude> = TInclude extends object ? keyof TInclude : never;

/** `OutputOf`, with the relations an include added to the row. */
type Picked<TRow, S extends z.ZodObject, TInclude> = Pick<TRow, keyof TRow & (keyof z.infer<S> | IncludedKey<TInclude>)>;

/**
 * `row` without the columns `schema` leaves out. `include`: the relations the request added, each already read with the
 * columns of its own answer.
 */
export function pickOutput<TRow extends object, S extends z.ZodObject, TInclude = never>(schema: S, row: TRow, include?: TInclude): Picked<TRow, S, TInclude> {
  const shown = new Set([...Object.keys(schema.shape), ...Object.keys(include ?? {})]);
  return Object.fromEntries(Object.entries(row).filter(([key]) => shown.has(key))) as Picked<TRow, S, TInclude>;
}

/** `pickOutput` over a page's rows. (A `Page`, by its shape: the vendored tree has that file under another name.) */
export function pickOutputPage<TRow extends object, TPage extends { items: TRow[] }, S extends z.ZodObject, TInclude = never>(
  schema: S,
  page: TPage & { items: TRow[] },
  include?: TInclude,
): Omit<TPage, 'items'> & { items: Picked<TRow, S, TInclude>[] } {
  return { ...page, items: page.items.map((row) => pickOutput(schema, row, include)) };
}
