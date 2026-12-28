/**
 * IntegrationRunner — the generic integration orchestrator (SYNC-5), without a framework (S-3).
 *
 * Nest's `ExecuteIntegrationUseCase` (`execute-integration.use-case.ts`) is this class under DI tokens; a
 * pattern-stack app constructs it directly, with its parts in one object.
 *
 * One class. Reused across every `(provider, detection-mode, canonical-entity)`
 * tuple. Parameterized over `T` so canonical records stay typed end-to-end.
 *
 * A run is the app's own work: everything below happens as `system`, in the run's tenant, whoever started it
 * (ACCESS-2b-1). With nobody signed in, the start names the tenant or is refused (`tenantOfStart`).
 *
 * Flow per run:
 *
 *   1. `recorder.startRun(...)` — claims the subscription and opens an `integration_runs` row in 'running' with a
 *      lease, and reads the cursor, all in one transaction (SYNC-LOCK-1). A second run of the subscription is refused
 *      (`IntegrationAlreadyRunningError`). The lease is renewed while the run goes on; a run that loses it writes
 *      nothing more and throws `IntegrationRunLostError`.
 *   2. for each change yielded by `source.listChanges(subscription, cursorBefore)`:
 *        a. the existing row is read and compared. An unchanged record opens no transaction: one noop audit row.
 *        b. otherwise one transaction (SYNC-TX-1), in this order: the sink's write, the change event, the audit row.
 *           All three are there, or none. A sink whose method takes no `tx` is called before it opens.
 *        c. an error that isn't the record's own (`isPassing`) is tried once more from the read; then the run stops
 *           before that record, which gets no audit row. A record's own error is rolled back, logged `failed` on its
 *           own, and does NOT abort the run. An error about who is asking (`saysNonRetryable`) stops the run at once.
 *        d. settle the item's cursor (`RunCursor`).
 *   3. `recorder.completeRun(...)` closes the run and, when at least one item was processed, saves the cursor
 *      (`cursors.put`) in the same transaction, so a run that lost its lease never moves it (SYNC-LOCK-1).
 *      The cursor never passes an item the run had no right to skip
 *      (CURSOR-1): it stops before the record the run stopped at, and when every item
 *      failed it stays where it was. An item that failed beside others that
 *      were processed is passed over, and counted (`recordsPassedOver`). When
 *      the source iterator throws (auth expiry, network error), it stops before
 *      the last time settled, which an unread item may share (SYNC-TX-1).
 *   4. Every run that keeps its lease is closed.
 *
 * `app.stop()` (SYNC-LOCK-1, `RunsInHand`): the record in hand finishes, and the run ends before the next one, `failed`,
 * "stopped: the app is stopping", with the cursor a broken source gets. From then on `execute` refuses a new run
 * (`AppIsStoppingError`).
 *
 * Only a change that says `deleted` deletes a row. A record the source did not send is not one, whatever the run found.
 * A source that lost its position and reads everything again says so (`positionLost`): the first reason is logged and on
 * the result, and nothing is cleared for it.
 *
 * Loopback suppression — when a consumer's writes echo back on the next
 * inbound poll/CDC/webhook — is composed into the source's middleware
 * chain via `createLoopbackMiddleware(store)` (#226-5 / ADR-033). The
 * orchestrator no longer special-cases echoes: middleware drops them
 * before they reach this loop. Consumers that don't have outbound
 * writeback paths simply omit the middleware.
 *
 * ## Generics
 *
 * - `T` = canonical record shape from the adapter side. Same `T` flows
 *   through `IChangeSource<T>`, `IFieldDiffer<T>`, `IIntegrationSink<T>`.
 *
 * ## No CRM bleed
 *
 * Per the SYNC-5 issue's extraction notes (HS-9 finding), this orchestrator
 * is strictly provider-agnostic:
 *   - `entityType` is `string` throughout; no `'opportunity' | 'account' | ...`
 *     narrowing leaks into the use case
 *   - the upstream consumer's `IntegrationRunRecorderService` class injection replaced with the
 *     `IIntegrationRunRecorder` protocol (backend lands in SYNC-4)
 */
