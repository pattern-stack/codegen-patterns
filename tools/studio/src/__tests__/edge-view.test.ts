/**
 * The edge panel's view model (STUDIO-2 §5), over real `project surface --json`
 * payloads of the demo. A wrong answer here is a method credited to the wrong
 * side, groups out of order, or a junction half / unlisted relation that reads
 * as an empty list — "this relation generates nothing".
 */
import { describe, expect, test } from 'bun:test';
import type { ProjectApiSurface } from '@studio-shared';

import { edgeStyle } from '../graph/edge-kinds';
import { edgePanelView, relationChip } from '../inspector/edge-view';
import type { EdgePanelView } from '../inspector/edge-view';
import { EDGE_GROUPS, EDGE_INVERSE_NO_METHODS, EDGE_NO_METHOD_NO_INCLUDE, EDGE_PANEL_STATES } from '../inspector/surface-kinds';

import demo from './fixtures/demo-surface.json';

const DEMO = demo.surface as ProjectApiSurface;

function relationView(relationId: string): Extract<EdgePanelView, { state: 'relation' }> {
  const view = edgePanelView(DEMO, { relationId });
  if (view.state !== 'relation') throw new Error(`${relationId}: expected a relation view, got ${view.state}`);
  return view;
}

/** Each group as `heading: row signatures` — the panel as a reader scans it. */
function outline(view: Extract<EdgePanelView, { state: 'relation' }>): string[] {
  return view.groups.map((g) => `${g.heading}: ${g.rows.map((r) => r.signature).join(' | ') || `(${g.empty})`}`);
}

describe('edge panel — contact → account (belongs_to)', () => {
  const view = relationView('contact.relationships.account');

  test('groups in the table order: declaring side, other side, inverse, include keys', () => {
    // Order and words come from EDGE_GROUPS; this pins both.
    expect(view.groups.map((g) => g.id)).toEqual(['declaring', 'other', 'inverse', 'includes']);
    expect(outline(view)).toEqual([
      'on contact: findByAccountId(id, opts) → many',
      `on account: (${EDGE_GROUPS.other.empty})`,
      `inverse: (${EDGE_INVERSE_NO_METHODS})`,
      'Include keys: contacts.account | accounts.contacts',
    ]);
  });

  test("rows are the entity surface's own entries — kind label, origin, what they are", () => {
    // LAYER-1: a belongs_to generates one method, the repository's FK finder. There is no service accessor.
    expect(view.groups[0]!.rows).toHaveLength(1);
    expect(view.groups[0]!.rows[0]).toMatchObject({
      kindLabel: 'FK finder',
      calls: 'contact.repository.findByAccountId',
      origin: { text: '← relationships.account', edgeKind: 'belongs_to' },
    });
  });

  test("the relation chip is the relation's id, in its edge kind, linked to its declaration", () => {
    expect(view.relation).toEqual({
      kind: 'yaml',
      text: 'contact.relationships.account',
      edgeKind: 'belongs_to',
      yaml: { doc: { kind: 'entity', name: 'contact' }, path: ['relationships', 'account'] },
    });
    expect(edgeStyle(view.relation.edgeKind!).kind).toBe('belongs_to');
  });

  test("the inverse group carries the inverse's chip, in the inverse's edge kind", () => {
    const inverse = view.groups.find((g) => g.id === 'inverse');
    expect(inverse?.chip).toMatchObject({ text: 'account.relationships.contacts', edgeKind: 'has_many' });
    // The inverse `has_many` generates no method (LAYER-1): it is read through the include key below.
    expect(inverse?.rows).toEqual([]);
  });
});

describe('edge panel — account → contacts (has_many)', () => {
  const view = relationView('account.relationships.contacts');

  test("the declaring side is account; the inverse is contact's belongs_to", () => {
    expect(outline(view)).toEqual([
      `on account: (${EDGE_GROUPS.declaring.empty})`,
      `on contact: (${EDGE_GROUPS.other.empty})`,
      'inverse: findByAccountId(id, opts) → many',
      'Include keys: accounts.contacts | contacts.account',
    ]);
  });
});

