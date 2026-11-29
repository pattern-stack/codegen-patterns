import { JobDefinitionError } from '../model/errors.ts';
import type { Collision } from '../model/run.ts';
import type { RetryPolicy } from '../policy/retry.ts';
import type { JobLimits } from './facts.ts';
import type { LimiterScope } from './limits.ts';

/** The named sets of defaults a job may take (`defineJob({ profile })`). */
export const JOB_PROFILE_NAMES = ['chat-turn', 'task', 'routine'] as const;
export type JobProfileName = (typeof JOB_PROFILE_NAMES)[number];

/**
 * A profile: defaults for when and how much work runs, never for what it computes, so neither a profile's name nor its
 * values are in the version hash (as limiters and gates aren't). A job's own options and a step's override any field.
 * The numbers are starting values, to be tuned from run pages (J-3 §1.6).
 */
export interface JobProfile {
  /** The most one run may use, when the job declares no `limits` of its own. */
  readonly limits: JobLimits;
  /** How a model call's transient failures retry, inside the call (an agent step's `modelRetry`). */
  readonly modelRetry: RetryPolicy;
  /** What a start on a dedupe key with an open run does, when the job names none. */
  readonly collision: Collision;
  /**
   * The limiter each model call takes, `model.<provider>`, for a call that names its provider: one bucket per tenant,
   * or one for every run. Its rate is the `jobs.modelCallsPerMinute.<provider>` setting.
   */
  readonly modelLimiter: { readonly per: LimiterScope };
  /** How long a tool call waits for a person's approval before it is denied (failing closed). */
  readonly approvalTimeoutMs: number;
  /** The most model calls one agent step makes (`ModelCallLimitError` past it). */
  readonly maxModelCalls: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const retry = (maximumAttempts: number, initialIntervalMs: number, backoffCoefficient: number): RetryPolicy => ({
  initialIntervalMs,
  backoffCoefficient,
  maximumIntervalMs: initialIntervalMs * 100,
  maximumAttempts,
  nonRetryableErrorTypes: ['JobDefinitionError'],
});

/**
 * One typed row per profile. `chat-turn`: one turn of a conversation, small and refused while another turn of its
 * subject is open (`reject`; the chat-turns spec may change it). `task`: a piece of work a person started, queued
 * behind an open one on its key. `routine`: scheduled work; a start while one is open joins it (starts nothing).
 */
export const JOB_PROFILES = {
  'chat-turn': {
    limits: { maxItems: 1_000, maxUsd: 0.5, maxCalls: 20, maxDurationMs: 2 * MINUTE },
    modelRetry: retry(2, 1_000, 1),
    collision: 'reject',
    modelLimiter: { per: 'tenant' },
    approvalTimeoutMs: 5 * MINUTE,
    maxModelCalls: 10,
  },
  task: {
    limits: { maxItems: 1_000, maxUsd: 5, maxCalls: 200, maxDurationMs: HOUR },
    modelRetry: retry(4, 2_000, 2),
    collision: 'queue',
    modelLimiter: { per: 'tenant' },
    approvalTimeoutMs: 24 * HOUR,
    maxModelCalls: 100,
  },
  routine: {
    limits: { maxItems: 1_000, maxUsd: 2, maxCalls: 100, maxDurationMs: 30 * MINUTE },
    modelRetry: retry(4, 5_000, 2),
    collision: 'join',
    modelLimiter: { per: 'global' },
    approvalTimeoutMs: 72 * HOUR,
    maxModelCalls: 50,
  },
} as const satisfies Record<JobProfileName, JobProfile>;

/** The profile whose agent-only fields apply to a job that names none: `task`. */
export const DEFAULT_AGENT_PROFILE: JobProfileName = 'task';

/** A profile's row, refused by name (listing the rows) when there is none. */
export function profileOf(name: string): JobProfile {
  const row = (JOB_PROFILES as Record<string, JobProfile>)[name];
  if (!row)
    throw new JobDefinitionError(`no job profile ${name}; the profiles are ${JOB_PROFILE_NAMES.join(', ')}`);
  return row;
}