import type { GrantResolver } from '../../access/grant-resolver';
import type { DeletedBy } from '../../base-classes/sink-delete';
import { systemActor, tenantOfStart } from '../../base-classes/tenant-context';
import { saysNonRetryable } from '../../errors';
import { failureReason, failureText, sqlStateOf, storableText, storableValue } from '../../failure-reason';
import { triesOf } from '../../given-up';
import { rowFor } from '../../keyed-row';
import { createLogger } from '../../logger';
import { isPassing, type FailureFrom } from '../../passing-error';
import type { DrizzleTx } from '../../types/drizzle';
import type { IChangeSource, Change, ChangeRunContext } from './integration-change-source.protocol';
import type { ICursorStore } from './integration-cursor-store.protocol';
import type { Comparison, IFieldDiffer, FieldDiff } from './integration-field-diff.protocol';
import { COMPARISONS } from './deep-equal.differ';
import type { IIntegrationSink } from './integration-sink.protocol';
import type { CompleteRunInput, IIntegrationRunRecorder } from './integration-run-recorder.protocol';
import type {
  IIntegrationChangeEmitter,
  IntegrationChangeAction,
} from './integration-change-emitter.protocol';
import { AppIsStoppingError, IntegrationRunLostError, SinkComparesError, assertTenantId } from './integration-errors';
import { RunLease, SILENT_SOURCE_MINUTES } from './run-lease';
import { RunCursor, type RunPosition } from './run-cursor';
import type { RunsInHand } from './runs-in-hand';
import { crashLine } from '../../database-steps';

/** What a row's `error` column, the run's and a log line keep of an error. */
const ERROR_MAX_LENGTH = 2000;

/** What the row of a run that `app.stop()` ended says. */
const STOPPED_BY_THE_APP = 'stopped: the app is stopping';

/** Postgres's words and code, without the value it refused and without the statement (SYNC-TX-1). */
const reasonOf = (err: unknown): string => storableText(failureReason(err, { named: false }), ERROR_MAX_LENGTH);

// ============================================================================
// Inputs + result
// ============================================================================

export interface ExecuteIntegrationInput<T> {
  /** The subscription whose cursor/identity frames this run. */
  readonly subscription: {
    readonly id: string;
    readonly domain: string; // entityType — used on audit rows
    readonly externalRef?: string | null;
  };
  /** Whose rows the sink writes. Not who the run acts as: that is `system`. */
  readonly userId: string;
  /** Provider label persisted on saved rows, e.g. `'salesforce-crm'`. */
  readonly provider: string;
  /** Run direction — almost always `'inbound'`. Reserved for writeback. */
  readonly direction: 'inbound' | 'outbound';
  /** Detection mode — maps 1:1 to `integration_runs.action`. */
  readonly action: 'poll' | 'cdc' | 'webhook' | 'manual' | 'writeback';
  /**
   * The tenant the run works in, `null` for rows that belong to none. Left out: the tenant of whoever started it. With
   * nobody signed in (a webhook, a script) it has to be given, or the run is refused: it does what `system` may do.
   */
  readonly tenantId?: string | null;
  /**
   * Optional override — a specific change source for this run when
   * the runner's source is not the one to use (e.g. manual backfill with
   * a custom cursor). Defaults to the runner's own `source`.
   */
  readonly sourceOverride?: IChangeSource<T>;
}

export interface ExecuteIntegrationResult {
  readonly runId: string;
  readonly status: 'success' | 'no_changes' | 'failed';
  readonly recordsFound: number;
  readonly recordsProcessed: number;
  readonly recordsFailed: number;
  /** The failed records the saved cursor is now past, so the next run won't see them again. 0 when it didn't move. */
  readonly recordsPassedOver: number;
  readonly cursorBefore: unknown | null;
  readonly cursorAfter: unknown | null;
  readonly durationMs: number;
  readonly error?: string | null;
  /** Why the source lost its position and read everything again, the first reason it gave. `null` when it didn't. */
  readonly positionLost: string | null;
}

/** What the sink's write did with a record: what its audit row says, and the event it is, if any. */
interface Written {
  readonly localId: string | null;
  readonly operation: 'created' | 'updated' | 'deleted' | 'noop';
  readonly changedFields: FieldDiff;
  readonly event: IntegrationChangeAction | null;
}

