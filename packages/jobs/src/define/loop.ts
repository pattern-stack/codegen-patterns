import type { z } from 'zod';
import { JobDefinitionError, LoopMaxError, NonRetryableError } from '../model/errors.ts';
import { type AgentStepDefinition, type AgentStepOptions, agentStep } from './agent-step.ts';
import {
  type ErasedContext,
  type ErasedPlainStep,
  type StepDef,
  type StepDefinition,
  type StepOptions,
  step,
} from './step.ts';
import { schemaOf } from './version.ts';

/** How a loop holds an iteration. */
export interface LoopModeRow {
  /** `call`: each iteration is one remembered call of the loop step. `run`: each is its own run of the job. */
  readonly holds: 'call' | 'run';
  /** Built in this release. `chain` is designed (J-3 §1.5.2) and built second: refused by name until then. */
  readonly built: boolean;
}

/** One row per loop mode. */
export const LOOP_MODES = {
  'in-run': { holds: 'call', built: true },
  chain: { holds: 'run', built: false },
} as const satisfies Record<string, LoopModeRow>;
export type LoopMode = keyof typeof LOOP_MODES;

/** What reaching `max` does: end the loop (`exit: 'max'`), or fail it (`LoopMaxError`). */
export const LOOP_ON_MAX = {
  stop: { fails: false },
  fail: { fails: true },
} as const satisfies Record<string, { fails: boolean }>;
export type LoopOnMax = keyof typeof LOOP_ON_MAX;

/** How a loop ended: its `until` held, or it reached `max` (with `onMax: 'stop'`). */
export interface LoopOutput<S> {
  state: S;
  iterations: number;
  exit: 'until' | 'max';
}

/** What a loop's body is built from: a plain step or an agent step over the iteration's context. */
export interface LoopBody<C, S> {
  step(options: StepOptions<LoopContext<C, S>, S | Promise<S>>): StepDefinition<LoopContext<C, S>, S>;
  agent(options: AgentStepOptions<LoopContext<C, S>, S>): AgentStepDefinition<LoopContext<C, S>, S>;
}

const LOOP_BODY = {
  step: (options) => step(options),
  agent: (options) => agentStep(options),
} as LoopBody<unknown, unknown>;

/** What a loop's body reads: the loop step's context, the iteration's state, and its number (from 1). */
export type LoopContext<C, S> = C & { readonly state: S; readonly iteration: number };

export interface LoopOptions<C, S> {
  mode: LoopMode;
  /** The state's shape (plain JSON): it types the state, and each iteration's output is checked before it is recorded. */
  state: z.ZodType<S>;
  /** The first iteration's state, from the run's input and earlier steps. */
  start: (ctx: C) => NoInfer<S>;
  /** One iteration: a plain step or an agent step, given the state, returning the next state (plain JSON). */
  /**
   * One iteration, built from what the builder hands it (`(b) => b.step({ run })` or `(b) => b.agent({ ... })`), so
   * its context is typed with the state: a plain step or an agent step, returning the next state.
   */
  body: (b: LoopBody<C, S>) => StepDef<LoopContext<C, S>, S>;
  /** True ends the loop with this state. Pure: it is re-run on replay. */
  until: (state: NoInfer<S>, iteration: number) => boolean;
  /** The hard cap. Reaching it ends the loop, `exit: 'max'`, or fails it when `onMax: 'fail'`. */
  max: number;
  onMax?: LoopOnMax;
}

export interface LoopStepDefinition<C, Out> extends StepDef<C, Out> {
  readonly kind: 'step';
}

/** The kinds a loop's body may be: one attempt of code. A branch, a loop or children (or a map or wait) are refused. */
const BODY_KINDS: readonly string[] = ['step', 'agent', 'decide'];

/**
 * Repeats `body` until `until` holds or `max` iterations have run (J-3 §1.5). In-run: every iteration is one
 * remembered call (`<loop>#1`, `<loop>#2`), holding its output state, and an agent body's own calls are recorded under
 * it (`refine#2/model#1`), so a restart replays the finished iterations and goes on from the first unfinished one.
 */
export function loop<C, S>(options: LoopOptions<C, S>): LoopStepDefinition<C, LoopOutput<S>> {
  const mode = (LOOP_MODES as Record<string, LoopModeRow>)[options.mode];
  if (!mode)
    throw new JobDefinitionError(`loop: no mode ${options.mode}; the modes are ${Object.keys(LOOP_MODES).join(', ')}`);
  if (!mode.built)
    throw new JobDefinitionError(`loop: the ${options.mode} mode is designed (J-3 §1.5.2) and not built yet`);
  if (!(Number.isInteger(options.max) && options.max >= 1))
    throw new JobDefinitionError('loop: max must be a positive whole number');
  const body = options.body(LOOP_BODY as LoopBody<C, S>).erased;
  if (body.kind !== 'step' || !BODY_KINDS.includes(body.rowKind))
    throw new JobDefinitionError(
      `loop: its body is a ${body.kind === 'step' ? body.rowKind : body.kind} step; a body is one of ${BODY_KINDS.join(', ')}`,
    );
  // A body's limiter or gates would be held for nothing: an iteration is a call of the loop step, so refuse them.
  if (body.limiters.length)
    throw new JobDefinitionError(
      `loop: its body names the limiter ${body.limiters.map((l) => l.name).join(', ')}, which a body doesn't hold; a model call's limiter is per call (an agent body's provider)`,
    );
  if (body.gates.length)
    throw new JobDefinitionError(
      `loop: its body names the gate ${body.gates.map((g) => g.name).join(', ')}, which a body doesn't read; gate the step before the loop`,
    );
  const onMax: LoopOnMax = options.onMax ?? 'stop';
  const onMaxRow = (LOOP_ON_MAX as Record<string, { fails: boolean }>)[onMax];
  if (!onMaxRow)
    throw new JobDefinitionError(`loop: no onMax ${onMax}; the rows are ${Object.keys(LOOP_ON_MAX).join(', ')}`);
  const run: ErasedPlainStep['run'] = async (ctx, scope) => {
    let state = options.start(ctx as C);
    for (let iteration = 1; iteration <= options.max; iteration++) {
      const id = `${scope.step}#${iteration}`;
      const inner = scope.within(id);
      const prior = state;
      state = await scope.call<S>(
        id,
        async () => {
          const next = await body.run(
            { ...ctx, state: prior, iteration, remember: inner.remember } as ErasedContext,
            inner,
          );
          const parsed = options.state.safeParse(next);
          if (!parsed.success)
            throw new NonRetryableError(`${scope.step}: iteration ${iteration}'s state does not match the loop's state`);
          return { value: parsed.data };
        },
        { kind: 'iteration', fingerprint: { iteration }, effect: 'idempotent' },
      );
      if (options.until(state, iteration)) return { state, iterations: iteration, exit: 'until' };
    }
    if (onMaxRow.fails) throw new LoopMaxError(scope.step, options.max);
    return { state, iterations: options.max, exit: 'max' };
  };
  const erased: ErasedPlainStep = {
    kind: 'step',
    rowKind: 'loop',
    shape: {
      mode: options.mode,
      state: schemaOf(options.state),
      max: options.max,
      onMax,
      body: { kind: body.rowKind, retry: body.retry ?? null, ...(body.shape ?? {}) },
    },
    run,
    recorder: undefined,
    limiters: [],
    retry: body.retry,
    effect: body.effect,
    gates: [],
    present: undefined,
  };
  return { kind: 'step', erased };
}
