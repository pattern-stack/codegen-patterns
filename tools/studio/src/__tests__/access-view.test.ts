/**
 * The Access tab's view model, over real `project access --json` payloads (`fixtures/README.md` says how each was
 * made). A wrong answer here is a tick in the wrong cell, a grant credited to the wrong chain, or a problem that
 * reads as "all fine".
 */
import { describe, expect, test } from 'bun:test';
import type { AccessIssue, GrantStep, ProjectAccess } from '@studio-shared';

import { CELL_STATES, ISSUE_RULES, ROW_STATES, STEP_KINDS } from '../drawer/access-kinds';
import { accessTabView, chainLabel } from '../drawer/access-view';
import type { AccessRow, AccessTabView } from '../drawer/access-view';

import clean from './fixtures/access-fixture.json';
import withProblems from './fixtures/access-fixture-with-problems.json';

const CLEAN = clean.access as ProjectAccess;
const PROBLEMS = withProblems.access as ProjectAccess;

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
    expect(view.summary).toBe('3 roles · 35 permissions · no problems');
    expect(view.notice).toBeUndefined();
  });

  test('one column per role, in the order declared, the default role marked', () => {
    expect(view.roles.map((r) => r.label)).toEqual(['member · default', 'bookkeeper', 'admin']);
    expect(view.roles[2]!.includes).toEqual(['member', 'bookkeeper']);
  });

  test('one group per entity, with its context, and a row per permission', () => {
    expect(view.groups.map((g) => g.entity)).toEqual(['asset', 'audit_entry', 'document', 'image', 'invoice', 'invoice_note', 'memo', 'project', 'report', 'task']);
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
    // Through a base, and through an included role: the chain names each hop. Fewest hops first.
    expect(cell(view, 'memo.read', 'admin').why).toEqual([
      'admin ← bookkeeper ← context work',
      'admin ← bookkeeper ← context work ← base document',
      'admin ← member ← do_the_work ← context work',
      'admin ← member ← do_the_work ← context work ← base document',
    ]);
    const granted = view.groups.flatMap((g) => g.rows).flatMap((r) => r.cells).filter((c) => c.state === 'granted').length;
    expect(granted).toBe(CLEAN.table.ticks.length);
  });

  test('a permission `nobody` lists says so on its row, and is no problem', () => {
    expect(row(view, 'image.delete')).toMatchObject({ state: 'nobody', note: 'nobody, on purpose' });
    expect(row(view, 'image.delete').cells.every((c) => c.state === 'not_granted')).toBe(true);
    expect(row(view, 'task.read')).toMatchObject({ state: 'covered', note: '' });
  });

  test('each row carries what the permission means', () => {
    expect(row(view, 'project.archive').about).toBe('Put a finished project away, out of every list.');
    expect(row(view, 'task.delete').about).toBe('Remove one.');
  });
});

describe('problems', () => {
  const view = accessTabView(PROBLEMS);

  test('are counted, and listed loudest first', () => {
    expect(view.summary).toBe('3 roles · 35 permissions · 3 problems');
    expect(view.issues.map((i) => [i.label, i.tone, i.at])).toEqual([
      ['Does not resolve', 'danger', 'access.roles.member.grants[1]'],
      ['Granted to no one', 'warn', 'invoice.delete'],
      ['Granted to no one', 'warn', 'task.reassign'],
    ]);
    expect(view.issues[0]!.message).toContain("the entity 'tsak', which does not exist");
  });

  test('an uncovered permission is marked on its own row, and only there', () => {
    expect(row(view, 'invoice.delete')).toMatchObject({ state: 'uncovered', note: 'granted to no one', tone: 'warn' });
    expect(view.groups.flatMap((g) => g.rows).filter((r) => r.state === 'uncovered').map((r) => r.permission)).toEqual(['invoice.delete', 'task.reassign']);
  });
});

describe('a project with no `access:` block', () => {
  const bare: ProjectAccess = {
    ...CLEAN,
    table: { configured: false, source: 'config', roles: [], grantSets: [], nobody: [], contexts: CLEAN.table.contexts, ticks: [] },
    issues: [],
  };

  test('shows the permissions with no role column, and says why', () => {
    const view = accessTabView(bare);
    expect(view.summary).toBe('0 roles · 35 permissions · no problems');
    expect(view.notice).toContain('No `access:` block');
    expect(view.roles).toEqual([]);
    expect(row(view, 'task.read').cells).toEqual([]);
  });
});

describe('vocabulary', () => {
  test('every step kind, issue rule, cell state and row state the derivation can send has a row', () => {
    const steps: GrantStep['kind'][] = ['role', 'grant_set', 'context', 'base'];
    const rules: AccessIssue['rule'][] = ['reference', 'coverage'];
    expect(Object.keys(STEP_KINDS).sort()).toEqual([...steps].sort());
    expect(Object.keys(ISSUE_RULES).sort()).toEqual([...rules].sort());
    expect(Object.keys(CELL_STATES)).toEqual(['granted', 'not_granted']);
    expect(Object.keys(ROW_STATES)).toEqual(['covered', 'nobody', 'uncovered']);
  });

  test("a chain reads as the generator's own `table.txt` does", () => {
    expect(
      chainLabel([
        { kind: 'role', name: 'admin' },
        { kind: 'role', name: 'member' },
        { kind: 'grant_set', name: 'do_the_work' },
        { kind: 'context', name: 'work' },
        { kind: 'base', name: 'document' },
      ]),
    ).toBe('admin ← member ← do_the_work ← context work ← base document');
  });
});