/** Where one try of a record got to. */
interface Reached {
  from: FailureFrom;
  /** Everything in the transaction was done, so what is left is its commit. */
  committing: boolean;
}

/** What a sink with no `tx` has written and committed for the record in hand: the next try does not write it again. */
interface Kept {
  written?: Written;
}

/** Why `tryChange` gave a record up. */
interface Failure {
  readonly error: unknown;
  /** Nothing says it is the record's doing. */
  readonly passing: boolean;
  /** A sink with no `tx` kept the row, and its event was not published. */
  readonly rowWithoutEvent: boolean;
}

/** A change that carries the record. */
type RecordChange<T> = Extract<Change<T>, { operation: 'created' | 'updated' }>;

/** Why an external id names no record, or `null` when it does. A source is someone else's code: its type is not asked. */
function unusableId(id: unknown): string | null {
  if (id === null || id === undefined) return `it is ${String(id)}`;
  if (String(id) === '') return 'it is empty';
  return String(id).includes('\u0000') ? 'it has a NUL character' : null;
}

/** What the log calls a record that came with no external id at all. */
const NO_ID = '(no id)';

/** The failure of a record with no usable external id: its own, so the run passes it over. `previous` says where to look. */
function unnamed(why: string, previous: string | null): Failure {
  const where = previous === null ? 'the first of the run' : `the one after '${previous}'`;
  return { error: new Error(`the source sent a record with no usable external id (${why}): ${where}`), passing: false, rowWithoutEvent: false };
}

/** The log row of a record that failed could not be written, so the run stops: a record must not go missing in silence. */
class LogRowError extends Error {
  constructor(externalId: string, cause: unknown) {
    super(`the log row of record '${externalId}' could not be written: ${failureText(cause, { named: false })}`, { cause });
  }
}

/** The sink's write for one record. */
interface RowWrite {
  /** False for a method that declares no `tx`: called inside, it would take a second connection while one is held. */
  readonly takesTx: boolean;
  readonly row: (tx?: DrizzleTx) => Promise<Written>;
}

/**
 * The sink's writes, and the parameters each has before `tx`. A method with no parameters at all (`...args`: a wrapper,
 * a test double) counts as taking it.
 */
const SINK_WRITES = { upsertByExternalId: 3, deleteByExternalId: 2 } as const;

/**
 * What a change that is read again means for a row that is deleted, by who deleted it (SYNC-DELETE-1). What the source
 * deleted comes back with the record; what a person deleted stays deleted, its columns kept up to date and no event sent.
 */
const DELETED_BY = {
  source: { comesBack: true, sendsEvent: true },
  person: { comesBack: false, sendsEvent: false },
} as const satisfies Record<DeletedBy, { readonly comesBack: boolean; readonly sendsEvent: boolean }>;

/** A row that is not deleted: there is nothing to come back, and its change is told like any other. */
const NOT_DELETED = { comesBack: false, sendsEvent: true } as const;

/** Refused before a run exists: found at a record, it would fail that one and every one after it. */
function assertCompares<T>(sink: IIntegrationSink<T>): void {
  const name = sink.constructor.name;
  const compares: unknown = sink.compares;
  if (typeof compares !== 'object' || compares === null) throw new SinkComparesError(name);
  for (const [key, word] of Object.entries(compares)) {
    if (!Object.hasOwn(COMPARISONS, String(word))) throw new SinkComparesError(name, key, word);
  }
}

// ============================================================================
// IntegrationRunner
// ============================================================================

/** What a run is made of. The substrate (access, cursors, differ, recorder, multiTenant) is the `integration` system's. */
export interface IntegrationRunnerParts<T> {
  /** The app's access step: what `system` holds. */
  readonly access: GrantResolver;
  readonly source: IChangeSource<T>;
  readonly cursors: ICursorStore;
  readonly differ: IFieldDiffer<T>;
  readonly sink: IIntegrationSink<T>;
  readonly recorder: IIntegrationRunRecorder;
  /** The app's runs in hand, which stopping it ends. */
  readonly runs: RunsInHand;
  /** Defaults to false. */
  readonly multiTenant?: boolean;
  /**
   * A run whose source has given nothing for this long stops renewing its lease, and the next start of its subscription
   * takes over (`integration.silent_source_minutes`). Defaults to 15.
   */
  readonly silentSourceMinutes?: number;
  /**
   * EMIT-CHANGES seam — optional post-upsert domain-event emitter, given only for an entity that opts into
   * `integration.sink.emit_changes: true`. None (the default) ⇒ no events published.
   */
  readonly emitter?: IIntegrationChangeEmitter | null;
}

