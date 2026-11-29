import { NonRetryableError } from './errors.ts';
import type { Spend } from './run.ts';

/**
 * A call is a remembered sub-step: one unit of work inside a step, recorded with its result, so a step that runs again
 * (a retry, a restart, a wake from a wait) gets the recorded result back without running it (J-3 §1.1).
 *
 * `remember`: an author's `ctx.remember`. `model` and `tool`: an agent step's seams. `decide`: a decide step's one ask.
 * `iteration`: one turn of an in-run loop, holding that turn's output state.
 */
export const CALL_KINDS = ['remember', 'model', 'tool', 'decide', 'iteration'] as const;
export type CallKind = (typeof CALL_KINDS)[number];

/**
 * `started`: a side-effect call wrote its record before it ran, and has no result yet. `awaiting`: a tool call waits
 * for a person's approval. `approved`: a person approved it and it has not run yet. `done`: its result is recorded.
 * `denied`: a person (or the approval's timeout) denied it; its result is the denial.
 */
export const CALL_STATES = ['started', 'awaiting', 'approved', 'done', 'denied'] as const;
export type CallState = (typeof CALL_STATES)[number];

/** The states a call's result is final in: a replay returns it, and a settle never overwrites it. */
export const SETTLED_CALL: readonly CallState[] = ['done', 'denied'];

/** What a call's effect means: whether it writes a `started` record before it runs (J-3 §1.1, Effects). */
export interface CallEffectRow {
  /**
   * true: the call writes `started` first, so a later attempt that finds `started` with no result knows the call may
   * have happened, and fails with `CallOutcomeUnknownError` rather than guess. false: a call that died before its
   * record was written simply runs again.
   */
  readonly writesStarted: boolean;
}

/** One row per effect. `side-effect` is a tool call's default; a tool that is safe to repeat says `repeatSafe`. */
export const CALL_EFFECTS = {
  idempotent: { writesStarted: false },
  'side-effect': { writesStarted: true },
} as const satisfies Record<'idempotent' | 'side-effect', CallEffectRow>;
export type CallEffect = keyof typeof CALL_EFFECTS;

/** How an approval was answered: by whom, approve or deny, the note, and whether its timeout answered it. */
export interface CallDecision {
  decision: 'approve' | 'deny';
  /** The approver; null for a timeout. */
  by: string | null;
  note?: string;
  timedOut?: boolean;
}

/** One call as the store keeps it. The result is plain JSON; spend is added to the run once, when it is recorded. */
export interface CallRecord {
  runId: string;
  step: string;
  /** The author's id, or the call's place in the step (`model#3`, `tool#4.search`, `refine#2/model#1`). */
  callId: string;
  kind: CallKind;
  state: CallState;
  /** A hash of what was asked; checked on replay, so a changed question never gets an old answer. */
  fingerprint: string;
  /** The recorded result; null until done (a denial's is its `CallDecision`). */
  result: unknown;
  spend: Partial<Spend> | null;
  /** Who answered an approval; null for none, or for a timeout. */
  decidedBy: string | null;
  /** For an awaiting tool call: its name and argument keys, never their values. */
  summary: string | null;
  createdAt: Date;
  settledAt: Date | null;
}

/** The longest a call id may be: its column (`job_run_calls.call_id`). */
export const CALL_ID_MAX = 128;

/** A call id the store can hold, or a definition error naming the step and the id. Never retried. */
export function assertCallId(step: string, callId: string): void {
  if (callId.length > CALL_ID_MAX)
    throw new CallIdTooLongError(step, callId);
}

/** A call id past `CALL_ID_MAX`: a loop nested too deep, or an author's id too long. */
export class CallIdTooLongError extends NonRetryableError {
  constructor(step: string, callId: string) {
    super(`${step}: call id ${callId.slice(0, 40)}… is ${callId.length} characters; at most ${CALL_ID_MAX}`);
    this.name = 'CallIdTooLongError';
  }
}

/**
 * A person's answer, as the store writes it: the state it moves an awaiting call to, and whether that settles it (a
 * denial is the call's result; an approval runs it on the step's next attempt).
 */
export const CALL_DECISIONS = {
  approve: { state: 'approved', settles: false },
  deny: { state: 'denied', settles: true },
} as const satisfies Record<CallDecision['decision'], { state: CallState; settles: boolean }>;

/** A call's record as written before it runs: `started` (a side-effect call) or `awaiting` (an approval). */
export interface NewCall {
  callId: string;
  kind: CallKind;
  state: 'started' | 'awaiting';
  fingerprint: string;
  summary?: string | null;
}

/** A call's settled record: its result and spend, or a denial. The first settle wins. */
export interface CallSettle {
  callId: string;
  kind: CallKind;
  state: 'done' | 'denied';
  fingerprint: string;
  result: unknown;
  spend?: Partial<Spend> | null;
  decidedBy?: string | null;
}

/** A step's calls as a run page counts them: by kind, then by state. */
export type CallCounts = Partial<Record<CallKind, Partial<Record<CallState, number>>>>;

/** The counts of a step's calls, by kind and state. */
export function callCountsOf(calls: readonly Pick<CallRecord, 'kind' | 'state'>[]): CallCounts {
  const out: CallCounts = {};
  for (const c of calls) {
    const byState = (out[c.kind] ??= {});
    byState[c.state] = (byState[c.state] ?? 0) + 1;
  }
  return out;
}

/** A call's spend as the run adds it: every field, zero where it named none. */
export const fullSpendOf = (spend: Partial<Spend> | null | undefined): Spend => ({
  calls: spend?.calls ?? 0,
  inputTokens: spend?.inputTokens ?? 0,
  costUsd: spend?.costUsd ?? 0,
});
