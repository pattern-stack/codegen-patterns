/**
 * The Drizzle release codegen is built and tested against, and the only one an app may bring. Exact, because every prerelease
 * may change what a statement answers, and `drizzle-orm` and `drizzle-kit` move together. Everything that installs Drizzle reads
 * it here: the lines `project init` prints, Studio's demo, and every harness under `test/`.
 *
 * What can't import it is held to it by `src/__tests__/config/drizzle-version.test.ts`: the dev dependencies, the peer
 * ranges and the guides.
 */
export const DRIZZLE_VERSION = '1.0.0-rc.5';

/**
 * The release after it, installed as `drizzle-orm-next`. No app is promised it: the peer range stops below it, because there
 * `db.execute` gives a date as a `Date` read in the process's time zone (DRZ-3). But a package manager only warns of a peer outside
 * its range, and it is the next one to move to, so the generated code and the runtime are held to it too: by the second
 * typecheck of `just test-baseline`, and by `just test-drizzle-next`.
 */
export const DRIZZLE_NEXT = '1.0.0-rc.6';

/** The `drizzle-orm` peer range of the published packages. */
export const DRIZZLE_PEER_RANGE = `>=${DRIZZLE_VERSION} <${DRIZZLE_NEXT}`;

/** The packages at {@link DRIZZLE_VERSION}, as an install command names them. */
export const DRIZZLE_ORM = `drizzle-orm@${DRIZZLE_VERSION}`;
export const DRIZZLE_KIT = `drizzle-kit@${DRIZZLE_VERSION}`;
