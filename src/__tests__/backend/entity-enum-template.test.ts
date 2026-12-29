/**
 * Template rendering tests for an `enum` field of a backend entity (ENUM-1): a `text` column typed by its choices,
 * which a named CHECK of the table holds. The literal union reaches `InferSelectModel` from the column's `enum:`.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from './_entity-lookup';

const ENTITY_TEMPLATE = readFileSync(
  resolve(import.meta.dir, '../../../templates/entity/new/backend/entity.ejs.t'),
  'utf8',
);

function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') { end = i; break; }
  }
  if (end === -1) return source;
  return lines.slice(end + 1).join('\n');
}

function render(locals: Record<string, unknown>): string {
  return ejs.render(extractBody(ENTITY_TEMPLATE), locals, { rmWhitespace: false });
}

const EMPTY_BASE_LOCALS = withEntities();

const integrationDefinition = {
  entity: { name: 'integration', plural: 'integrations', pattern: 'Base' },
  fields: {
    name: { type: 'string', required: true },
    status: { type: 'enum', choices: ['active', 'paused', 'disabled'], required: true },
  },
  relationships: {},
  behaviors: ['timestamps'],
};

describe('backend entity template — an enum field', () => {
  const out = () => render(buildBackendLocals(integrationDefinition, EMPTY_BASE_LOCALS) as Record<string, unknown>);

  it('is a text column typed by its choices, with no type of its own', () => {
    const locals = buildBackendLocals(integrationDefinition, EMPTY_BASE_LOCALS) as any;
    const statusField = locals.processedFields.find((f: any) => f.name === 'status');
    expect(statusField.drizzleChain).toBe("text('status', { enum: ['active', 'paused', 'disabled'] }).notNull()");
    expect(statusField.tsType).toBe("'active' | 'paused' | 'disabled'");
    expect(out()).toContain("status: text('status', { enum: ['active', 'paused', 'disabled'] }).notNull()");
    expect(out()).not.toContain('pgEnum');
  });

  it('is held to them by a check named for the table and the column, which the file imports what it needs for', () => {
    expect(out()).toContain("check('integrations_status_in', sql`${tCols.status} IN ('active', 'paused', 'disabled')`)");
    expect(out()).toMatch(/import \{ sql, type InferSelectModel \} from 'drizzle-orm';/);
    expect(out()).toMatch(/^\s+check,$/m);
  });

  it('leaves a plain string column beside it as it is', () => {
    expect(out()).toContain("name: text('name').notNull()");
  });

  it('prints no check where no field has choices', () => {
    const noEnum = {
      entity: { name: 'task', plural: 'tasks', pattern: 'Base' },
      fields: { title: { type: 'string', required: true } },
      relationships: {},
      behaviors: [],
    };
    const locals = buildBackendLocals(noEnum, EMPTY_BASE_LOCALS) as any;
    expect(render(locals)).not.toContain('check(');
    expect(locals.drizzleImports).not.toContain('check');
  });

  it('two entities with a field of one name get a check each', () => {
    const withRole = (name: string) => ({
      entity: { name, plural: `${name}s`, pattern: 'Base' },
      fields: { role: { type: 'enum', choices: ['a', 'b'], required: true } },
      relationships: {},
      behaviors: [],
    });
    for (const name of ['field_config', 'canonical_field']) {
      const printed = render(buildBackendLocals(withRole(name), EMPTY_BASE_LOCALS) as Record<string, unknown>);
      expect(printed).toContain(`check('${name}s_role_in', `);
    }
  });
});
