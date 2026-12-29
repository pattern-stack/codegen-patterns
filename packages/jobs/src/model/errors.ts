import type { ChunkClaim } from './chunk.ts';

/**
 * A failure that must never be retried: the same input will always cause it. In a map step's batch it isolates the
 * item that causes it (the batch splits in halves until that item is alone, and it alone fails); anywhere else it
 * fails the step or the chunk at once. Temporal's `ApplicationFailure.nonRetryable` is the same idea.
 */
export class NonRetryableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NonRetryableError';
  }
}

/**
 * Whether an error says of itself that nothing would change it: `nonRetryable: true`. A host's own error does, when it is
 * about who the job runs as (a permission refused) and not about the item: it would be the same on every attempt and for
 * every item. So the step fails at once, and a batch is not split to look for an item at fault. A property, not a class,
 * because the host can't import one it may not have. Only `true` counts.
 */
export const failsEveryItem = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { nonRetryable?: unknown }).nonRetryable === true;

/**
 * Whether an error says of itself that this process is stopping: `processStopping: true`. A host's own error does, when
 * it gave up its work because the process is on its way out. Nothing is failed and no attempt is spent: the step or chunk
 * is left for another process, and this executor takes no more work. By shape, as `failsEveryItem` is. Only `true`
 * counts.
 */
export const saysProcessStopping = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { processStopping?: unknown }).processStopping === true;

/** A mistake in a job's definition or a request against it (a hydrate that returns the wrong count). Never retried. */
export class JobDefinitionError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'JobDefinitionError';
  }
}

/**
 * An open run's definition version is gone: no process it reached still has it, past the drain window a version bump
 * gives (`versionGraceMs`). Its next advance fails it with this, rather than leaving it open forever. Never retried.
 */
export class JobVersionGoneError extends NonRetryableError {
  constructor(
    readonly runId: string,
    readonly runVersion: string,
    readonly version: string,
  ) {
    super(
      `run ${runId} was made by version ${runVersion}, which is no longer deployed (now ${version}); start it again`,
    );
    this.name = 'JobVersionGoneError';
  }
}

/** A run id no run has. Thrown by every store's single-run reads (`getRun`, `progress`). */
export class RunNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`no run ${runId}`);
    this.name = 'RunNotFoundError';
  }
}

/** A dedupe hit on an open run made by another definition version: a run is read against the definition it ran. */
export class RunVersionConflictError extends JobDefinitionError {
  constructor(
    readonly runId: string,
    readonly runVersion: string,
    readonly version: string,
  ) {
    super(
      `open run ${runId} was made by version ${runVersion}, not ${version}; cancel it or let it finish`,
    );
    this.name = 'RunVersionConflictError';
  }
}

/**
 * An input the job refuses for this tenant (its `admit`). `code` is a bounded identifier the API answers with;
 * the message is the job's own and names nothing outside it.
 */
export class InputRefusedError extends NonRetryableError {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'InputRefusedError';
  }
}

/** A run that cannot be planned: an input the job refuses, or a step that throws outside its items. The run fails. */
export class RunPlanningError extends NonRetryableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RunPlanningError';
  }
}

/** A chunk write from a worker that no longer holds the chunk's claim: it was swept, or its run or step stopped. */
export class ClaimLostError extends Error {
  constructor(claim: ChunkClaim) {
    super(
      `claim on ${claim.runId}/${claim.step}#${claim.index} lost by ${claim.owner}`,
    );
    this.name = 'ClaimLostError';
  }
}

/**
 * A provider said slow down (a 429). Never a failed attempt: the step's limiter halves its calls in flight and waits
 * out `retryAfterMs` for every caller, and the same call is asked again (`throttleOf`).
 */
export class ThrottledError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(message: string, options?: { retryAfterMs?: number }) {
    super(message);
    this.name = 'ThrottledError';
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/** How long to wait out a 429 whose Retry-After nobody gave. */
export const DEFAULT_THROTTLE_MS = 1_000;

/**
 * Whether an error is a throttle, and its Retry-After: a `ThrottledError`, or a provider's own error carrying HTTP
 * status 429 (`status` or `statusCode`, with `retryAfterMs` when it has one). Null for anything else.
 */
export function throttleOf(err: unknown): { retryAfterMs?: number } | null {
  if (err instanceof ThrottledError)
    return err.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: err.retryAfterMs };
  if (typeof err !== 'object' || err === null) return null;
  const e = err as {
    status?: unknown;
    statusCode?: unknown;
    retryAfterMs?: unknown;
  };
  if (e.status !== 429 && e.statusCode !== 429) return null;
  return typeof e.retryAfterMs === 'number' && e.retryAfterMs >= 0
    ? { retryAfterMs: e.retryAfterMs }
    : {};
}

/**
 * A batch (or a step) found its gate closed partway: its items stay pending (not failed, no attempt spent), the spend
 * it carries (`withSpend`) is recorded, the chunk yields, and the step parks on the gate until it opens. Never a
 * failure or a skip. `gate` is the gate's name, a code constant.
 */
export class GateClosedError extends Error {
  readonly gate: string;
  constructor(gate: string) {
    super(`the gate ${gate} is closed`);
    this.name = 'GateClosedError';
    this.gate = gate;
  }
}

