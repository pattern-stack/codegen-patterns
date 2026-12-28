/**
 * Integration subsystem — integration-sink protocol (port)
 *
 * Write surface for the generic orchestrator. One per canonical entity type.
 *
 * **Shape contract:** the sink speaks the *canonical* `TCanonical` externally
 * — `findByExternalId` returns a canonical-shaped view of local state
 * (columns projected to canonical field names) so the differ compares
 * like-for-like against `Change.record` from the adapter. Internal DB
 * mapping (canonical → local write, EAV dual-write, FK resolution) stays
 * inside the sink implementation.
 *
 * The two writes take the runner's transaction, `tx`, last (SYNC-TX-1). A sink uses it for every statement: one that
 * takes another connection from the pool can wait for ever. Don't catch a database error on `tx`, unless the statement
 * stands in a transaction of its own on it (`tx.transaction`). A method that declares no `tx` still fits this port
 * (TypeScript can't demand it); its write is then not part of the record's transaction.
 */
import type { Found } from '../../base-classes/sink-delete';
import type { DrizzleTx } from '../../types/drizzle';
import type { Compares } from './integration-field-diff.protocol';

export interface IIntegrationSink<TCanonical> {
  /**
   * How each key of the record is compared with the local state: what this sink writes is compared, the rest is
   * `not_compared`. The differ reads it. A key the record has and this doesn't name is not compared, and
   * the log names it once a run.
   */
  readonly compares: Compares<TCanonical>;

  /**
   * Canonical-shaped view of local state, with whether the row is deleted and who deleted it (SYNC-DELETE-1), or `null`
   * when no local row exists. Called once per change to source the diff's "before" side.
   */
  findByExternalId(
    userId: string,
    externalId: string,
  ): Promise<Found<TCanonical> | null>;

  /**
   * Insert-or-update by `external_id`. Must:
   *   - write on `tx` when given one, the EAV dual-write included when the entity has `fields`
   *   - resolve FK references (e.g. `account_id` from `accountExternalId`)
   *     via a repository lookup
   *   - stamp `user_id` and `provider` from caller / context
   *   - tolerate re-entry (same record twice in a window = no-op)
   *
   * Returns the local row id and the canonical projection of the saved row
   * (so the orchestrator can record it on `integration_run_items.local_id`).
   *
   * `provider` is the adapter domain string (e.g. `'salesforce-crm'`,
   * `'hubspot-crm'`) persisted on the DB row. Passed from
   * `ExecuteIntegrationInput.provider`.
   */
  upsertByExternalId(
    userId: string,
    record: TCanonical,
    provider: string,
    tx?: DrizzleTx,
  ): Promise<{ id: string; saved: TCanonical }>;

  /**
   * The source deleted the record. Called when `Change.operation === 'deleted'`. What happens to the row is the
   * entity's `integration.sink.delete`. Returns `null` when no row changed (orchestrator records a no-op).
   */
  deleteByExternalId(
    userId: string,
    externalId: string,
    tx?: DrizzleTx,
  ): Promise<{ id: string } | null>;

  /**
   * When true, the orchestrator does NOT short-circuit on a `noop` diff — it
   * still calls upsertByExternalId so the sink can reproject side data (e.g.
   * EAV field_values) the differ doesn't see. Default false.
   */
  readonly reprojectsOnNoop?: boolean;
}
