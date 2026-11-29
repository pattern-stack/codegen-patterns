import type { CallEffect, CallKind } from '../model/calls.ts';
import type { Spend } from '../model/run.ts';
import type { RetryPolicy } from '../policy/retry.ts';
import type { StepLimiter } from './limits.ts';
import type { JobProfile } from './profiles.ts';

/** How a `ctx.remember` call is recorded (J-3 §1.1). */
export interface RememberOptions {
  /**
   * `idempotent` (the default): a call that died before its record was written runs again. `side-effect`: it writes a
   * `started` record first, and a later attempt that finds one with no result fails (`CallOutcomeUnknownError`).
   */
  effect?: CallEffect;
  /** Its transient failures retry inside the call. Default: none (the step's own retry applies). */
  retry?: RetryPolicy;
  /** What was asked, plain JSON: hashed and checked on replay. Default: the id alone. */
  fingerprint?: unknown;
}

/** Runs `fn` once per run and step under `id`, records its result, and returns the recorded result on every later attempt. */
export type Remember = <T>(id: string, fn: () => Promise<T>, options?: RememberOptions) => Promise<T>;

/** An existing agent session a step runs in: opaque to jobs, passed through the seams and recorded with the step. */
export interface SessionRef {
  kind: string;
  id: string;
}

/** One message of a session's transcript, as the session store keeps it: opaque to jobs. */
export type SessionMessage = Readonly<Record<string, unknown>>;

/**
 * Where agent sessions live. The chat-turns spec builds the store; jobs only fixes its shape. `append` takes a `key`
 * (run id + step + call id): a replayed step doesn't write its turn twice, because the store refuses a key it has.
 */
export interface SessionStore {
  transcript(ref: SessionRef): Promise<readonly SessionMessage[]>;
  append(ref: SessionRef, messages: readonly SessionMessage[], key: string): Promise<void>;
}

/**
 * What an agent gets from its step: every model and tool call goes through these, so each is a remembered call. The
 * ids are the call's place in the step (`model#3`, `tool#4.search`), deterministic because replay returns the same
 * answers; the fingerprint of what was asked is checked on replay.
 */
export interface AgentSeams {
  /**
   * A model call. `request` (plain JSON: prompt, messages, tools, settings) is fingerprinted; `fn` returns the
   * response (plain JSON, recorded) and its spend. `provider` names the `model.<provider>` limiter it takes. Only its
   * final response is recorded: live tokens go out on a side channel, never into the record.
   */
  model<R>(
    request: unknown,
    fn: () => Promise<{ response: R; spend?: Partial<Spend> }>,
    options?: { provider?: string },
  ): Promise<R>;
  /**
   * A tool call: its approval first, when the step's `approvals` names it, then the call, remembered as a side effect
   * unless `repeatSafe`. A denial throws `ToolDeniedError`, which the agent receives as the tool's error.
   */
  tool<R>(
    name: string,
    args: Record<string, unknown>,
    fn: () => Promise<R>,
    options?: { repeatSafe?: boolean },
  ): Promise<R>;
  readonly session: SessionRef | null;
  /** Aborted when the step stops its attempt: a cancel, a pause, or a park on an approval. */
  readonly signal: AbortSignal;
  readonly runId: string;
  readonly tenantId: string;
  /** The step's own name and the call's place prefix, for a session append's key. */
  readonly step: string;
}

/** What jobs needs from an agent: run it, routing every model and tool call through the seams. */
export interface AgentRunnable<Out> {
  /** A code constant naming the agent (`researcher`). It is in the definition's version hash. */
  readonly name: string;
  run(input: unknown, seams: AgentSeams): Promise<{ output: Out }>;
}

/** When a tool needs a person's approval: `'always'`, or a rule over the call's arguments and the step's context. */
export type ApprovalRule<C> = 'always' | ((args: Record<string, unknown>, ctx: C) => boolean);

/** What the seams of one agent step take, resolved against the job's profile. */
export interface SeamOptions {
  /** By tool name; the context is the step's. */
  approvals: Readonly<Record<string, ApprovalRule<unknown>>>;
  ctx: unknown;
  session: SessionRef | null;
  modelRetry: RetryPolicy;
  /** Held around each model call, beside `model.<provider>` when the call names one. */
  limiters: readonly StepLimiter[];
  maxModelCalls: number;
  approvalTimeoutMs: number;
}

/** One call's options, as the scope's lower-level `call` takes them. */
export interface CallOptions {
  kind: CallKind;
  /** What was asked, plain JSON: hashed and checked on replay. */
  fingerprint: unknown;
  effect: CallEffect;
  retry?: RetryPolicy;
  /** Held for the call (each in this order). */
  limiters?: readonly StepLimiter[];
  /** It counts as a call against the run's `maxCalls` (a model call). */
  countsCall?: boolean;
}

/**
 * What a step's code records its calls through, one per attempt of one step (and one more per nested place: a loop's
 * iteration, `refine#2/`). The engine builds it; a step's `run` receives it.
 */
export interface CallScope {
  readonly step: string;
  /** The ids' prefix inside the step: '' at the top, `refine#2/` inside a loop's second iteration. */
  readonly prefix: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly signal: AbortSignal;
  /** The job's profile (its own, else `task`): the agent-only defaults. */
  readonly profile: JobProfile;
  readonly remember: Remember;
  /** One call, recorded with its spend. */
  call<T>(id: string, fn: () => Promise<{ value: T; spend?: Partial<Spend> }>, options: CallOptions): Promise<T>;
  /** The seams an agent runs through. */
  seams(options: SeamOptions): AgentSeams;
  /** A scope whose ids are under `<prefix>/` (a loop's iteration). */
  within(prefix: string): CallScope;
}