/**
 * The substrate every run shares (S-3): the parts the `integration` system holds (the access step, the cursor store, the
 * run recorder, the runs in hand, the default differ, the multi-tenant flag, the silence a source may keep). A runner adds
 * its source and sink:
 * `new IntegrationRunner({ ...substrate, source, sink })`.
 */
export type IntegrationSubstrate = Pick<IntegrationRunnerParts<object>, 'access' | 'cursors' | 'recorder' | 'differ' | 'runs'> & {
  readonly multiTenant: boolean;
  readonly silentSourceMinutes?: number;
};

export class IntegrationRunner<T> {
  private readonly logger = createLogger(this.constructor.name);
  private readonly access: GrantResolver;
  private readonly source: IChangeSource<T>;
  private readonly cursors: ICursorStore;
  private readonly differ: IFieldDiffer<T>;
  private readonly sink: IIntegrationSink<T>;
  private readonly recorder: IIntegrationRunRecorder;
  private readonly runs: RunsInHand;
  private readonly multiTenant: boolean;
  private readonly silentSourceMinutes: number;
  private readonly emitter: IIntegrationChangeEmitter | null;
  private readonly takesTx: Readonly<Record<keyof typeof SINK_WRITES, boolean>>;

  constructor(parts: IntegrationRunnerParts<T>) {
    this.access = parts.access;
    this.source = parts.source;
    this.cursors = parts.cursors;
    this.differ = parts.differ;
    this.sink = parts.sink;
    assertCompares(this.sink);
    this.recorder = parts.recorder;
    this.runs = parts.runs;
    this.multiTenant = parts.multiTenant ?? false;
    this.silentSourceMinutes = parts.silentSourceMinutes ?? SILENT_SOURCE_MINUTES;
    this.emitter = parts.emitter ?? null;
    this.takesTx = {
      upsertByExternalId: this.readTakesTx('upsertByExternalId'),
      deleteByExternalId: this.readTakesTx('deleteByExternalId'),
    };
  }

  /**
   * Tells of the keys a record has and `compares` doesn't name, each once a run (`told`). An adapter may give more than
   * the sink writes, as one of a surface package does with its whole record; but if the sink does write the key, a change
   * in it alone is lost, so it is never passed over in silence.
   */
  private tellUnnamed(input: ExecuteIntegrationInput<T>, record: T, told: Set<string>): void {
    const given = (record ?? {}) as Record<string, unknown>;
    const compares: Readonly<Record<string, Comparison>> = this.sink.compares;
    const fresh = Object.keys(given).filter((key) => given[key] !== undefined && !told.has(key) && !Object.hasOwn(compares, key));
    if (fresh.length === 0) return;
    for (const key of fresh) told.add(key);
    const sink = this.sink.constructor.name;
    // A column the record has no key for stays empty. It may be there by another name (`startsAt`, `startAt`).
    const without = Object.keys(compares).filter((key) => compares[key] !== 'not_compared' && compares[key] !== 'if_empty' && given[key] === undefined);
    // `accountExternalId`, where the sink has `accountId`: the row's synced parent, which a generated sink doesn't hand on.
    const parents = fresh.filter((key) => key.endsWith('ExternalId') && Object.hasOwn(compares, key.replace(/ExternalId$/, 'Id')));
    this.logger.warn(
      [
        `not in ${sink}'s \`compares\`: ${fresh.join(', ')}. A change in these alone is not noticed: subscription=${input.subscription.id}.`,
        `Name each there: how it is compared if ${sink} writes it, \`not_compared\` if it doesn't.`,
        ...(without.length === 0 ? [] : [`${sink} writes ${without.join(', ')}, which the record doesn't have: is it there by another name?`]),
        ...(parents.length === 0 ? [] : [`${parents.join(', ')}: the row's parent, which stays empty until \`buildWrite\` hands it on.`]),
      ].join(' '),
    );
  }

