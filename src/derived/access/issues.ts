/**
 * What each kind of access problem is, and how loud (ACCESS-1). One row per rule: every issue carries its row's
 * `severity`, so `entity new`, `codegen project access` and Studio read the same answer from the payload.
 *
 * `severity` is what generation does: `error` stops `entity new` / `junction new` and writes neither file; `warning`
 * is printed and the files are written. `codegen project access --check` fails on every issue, whatever its severity.
 *
 * `coverage` is a warning because nothing in a generated app checks a permission yet: an ungranted one refuses
 * nobody. ACCESS-2 turns the check on and sets that row to `error` in the same change.
 */

import type { AccessIssue } from './types.js';

export const ISSUE_RULES: Readonly<Record<AccessIssue['rule'], { severity: AccessIssue['severity'] }>> = {
	reference: { severity: 'error' },
	coverage: { severity: 'warning' },
	unused: { severity: 'warning' },
};

/** An issue of `rule`, with its row's severity. */
export function accessIssue(rule: AccessIssue['rule'], at: string, message: string): AccessIssue {
	return { rule, severity: ISSUE_RULES[rule].severity, at, message };
}
