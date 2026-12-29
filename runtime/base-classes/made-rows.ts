/**
 * The rows a service's create made, by the transaction it made them on (PART-4). A part saved in its owner's create
 * (`createWithOwner`) takes only such a row: nothing else shows that the owner is being created, and adding a part to
 * an owner that is already there asks for its `update`.
 *
 * Weak on both keys, so the record keeps neither a transaction nor a row alive.
 */

interface Made {
  readonly entity: string;
  readonly id: string;
}

const made = new WeakMap<object, WeakMap<object, Made>>();

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

/** `row`, the object the create hands back, is a new `entity` on `tx`. */
export function rememberMadeRow(tx: unknown, row: unknown, entity: string): void {
  if (!isObject(tx) || !isObject(row)) return;
  let rows = made.get(tx);
  if (!rows) made.set(tx, (rows = new WeakMap()));
  rows.set(row, { entity, id: (row as { id: string }).id });
}

/** The id `row` was made with, when it is the very object an `entity`'s create returned on `tx`. */
export function madeRowId(tx: unknown, row: unknown, entity: string): string | undefined {
  if (!isObject(tx) || !isObject(row)) return undefined;
  const found = made.get(tx)?.get(row);
  return found?.entity === entity ? found.id : undefined;
}