  private readTakesTx(method: keyof typeof SINK_WRITES): boolean {
    const { length } = this.sink[method];
    const takes = length === 0 || length > SINK_WRITES[method];
    if (!takes) {
      this.logger.warn(
        `${this.sink.constructor.name}.${method} takes no \`tx\`: its row is written before the log row and the event, and can be kept without them.`,
      );
    }
    return takes;
  }

  async execute(input: ExecuteIntegrationInput<T>): Promise<ExecuteIntegrationResult> {
    // Whose run it is, once: a job's step hands on its own run's `tenantId`, whose two words aren't a tenant's id.
    // With nobody signed in it has to be named, as a job's start does.
    const actor = systemActor(
      tenantOfStart({
        asked: input.tenantId,
        what: `the integration run of subscription '${input.subscription.id}'`,
        write: (it) => `execute({ …, ${it} })`,
        tenants: this.access.tenants,
      }),
    );
    const { tenantId } = actor;
    // Defense-in-depth tenancy guard — fire BEFORE startRun so a rejected
    // input never leaves a dangling `status=running` row. Backends also
    // enforce (SYNC-4), but failing fast at the orchestrator boundary is
    // cheaper for observability, metrics, and manual cleanup.
    assertTenantId(tenantId, {
      multiTenant: this.multiTenant,
      operation: 'execute',
    });
    return this.runs.hold(input.subscription.id, () => this.access.runAs(actor, () => this.run({ ...input, tenantId })));
  }

  private async run(input: ExecuteIntegrationInput<T>): Promise<ExecuteIntegrationResult> {
    const startedAt = Date.now();
    const subscriptionId = input.subscription.id;
    // The claim (SYNC-LOCK-1). The cursor is read inside it: read before, a run that ends in between would be read again.
    const { id: runId, cursorBefore } = await this.recorder.startRun(
      { subscriptionId, direction: input.direction, action: input.action, tenantId: input.tenantId },
      (tx) => this.cursors.get(subscriptionId, input.tenantId, { tx }),
    );
    const lease = new RunLease({
      renew: () => this.recorder.renewRun(runId),
      silentSourceMinutes: this.silentSourceMinutes,
      onFailure: (err) =>
        this.logger.warn(`integration run ${runId} could not renew its lease: subscription=${subscriptionId}: ${reasonOf(err)}`),
      onSilent: () =>
        this.logger.error(
          `integration run ${runId} stops renewing its lease: its source has given nothing for ${this.silentSourceMinutes} minutes: subscription=${subscriptionId}. ` +
            'The next run of the subscription takes over.',
        ),
    });
    try {
      return await this.held(input, { runId, cursorBefore, startedAt, lease });
    } catch (err) {
      if (err instanceof IntegrationRunLostError) this.logger.error(`${err.message}: subscription=${subscriptionId}`);
      throw err;
    } finally {
      lease.stop();
    }
  }

