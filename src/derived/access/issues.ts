/**
 * What each kind of access problem is, and how loud (ACCESS-1). One row per rule: every issue carries its row's
 * `severity`, so `entity new`, `codegen project access` and Studio read the same answer from the payload.
 *
 * `severity` is what generation does: `error` stops `entity new` / `junction new` and writes neither file; `warning`
 * is printed and the files are written. `codegen project access --check` fails on every issue, whatever its severity.
 *
 * `coverage` is an error (ACCESS-2c-1): once services ask (ACCESS-2c-2, released with it), a permission no role is
 * granted refuses everybody, so somebody has to have decided it. `unused` refuses nobody.
 *
 * `unnamed_tenant` is one too: work an event starts then reads no tenant's row, and fails with nobody there to see it. A
 * generated write names its event's tenant (LAYER-3), so an app that turns the option on can save.
 *
 * `kind_unasked` is one: `nobody: [image.delete]` would not hold for who may delete an asset.
 */

import type { AccessIssue } from './types.js';

export const ISSUE_RULES: Readonly<Record<AccessIssue['rule'], { severity: AccessIssue['severity'] }>> = {
	reference: { severity: 'error' },
	coverage: { severity: 'error' },
	unnamed_tenant: { severity: 'error' },
	kind_unasked: { severity: 'error' },
	synced_fields: { severity: 'warning' },
	tenant_unsaid: { severity: 'warning' },
	unused: { severity: 'warning' },
};

/** An issue of `rule`, with its row's severity. */
export function accessIssue(rule: AccessIssue['rule'], at: string, message: string): AccessIssue {
	return { rule, severity: ISSUE_RULES[rule].severity, at, message };
}
