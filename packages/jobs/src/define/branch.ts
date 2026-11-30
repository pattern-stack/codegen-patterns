import { JobDefinitionError, RouteMissingError } from '../model/errors.ts';
import type { StepChain, StepEntry } from './define-job.ts';
import type { ErasedContext, ErasedPlainStep, StepContext, StepDef } from './step.ts';

/** The longest a step's name may be: its row's `name` column. A route's step is `<branch>.<route>.<step>`. */
export const STEP_NAME_MAX = 64;

type InputOf<C> = C extends { readonly input: infer I } ? I : never;
type OutputsOf<C> = Omit<C, keyof StepContext<unknown, Record<never, never>>>;

/** One route's steps, written as a job's are (`(s) => s.add(...)`): they read the context before the branch. */
// biome-ignore lint/suspicious/noExplicitAny: a route's outputs are its own; only its last step's type is read.
export type RouteChain<C> = (s: StepChain<InputOf<C>, OutputsOf<C>, never>) => StepChain<InputOf<C>, any, unknown>;

/** A route's last step's output. */
type LastOf<R> = R extends (s: never) => StepChain<unknown, unknown, infer L> ? L : never;

/** A branch's output: the route it took, with that route's last step's output. */
export type RouteOutputs<Routes> = {
  [K in keyof Routes & string]: { route: K; output: LastOf<Routes[K]> };
}[keyof Routes & string];

/** How a branch reads its key: a function of the context, or a decide step's `key`, by that step's name. */
export type BranchOn<C, K extends string> = ((ctx: C) => K) | { decided: string };

/** A branch as the chain expands it: its key, and each route's steps. */
export interface BranchSpec {
  on: (ctx: ErasedContext) => string;
  /** The decide step it reads, when `on` names one: its keys must all be routes (checked at definition). */
  decided: string | undefined;
  routes: Readonly<Record<string, readonly StepEntry[]>>;
}

export interface BranchStepDefinition<C, Out> extends StepDef<C, Out> {
  readonly kind: 'step';
  readonly branch: BranchSpec;
}

/** Where a route's step sits: its branch, its route, the key it runs on, and its route's earlier steps by local name. */
export interface RouteOf {
  branch: string;
  key: string;
  on: (ctx: ErasedContext) => string;
  routes: readonly string[];
  /** Earlier steps of the same route: local name → full name (`draft` → `pick.a.draft`). */
  locals: Readonly<Record<string, string>>;
}

/**
 * Runs exactly one of a fixed set of routes, keyed by `on` (J-3 §1.4). Every route is declared here, so the version
 * hash covers them all. Each route's steps are real steps with rows of their own, `<branch>.<route>.<step>`; when the
 * branch is reached, the taken route's steps run in order and every step of the other routes is `skipped`. The branch
 * step's own output is `{ route, output }`, the taken route's last step's output.
 */
export function branch<C, K extends string, Routes extends Record<K, RouteChain<C>>>(options: {
  on: BranchOn<C, K>;
  routes: Routes;
}): BranchStepDefinition<C, RouteOutputs<Routes>> {
  const { on } = options;
  const keys = Object.keys(options.routes);
  if (keys.length < 2) throw new JobDefinitionError('branch: it needs two routes or more');
  const routes: Record<string, readonly StepEntry[]> = {};
  for (const key of keys) {
    const build = (options.routes as Record<string, RouteChain<C>>)[key] as RouteChain<C>;
    const entries = (build as unknown as (s: StepChain<unknown, unknown, never>) => StepChain<unknown, unknown, unknown>)(
      routeChain([]),
    ).entries;
    if (!entries.length) throw new JobDefinitionError(`branch: route ${key} needs a step`);
    routes[key] = entries;
  }
  const keyOf =
    typeof on === 'function'
      ? (ctx: ErasedContext) => (on as (ctx: unknown) => string)(ctx)
      : (ctx: ErasedContext) => (ctx[on.decided] as { key: string }).key;
  const spec: BranchSpec = {
    on: keyOf,
    decided: typeof on === 'function' ? undefined : on.decided,
    routes,
  };
  const erased: ErasedPlainStep = {
    kind: 'step',
    rowKind: 'branch',
    shape: { routes: keys },
    // Filled in by the chain, which knows the branch's name and its routes' full step names.
    run: async () => {
      throw new JobDefinitionError('branch: a branch runs only as a step of a job');
    },
    recorder: undefined,
    limiters: [],
    retry: undefined,
    effect: 'idempotent',
    gates: [],
    present: undefined,
  };
  return { kind: 'step', erased, branch: spec };
}

/** A route's own chain: plain entries, checked as a job's are (`expandBranch` names and indexes them). */
function routeChain(entries: readonly StepEntry[]): StepChain<unknown, unknown, never> {
  return {
    entries,
    add(name: string, def: StepDef<unknown, unknown>) {
      if (entries.some((e) => e.name === name))
        throw new JobDefinitionError(`a route has two steps named ${name}`);
      if ((def as Partial<BranchStepDefinition<unknown, unknown>>).branch)
        throw new JobDefinitionError(`step ${name}: a route may not hold a branch (one level in v1)`);
      return routeChain([...entries, { name, index: entries.length, erased: def.erased }]);
    },
  } as unknown as StepChain<unknown, unknown, never>;
}

/**
 * A branch as the job's entries: every route's steps (`<branch>.<route>.<step>`, each tagged with its route), then
 * the branch's own step, which outputs the taken route and its last step's output.
 */
export function expandBranch(name: string, spec: BranchSpec, from: number, join: ErasedPlainStep): StepEntry[] {
  const out: StepEntry[] = [];
  const routes = Object.keys(spec.routes);
  const lastOf: Record<string, string> = {};
  for (const key of routes) {
    const locals: Record<string, string> = {};
    for (const local of spec.routes[key] as readonly StepEntry[]) {
      const full = `${name}.${key}.${local.name}`;
      if (full.length > STEP_NAME_MAX)
        throw new JobDefinitionError(`step ${full}: a route's step name is at most ${STEP_NAME_MAX} characters in all`);
      out.push({
        name: full,
        index: from + out.length,
        erased: local.erased,
        route: { branch: name, key, on: spec.on, routes, locals: { ...locals } },
      });
      locals[local.name] = full;
      lastOf[key] = full;
    }
  }
  out.push({
    name,
    index: from + out.length,
    branch: spec,
    erased: {
      ...join,
      run: async (ctx: ErasedContext) => {
        const key = spec.on(ctx);
        const last = lastOf[key];
        if (last === undefined) throw new RouteMissingError(name, key, routes);
        return { route: key, output: ctx[last] };
      },
    },
  });
  return out;
}

/** Whether a branch covers every key a decide step it reads may take; a definition error otherwise. */
export function checkDecidedRoutes(
  jobKey: string,
  branchName: string,
  spec: BranchSpec,
  keysOf: (step: string) => readonly string[] | undefined,
): void {
  if (spec.decided === undefined) return;
  const keys = keysOf(spec.decided);
  if (!keys)
    throw new JobDefinitionError(
      `${jobKey}/${branchName}: it reads ${spec.decided}, which is not a decide step before the branch`,
    );
  const missing = keys.filter((k) => !(k in spec.routes));
  if (missing.length)
    throw new JobDefinitionError(
      `${jobKey}/${branchName}: decide step ${spec.decided} may take ${missing.join(', ')}, which the branch has no route for`,
    );
}
