import type { z } from 'zod';
import { JobDefinitionError, NonRetryableError } from '../model/errors.ts';
import type { RetryPolicy } from '../policy/retry.ts';
import type { StepRecorder } from '../ports/step-recorder.ts';
import type { AgentRunnable, ApprovalRule, CallScope, SessionRef } from './calls.ts';
import type { StepPresenter } from './item-view.ts';
import { type LimiterRefs, stepLimitersOf } from './limits.ts';
import type { ErasedContext, ErasedPlainStep, NoneFor, StepDef } from './step.ts';
import { schemaOf } from './version.ts';

/** An agent's final output didn't match the step's `output` schema. Never retried: the same answer fails again. */
export class AgentOutputInvalidError extends NonRetryableError {
  constructor(step: string, issues: string) {
    super(`${step}: the agent's output does not match the step's output (${issues})`);
    this.name = 'AgentOutputInvalidError';
  }
}

export interface AgentStepOptions<C, Out> {
  /** What runs. Jobs knows only this port; the adapter builds one from an agentic-patterns agent or node. */
  agent: AgentRunnable<unknown>;
  /** The agent's input, from the run's input and earlier steps' outputs. */
  input: (ctx: C) => unknown;
  /** Validates the agent's final output before it is recorded as the step's output. */
  output: z.ZodType<Out>;
  /**
   * Runs inside an existing agent session (its context and transcript) instead of a fresh one. Resolved once per
   * run and remembered (call `session`), so a replay sees the same session.
   */
  session?: (ctx: C) => SessionRef | Promise<SessionRef>;
  /** Tools that need a person's approval before they run, by tool name (J-3 §1.3). */
  approvals?: Readonly<Record<string, ApprovalRule<C>>>;
  /** How a model call's transient failures retry, inside the call. Default: the job's profile's. */
  modelRetry?: RetryPolicy;
  /** Held around each model call. Default: none, beside the profile's `model.<provider>` for a call naming one. */
  limiter?: LimiterRefs;
  /** The most model calls the step makes. Default: the job's profile's. */
  maxModelCalls?: number;
  /** How long an approval waits before the tool is denied. Default: the job's profile's. */
  approvalTimeoutMs?: number;
  /** Where the output lives and how it reads on a run page, as every step. */
  recorder?: StepRecorder<Out> | NoneFor<Out>;
  present?: StepPresenter<NoInfer<Out>>;
  /** The step's own retry, applied when a call fails for good. Default `DEFAULT_RETRY`; recorded calls replay. */
  retry?: RetryPolicy;
}

export interface AgentStepDefinition<C, Out> extends StepDef<C, Out> {
  readonly kind: 'step';
}

const positive = (name: string, v: number | undefined) => {
  if (v !== undefined && !(Number.isInteger(v) && v > 0))
    throw new JobDefinitionError(`agentStep ${name}: a count or duration must be a positive whole number`);
};

/**
 * The erased body of an agent step: resolve its session once (remembered), run the agent through its seams, and
 * check its output. A loop's body runs it under the iteration's scope.
 */
export function agentRun<C, Out>(options: AgentStepOptions<C, Out>) {
  const limiters = stepLimitersOf(options.limiter);
  return async (ctx: ErasedContext, scope: CallScope): Promise<Out> => {
    const c = ctx as C;
    const session = options.session
      ? await scope.remember('session', async () => {
          const ref = await (options.session as (ctx: C) => SessionRef | Promise<SessionRef>)(c);
          return { kind: ref.kind, id: ref.id };
        })
      : null;
    const seams = scope.seams({
      approvals: (options.approvals ?? {}) as Readonly<Record<string, ApprovalRule<unknown>>>,
      ctx,
      session,
      modelRetry: options.modelRetry ?? scope.profile.modelRetry,
      limiters,
      maxModelCalls: options.maxModelCalls ?? scope.profile.maxModelCalls,
      approvalTimeoutMs: options.approvalTimeoutMs ?? scope.profile.approvalTimeoutMs,
    });
    const { output } = await options.agent.run(options.input(c), seams);
    const parsed = options.output.safeParse(output);
    if (!parsed.success)
      throw new AgentOutputInvalidError(
        scope.step,
        parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.code}`).join('; '),
      );
    return parsed.data;
  };
}

/** What an agent step adds to the version hash: the agent's name, its output schema, its approval tools, its session. */
export function agentShape<C, Out>(options: AgentStepOptions<C, Out>): Record<string, unknown> {
  return {
    agent: options.agent.name,
    output: schemaOf(options.output),
    approvals: Object.keys(options.approvals ?? {}).sort(),
    session: options.session !== undefined,
  };
}

/**
 * Runs an agent as one step: each model and tool call it makes is a remembered call (J-3 §1.2), so a run killed
 * mid-step resumes with no model call repeated. A tool named in `approvals` parks the step until a person answers.
 */
export function agentStep<C, Out>(options: AgentStepOptions<C, Out>): AgentStepDefinition<C, Out> {
  if (!options.agent?.name) throw new JobDefinitionError('agentStep: its agent needs a name');
  positive(options.agent.name, options.maxModelCalls);
  positive(options.agent.name, options.approvalTimeoutMs);
  const { recorder, present } = options;
  const erased: ErasedPlainStep = {
    kind: 'step',
    rowKind: 'agent',
    shape: agentShape(options),
    run: agentRun(options),
    recorder:
      recorder === undefined || recorder === 'none'
        ? recorder
        : {
            save: (runId, output) => recorder.save(runId, output as Out),
            load: (runId) => recorder.load(runId),
          },
    // A model call's limiters are held per call, never for the step's whole run.
    limiters: [],
    retry: options.retry,
    effect: 'idempotent',
    gates: [],
    present: present && ((s) => present({ ...s, output: s.output as Out | null })),
  };
  return { kind: 'step', erased };
}
