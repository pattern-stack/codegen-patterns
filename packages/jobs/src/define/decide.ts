import { DecisionUnusableError, JobDefinitionError } from '../model/errors.ts';
import type { RetryPolicy } from '../policy/retry.ts';
import type { AgentSeams, CallScope } from './calls.ts';
import type { StepPresenter } from './item-view.ts';
import type { ErasedPlainStep, StepDef } from './step.ts';

/** What a decider answers: one key (null for a refusal), its confidence (null when it has none), and the odds. */
export interface DeciderAnswer<K extends string> {
  choice: K | null;
  confidence: number | null;
  probabilities?: Readonly<Record<K, number>>;
}

/** What jobs needs from a decider: one ask, returning the choice with its confidence and probabilities. */
export interface DeciderRunnable<K extends string> {
  /** A code constant (`lights`), in the version hash. */
  readonly name: string;
  /** `decision-model`, `llm`, `in-session` or `fn`: recorded with the decision, and in the version hash. */
  readonly answers: string;
  ask(
    request: { instructions: string; choices: Readonly<Record<K, string>>; facts?: unknown },
    seams: AgentSeams,
  ): Promise<DeciderAnswer<K>>;
}

export interface DecideOptions<C, K extends string> {
  /** What decides. Jobs knows only this port; the adapter builds it from a DecisionAgent (any answer source) or code. */
  decider: DeciderRunnable<K>;
  /** What is being decided, in words. */
  instructions: string | ((ctx: C) => string);
  /** Each key and what choosing it means. */
  choices: Readonly<Record<K, string>>;
  /** What is true right now: plain JSON, checked by the decider's facts schema before it is sent. */
  facts?: (ctx: C) => unknown;
  /** Below this confidence (0..1) the `below` key is taken; a decider with no confidence counts as below. */
  minConfidence?: number;
  below?: NoInfer<K>;
  /** The key taken when there is no usable answer (a refusal, or one outside the keys). Absent: the step fails. */
  default?: NoInfer<K>;
  /** The step's retry, for an ask that fails. Default `DEFAULT_RETRY`; a recorded decision is never asked again. */
  retry?: RetryPolicy;
  present?: StepPresenter<NoInfer<Decided<K>>>;
}

/** The step's output. */
export interface Decided<K extends string> {
  /** What the decider chose; null for a refusal or a key it doesn't declare. */
  choice: K | null;
  /** The key taken: the choice, `below`, or `default`. */
  key: K;
  route: 'chosen' | 'below' | 'default';
  confidence: number | null;
  probabilities?: Readonly<Record<K, number>>;
}

/** The record a decide step's one sub-step keeps: the decision, its odds, how it was routed, and the facts it saw. */
export interface DecisionRecord<K extends string> extends Decided<K> {
  decider: string;
  answers: string;
  facts: unknown;
}

/** The keys a decide step may take, for a branch that reads it to cover: its choices (with below and default). */
export interface DecideKeys {
  readonly choices: readonly string[];
}

export interface DecideStepDefinition<C, Out> extends StepDef<C, Out> {
  readonly kind: 'step';
  readonly decideKeys: DecideKeys;
}

/** The key an answer routes to: the choice when it is usable and confident enough, else `below`, else `default`. */
export function routeOf<K extends string>(
  step: string,
  keys: readonly K[],
  answer: DeciderAnswer<K>,
  options: { minConfidence?: number; below?: K; default?: K },
): Pick<Decided<K>, 'choice' | 'key' | 'route'> {
  const choice = answer.choice !== null && keys.includes(answer.choice) ? answer.choice : null;
  if (choice === null) {
    if (options.default === undefined) throw new DecisionUnusableError(step, answer.choice);
    return { choice: null, key: options.default, route: 'default' };
  }
  const { minConfidence, below } = options;
  if (minConfidence !== undefined && below !== undefined) {
    const confident = answer.confidence !== null && answer.confidence >= minConfidence;
    if (!confident) return { choice, key: below, route: 'below' };
  }
  return { choice, key: choice, route: 'chosen' };
}

/**
 * A step whose output is one of the declared keys: the route a later `branch` takes (J-3 §1.4). The whole ask is one
 * remembered sub-step of kind `decide`, whose record is the decision with its odds: a replay takes the recorded route
 * without asking again, whatever the decider is.
 */
export function decide<C, K extends string>(options: DecideOptions<C, K>): DecideStepDefinition<C, Decided<K>> {
  const keys = Object.keys(options.choices) as K[];
  const name = options.decider?.name;
  if (!name) throw new JobDefinitionError('decide: its decider needs a name');
  if (keys.length < 2) throw new JobDefinitionError(`decide ${name}: it needs two choices or more`);
  for (const [field, key] of [
    ['below', options.below],
    ['default', options.default],
  ] as const)
    if (key !== undefined && !keys.includes(key))
      throw new JobDefinitionError(`decide ${name}: its ${field} ${key} is not one of its choices (${keys.join(', ')})`);
  const { minConfidence } = options;
  if (minConfidence !== undefined) {
    if (!(minConfidence >= 0 && minConfidence <= 1))
      throw new JobDefinitionError(`decide ${name}: minConfidence is between 0 and 1`);
    if (options.below === undefined)
      throw new JobDefinitionError(`decide ${name}: a minConfidence needs a below key to take`);
  }
  const instructionsOf = (ctx: C) =>
    typeof options.instructions === 'string' ? options.instructions : options.instructions(ctx);
  const run = async (ctx: unknown, scope: CallScope): Promise<Decided<K>> => {
    const c = ctx as C;
    const facts = options.facts?.(c);
    const request = {
      instructions: instructionsOf(c),
      choices: options.choices,
      ...(facts === undefined ? {} : { facts }),
    };
    const record = await scope.call<DecisionRecord<K>>(
      'decide',
      async () => {
        const answer = await options.decider.ask(
          request,
          scope.within('decide').seams({
            approvals: {},
            ctx,
            session: null,
            modelRetry: scope.profile.modelRetry,
            limiters: [],
            maxModelCalls: scope.profile.maxModelCalls,
            approvalTimeoutMs: scope.profile.approvalTimeoutMs,
          }),
        );
        const routed = routeOf(scope.step, keys, answer, options);
        return {
          value: {
            ...routed,
            confidence: answer.confidence,
            ...(answer.probabilities ? { probabilities: { ...answer.probabilities } } : {}),
            decider: name,
            answers: options.decider.answers,
            facts: facts ?? null,
          },
        };
      },
      // The facts are the run's, never the definition's: the fingerprint covers the question and its keys.
      { kind: 'decide', fingerprint: { instructions: request.instructions, choices: options.choices }, effect: 'idempotent' },
    );
    const { decider: _d, answers: _a, facts: _f, ...decided } = record;
    return decided;
  };
  const { present } = options;
  const erased: ErasedPlainStep = {
    kind: 'step',
    rowKind: 'decide',
    shape: {
      decider: name,
      answers: options.decider.answers,
      choices: keys.map((k) => [k, options.choices[k]]),
      minConfidence: minConfidence ?? null,
      below: options.below ?? null,
      default: options.default ?? null,
    },
    run,
    recorder: undefined,
    limiters: [],
    retry: options.retry,
    effect: 'idempotent',
    gates: [],
    present: present && ((s) => present({ ...s, output: s.output as Decided<K> | null })),
  };
  return { kind: 'step', erased, decideKeys: { choices: keys } };
}