  /** The run once its subscription is claimed. `IntegrationRunLostError` leaves it, and then nothing more is written. */
  private async held(
    input: ExecuteIntegrationInput<T>,
    run: { readonly runId: string; readonly cursorBefore: unknown | null; readonly startedAt: number; readonly lease: RunLease },
  ): Promise<ExecuteIntegrationResult> {
    const { runId, cursorBefore, startedAt, lease } = run;
    const source = input.sourceOverride ?? this.source;

    let recordsFound = 0;
    let recordsProcessed = 0;
    let recordsFailed = 0;
    const cursor = new RunCursor(cursorBefore);
    /** The change the run stopped at: the cursor stays before it. */
    let stoppedAt: Change<T> | null = null;
    let runError: string | null = null;
    /** The source (or the log) threw, or the app is stopping: the run does not know what comes next. */
    let broken = false;
    /** `app.stop()` ended the run before the source did. */
    let halted = false;
    let status: 'success' | 'no_changes' | 'failed' = 'no_changes';
    let positionLost: string | null = null;
    const toSource: ChangeRunContext = {
      positionLost: (why) => {
        if (positionLost !== null) return;
        positionLost = storableText(String(why) || 'the source gave no reason', ERROR_MAX_LENGTH);
        this.logger.warn(
          `the source lost its position (${positionLost}), so everything is read again: subscription=${input.subscription.id}.`,
        );
      },
    };

    try {
      let previous: string | null = null;
      const told = new Set<string>();
      // Asked between the claim and here: the source isn't asked at all.
      halted = this.runs.asked;
      for await (const change of halted ? [] : source.listChanges(input.subscription, cursorBefore, toSource)) {
        lease.heard();
        if (lease.lost) throw new IntegrationRunLostError(runId);
        // Asked while the run waited for its source: this record is left for the next run.
        if (this.runs.asked) {
          halted = true;
          break;
        }
        recordsFound++;
        if (change.operation === 'created' || change.operation === 'updated') this.tellUnnamed(input, change.record, told);

        // A record nobody can name is never written. Its log row says where it stood, under an id that can be stored.
        const unusable = unusableId(change.externalId);
        const loggedAs = unusable === null ? change.externalId : storableText(String(change.externalId ?? ''), ERROR_MAX_LENGTH) || NO_ID;

        let outcome: 'processed' | 'failed' = 'processed';
        const failure = unusable === null ? await this.tryChange(runId, input, change) : unnamed(unusable, previous);
        previous = loggedAs;
        if (failure === null) {
          recordsProcessed++;
        } else if (failure.passing) {
          // Nothing was decided about this record: no audit row, and it isn't counted as failed.
          stoppedAt = change;
          const kept = failure.rowWithoutEvent ? '. Its row is written and its event is not' : '';
          runError = `stopped before record '${change.externalId}': ${reasonOf(failure.error)}${kept}`;
          this.logger.error(
            `integration run stopped: subscription=${input.subscription.id} entity=${input.subscription.domain}: ${runError}`,
          );
          break;
        } else {
          outcome = 'failed';
          recordsFailed++;
          const message = reasonOf(failure.error);
          this.logger.warn(
            `integration item failed: subscription=${input.subscription.id} externalId=${loggedAs}: ${message}`,
          );
          try {
            await this.recorder.recordItem({
              integrationRunId: runId,
              entityType: input.subscription.domain,
              externalId: loggedAs,
              operation: change.operation === 'deleted' ? 'deleted' : 'updated',
              status: 'failed',
              changedFields: {},
              error: message,
              tenantId: input.tenantId,
            });
          } catch (err) {
            if (err instanceof IntegrationRunLostError) throw err;
            throw new LogRowError(loggedAs, err);
          }
          if (saysNonRetryable(failure.error)) {
            stoppedAt = change;
            runError = `stopped at record '${change.externalId}': ${message}`;
            break;
          }
        }
        cursor.settle(change.cursor, outcome);
        // Asked during the record: the source isn't asked for another one.
        if (this.runs.asked) {
          halted = true;
          break;
        }
      }

      if (halted) {
        status = 'failed';
        broken = true;
        runError = STOPPED_BY_THE_APP;
        this.logger.warn(`integration run ${runId} ${STOPPED_BY_THE_APP}: subscription=${input.subscription.id}`);
      } else if (stoppedAt !== null) {
        status = 'failed';
      } else if (recordsFailed > 0 && recordsProcessed === 0 && recordsFound > 0) {
        // Every record we saw failed — call the run a failure, not a
        // success. Partial success (some processed, some failed) still
        // counts as 'success', and the cursor advances past the failures.
        status = 'failed';
        runError = `all ${recordsFailed} records failed`;
      } else if (recordsFound === 0) {
        status = 'no_changes';
      } else {
        status = 'success';
      }
    } catch (err) {
      if (err instanceof IntegrationRunLostError) throw err;
      // The source iterator (or the log) threw. A record that was never read may share the last time settled, so the
      // run saves the position before that time (below), and the next one reads those records again.
      status = 'failed';
      broken = true;
      runError = reasonOf(err);
      const what = err instanceof LogRowError ? 'log' : 'source';
      this.logger.error(crashLine(`integration ${what} failed: subscription=${input.subscription.id}`, err));
    }

    // The cursor is saved only when the run processed something and the position moved: with nothing processed, the next
    // run reads every item again.
    const reached = stoppedAt !== null ? cursor.before(stoppedAt.cursor) : broken ? cursor.beforeLatest : cursor.position;
    let saved: RunPosition = { cursor: cursorBefore, passedOver: 0 };
    let durationMs = 0;
    const closing = (cursorAfter: unknown): CompleteRunInput => {
      durationMs = Date.now() - startedAt;
      return { status, recordsFound, recordsProcessed, cursorAfter, durationMs, error: runError, positionLost };
    };

    if (recordsProcessed === 0 || reached.cursor === cursorBefore) {
      await this.recorder.completeRun(runId, closing(cursorBefore));
    } else {
      // The close and the cursor in one transaction (SYNC-LOCK-1): a run that lost its lease moves neither.
      const failed: { save?: unknown } = {};
      try {
        await this.recorder.completeRun(runId, closing(reached.cursor), async (tx) => {
          try {
            await this.cursors.put(input.subscription.id, reached.cursor, input.tenantId, tx);
          } catch (err) {
            failed.save = err;
            throw err;
          }
        });
        saved = reached;
        if (saved.passedOver > 0) {
          this.logger.warn(
            `integration run ${runId} passed over ${saved.passedOver} of ${recordsFound} records: subscription=${input.subscription.id}. ` +
              "Each one's error is on its row, and the next run will not read it again.",
          );
        }
      } catch (err) {
        if (failed.save === undefined) throw err;
        const message = reasonOf(failed.save);
        this.logger.error(crashLine(`cursor put failed: subscription=${input.subscription.id}`, failed.save));
        if (status !== 'failed') {
          status = 'failed';
          runError = `cursor put failed: ${message}`;
        }
        // The save rolled the close back with it, so the run is closed on its own.
        await this.recorder.completeRun(runId, closing(cursorBefore));
      }
    }

    // The run is closed and its cursor saved. Its caller learns of the stop as it would of a refused start, so that a
    // job, a request and a webhook all take it as "again, elsewhere" and not as a sync that failed.
    if (halted) throw new AppIsStoppingError(input.subscription.id, runId);

    return {
      runId,
      status,
      recordsFound,
      recordsProcessed,
      recordsFailed,
      recordsPassedOver: saved.passedOver,
      cursorBefore,
      cursorAfter: saved.cursor,
      durationMs,
      error: runError,
      positionLost,
    };
  }

