import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { lightTheme, darkTheme } from '../src/index.js';
import type {
  GraphNodeData,
  GraphEdgeData,
  GraphAdapter,
  GraphTheme,
  BadgeProps,
  FieldRowProps,
  IconProps,
  GraphNodeProps,
  DetailPanelProps,
  GraphLegendProps,
  StatusBarProps,
} from '../src/index.js';

describe('GraphNodeData', () => {
  it('should accept a minimal entity node', () => {
    const node: GraphNodeData = {
      id: 'person',
      label: 'Person',
      kind: 'entity',
    };
    expect(node.id).toBe('person');
    expect(node.kind).toBe('entity');
  });

  it('should accept a fully populated entity node', () => {
    const node: GraphNodeData = {
      id: 'person',
      label: 'Person',
      subtitle: 'persons',
      kind: 'entity',
      group: 'synced',
      fields: [
        { name: 'id', type: 'uuid', role: 'pk' },
        { name: 'name', type: 'string', role: 'required' },
        { name: 'created_at', type: 'timestamp', system: true },
      ],
      behaviors: ['timestamps', 'soft_delete'],
      fieldCount: 3,
      queryCount: 2,
      metadata: { source: 'yaml' },
    };
    expect(node.fields).toHaveLength(3);
    expect(node.behaviors).toContain('timestamps');
  });

  it('should accept a link: an entity with its two ends', () => {
    const node: GraphNodeData = {
      id: 'employment',
      label: 'Employment',
      kind: 'entity',
      linkEnds: ['person', 'organization'],
    };
    expect(node.linkEnds).toEqual(['person', 'organization']);
  });

  it('should accept a generic type parameter', () => {
    interface MyEntity { name: string; table: string }
    const node: GraphNodeData<MyEntity> = {
      id: 'test',
      label: 'Test',
      kind: 'entity',
      source: { name: 'test', table: 'tests' },
    };
    expect(node.source?.name).toBe('test');
  });
});

describe('GraphEdgeData', () => {
  it('should accept a valid edge', () => {
    const edge: GraphEdgeData = {
      id: 'person-org',
      source: 'person',
      target: 'organization',
      type: 'fk',
      cardinality: '1:N',
    };
    expect(edge.type).toBe('fk');
  });

  it('should accept all edge types', () => {
    const types: GraphEdgeData['type'][] = ['fk', 'junction', 'inline'];
    expect(types).toHaveLength(3);
  });
});

describe('Theme presets', () => {
  // The stylesheet and the presets are one theme written twice: for CSS as `light-dark(light, dark)`, for a renderer that takes
  // values as two objects. A colour changed in one only is a node drawn in two colours, so neither has its values written here.
  const css = readFileSync(new URL('../src/theme/graph-theme.css', import.meta.url), 'utf8');
  const declared = [...css.matchAll(/^\s*--graph-([a-z-]+):\s*(.+);$/gm)].map(([, name, value]) => [name!, value!] as const);
  const stylesheet = (side: 'light' | 'dark') =>
    Object.fromEntries(
      declared.map(([name, value]) => {
        const pair = /^light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\)$/.exec(value);
        return [name, pair ? pair[side === 'light' ? 1 : 2] : value];
      }),
    );
  /** `badgeColors.muted.bg` is `badge-muted-bg`, as the stylesheet names it. */
  const flat = (value: object, prefix: string[] = []): [string, unknown][] =>
    Object.entries(value).flatMap(([key, v]) => {
      const at = [...prefix, key.replace(/Colors$/, '').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)];
      return typeof v === 'object' && v !== null ? flat(v, at) : [[at.join('-'), v] as [string, unknown]];
    });

  it.each([
    ['light', lightTheme],
    ['dark', darkTheme],
  ] as [('light' | 'dark'), GraphTheme][])('the %s preset is the stylesheet\'s own side, value for value', (side, theme) => {
    expect(declared.length).toBeGreaterThan(30);
    expect(Object.fromEntries(flat(theme))).toEqual(stylesheet(side));
  });

  /** WCAG's contrast of two `#rrggbb` colours. */
  const contrast = (one: string, other: string) => {
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const [light, dark] = [luminance(one), luminance(other)].sort((x, y) => y - x);
    return (light! + 0.05) / (dark! + 0.05);
  };

  it.each([
    ['light', lightTheme],
    ['dark', darkTheme],
  ] as [string, GraphTheme][])('%s: the two texts the stylesheet promises can be read (4.5:1)', (_, theme) => {
    expect(contrast(theme.entityColor, theme.nodeBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.badgeColors.muted.text, theme.badgeColors.muted.bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('should have all badge variant colors', () => {
    const variants: BadgeProps['variant'][] = [
      'default', 'primary', 'success', 'warning', 'error', 'info', 'muted',
    ];
    for (const variant of variants) {
      expect(lightTheme.badgeColors[variant]).toBeDefined();
      expect(lightTheme.badgeColors[variant].bg).toBeDefined();
      expect(lightTheme.badgeColors[variant].text).toBeDefined();
      expect(lightTheme.badgeColors[variant].border).toBeDefined();
      expect(darkTheme.badgeColors[variant]).toBeDefined();
    }
  });

  it('should have group colors for all families', () => {
    const families = ['base', 'synced', 'activity', 'metadata', 'knowledge'];
    for (const family of families) {
      expect(lightTheme.groupColors[family]).toBeDefined();
      expect(darkTheme.groupColors[family]).toBeDefined();
    }
  });
});
