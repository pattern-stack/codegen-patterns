/**
 * The Access tab's view model (ACCESS-1, ADR-049 §4): `project access --json`'s payload, arranged for the screen.
 * Pure. It resolves nothing: every permission, tick and problem is the generator's; labels and tones are
 * `access-kinds.ts`'s.
 */
import type { CoverageState, ProjectAccess } from '@studio-shared';

import { CELL_STATES, COVERAGE_STATES, ISSUE_RULES, SEVERITIES } from './access-kinds';
import type { CellState, Tone } from './access-kinds';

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
  state: CoverageState;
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
  tone: 'danger' | 'warn';
  at: string;
  message: string;
}

export interface AccessTabView {
  /** `3 roles · 60 permissions · no problems` */
  summary: string;
  /** Said above the table when the project declares no `access:` block. */
  notice?: string;
  /** What a read shows of other entities, and which roles see more that way than they may read. */
  alsoShown: { permission: string; shows: string[]; beyond: string[] }[];
  /** The roles that see a row only by writing it: `invoice: clerk has no invoice.read, and …`. */
  shownByWriting: string[];
  /** The live feeds, each with what opens it: `contacts: contact.read`. */
  feeds: string[];
  /** What has no permission, and what decides instead. */
  outside: string[];
  /** What to paste into the config for the permissions no role is granted: the CLI's message, as it prints it. */
  fix?: string;
  roles: AccessRoleColumn[];
  groups: AccessGroup[];
  issues: AccessIssueRow[];
  /** The tab's badge: how many problems, in the tone of the loudest. Absent with none. */
  badge?: { count: number; tone: 'danger' | 'warn' };
  /**
   * A base's operations that also check a kind's permission on a row of that kind (a base that does not grant its
   * kinds automatically), each with the derivation's own lines: `asset.DeleteAssetUseCase` → `image.delete on a row
   * whose kind is image`.
   */
  kindChecks: { operation: string; checks: string[] }[];
  /** Service methods no permission gates yet, as `entity.method`. */
  ungated: string[];
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function accessTabView(access: ProjectAccess): AccessTabView {
  const { catalog, table } = access;
  // Each chain as the generator prints it.
  const why = new Map(table.ticks.map((t) => [`${t.role}\n${t.permission}`, t.via.map((c) => c.label)]));
  const coverage = new Map(table.coverage.map((c) => [c.permission, c.state]));

  const groups: AccessGroup[] = [];
  for (const p of catalog.permissions) {
    let group = groups[groups.length - 1];
    if (!group || group.entity !== p.entity) {
      group = { entity: p.entity, ...(p.context ? { context: p.context } : {}), rows: [] };
      groups.push(group);
    }
    const state = coverage.get(p.name)!;
    group.rows.push({
      permission: p.name,
      action: p.action,
      about: p.about,
      state,
      note: COVERAGE_STATES[state].note,
      tone: COVERAGE_STATES[state].tone,
      cells: table.roles.map((role) => {
        const chains = why.get(`${role.name}\n${p.name}`) ?? [];
        const cell: CellState = chains.length > 0 ? 'granted' : 'not_granted';
        return { role: role.name, state: cell, text: CELL_STATES[cell].text, tone: CELL_STATES[cell].tone, why: chains };
      }),
    });
  }

  const issues: AccessIssueRow[] = access.issues
    .map((issue, i) => ({ issue, i }))
    .sort((a, b) => SEVERITIES[a.issue.severity].order - SEVERITIES[b.issue.severity].order || a.i - b.i)
    .map(({ issue, i }) => ({
      key: `${i}:${issue.at}`,
      label: ISSUE_RULES[issue.rule].label,
      tone: SEVERITIES[issue.severity].tone,
      at: issue.at,
      message: issue.message,
    }));

  return {
    summary: [
      count(table.roles.length, 'role'),
      count(catalog.permissions.length, 'permission'),
      issues.length === 0 ? 'no problems' : count(issues.length, 'problem'),
    ].join(' · '),
    ...(access.notices.length > 0 ? { notice: access.notices.join(' ') } : {}),
    ...(access.fix ? { fix: access.fix.text } : {}),
    alsoShown: access.alsoShown.map((s) => ({
      permission: s.permission,
      shows: s.shows.map((e) => `${e.entity}: ${e.ways.join('; ')}`),
      beyond: s.beyond.map((b) => `${b.role} can't read ${b.entities.join(', ')}, and sees it here`),
    })),
    shownByWriting: access.shownByWriting.map((w) => `${w.entity}: ${w.label}`),
    outside: access.outside.map((o) => `${o.operations.join(', ')}: ${o.decides}`),
    feeds: access.feeds.map((f) => `${f.id}: ${f.read.map((way) => way.join(' and ')).join(' or ')}`),
    roles: table.roles.map((r) => ({
      name: r.name,
      label: r.default ? `${r.name} · default` : r.name,
      about: r.about,
      includes: r.includes,
    })),
    groups,
    issues,
    // Sorted loudest first, so the first issue's tone is the loudest.
    ...(issues.length > 0 ? { badge: { count: issues.length, tone: issues[0]!.tone } } : {}),
    kindChecks: catalog.requirements.flatMap((r) => {
      const checks = r.requires.flatMap((q) => (q.onRowKind ? [q.onRowKind.label] : []));
      return checks.length > 0 ? [{ operation: `${r.entity}.${r.name}`, checks }] : [];
    }),
    ungated: catalog.ungated.map((u) => `${u.entity}.${u.name}`),
  };
}