  /**
   * One record's write, tried again once from the read when the error isn't the record's own. `null`: it is written.
   *
   * A sink with no `tx` has committed its row before the rest: the next try keeps that write and runs the transaction
   * alone, so that the event still says what happened. Not after a commit whose answer was lost, when the event may be
   * there already: then the record is read again.
   */
  private async tryChange(runId: string, input: ExecuteIntegrationInput<T>, change: Change<T>): Promise<Failure | null> {
    // The source could not say what it is: the record's own failure, so nothing is written for it and the run goes on.
    if (change.operation === 'unread') return { error: change.error, passing: false, rowWithoutEvent: false };
    const kept: Kept = {};
    for (let tried = 1; ; tried++) {
      const at: Reached = { from: 'work', committing: false };
      try {
        await this.processChange(runId, input, change, at, kept);
        return null;
      } catch (error) {
        // Not the record's doing and not a passing one: the run is over.
        if (error instanceof IntegrationRunLostError) throw error;
        // Postgres answering a commit with a code has rolled it back.
        if (at.committing && sqlStateOf(error) === null) delete kept.written;
        const rowWithoutEvent = this.emitter !== null && kept.written !== undefined && kept.written.event !== null;
        if (saysNonRetryable(error) || !isPassing(error, at.from)) return { error, passing: false, rowWithoutEvent };
        // A `GivenUpError` that says how often it ran was already tried again, by a sink's own transaction.
        if (tried > 1 || triesOf(error) > 0) return { error, passing: true, rowWithoutEvent };
      }
    }
  }

