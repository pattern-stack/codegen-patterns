/**
 * The names Electric uses in the database (SYNC-1). Constants, not config: `<generated>/sync/electric.sql` sets them up
 * and `codegen project sync --check` looks for them.
 */

/** The role Electric connects as. */
export const ELECTRIC_ROLE = 'electric_user';

/** The publication Electric reads: the name it uses itself when `ELECTRIC_REPLICATION_STREAM_ID` is unset. */
export const ELECTRIC_PUBLICATION = 'electric_publication_default';
