// STAND-IN: see versions.ts.
/**
 * The states of a version (`version_of`, VERSION-1), as data: which of its columns are set in each. The ONE statement
 * of them. The generator prints the partial uniques from it ("at most one draft per owner"); the runtime builds its
 * predicates (`versionIs`, `./versions`), the state a refusal names, and `versionState` from it.
 *
 * A leaf: it imports nothing, so the generator (`src/schema/versions.ts`) reads it too.
 */

/** The columns a state is read from, as the table's property keys. */
export type VersionStateColumn = 'frozenAt' | 'liveFrom' | 'liveUntil';

/** In lifecycle order. A row is in exactly one of them: the table's checks allow no other combination. */
export const VERSION_STATES = {
  /** Being edited. The only state that is not frozen. */
  draft: { frozenAt: 'null' },
  /** Frozen and numbered, never yet in force. */
  waiting: { frozenAt: 'set', liveFrom: 'null' },
  /** In force. */
  live: { liveFrom: 'set', liveUntil: 'null' },
  /** Was in force, and is not any more. */
  past: { liveUntil: 'set' },
} as const satisfies Readonly<Record<string, Readonly<Partial<Record<VersionStateColumn, 'set' | 'null'>>>>>;

export type VersionState = keyof typeof VERSION_STATES;

/** What a version's state is read from. */
export type VersionStateRow = Readonly<Record<VersionStateColumn, unknown>>;

/** The conditions of a state, one per column it asks about. */
export function versionStateConditions(state: VersionState): Array<{ column: VersionStateColumn; is: 'set' | 'null' }> {
  return Object.entries(VERSION_STATES[state]).map(([column, is]) => ({
    column: column as VersionStateColumn,
    is: is as 'set' | 'null',
  }));
}

/** The state of a version row. Throws for a row in none, which the table's checks refuse to store. */
export function versionState(row: VersionStateRow): VersionState {
  const isNull = (column: VersionStateColumn) => {
    const value = row[column];
    // A column mask that left one out would read as "not set": refuse it rather than call a live version a draft.
    if (value === undefined) throw new Error(`versionState: the row has no '${column}' — read all of frozenAt, liveFrom and liveUntil.`);
    return value === null;
  };
  const states = Object.keys(VERSION_STATES) as VersionState[];
  const state = states.find((s) => versionStateConditions(s).every(({ column, is }) => isNull(column) === (is === 'null')));
  if (state === undefined) throw new Error('versionState: the row is in no state a version can be in.');
  return state;
}
