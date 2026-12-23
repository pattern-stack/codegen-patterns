/**
 * A definition file that doesn't load is said above the canvas, with its reason (CLI-2 §4, #671): the graph is drawn from
 * the rest, and one entity's broken YAML used to take its card away without a word.
 *
 * The real `GraphPane`, with ReactFlow replaced by nothing: there is no DOM here to lay a canvas out in.
 */
import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GraphResponse, UnreadFile } from '@studio-shared';

const real = await import('@xyflow/react');
mock.module('@xyflow/react', () => ({ ...real, ReactFlow: () => <div>the canvas</div> }));

const { GraphPane } = await import('../graph/GraphPane');
const { adaptDomainGraph } = await import('../adapters/schema-adapter');

const NOTE: GraphResponse['graph'] = {
  entities: {
    note: {
      name: 'note',
      plural: 'notes',
      table: 'notes',
      fields: { id: { name: 'id', type: 'uuid', required: true, nullable: false, unique: false, index: false } },
      relationships: {},
      behaviors: [],
      sourcePath: 'entities/note.yaml',
    },
  },
  relationshipDefinitions: {},
  edges: [],
};
const EMPTY: GraphResponse['graph'] = { entities: {}, relationshipDefinitions: {}, edges: [] };

const TAG: UnreadFile = { file: 'entities/tag.yaml', reason: "expected string, received number at 'entity.plural'" };
const BOOM: UnreadFile = { file: 'src/patterns/boom.pattern.ts', reason: 'exploded at import' };

function render(graph: GraphResponse['graph'], unread: UnreadFile[]): string {
  const { nodes, edges } = adaptDomainGraph(graph);
  return renderToStaticMarkup(
    <GraphPane
      nodes={nodes}
      edges={edges}
      loading={false}
      unread={unread}
      selection={null}
      onSelect={() => {}}
      onRetry={() => {}}
      query=""
      onQueryChange={() => {}}
    />,
  ).replace(/&#x27;/g, "'");
}

/** The markup's text, in reading order. */
const text = (html: string) => html.replace(/<[^>]+>/g, '');

describe('the files the graph lacks something of', () => {
  test('each file and its reason, above the canvas that is still drawn', () => {
    const shown = text(render(NOTE, [TAG, BOOM]));
    expect(shown).toContain('The canvas is incomplete: 2 files have a problem');
    expect(shown).toContain(`${TAG.file}: ${TAG.reason}`);
    expect(shown).toContain(`${BOOM.file}: ${BOOM.reason}`);
    expect(shown.indexOf(TAG.file)).toBeLessThan(shown.indexOf('the canvas'));
  });

  test('nothing when every file loaded', () => {
    const shown = text(render(NOTE, []));
    expect(shown).toContain('the canvas');
    expect(shown).not.toContain('incomplete');
  });

  test('a project none of whose entities loads is not one without entity YAML', () => {
    const shown = text(render(EMPTY, [TAG]));
    expect(shown).toContain('1 file has a problem');
    expect(shown).toContain('No entity YAML could be read');
    expect(text(render(EMPTY, []))).toContain('found no entity YAML');
  });
});
