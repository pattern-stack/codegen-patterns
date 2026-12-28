/**
 * The Access tab's view model, over the derivation the CLI prints today: the access golden's own `access.json` files
 * (`test/access-golden/`, held to `codegen project access` by `src/__tests__/derived/access/access-golden.test.ts`),
 * read as they are, so this test cannot pass on a payload the CLI no longer produces. A wrong answer here is a tick
 * in the wrong cell, a grant credited to the wrong chain, or a problem that reads as "all fine".
 */
import { describe, expect, test } from 'bun:test';
import type { AccessIssue, CoverageState, ProjectAccess } from '@studio-shared';

import { CELL_STATES, COVERAGE_STATES, ISSUE_RULES, SEVERITIES } from '../drawer/access-kinds';
import { accessTabView } from '../drawer/access-view';
import type { AccessRow, AccessTabView } from '../drawer/access-view';

import clean from '../../../../test/access-golden/fixture/access.json';
import withProblems from '../../../../test/access-golden/fixture-with-problems/access.json';

const CLEAN = clean as ProjectAccess;
const PROBLEMS = withProblems as ProjectAccess;

function row(view: AccessTabView, permission: string): AccessRow {
  const found = view.groups.flatMap((g) => g.rows).find((r) => r.permission === permission);
  if (!found) throw new Error(`no row ${permission}`);
  return found;
}

const cell = (view: AccessTabView, permission: string, role: string) => {
  const found = row(view, permission).cells.find((c) => c.role === role);
  if (!found) throw new Error(`no ${role} cell on ${permission}`);
  return found;
};

describe('the table', () => {
  const view = accessTabView(CLEAN);

  test('the summary counts roles, permissions and problems', () => {
    expect(view.summary).toBe('3 roles · 43 permissions · no problems');
    expect(view.badge).toBeUndefined();
    expect(view.notice).toBeUndefined();
  });

  test('one column per role, in the order declared, the default role marked', () => {
    expect(view.roles.map((r) => r.label)).toEqual(['member · default', 'bookkeeper', 'admin']);
    expect(view.roles[2]!.includes).toEqual(['member', 'bookkeeper']);
  });

  test('one group per entity, with its context, and a row per permission', () => {
    expect(view.groups.map((g) => g.entity)).toEqual(['asset', 'audit_entry', 'contact', 'document', 'image', 'invoice', 'invoice_note', 'meeting', 'memo', 'project', 'report', 'task']);
    expect(view.groups.find((g) => g.entity === 'invoice')!.context).toBe('billing');
    expect(view.groups.find((g) => g.entity === 'audit_entry')!.context).toBeUndefined();
    // A part has no rows of its own; one that declares an action has exactly that one.
    expect(view.groups.some((g) => g.entity === 'invoice_line')).toBe(false);
    expect(view.groups.find((g) => g.entity === 'invoice_note')!.rows.map((r) => r.action)).toEqual(['delete']);
    expect(view.groups.reduce((n, g) => n + g.rows.length, 0)).toBe(CLEAN.catalog.permissions.length);
  });

  test('a cell is granted exactly when the table has the tick, and says every way it was granted', () => {
    expect(cell(view, 'task.read', 'member')).toMatchObject({ state: 'granted', text: 'yes', tone: 'ok', why: ['member ← do_the_work ← context work'] });
    expect(cell(view, 'invoice.read', 'member')).toMatchObject({ state: 'not_granted', text: '', why: [] });
    // Through an included role: the chain names each hop, as the generator printed it. Fewest hops first.
    expect(cell(view, 'memo.read', 'admin').why).toEqual(['admin ← bookkeeper ← context work', 'admin ← member ← do_the_work ← context work']);
    const tick = CLEAN.table.ticks.find((t) => t.role === 'admin' && t.permission === 'memo.read')!;
    expect(cell(view, 'memo.read', 'admin').why).toEqual(tick.via.map((c) => c.label));
    const granted = view.groups.flatMap((g) => g.rows).flatMap((r) => r.cells).filter((c) => c.state === 'granted').length;
    expect(granted).toBe(CLEAN.table.ticks.length);
  });

  test('a permission `nobody` lists says so on its row, and is no problem', () => {
    expect(row(view, 'image.delete')).toMatchObject({ state: 'nobody', note: 'nobody, on purpose' });
    expect(row(view, 'image.delete').cells.every((c) => c.state === 'not_granted')).toBe(true);
    expect(row(view, 'task.read')).toMatchObject({ state: 'granted', note: '' });
  });

  test("a base operation that reaches a kind's row shows the kind's permission it also checks", () => {
    expect(view.kindChecks).toContainEqual({ operation: 'asset.DeleteAssetUseCase', checks: ['image.delete on a row whose kind is image'] });
    expect(view.kindChecks.map((k) => k.operation)).toEqual([
      'asset.findAllKinds',
      'asset.findKindById',
      'asset.listKind',
      'asset.countKind',
      'asset.update',
      'asset.delete',
      'asset.UpdateAssetUseCase',
      'asset.DeleteAssetUseCase',
    ]);
  });

  test('each row carries what the permission means', () => {
    expect(row(view, 'project.archive').about).toBe('Put a finished project away, out of every list.');
    expect(row(view, 'task.delete').about).toBe('Remove one.');
  });
});

