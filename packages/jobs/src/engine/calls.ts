import type {
  AgentSeams,
  CallOptions,
  CallScope,
  RememberOptions,
  SeamOptions,
} from '../define/calls.ts';
import type { StepEntry } from '../define/define-job.ts';
import type { StepLimiter } from '../define/limits.ts';
import type { JobProfile } from '../define/profiles.ts';
import { fingerprintOf } from '../define/version.ts';
import {
  CALL_EFFECTS,
  type CallDecision,
  type CallRecord,
  assertCallId,
  SETTLED_CALL,
} from '../model/calls.ts';
import {
  CallOutcomeUnknownError,
  DEFAULT_THROTTLE_MS,
  ModelCallLimitError,
  ReplayDivergedError,
  saysProcessStopping,
  throttleOf,
  ToolDeniedError,
} from '../model/errors.ts';
import { budgetStop, type Run, type Spend } from '../model/run.ts';
import { spendOfError } from '../model/spent.ts';
import { byCodeUnit } from '../model/order.ts';
import { classifyError, computeBackoff, type RetryPolicy } from '../policy/retry.ts';
import type { AdvanceDeps } from './deps.ts';
import { eventBase } from './emitter.ts';
import { acquireAll } from './limits.ts';
import { assertStorable } from './values.ts';

/**
 * Thrown through a step's code when a tool call parks on a person's approval: the attempt stops, and the step parks
 * on the approval signal (J-3 §1.3). Never a failure: the engine reads the scope's `parked` list, whatever the step's
 * code did with this error.
 */
export class CallParkedError extends Error {
  constructor(readonly callId: string) {
    super(`call ${callId} waits for a person's approval`);
    this.name = 'CallParkedError';
  }
}

/**
 * Thrown through a step's code when the run stopped between calls: a cancel, an operator's pause, or a budget spent
 * (the run is paused at this call boundary, as a map step pauses at a chunk boundary). The step leaves; a resume runs
 * it again and replays what it recorded.
 */
export class CallLeftError extends Error {
  constructor(readonly runId: string) {
    super(`run ${runId} stopped between calls`);
    this.name = 'CallLeftError';
  }
}

/** What one attempt of a step shares across its scopes: the calls read at its start, and whether it parked. */
export interface AttemptCalls {
  records: Map<string, CallRecord>;
  /** The awaiting calls this attempt parked on. */
  parked: string[];
  /** The approval timeout of the step that parked (its seams' `approvalTimeoutMs`). */
  approvalTimeoutMs: number | null;
  /**
   * Calls still running. A park never aborts them: the attempt waits for each to settle (or be released) before it
   * parks or ends, so a call started beside a parked one (parallel tool calls) is recorded, never stranded `started`.
   */
  inflight: Set<Promise<unknown>>;
}

/** Reads a step's calls at the start of an attempt. */
export async function attemptCalls(deps: AdvanceDeps, run: Run, step: string): Promise<AttemptCalls> {
  const records = new Map((await deps.store.callsOf(run.id, step)).map((r) => [r.callId, r]));
  return { records, parked: [], approvalTimeoutMs: null, inflight: new Set() };
}

/** A tool call's summary on a run page: its name and its argument keys, never their values. */
const summaryOf = (name: string, args: Record<string, unknown>): string =>
  `${name}(${Object.keys(args).sort().join(', ')})`;

/** The denial a denied call's record holds. */
const decisionOf = (record: CallRecord): CallDecision =>
  (record.result ?? { decision: 'deny', by: record.decidedBy }) as CallDecision;

/**
 * The call scope one attempt of one step records through (J-3 §1.1): a recorded call returns its result without
 * running; a new one checks the run's budget, runs under its limiters and retry, and is recorded with its spend.
 */
