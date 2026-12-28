/**
 * How a source says a record was deleted (SYNC-DELETE-1): `deleted: true` on a ref or on what a callback yields, or an
 * `isDeleted` that answers `true` of a record that came whole.
 *
 * A delete is only ever what a source says outright. A `deleted` that is not `true`, `false` or left out, an `isDeleted`
 * that answers anything but `true` or `false`, a promise too, and one that throws are that record's error, so nothing is
 * written for it.
 */
export interface DeletedMark<T> {
  /** `true`: the source deleted this record. Asked for every record the callback yields. */
  isDeleted?(record: T): boolean;
}

export type Mark = { readonly deleted: boolean } | { readonly error: unknown };

const NOT_DELETED: Mark = { deleted: false };

export function markOf<T>(callback: DeletedMark<T>, record: T, source: string): Mark {
  if (callback.isDeleted === undefined) return NOT_DELETED;
  try {
    const answer: unknown = callback.isDeleted(record);
    if (answer === true || answer === false) return { deleted: answer };
    return { error: new Error(`${source}: isDeleted answered ${whatItIs(answer)}, and has to answer true or false`) };
  } catch (error) {
    return { error };
  }
}

/** The error of a `deleted` that is neither a boolean nor left out, `undefined` when it is one of those. */
export function badDeleted(deleted: unknown, externalId: string, source: string): Error | undefined {
  if (deleted === true || deleted === false || deleted === undefined) return undefined;
  return new Error(`${source}: \`deleted\` of '${externalId}' is ${whatItIs(deleted)}, and has to be true, false or left out`);
}

function whatItIs(value: unknown): string {
  if (typeof (value as PromiseLike<unknown> | null | undefined)?.then === 'function') {
    // It is not waited for, and if it rejects, nothing else would hear of it.
    (value as PromiseLike<unknown>).then(undefined, () => {});
    return 'a promise';
  }
  return value === null ? 'null' : typeof value;
}
