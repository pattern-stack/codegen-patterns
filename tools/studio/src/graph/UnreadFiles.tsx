import type { UnreadFile } from '@studio-shared';

/**
 * The definition files the graph lacks something of, each with the generator's own reason, in one strip above the canvas
 * (CLI-2 §4, #671): a card that is missing because its YAML doesn't load, or because another file declares the same
 * entity, is never missing without a word. Nothing is shown when every definition is in the graph.
 */
export function UnreadFiles({ files }: { files: readonly UnreadFile[] }) {
  if (files.length === 0) return null;
  return (
    <div
      role="status"
      style={{
        flex: '0 0 auto',
        maxHeight: 120,
        overflowY: 'auto',
        padding: 'var(--sp-2) var(--sp-3)',
        borderBottom: '1px solid var(--s-line)',
        background: 'var(--warn-soft)',
        color: 'var(--t-primary)',
        fontSize: 11.5,
        lineHeight: 1.5,
      }}
    >
      <div style={{ fontWeight: 600, color: 'var(--warn)' }}>
        The canvas is incomplete: {files.length === 1 ? '1 file has a problem' : `${files.length} files have a problem`}
      </div>
      {files.map(({ file, reason }) => (
        <div key={file}>
          <span style={{ fontFamily: 'var(--font-mono)' }}>{file}</span>: {reason}
        </div>
      ))}
    </div>
  );
}