export function createCallScope(
  deps: AdvanceDeps,
  run: Run,
  entry: StepEntry,
  profile: JobProfile,
  attempt: AttemptCalls,
  attemptNo: number,
  signal: AbortSignal,
  prefix = '',
): CallScope {
  const { store, clock, events } = deps;
  const step = entry.name;
  const base = () => ({ ...eventBase(run, clock), step, attempt: attemptNo });

  /** Between calls: a run that left `running` stops the step; a spent budget pauses the run first. */
  const gate = async (countsCall: boolean): Promise<void> => {
    const current = await store.getRun(run.id);
    if (current.status !== 'running') throw new CallLeftError(run.id);
    const reason = budgetStop(
      current.budget,
      current.spend,
      { usd: current.reservedUsd, calls: 0 },
      { usd: 0, calls: countsCall ? 1 : 0 },
      clock.now(),
    );
    if (!reason) return;
    const paused = await store.transition(run.id, { to: 'paused', reason });
    if (paused.changed)
      await events.emit({ ...eventBase(paused.run, clock), type: 'run.paused', reason });
    throw new CallLeftError(run.id);
  };

  /** Runs `fn` under the limiters, its transient failures retried in the call; a throttle waits, never spends a try. */
  const runRetried = async <T>(
    callId: string,
    fn: () => Promise<T>,
    retry: RetryPolicy | undefined,
    limiters: readonly StepLimiter[],
  ): Promise<T> => {
    for (let tries = 1; ; ) {
      const permit = limiters.length
        ? await acquireAll(deps.limiters, limiters, run.tenantId, { tokens: 0 }, signal)
        : null;
      try {
        const out = await fn();
        await permit?.release();
        return out;
      } catch (err) {
        const throttle = throttleOf(err);
        await permit?.release(throttle ? { throttled: true, retryAfterMs: throttle.retryAfterMs } : {});
        // What a failed try paid (a provider that charged and then failed, `withSpend`) lands on the run now.
        const spent = spendOfError(err);
        if (spent) await store.failCall(run.id, step, { callId, release: false, spend: spent });
        if (signal.aborted || saysProcessStopping(err)) throw err;
        if (throttle) {
          if (!permit) await clock.sleep(throttle.retryAfterMs ?? DEFAULT_THROTTLE_MS, signal);
          continue;
        }
        if (classifyError(err, retry, tries - 1) !== 'retry' || !retry) throw err;
        await clock.sleep(computeBackoff(retry, tries), signal);
        tries++;
      }
    }
  };

  const replayed = async (record: CallRecord): Promise<unknown> => {
    await events.emit({ ...base(), type: 'call.replayed', callId: record.callId, callKind: record.kind });
    if (record.state === 'denied') {
      const d = decisionOf(record);
      throw new ToolDeniedError(toolNameOf(record.callId), d.by, d.note, d.timedOut ?? false);
    }
    return record.result;
  };

  const call = async <T>(
    id: string,
    fn: () => Promise<{ value: T; spend?: Partial<Spend> }>,
    options: CallOptions,
  ): Promise<T> => {
    const callId = `${prefix}${id}`;
    assertCallId(step, callId);
    const fingerprint = fingerprintOf(options.fingerprint);
    const writesStarted = CALL_EFFECTS[options.effect].writesStarted;
    let existing = attempt.records.get(callId);
    if (existing && existing.fingerprint !== fingerprint)
      throw new ReplayDivergedError(step, callId, existing.fingerprint, fingerprint);
    if (existing && SETTLED_CALL.includes(existing.state)) return (await replayed(existing)) as T;
    if (existing?.state === 'started' && writesStarted) throw new CallOutcomeUnknownError(step, callId);
    // Nothing new starts once the attempt parked: it runs on the next attempt. Read again after the gate's await, since
    // a call beside this one (parallel tool calls) may have parked meanwhile.
    if (attempt.parked.length) throw new CallParkedError(attempt.parked[0] as string);
    await gate(options.countsCall ?? false);
    if (attempt.parked.length) throw new CallParkedError(attempt.parked[0] as string);
    const running = settleOf(callId, fn, options, fingerprint, writesStarted);
    attempt.inflight.add(running);
    try {
      return await running;
    } finally {
      attempt.inflight.delete(running);
    }
  };

  /** A new call: its started record (a side effect), the call under its retry, and its settle. */
  const settleOf = async <T>(
    callId: string,
    fn: () => Promise<{ value: T; spend?: Partial<Spend> }>,
    options: CallOptions,
    fingerprint: string,
    writesStarted: boolean,
  ): Promise<T> => {
    let existing: CallRecord | undefined;
    if (writesStarted) {
      existing = await store.startCall(run.id, step, {
        callId,
        kind: options.kind,
        state: 'started',
        fingerprint,
      });
      attempt.records.set(callId, existing);
      // Another attempt settled it first: its answer is this one's.
      if (SETTLED_CALL.includes(existing.state)) return (await replayed(existing)) as T;
    }
    let outcome: { value: T; spend?: Partial<Spend> };
    try {
      outcome = await runRetried(callId, fn, options.retry, options.limiters ?? []);
    } catch (err) {
      // It threw: its outcome is known (it failed), so its started record is released and the step's retry runs it
      // again. Interrupted by the executor stopping, it may have happened: the record stays, as after a crash.
      if (writesStarted && !signal.aborted) await store.failCall(run.id, step, { callId, release: true, spend: null });
      if (writesStarted && !signal.aborted) attempt.records.delete(callId);
      throw err;
    }
    // Whatever stopped meanwhile (a park, the executor), a call that returned is recorded: it ran.
    const { value, spend } = outcome;
    assertStorable(value, `${run.jobKey}/${step}: call ${callId}'s result`);
    const counted = options.countsCall ? { calls: 1, ...spend } : (spend ?? null);
    const { record, won } = await store.settleCall(run.id, step, {
      callId,
      kind: options.kind,
      state: 'done',
      fingerprint,
      result: value === undefined ? null : value,
      spend: counted,
    });
    attempt.records.set(callId, record);
    if (!won) return (await replayed(record)) as T;
    await events.emit({
      ...base(),
      type: 'call.recorded',
      callId,
      callKind: options.kind,
      spend: counted,
    });
    return record.result as T;
  };

  const remember = <T>(id: string, fn: () => Promise<T>, options: RememberOptions = {}): Promise<T> =>
    call(id, async () => ({ value: await fn() }), {
      kind: 'remember',
      fingerprint: options.fingerprint ?? id,
      effect: options.effect ?? 'idempotent',
      retry: options.retry,
    });

  const seams = (options: SeamOptions): AgentSeams => {
    let place = 0;
    let modelCalls = 0;
    const park = (callId: string): never => {
      if (!attempt.parked.includes(callId)) attempt.parked.push(callId);
      attempt.approvalTimeoutMs = options.approvalTimeoutMs;
      throw new CallParkedError(callId);
    };
    return {
      session: options.session,
      signal,
      runId: run.id,
      tenantId: run.tenantId,
      step: `${step}/${prefix}`,
      model: (request, fn, modelOptions) => {
        place++;
        modelCalls++;
        if (modelCalls > options.maxModelCalls)
          return Promise.reject(new ModelCallLimitError(step, options.maxModelCalls));
        const provider = modelOptions?.provider;
        const limiters = [...options.limiters];
        if (provider && !limiters.some((l) => l.name === `model.${provider}`))
          limiters.push({ name: `model.${provider}`, per: profile.modelLimiter.per });
        limiters.sort((a, b) => byCodeUnit(a.name, b.name));
        return call(
          `model#${place}`,
          async () => {
            const r = await fn();
            return { value: r.response, spend: r.spend };
          },
          {
            kind: 'model',
            fingerprint: request,
            effect: 'idempotent',
            retry: options.modelRetry,
            limiters,
            countsCall: true,
          },
        );
      },
      tool: async (name, args, fn, toolOptions) => {
        place++;
        const id = `tool#${place}.${name}`;
        const callId = `${prefix}${id}`;
        const asked = { tool: name, args };
        assertCallId(step, callId);
        const rule = options.approvals[name];
        const needs = rule !== undefined && (rule === 'always' || rule(args, options.ctx));
        const fingerprint = fingerprintOf(asked);
        let existing = attempt.records.get(callId);
        if (existing && existing.fingerprint !== fingerprint)
          throw new ReplayDivergedError(step, callId, existing.fingerprint, fingerprint);
        // A person was asked: the answer is owed whatever the rule says now, so an awaiting call waits for it.
        if (existing?.state === 'awaiting') park(callId);
        if (needs) {
          if (!existing) {
            existing = await store.startCall(run.id, step, {
              callId,
              kind: 'tool',
              state: 'awaiting',
              fingerprint,
              summary: summaryOf(name, args),
            });
            attempt.records.set(callId, existing);
          }
          if (existing.state === 'awaiting') park(callId);
        }
        return call(id, async () => ({ value: await fn() }), {
          kind: 'tool',
          fingerprint: asked,
          effect: toolOptions?.repeatSafe ? 'idempotent' : 'side-effect',
        });
      },
    };
  };

  return {
    step,
    prefix,
    runId: run.id,
    tenantId: run.tenantId,
    signal,
    profile,
    remember,
    call,
    seams,
    within: (inner) =>
      createCallScope(deps, run, entry, profile, attempt, attemptNo, signal, `${prefix}${inner}/`),
  };
}

/** A tool call's name from its id (`tool#4.search`, `refine#2/tool#1.send`). */
function toolNameOf(callId: string): string {
  const last = callId.slice(callId.lastIndexOf('/') + 1);
  const dot = last.indexOf('.');
  return dot === -1 ? last : last.slice(dot + 1);
}

