import { useMemo, useState } from 'react';
import type { ProjectAccess } from '@studio-shared';

import { EmptyState, ErrorState, LoadingState, SectionLabel } from '../ui/primitives';
import type { Tone } from './access-kinds';
import { accessTabView } from './access-view';
import type { AccessCell, AccessRow } from './access-view';

/** The access table as the App holds it: fetched apart from the graph and the surface. */
export type AccessState =
  | { status: 'loading' }
  | { status: 'ready'; access: ProjectAccess }
  | { status: 'error'; error: { title: string; detail?: string } };

/** A tone is a token, so both themes follow. */
const TONE_COLOR: Record<Tone | 'ok', string> = {
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  muted: 'var(--t-muted)',
};

const cellStyle: React.CSSProperties = {
  padding: '3px var(--sp-3)',
  borderBottom: '1px solid var(--s-line)',
  textAlign: 'left',
  whiteSpace: 'nowrap',
};

/**
 * Who can do what (ACCESS-1, ADR-049 §4): every permission by every role, and for the selected cell, where the grant
 * comes from. Renders `access-view.ts`'s rows and nothing else.
 */
export function AccessView({ state, onRetry }: { state: AccessState; onRetry: () => void }) {
  const view = useMemo(() => (state.status === 'ready' ? accessTabView(state.access) : null), [state]);
  const [picked, setPicked] = useState<{ row: AccessRow; cell: AccessCell } | null>(null);

  if (state.status === 'error') {
    return <ErrorState title={state.error.title} detail={state.error.detail} onRetry={onRetry} />;
  }
  if (state.status === 'loading' || view == null) return <LoadingState label="Working out who can do what…" />;
  // The problems show whether or not there is a permission yet: a bad `default_role` is one before any entity.
  const problems = view.issues.length > 0 && (
    <section style={{ marginBottom: 'var(--sp-3)' }}>
      <SectionLabel>Problems</SectionLabel>
      {view.issues.map((issue) => (
        <div key={issue.key} style={{ display: 'flex', gap: 'var(--sp-2)', padding: '2px var(--sp-2)' }}>
          <span style={{ color: TONE_COLOR[issue.tone], fontWeight: 600, whiteSpace: 'nowrap' }}>{issue.label}</span>
          <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--t-secondary)', whiteSpace: 'nowrap' }}>{issue.at}</span>
          <span style={{ color: 'var(--t-secondary)', whiteSpace: 'pre-wrap' }}>{issue.message}</span>
        </div>
      ))}
      {view.fix != null && (
        <pre style={{ margin: 'var(--sp-2)', fontFamily: 'var(--font-mono)', color: 'var(--t-primary)', whiteSpace: 'pre-wrap' }}>{view.fix}</pre>
      )}
    </section>
  );
  if (view.groups.length === 0) {
    return (
      <div style={{ height: '100%', overflow: 'auto', padding: 'var(--sp-3)', fontSize: 12 }}>
        {problems}
        <EmptyState title="No permissions yet" body="A permission is derived from each entity's generated operations. Add an entity to see it here." />
      </div>
    );
  }

  return (
    <div style={{ height: '100%', overflow: 'auto', padding: 'var(--sp-3)', fontSize: 12 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--sp-3)', marginBottom: 'var(--sp-2)' }}>
        <span style={{ fontWeight: 600 }}>Who can do what</span>
        <span style={{ color: 'var(--t-muted)' }}>{view.summary}</span>
      </div>

      {view.notice != null && (
        <div style={{ marginBottom: 'var(--sp-3)', color: 'var(--t-secondary)' }}>{view.notice}</div>
      )}

      {problems}

      <div
        style={{
          marginBottom: 'var(--sp-2)',
          padding: 'var(--sp-2) var(--sp-3)',
          borderRadius: 'var(--r-md)',
          background: 'var(--s-raised)',
          color: 'var(--t-secondary)',
          minHeight: 20,
        }}
      >
        {picked == null ? (
          'Click a cell to see where the grant comes from.'
        ) : picked.cell.why.length === 0 ? (
          <>
            <b>{picked.cell.role}</b> is not granted <code>{picked.row.permission}</code>.
          </>
        ) : (
          <>
            <b>{picked.cell.role}</b> is granted <code>{picked.row.permission}</code> ({picked.row.about}) through:{' '}
            {picked.cell.why.map((chain) => (
              <code key={chain} style={{ marginRight: 'var(--sp-3)' }}>
                {chain}
              </code>
            ))}
          </>
        )}
      </div>

      <table style={{ borderCollapse: 'collapse', fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>
        <thead>
          <tr>
            <th style={{ ...cellStyle, color: 'var(--t-muted)', fontWeight: 600 }}>permission</th>
            {view.roles.map((role) => (
              <th
                key={role.name}
                title={role.includes.length > 0 ? `${role.about} Includes ${role.includes.join(', ')}.` : role.about}
                style={{ ...cellStyle, color: 'var(--t-primary)', fontWeight: 600 }}
              >
                {role.label}
              </th>
            ))}
            <th style={cellStyle} />
          </tr>
        </thead>
        <tbody>
          {view.groups.flatMap((group) =>
            group.rows.map((row) => (
              <tr key={row.permission}>
                <td title={row.about} style={{ ...cellStyle, color: 'var(--t-primary)' }}>
                  {row.permission}
                </td>
                {row.cells.map((cell) => {
                  const isPicked = picked?.row.permission === row.permission && picked.cell.role === cell.role;
                  return (
                    <td
                      key={cell.role}
                      title={cell.why.join('\n')}
                      onClick={() => setPicked({ row, cell })}
                      style={{
                        ...cellStyle,
                        cursor: 'pointer',
                        color: TONE_COLOR[cell.tone],
                        background: isPicked ? 'var(--accent-soft)' : 'transparent',
                      }}
                    >
                      {cell.text}
                    </td>
                  );
                })}
                <td style={{ ...cellStyle, color: TONE_COLOR[row.tone], fontFamily: 'inherit' }}>{row.note}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>

      {view.kindChecks.length > 0 && (
        <section style={{ marginTop: 'var(--sp-3)', color: 'var(--t-secondary)' }}>
          <SectionLabel>Checked on the row's kind</SectionLabel>
          <div style={{ marginBottom: 'var(--sp-1)', color: 'var(--t-muted)' }}>
            A base that does not grant its kinds automatically: each of its operations that reaches a kind's row also
            checks that kind's permission, on a row of that kind.
          </div>
          {view.kindChecks.map((k) => (
            <div key={k.operation} style={{ fontFamily: 'var(--font-mono)', padding: '1px var(--sp-2)' }}>
              {k.operation}: {k.checks.join('; ')}
            </div>
          ))}
        </section>
      )}

      {(view.alsoShown.length > 0 || view.feeds.length > 0) && (
        <section style={{ marginTop: 'var(--sp-3)', color: 'var(--t-secondary)' }}>
          <SectionLabel>What a read also shows</SectionLabel>
          <div style={{ marginBottom: 'var(--sp-1)', color: 'var(--t-muted)' }}>
            The check is on the entity that is asked for. These come with it.
          </div>
          {view.alsoShown.map((s) => (
            <div key={s.permission} style={{ fontFamily: 'var(--font-mono)', padding: '1px var(--sp-2)' }}>
              {s.permission}: {s.shows.join(' · ')}
              {s.beyond.length > 0 && <div style={{ color: TONE_COLOR.warn }}>{s.beyond.join('. ')}</div>}
            </div>
          ))}
          {view.feeds.length > 0 && <div style={{ padding: '1px var(--sp-2)' }}>Live feeds, and what opens each, for every row of the workspace: {view.feeds.join(' · ')}</div>}
        </section>
      )}

      {view.shownByWriting.length > 0 && (
        <section style={{ marginTop: 'var(--sp-3)', color: 'var(--t-secondary)' }}>
          <SectionLabel>Who sees a row by writing it</SectionLabel>
          {view.shownByWriting.map((line) => (
            <div key={line} style={{ fontFamily: 'var(--font-mono)', padding: '1px var(--sp-2)', color: TONE_COLOR.warn }}>
              {line}
            </div>
          ))}
        </section>
      )}

      {view.outside.length > 0 && (
        <section style={{ marginTop: 'var(--sp-3)', color: 'var(--t-secondary)' }}>
          <SectionLabel>Has no permission</SectionLabel>
          <div style={{ marginBottom: 'var(--sp-1)', color: 'var(--t-muted)' }}>Not operations of an entity. What decides instead:</div>
          {view.outside.map((o) => (
            <div key={o} style={{ padding: '1px var(--sp-2)' }}>
              {o}
            </div>
          ))}
        </section>
      )}

      {view.ungated.length > 0 && (
        <section style={{ marginTop: 'var(--sp-3)', color: 'var(--t-muted)' }}>
          <SectionLabel>Not gated by codegen</SectionLabel>
          Service methods codegen didn't generate and can't vouch for: {view.ungated.join(', ')}
        </section>
      )}
    </div>
  );
}
