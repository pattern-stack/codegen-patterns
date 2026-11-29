/**
 * The Access tab's view model (ACCESS-1, ADR-049 §4): `project access --json`'s payload, arranged for the screen.
 * Pure. It resolves nothing: every permission, tick and problem is the generator's; labels and tones are
 * `access-kinds.ts`'s.
 */
import type { GrantStep, ProjectAccess } from '@studio-shared';

import { CELL_STATES, ISSUE_RULES, ROW_STATES, STEP_KINDS } from './access-kinds';
import type { CellState, RowState, Tone } from './access-kinds';

export interface AccessCell {
  role: string;
  state: CellState;
  text: string;
  tone: Tone | 'ok';
  /** Every way the role got the permission, shortest first. Empty when it is not granted. */
  why: string[];
}

export interface AccessRow {
  permission: string;
  action: string;
  about: string;
  state: RowState;
  note: string;
  tone: Tone | 'ok';
  cells: AccessCell[];
}

export interface AccessGroup {
  entity: string;
  context?: string;
  rows: AccessRow[];
}

export interface AccessRoleColumn {
  name: string;
  /** `member · default` */
  label: string;
  about: string;
  includes: string[];
}

export interface AccessIssueRow {
  key: string;
  label: string;
  tone: Tone;
  at: string;
  message: string;
}

export interface AccessTabView {
  /** `3 roles · 60 permissions · no problems` */
  summary: string;
  /** Said above the table when the project declares no `access:` block. */
  notice?: string;
  roles: AccessRoleColumn[];
  groups: AccessGroup[];
  issues: AccessIssueRow[];
  /** Generated methods no permission gates yet, as `entity.method`. */
  ungated: string[];
}

/** A tick's provenance as one line, the role first. */
export function chainLabel(chain: readonly GrantStep[]): string {
  return chain.map((step) => STEP_KINDS[step.kind].label(step.name)).join(' ← ');
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function accessTabView(access: ProjectAccess): AccessTabView {
  const { catalog, table } = access;
  const why = new Map(table.ticks.map((t) => [`${t.role}\n${t.permission}`, t.via.map(chainLabel)]));
  const nobody = new Set(table.nobody);
  const uncovered = new Set(access.issues.filter((i) => i.rule === 'coverage').map((i) => i.at));

  const rowState = (permission: string): RowState =>
    nobody.has(permission) ? 'nobody' : uncovered.has(permission) ? 'uncovered' : 'covered';

  const groups: AccessGroup[] = [];
  for (const p of catalog.permissions) {
    let group = groups[groups.length - 1];
    if (!group || group.entity !== p.entity) {
      group = { entity: p.entity, ...(p.context ? { context: p.context } : {}), rows: [] };
      groups.push(group);
    }
    const state = rowState(p.name);
    group.rows.push({
      permission: p.name,
      action: p.action,
      about: p.about,
      state,
      note: ROW_STATES[state].note,
      tone: ROW_STATES[state].tone,
      cells: table.roles.map((role) => {
        const chains = why.get(`${role.name}\n${p.name}`) ?? [];
        const cell: CellState = chains.length > 0 ? 'granted' : 'not_granted';
        return { role: role.name, state: cell, text: CELL_STATES[cell].text, tone: CELL_STATES[cell].tone, why: chains };
      }),
    });
  }

  const issues: AccessIssueRow[] = access.issues
    .map((issue, i) => ({ issue, i }))
    .sort((a, b) => ISSUE_RULES[a.issue.rule].order - ISSUE_RULES[b.issue.rule].order || a.i - b.i)
    .map(({ issue, i }) => ({
      key: `${i}:${issue.at}`,
      label: ISSUE_RULES[issue.rule].label,
      tone: ISSUE_RULES[issue.rule].tone,
      at: issue.at,
      message: issue.message,
    }));

  return {
    summary: [
      count(table.roles.length, 'role'),
      count(catalog.permissions.length, 'permission'),
      issues.length === 0 ? 'no problems' : count(issues.length, 'problem'),
    ].join(' · '),
    ...(table.configured
      ? {}
      : { notice: 'No `access:` block in codegen.config.yaml: no roles are declared, so nothing is granted to anyone.' }),
    roles: table.roles.map((r) => ({
      name: r.name,
      label: r.default ? `${r.name} · default` : r.name,
      about: r.about,
      includes: r.includes,
    })),
    groups,
    issues,
    ungated: catalog.ungated.map((u) => `${u.entity}.${u.name}`),
  };
}