/** A step waited on a closed gate past its `maxWaitMs`: the step fails. */
export class GateTimedOutError extends NonRetryableError {
  constructor(gate: string, waitedMs: number) {
    super(`the gate ${gate} stayed closed for ${waitedMs} ms`);
    this.name = 'GateTimedOutError';
  }
}

/** A step waited for a signal past its timeout, whose `then` is `'fail'`: the step fails. */
export class WaitTimedOutError extends NonRetryableError {
  constructor(signal: string, waitedMs: number) {
    super(`no ${signal} signal came within ${waitedMs} ms`);
    this.name = 'WaitTimedOutError';
  }
}

/** Why a signal was refused: the step isn't waiting for it (or another settled it first), or its value is invalid. */
export const SIGNAL_REFUSALS = ['wait_not_open', 'signal_value_invalid'] as const;
export type SignalRefusal = (typeof SIGNAL_REFUSALS)[number];

/**
 * A signal the engine refused. `issues` (for `signal_value_invalid`) carries each failing path and its zod code, never
 * the value.
 */
export class SignalRefusedError extends NonRetryableError {
  constructor(
    readonly code: SignalRefusal,
    message: string,
    readonly issues: readonly { path: string; code: string }[] = [],
  ) {
    super(message);
    this.name = 'SignalRefusedError';
  }
}

/** An error's type for a record: its name, never its message's detail. */
export const errorTypeOf = (err: unknown): string =>
  err instanceof Error ? err.name : typeof err;

/** A thrown value as the store records it on a failed step or run: its type and its message. */
export const errorRecordOf = (err: unknown): { type: string; message: string } => ({
  type: errorTypeOf(err),
  message: err instanceof Error ? err.message : String(err),
});

/**
 * A replayed call was asked something other than what its record answers: the code changed under an open run. The
 * step fails rather than return an answer to a different question. Bump the job's `version` to strand open runs
 * deliberately. Never retried.
 */
export class ReplayDivergedError extends NonRetryableError {
  constructor(
    readonly step: string,
    readonly callId: string,
    readonly recorded: string,
    readonly asked: string,
  ) {
    super(
      `${step}: call ${callId} was recorded for fingerprint ${recorded}, and is now asked ${asked}; the code changed under an open run`,
    );
    this.name = 'ReplayDivergedError';
  }
}

/**
 * A side-effect call has a `started` record and no result: it may have happened. The engine doesn't guess; an
 * operator decides. Never retried.
 */
export class CallOutcomeUnknownError extends NonRetryableError {
  constructor(
    readonly step: string,
    readonly callId: string,
  ) {
    super(`${step}: call ${callId} started and never recorded a result; it may have happened`);
    this.name = 'CallOutcomeUnknownError';
  }
}

/** An agent step reached its `maxModelCalls`. Never retried; the run's budget applies on top. */
export class ModelCallLimitError extends NonRetryableError {
  constructor(
    readonly step: string,
    readonly limit: number,
  ) {
    super(`${step}: the agent made more than ${limit} model calls`);
    this.name = 'ModelCallLimitError';
  }
}

/** A tool call a person (or the approval's timeout) denied. An agent receives it as the tool's error and carries on. */
export class ToolDeniedError extends NonRetryableError {
  constructor(
    readonly tool: string,
    readonly by: string | null,
    readonly note: string | undefined,
    readonly timedOut: boolean,
  ) {
    super(
      timedOut
        ? `${tool}: denied: no approval came in time`
        : `${tool}: denied by ${by ?? 'unknown'}${note ? `: ${note}` : ''}`,
    );
    this.name = 'ToolDeniedError';
  }
}

/** A branch was asked for a route it doesn't declare. Never retried. */
export class RouteMissingError extends NonRetryableError {
  constructor(
    readonly step: string,
    readonly route: string,
    readonly routes: readonly string[],
  ) {
    super(`${step}: no route ${route}; the routes are ${routes.join(', ')}`);
    this.name = 'RouteMissingError';
  }
}

/** A decide step got no usable answer (a refusal, or a key it doesn't declare) and has no `default`. Never retried. */
export class DecisionUnusableError extends NonRetryableError {
  constructor(
    readonly step: string,
    readonly answer: string | null,
  ) {
    super(
      answer === null
        ? `${step}: the decider gave no answer, and the step has no default`
        : `${step}: the decider answered ${answer}, which is not one of its choices, and the step has no default`,
    );
    this.name = 'DecisionUnusableError';
  }
}

/** An in-run loop reached `max` iterations without its `until`, with `onMax: 'fail'`. Never retried. */
export class LoopMaxError extends NonRetryableError {
  constructor(
    readonly step: string,
    readonly max: number,
  ) {
    super(`${step}: ${max} iterations ran and the loop's condition never held`);
    this.name = 'LoopMaxError';
  }
}

/** A start with `collision: 'reject'` found an open run on its dedupe key. Never retried: the caller decides. */
export class RunCollisionError extends InputRefusedError {
  constructor(
    readonly jobKey: string,
    readonly openRunId: string,
  ) {
    super('run_open_on_key', `${jobKey}: run ${openRunId} is open on this dedupe key`);
    this.name = 'RunCollisionError';
  }
}
