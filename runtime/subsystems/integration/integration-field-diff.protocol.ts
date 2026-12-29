/**
 * Integration subsystem — field-diff protocol (port)
 *
 * `IFieldDiffer<T>` is the pluggable differ seam. The default implementation
 * (`DeepEqualDiffer`) compares what the sink says it writes (`Compares`).
 *
 * `FieldDiffSchema` is the structural enforcement of the `changed_fields`
 * column per ADR-0003 — enforced at write time by the recorder service so
 * consumers can rely on the shape in downstream queries.
 */
import { z } from 'zod';
import { isEncrypted } from '../../base-classes/encrypted';

// ============================================================================
// FieldDiff shape — the ADR-0003 contract
// ============================================================================

/**
 * Structured per-field change. Enforced shape for `integration_run_items.changed_fields`.
 *
 * `created` items set `from: null, to: <value>` for every non-null field.
 * `deleted` items set `from: <value>, to: null`.
 * `noop` items carry `{}`.
 */
// `.optional()`: a side may be absent, as it may be after a jsonb round trip (`JSON.stringify` drops an `undefined`).
// Zod 3 read a `z.unknown()` key as optional; Zod 4 requires it unless it says `.optional()` (ZOD-1).
export const FieldDiffValueSchema = z.object({
  from: z.unknown().optional(),
  to: z.unknown().optional(),
});

export const FieldDiffSchema = z.record(z.string(), FieldDiffValueSchema);

export type FieldDiffValue = z.infer<typeof FieldDiffValueSchema>;
export type FieldDiff = z.infer<typeof FieldDiffSchema>;

/**
 * A diff as a change event carries it: without the encrypted columns (USER-1), because an event is stored and goes to everything
 * that listens. A field goes by its name, in either casing, so one the entity's YAML doesn't have is left out too. `plain`: the
 * fields named like one whose column can't hold a ciphertext (`is_encrypted`, a boolean).
 */
export function withoutEncrypted(diff: Record<string, unknown>, plain: readonly string[] = []): Record<string, unknown> {
  return Object.fromEntries(Object.entries(diff).filter(([field]) => plain.includes(field) || !isEncrypted(field, 'string')));
}

/** Result of comparing a new record against its existing local state. */
export type DiffResult = FieldDiff | 'noop';

// ============================================================================
// IFieldDiffer
// ============================================================================

/**
 * How one key of the synced record is compared: a row of `COMPARISONS` (`deep-equal.differ.ts`).
 * `not_compared`: the column isn't written from the record.
 */
export type Comparison =
  | 'value'
  | 'text'
  | 'boolean'
  | 'moment'
  | 'decimal'
  | 'json'
  | 'uuid'
  | 'parent_id'
  | 'if_empty'
  | 'not_compared';

/** A comparison for every key of the record `T`, also one that isn't compared. */
export type Compares<T> = { readonly [K in keyof Required<T>]: Comparison };

/** Pluggable differ. The default is `DeepEqualDiffer<T>`. */
export interface IFieldDiffer<T> {
  /**
   * @param existing — current local state, or `null` when the record is new
   * @param incoming — the canonical record coming from the adapter
   * @param compares — the sink's comparison for each key of the record
   * @returns for a new record a map, possibly empty, never `'noop'`
   */
  diff(existing: T | null, incoming: T, compares: Compares<T>): DiffResult;
}
