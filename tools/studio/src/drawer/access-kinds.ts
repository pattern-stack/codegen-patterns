/**
 * The Access tab's vocabulary: one table per kind the access derivation carries (`src/derived/access/types.ts`).
 * What Studio calls each kind, and which tone it takes, is decided here, once. Nothing outside this file branches on
 * a kind literal: the view model (`access-view.ts`) looks a kind up and the tab renders the descriptor it gets back.
 *
 * A tone names a token, never a colour: `AccessView.tsx` maps it to `var(--…)`, so both themes follow.
 */
import type { AccessIssue, GrantStep } from '@studio-shared';

export type Tone = 'danger' | 'warn' | 'muted';

/** How each step of a tick's provenance reads in a chain: `member ← do_the_work ← context work`. */
export const STEP_KINDS: Record<GrantStep['kind'], { label: (name: string) => string }> = {
  role: { label: (name) => name },
  grant_set: { label: (name) => name },
  context: { label: (name) => `context ${name}` },
  base: { label: (name) => `base ${name}` },
};

/** What each rule's problems are called, and how loud they are. */
export const ISSUE_RULES: Record<AccessIssue['rule'], { label: string; tone: Tone; order: number }> = {
  // A grant that names something that does not exist: generation stops on it.
  reference: { label: 'Does not resolve', tone: 'danger', order: 0 },
  // A permission no role is granted and `nobody` does not list.
  coverage: { label: 'Granted to no one', tone: 'warn', order: 1 },
};

/** What a cell of the table says. */
export type CellState = 'granted' | 'not_granted';

export const CELL_STATES: Record<CellState, { text: string; tone: Tone | 'ok' }> = {
  granted: { text: 'yes', tone: 'ok' },
  not_granted: { text: '', tone: 'muted' },
};

/** What a permission's row says beside its cells. */
export type RowState = 'covered' | 'nobody' | 'uncovered';

export const ROW_STATES: Record<RowState, { note: string; tone: Tone | 'ok' }> = {
  covered: { note: '', tone: 'ok' },
  nobody: { note: 'nobody, on purpose', tone: 'muted' },
  uncovered: { note: 'granted to no one', tone: 'warn' },
};
