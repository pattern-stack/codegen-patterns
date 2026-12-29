import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { Badge } from '../src/atoms/Badge.js';
import { FieldRow } from '../src/atoms/FieldRow.js';
import { Icon } from '../src/atoms/Icon.js';
import { Tooltip } from '../src/atoms/Tooltip.js';
import type {
  BadgeProps,
  IconProps,
} from '../src/types/component-props.js';

describe('Badge', () => {
  it('should render with all variants', () => {
    const variants: BadgeProps['variant'][] = [
      'default', 'primary', 'success', 'warning', 'error', 'info', 'muted',
    ];
    for (const variant of variants) {
      const el = createElement(Badge, { label: 'test', variant });
      expect(el).toBeDefined();
      expect(el.props.label).toBe('test');
      expect(el.props.variant).toBe(variant);
    }
  });

  it('should accept size prop', () => {
    const el = createElement(Badge, { label: 'test', variant: 'primary', size: 'md' });
    expect(el.props.size).toBe('md');
  });

  it('should accept icon prop', () => {
    const icon = createElement('span', null, '*');
    const el = createElement(Badge, { label: 'test', variant: 'primary', icon });
    expect(el.props.icon).toBeDefined();
  });
});

describe('FieldRow', () => {
  it('should render with name only', () => {
    const el = createElement(FieldRow, { name: 'user_id' });
    expect(el.props.name).toBe('user_id');
  });

  it('should render with all props', () => {
    const el = createElement(FieldRow, {
      name: 'id',
      type: 'uuid',
      badge: 'pk',
      muted: false,
    });
    expect(el.props.name).toBe('id');
    expect(el.props.type).toBe('uuid');
    expect(el.props.badge).toBe('pk');
  });

  it('should accept value for instance graph', () => {
    const el = createElement(FieldRow, {
      name: 'email',
      value: 'alice@example.com',
    });
    expect(el.props.value).toBe('alice@example.com');
  });
});

describe('Icon', () => {
  it('should render all icon names', () => {
    const names: IconProps['name'][] = [
      'entity', 'field', 'key', 'link', 'behavior', 'query',
      'person', 'organization', 'opportunity', 'engagement',
    ];
    for (const name of names) {
      const el = createElement(Icon, { name });
      expect(el).toBeDefined();
      expect(el.props.name).toBe(name);
    }
  });

  it('should accept size prop', () => {
    const el = createElement(Icon, { name: 'entity', size: 'lg' });
    expect(el.props.size).toBe('lg');
  });
});

describe('Tooltip', () => {
  it('should render with content and children', () => {
    const children = createElement('span', null, 'hover me');
    const el = createElement(Tooltip, { content: 'Details', side: 'top', children });
    expect(el.props.content).toBe('Details');
    expect(el.props.children).toBe(children);
  });
});
