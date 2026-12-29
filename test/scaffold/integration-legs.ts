/**
 * What `run-integration.ts` runs, each with a Postgres of its own when asked for alone (`--only <leg>`), so that CI runs them
 * side by side. A leaf: `ci-parts.test.ts` reads it where no package is installed.
 */
export const LEGS = ['scaffold', 'apps'] as const;
export type Leg = (typeof LEGS)[number];
