/**
 * Frontend emitter — version-pairing contract (ADR-038, FE-2; corrected by FE-0).
 *
 * The emitter emits imports against these package ranges; the generated app's
 * frontend `package.json` must install them. `@pattern-stack/codegen` itself
 * gains no runtime dependency — this constant is the single source of truth for
 * the pairing, surfaced into `generated/index.ts` (FE-3) so drift is visible in
 * the consumer. No other file states a version.
 *
 * ## Why four of these are pinned EXACTLY (FE-0, #620)
 *
 * `@tanstack/react-db`, `@tanstack/electric-db-collection` and
 * `@tanstack/query-db-collection` each declare `@tanstack/db` as an **exact**
 * dependency, and they release in lockstep. Ranging them with carets let the
 * three drift onto three different `@tanstack/db` versions, alongside the
 * direct `@tanstack/db` — four copies, four type identities, and
 * `createCollection(electricCollectionOptions(...))` (what `emit-collections.ts`
 * writes) stopped compiling with a `sync.sync` mismatch naming two of them.
 * The frontend analogue of the dual-`drizzle-orm` hazard DRZ-2 fixed.
 *
 * So the four `@tanstack/db`-bearing packages are pinned to one row
 * ({@link FRONTEND_LOCKSTEP_DEPS}), **and {@link FRONTEND_DEP_OVERRIDES} is
 * needed with them**: `@pattern-stack/frontend-patterns` asks for
 * `@tanstack/db@^0.5.11`, which the pin is outside, so without the entry it gets
 * copies of its own.
 *
 * Moving the set forward is a deliberate, one-commit change: pick another row,
 * and let `just test-smoke-frontend` (one copy, and the emitted tree compiles
 * and runs) and `just test-electric` (a row a reader may no longer see leaves
 * the page) prove it.
 *
 * See docs/specs/FE-0.md.
 */

/**
 * The lockstep set — change these four together, never one of them. Split out
 * so `project init` can hold an existing consumer `package.json` to it
 * (`mergeFrontendDeps` corrects these four; every other entry is the
 * consumer's choice).
 */
export const FRONTEND_LOCKSTEP_DEPS = {
	'@tanstack/db': '0.6.17',
	'@tanstack/react-db': '0.1.95',
	'@tanstack/electric-db-collection': '0.3.15',
	'@tanstack/query-db-collection': '1.2.1',
} as const;

export const FRONTEND_EMITTED_DEPS = {
	// The sync layer (`createEntityHooks` / `createStore`). Stays on the alpha
	// line: the `1.0.0` published on npm ships no `dist/sync` at all and is not
	// dist-tagged `latest` (docs/specs/FE-REL.md §2.1).
	'@pattern-stack/frontend-patterns': '^0.2.0-alpha.18',
	// `createColumnMapper`, imported by an emitted electric collection. The
	// range the pinned `@tanstack/electric-db-collection` itself declares, so no
	// second copy (FE-0).
	'@electric-sql/client': '^1.5.15',
	...FRONTEND_LOCKSTEP_DEPS,
	// No `@tanstack/db` in its tree, so a caret is safe here.
	'@tanstack/react-query': '^5.0.0',
} as const;

export type FrontendEmittedDeps = typeof FRONTEND_EMITTED_DEPS;

/**
 * Package-manager overrides the generated frontend `package.json` must carry.
 *
 * `$@tanstack/db` resolves every transitive copy to the direct dependency
 * declared in {@link FRONTEND_EMITTED_DEPS} — so the version lives in exactly
 * one place. pnpm reads `pnpm.overrides` and yarn reads `resolutions`;
 * consumers on those managers mirror this entry there — the init notice says
 * so rather than emitting syntax this repo has not verified.
 *
 * **Needed, not a precaution.** `@pattern-stack/frontend-patterns` asks for
 * `@tanstack/db@^0.5.11`, outside the pin: without this entry the tree holds
 * several copies, and the emitted collections stop compiling.
 * `just test-smoke-frontend` fails without it. So `project init` rewrites any
 * other value, as it does the pins.
 */
export const FRONTEND_DEP_OVERRIDES = {
	'@tanstack/db': '$@tanstack/db',
} as const;

export type FrontendDepOverrides = typeof FRONTEND_DEP_OVERRIDES;