describe('edge panel — never an empty list', () => {
  test('a junction half (no relationId) says it has no relation surface', () => {
    expect(edgePanelView(DEMO, {})).toEqual({ state: 'noRelation', ...EDGE_PANEL_STATES.noRelation });
  });

  test('a relation the surface does not list reads as undescribed', () => {
    const view = edgePanelView(DEMO, { relationId: 'contact.relationships.nowhere' });
    expect(view).toEqual({
      state: 'undescribed',
      relationId: 'contact.relationships.nowhere',
      title: `contact.relationships.nowhere ${EDGE_PANEL_STATES.undescribed.title}`,
      body: EDGE_PANEL_STATES.undescribed.body,
    });
  });

  test('a relation with no inverse says so in the inverse group', () => {
    const relation = DEMO.relations.find((r) => r.id === 'contact.relationships.account')!;
    const surface: ProjectApiSurface = {
      ...DEMO,
      relations: [{ ...relation, inverseOf: undefined }],
    };
    const view = edgePanelView(surface, { relationId: relation.id });
    if (view.state !== 'relation') throw new Error('expected a relation view');
    const inverse = view.groups.find((g) => g.id === 'inverse')!;
    expect(inverse.rows).toEqual([]);
    expect(inverse.empty).toBe(EDGE_GROUPS.inverse.empty);
  });

  test('a relation with no method and no include key does not say to read it through one', () => {
    // A `has_many … through:`, or a relation onto a target with no YAML: REL-1 emits no edge for either.
    const has = DEMO.relations.find((r) => r.id === 'account.relationships.contacts')!;
    const belongs = DEMO.relations.find((r) => r.id === 'contact.relationships.account')!;
    const surface: ProjectApiSurface = {
      ...DEMO,
      relations: [
        { ...has, includeKeys: [] },
        { ...belongs, generates: [], includeKeys: [] },
      ],
    };
    const view = edgePanelView(surface, { relationId: has.id });
    if (view.state !== 'relation') throw new Error('expected a relation view');
    expect(view.groups.find((g) => g.id === 'declaring')!.empty).toBe(EDGE_NO_METHOD_NO_INCLUDE);
    expect(view.groups.find((g) => g.id === 'inverse')!.empty).toBe(EDGE_NO_METHOD_NO_INCLUDE);
    expect(view.groups.find((g) => g.id === 'includes')!.empty).toBe(EDGE_GROUPS.includes.empty);
  });

  test('a generated method its entity does not list is flagged, not dropped', () => {
    const relation = DEMO.relations.find((r) => r.id === 'contact.relationships.account')!;
    const surface: ProjectApiSurface = {
      ...DEMO,
      relations: [{ ...relation, generates: [{ entity: 'contact', layer: 'service', method: 'ghost' }] }],
    };
    const view = edgePanelView(surface, { relationId: relation.id });
    if (view.state !== 'relation') throw new Error('expected a relation view');
    expect(view.groups[0]!.rows.map((r) => [r.signature, r.flags])).toEqual([['ghost', ['not on the entity surface']]]);
  });
});

describe('relationChip', () => {
  test('every demo relation gets a linked chip in its own edge kind', () => {
    for (const relation of DEMO.relations) {
      const chip = relationChip(relation);
      expect(chip.edgeKind).toBe(relation.kind);
      expect(chip.yaml?.doc).toEqual({ kind: 'entity', name: relation.from });
    }
  });
});

describe('edge panel — an `inherits:` line (RFC-0006)', () => {
  const origin = { from: 'yaml', at: { doc: { kind: 'entity', name: 'meeting' }, path: ['inherits'] } } as const;
  const method = (name: string, kind: 'with_base' | 'list_flat') => ({
    name,
    kind,
    emitted: true,
    params: [{ name: 'id' }],
    returns: 'one' as const,
    readOptions: 'none' as const,
    origin,
  });
  const surface = {
    entities: {
      meeting: {
        entity: 'meeting',
        repository: { methods: [method('findWithBase', 'with_base'), method('listFlat', 'list_flat')] },
        service: { methods: [] },
      },
    },
    relations: [
      {
        id: 'meeting.inherits',
        from: 'meeting',
        to: 'communication',
        kind: 'inherits',
        generates: [
          { entity: 'meeting', layer: 'repository', method: 'findWithBase' },
          { entity: 'meeting', layer: 'repository', method: 'listFlat' },
        ],
        includeKeys: [],
      },
    ],
    unmodelled: [],
    warnings: [],
  } as unknown as ProjectApiSurface;

  test('shows the methods the relation generates, with their provenance — not "half of a junction pairing"', () => {
    const view = edgePanelView(surface, { relationId: 'meeting.inherits' });
    if (view.state !== 'relation') throw new Error(`expected a relation view, got ${view.state}`);
    expect(view.relation.text).toBe('meeting.inherits');
    expect(view.relation.edgeKind).toBe('inherits');
    expect(outline(view)[0]).toBe('on meeting: findWithBase(id) → one | listFlat(id) → one');
    expect(view.groups[0]!.rows[0]!.origin?.text).toBe('← inherits');
  });
});
