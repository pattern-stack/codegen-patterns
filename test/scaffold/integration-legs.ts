/**
 * What `run-integration.ts` runs, each with a Postgres of its own when asked for alone (`--only <leg>`), so that CI runs them
 * side by side. A leaf: `ci-parts.test.ts` reads it where no package is installed.
 */
export const LEGS = ['scaffold', 'apps'] as const;
export type Leg = (typeof LEGS)[number];

/** What the leg `apps` runs, in this order, each on databases of its own. A smoke that takes `--postgres` belongs here. */
export const APP_GATES: readonly { says: string; script: string; minutes?: number }[] = [
  // PW-3a: a pattern-stack wiring project (no @nestjs) booted with @pattern-stack/wiring, CRUD through its composed use cases.
  { says: 'Pattern-stack wiring: compose + CRUD on Postgres', script: 'run-smoke-pattern-stack.ts' },
  // The five surface packages: each one's whole canonical record through the generated sink and run.
  { says: 'Surfaces: the five packages, their whole records synced on Postgres', script: 'run-smoke-surfaces.ts' },
  // H-1b: a pattern-stack + Hono project's request script: each status and body as Nest sends it.
  { says: 'Hono: routes over the commands on Postgres', script: 'run-smoke-hono.ts' },
  // H-1c: the same YAML as the Nest target and as pattern-stack + Hono: every answer and the OpenAPI document compared, held to
  // the named known differences. A limit, so that a gate that hangs fails instead of holding the job until its own.
  { says: 'Hono parity: the Nest target and the Hono app, one request script', script: 'run-parity-hono.ts', minutes: 15 },
];
