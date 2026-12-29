/**
 * What an answer holds (HTTP-1, `docs/specs/HTTP-1.md`): the columns its output schema has, and no other. The service's
 * `get` and `page`, and an allowlisted include, ask the database for those alone (`<Entity>Shapes.http`). Every other row
 * (a write's, a family child's, one with its custom fields, a `findById`, a `list`) goes through `public<Entity>` before
 * it leaves: the generated `<generated>/public.ts` holds one table of what each entity shows, and calls `publicRow`.
 *
 * Framework-free.
 */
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

/** What each entity shows of a row: its public columns, and the entity each relation a row may hold leads to. */
export type PublicRowTable = {
  readonly [entity: string]: {
    readonly columns: { readonly [column: string]: true };
    readonly relations: { readonly [relation: string]: string };
  };
};

/**
 * The row of entity `E` as it may leave: its public columns, each related row with its own entity's, `null` as `null`,
 * a list mapped. A key the table doesn't name is gone.
 */
export type PublicRow<T extends PublicRowTable, E extends keyof T, TRow> = TRow extends readonly (infer TItem)[]
  ? PublicRow<T, E, TItem>[]
  : TRow extends Date
    ? TRow
    : TRow extends object
      ? {
          [K in keyof TRow as K extends keyof T[E]['columns'] | keyof T[E]['relations'] ? K : never]: K extends keyof T[E]['relations']
            ? PublicRow<T, T[E]['relations'][K] & keyof T, TRow[K]>
            : TRow[K];
        }
      : TRow;

/** `row` as `PublicRow` types it. */
export function publicRow<T extends PublicRowTable, E extends keyof T & string, TRow>(table: T, entity: E, row: TRow): PublicRow<T, E, TRow> {
  return kept(table, entity, row) as PublicRow<T, E, TRow>;
}

function kept(table: PublicRowTable, entity: string, row: unknown): unknown {
  if (Array.isArray(row)) return row.map((item) => kept(table, entity, item));
  if (row === null || typeof row !== 'object') return row;
  const { columns, relations } = table[entity]!;
  return Object.fromEntries(
    Object.entries(row).flatMap(([key, value]) => {
      if (Object.hasOwn(relations, key)) return [[key, kept(table, relations[key]!, value)]];
      return Object.hasOwn(columns, key) ? [[key, value]] : [];
    }),
  );
}

/** A page with each of its items as `keep` gives it. (A `Page`, by its shape: the vendored tree has that file under another name.) */
export function publicPage<TItem, TPage extends { items: TItem[] }, TKept>(
  page: TPage & { items: TItem[] },
  keep: (items: TItem[]) => TKept,
): Omit<TPage, 'items'> & { items: TKept } {
  return { ...page, items: keep(page.items) };
}