describe('what a read also shows', () => {
  test('is the derivation’s, a line for each entity', () => {
    const view = accessTabView(CLEAN);
    expect(view.alsoShown.find((s) => s.permission === 'meeting.read')).toEqual({
      permission: 'meeting.read',
      shows: ['contact: the host, as a reference'],
      beyond: [],
    });
    expect(view.feeds).toEqual([]);
    expect(view.outside).toEqual([]);
    expect(view.shownByWriting).toEqual([]);
    const label = 'clerk has no task.read, and gets the whole row back from update';
    expect(accessTabView({ ...CLEAN, shownByWriting: [{ entity: 'task', role: 'clerk', by: ['update'], lacks: ['task.read'], label }] }).shownByWriting).toEqual([`task: ${label}`]);
    const said = accessTabView({ ...CLEAN, feeds: [{ id: 'task_tags', read: [['tag.read'], ['task.read', 'log.read']] }], outside: [{ operations: ['membership add', 'membership remove'], decides: 'the role there' }] });
    expect(said.feeds).toEqual(['task_tags: tag.read or task.read and log.read']);
    expect(said.outside).toEqual(['membership add, membership remove: the role there']);
  });
});

describe('problems', () => {
  const view = accessTabView(PROBLEMS);

  test('are counted, and listed loudest first', () => {
    expect(view.summary).toBe('3 roles · 43 permissions · 3 problems');
    expect(view.issues.map((i) => [i.label, i.tone, i.at])).toEqual([
      ['Does not resolve', 'danger', 'access.roles.member.grants[1]'],
      ['Granted to no one', 'danger', 'invoice'],
      ['Granted to no one', 'danger', 'task'],
    ]);
    expect(view.issues[0]!.message).toContain("the entity 'tsak', which does not exist");
  });

  test('what to paste is what the CLI prints, and a clean project has nothing to', () => {
    expect(view.fix).toBe(PROBLEMS.fix!.text);
    expect(view.fix).toContain('- { entity: invoice, actions: [delete] }');
    expect(accessTabView(CLEAN).fix).toBeUndefined();
  });

  test("the badge counts them in the loudest one's tone", () => {
    expect(view.badge).toEqual({ count: 3, tone: 'danger' });
    // Warnings alone are not an error.
    const unused = { rule: 'unused', severity: 'warning', at: 'contexts.wrok', message: 'no entity is in it' } as const;
    expect(accessTabView({ ...PROBLEMS, issues: [unused, unused] }).badge).toEqual({ count: 2, tone: 'warn' });
  });

  test('an uncovered permission is marked on its own row, and only there', () => {
    expect(row(view, 'invoice.delete')).toMatchObject({ state: 'ungranted', note: 'granted to no one', tone: 'warn' });
    expect(view.groups.flatMap((g) => g.rows).filter((r) => r.state === 'ungranted').map((r) => r.permission)).toEqual(['invoice.delete', 'task.reassign']);
  });
});

describe('a project with no `access:` block', () => {
  const bare: ProjectAccess = {
    ...CLEAN,
    table: {
      ...CLEAN.table,
      configured: false,
      roles: [],
      grantSets: [],
      nobody: [],
      ticks: [],
      coverage: CLEAN.table.coverage.map((c) => ({ ...c, state: 'ungranted' as const })),
    },
    issues: [],
    notices: ['the notice the derivation says'],
  };

  test("shows the permissions with no role column, and says the derivation's notice", () => {
    const view = accessTabView(bare);
    expect(view.summary).toBe('0 roles · 43 permissions · no problems');
    expect(view.notice).toBe('the notice the derivation says');
    expect(view.roles).toEqual([]);
    expect(row(view, 'task.read').cells).toEqual([]);
  });
});

describe('vocabulary', () => {
  test('every issue rule, severity, cell state and coverage state the derivation can send has a row', () => {
    const rules: AccessIssue['rule'][] = ['reference', 'coverage', 'unnamed_tenant', 'kind_unasked', 'synced_fields', 'tenant_unsaid', 'unused'];
    const severities: AccessIssue['severity'][] = ['error', 'warning'];
    const coverage: CoverageState[] = ['granted', 'nobody', 'ungranted'];
    expect(Object.keys(ISSUE_RULES).sort()).toEqual([...rules].sort());
    expect(Object.keys(SEVERITIES).sort()).toEqual([...severities].sort());
    expect(Object.keys(CELL_STATES)).toEqual(['granted', 'not_granted']);
    expect(Object.keys(COVERAGE_STATES).sort()).toEqual([...coverage].sort());
  });
});
