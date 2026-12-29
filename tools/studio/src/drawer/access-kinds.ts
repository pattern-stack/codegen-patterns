/**
 * The Access tab's vocabulary: one table per kind the access derivation carries (`src/derived/access/types.ts`).
 * What Studio calls each kind, and which tone it takes, is decided here, once. Nothing outside this file branches on
 * a kind literal: the view model (`access-view.ts`) looks a kind up and the tab renders the descriptor it gets back.
 *
 * What a kind MEANS is the derivation's, never restated here: a chain's text is its `label`, a problem's loudness its
 * `severity`, a permission's coverage its `table.coverage` state. These tables only name and colour them.
 *
 * A tone names a token, never a colour: `AccessView.tsx` maps it to `var(--…)`, so both themes follow.
 */
import type { AccessIssue, CoverageState } from '@studio-shared';

export type Tone = 'danger' | 'warn' | 'muted';

/** What each rule's problems are called on the tab. */
export const ISSUE_RULES: Record<AccessIssue['rule'], { label: string }> = {
  reference: { label: 'Does not resolve' },
  coverage: { label: 'Granted to no one' },
  unnamed_tenant: { label: 'Says no tenant' },
  kind_unasked: { label: 'Goes round a kind' },
  synced_fields: { label: 'A sync can\'t save these' },
  tenant_unsaid: { label: 'Open to every tenant' },
  unused: { label: 'Reaches nothing' },
};

/** How loud each severity is: on its rows, and on the tab's badge. `order` lists the loudest first. */
export const SEVERITIES: Record<AccessIssue['severity'], { tone: Tone & ('danger' | 'warn'); order: number }> = {
  error: { tone: 'danger', order: 0 },
  warning: { tone: 'warn', order: 1 },
};

/** What a cell of the table says. */
export type CellState = 'granted' | 'not_granted';

export const CELL_STATES: Record<CellState, { text: string; tone: Tone | 'ok' }> = {
  granted: { text: 'yes', tone: 'ok' },
  not_granted: { text: '', tone: 'muted' },
};

/** What a permission's row says beside its cells, by its coverage. */
export const COVERAGE_STATES: Record<CoverageState, { note: string; tone: Tone | 'ok' }> = {
  granted: { note: '', tone: 'ok' },
  nobody: { note: 'nobody, on purpose', tone: 'muted' },
  ungranted: { note: 'granted to no one', tone: 'warn' },
};