  /** Reads and compares, then writes. `at` says where an error that leaves it came from. */
  private async processChange(
    runId: string,
    input: ExecuteIntegrationInput<T>,
    change: Exclude<Change<T>, { operation: 'unread' }>,
    at: Reached,
    kept: Kept,
  ): Promise<void> {
    const { written } = kept;
    if (written !== undefined) {
      await this.together(runId, input, change.externalId, at, kept, { takesTx: false, row: async () => written });
      return;
    }

    // Deletion branch — no diff, no upsert; the sink deletes the row as the entity says.
    if (change.operation === 'deleted') {
      await this.together(runId, input, change.externalId, at, kept, {
        takesTx: this.takesTx.deleteByExternalId,
        row: async (tx) => {
          const result = await this.sink.deleteByExternalId(input.userId, change.externalId, tx);
          // A delete that changed no row is a noop: nothing to emit.
          return {
            localId: result?.id ?? null,
            operation: result ? 'deleted' : 'noop',
            changedFields: {},
            event: result ? 'deleted' : null,
          };
        },
      });
      return;
    }

    // Create/update path — diff against local state, short-circuit on noop.
    const existing = await this.sink.findByExternalId(
      input.userId,
      change.externalId,
    );
    const compared = this.differ.diff(existing?.record ?? null, change.record, this.sink.compares);
    const deleted = existing?.deleted ?? null;
    const lifecycle = deleted === null ? NOT_DELETED : rowFor('who deleted the row', DELETED_BY, deleted.by);
    // A row that comes back can be equal in every column, and has changed all the same.
    const diff =
      deleted !== null && lifecycle.comesBack
        ? { ...(compared === 'noop' ? {} : compared), deletedAt: { from: deleted.at, to: null } }
        : compared;

    // Sinks that declare `reprojectsOnNoop` reproject side data the differ can't see (e.g. EAV field_values), so they
    // are called anyway. The canonical state is unchanged: the audit `operation` stays `'noop'` and no event is sent.
    if (diff === 'noop' && !this.sink.reprojectsOnNoop) {
      await this.recorder.recordItem({
        integrationRunId: runId,
        entityType: input.subscription.domain,
        externalId: change.externalId,
        localId: null,
        operation: 'noop',
        status: 'success',
        changedFields: {},
        tenantId: input.tenantId,
      });
      return;
    }

    await this.together(runId, input, change.externalId, at, kept, {
      takesTx: this.takesTx.upsertByExternalId,
      row: async (tx) => {
        const { id } = await this.sink.upsertByExternalId(input.userId, change.record, input.provider, tx);
        if (diff === 'noop') return { localId: id, operation: 'noop', changedFields: {}, event: null };
        const action = existing === null ? 'created' : 'updated';
        // The event's payload and the log row are `jsonb`: a text cut inside a character is mended for both.
        return { localId: id, operation: action, changedFields: storableValue(diff), event: lifecycle.sendsEvent ? action : null };
      },
    });
  }

  /**
   * The record's row, its event and its audit row in one transaction (SYNC-TX-1). The audit row is last: Postgres
   * refuses every statement after a failed one, so an error somebody caught before it can't be lost in silence.
   */
  private async together(
    runId: string,
    input: ExecuteIntegrationInput<T>,
    externalId: string,
    at: Reached,
    kept: Kept,
    write: RowWrite,
  ): Promise<void> {
    let before: Written | null = null;
    if (!write.takesTx) {
      // This write is committed before the guard in the log row, so the run asks first whether it is still open.
      if (!(await this.recorder.renewRun(runId))) throw new IntegrationRunLostError(runId);
      before = kept.written = await write.row();
    }
    at.from = 'transaction';
    await this.recorder.transaction(async (tx) => {
      at.from = 'work';
      const written = before ?? (await write.row(tx));
      if (written.event !== null && this.emitter !== null) {
        at.from = 'publish';
        await this.emitter.emitChange({
          entityId: written.localId as string,
          externalId,
          provider: input.provider,
          action: written.event,
          changedFields: written.event === 'deleted' ? undefined : (written.changedFields as Record<string, unknown>),
          tenantId: input.tenantId,
          tx,
        });
        at.from = 'work';
      }
      await this.recorder.recordItem(
        {
          integrationRunId: runId,
          entityType: input.subscription.domain,
          externalId,
          localId: written.localId,
          operation: written.operation,
          status: 'success',
          changedFields: written.changedFields,
          tenantId: input.tenantId,
        },
        tx,
      );
      at.from = 'transaction';
      at.committing = true;
    });
  }
}
