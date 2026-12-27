/**
 * Template rendering tests for backend entity FK emission (issue #34)
 * and soft-delete warning comments (issue #41).
 *
 * Verifies that:
 *   - belongs_to relations emit `.references((): AnyPgColumn => parentTable.id, { onDelete: '...' })`
 *   - Default on_delete is 'restrict' when not specified in YAML
 *   - All four on_delete values are correctly mapped from YAML snake_case to Drizzle SQL form
 *   - A soft-delete warning comment is emitted when the entity has soft_delete behavior
 *   - No warning comment is emitted when the entity does not have soft_delete behavior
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

/**
 * Strip the Hygen front-matter (the `---` block at the top) so we render
 * only the body, matching what Hygen itself does before handing to EJS.
 */
function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return source;
  return lines.slice(end + 1).join('\n');
}

function render(locals: Record<string, unknown>): string {
  return ejs.render(extractBody(ENTITY_TEMPLATE), locals, { rmWhitespace: false });
}

const EMPTY_BASE_LOCALS = withEntities();

// ============================================================================
// Fixture: message entity (belongs_to conversation, cascade on hard-delete)
// ============================================================================

const messageDefinitionCascade = {
  entity: { name: 'message', plural: 'messages', pattern: 'Base' },
  fields: {
    body: { type: 'string', required: true },
  },
  relationships: {
    conversation: {
      type: 'belongs_to',
      target: 'conversation',
      foreign_key: 'conversation_id',
      nullable: false,
      on_delete: 'cascade',
    },
  },
  behaviors: [],
};

// ============================================================================
// Fixture: message entity with soft_delete and cascade (triggers #41 warning)
// ============================================================================

const messageDefinitionSoftDeleteCascade = {
  ...messageDefinitionCascade,
  behaviors: ['timestamps', 'soft_delete'],
};

// ============================================================================
// Fixture: message entity with restrict (default)
// ============================================================================

const messageDefinitionRestrict = {
  entity: { name: 'message', plural: 'messages', pattern: 'Base' },
  fields: {
    body: { type: 'string', required: true },
  },
  relationships: {
    conversation: {
      type: 'belongs_to',
      target: 'conversation',
      foreign_key: 'conversation_id',
      nullable: false,
      on_delete: 'restrict',
    },
  },
  behaviors: [],
};

// ============================================================================
// Fixture: child entity with nullable FK and set_null
// ============================================================================

const childDefinitionSetNull = {
  entity: { name: 'comment', plural: 'comments', pattern: 'Base' },
  fields: {
    body: { type: 'string', required: true },
  },
  relationships: {
    post: {
      type: 'belongs_to',
      target: 'post',
      foreign_key: 'post_id',
      nullable: true,
      on_delete: 'set_null',
    },
  },
  behaviors: [],
};

// ============================================================================
// Fixture: entity with no on_delete specified (should default to restrict)
// ============================================================================

const messageDefinitionNoOnDelete = {
  entity: { name: 'message', plural: 'messages', pattern: 'Base' },
  fields: {
    body: { type: 'string', required: true },
  },
  relationships: {
    conversation: {
      type: 'belongs_to',
      target: 'conversation',
      foreign_key: 'conversation_id',
      nullable: false,
      // on_delete omitted — should default to restrict
    },
  },
  behaviors: [],
};

// ============================================================================
// Tests
// ============================================================================

describe('entity FK emission (issue #34)', () => {
  it('emits .references() with onDelete: cascade for cascade relation', () => {
    const locals = buildBackendLocals(messageDefinitionCascade, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain(".references((): AnyPgColumn => conversations.id, { onDelete: 'cascade' })");
  });

  it('emits .references() with onDelete: restrict for restrict relation', () => {
    const locals = buildBackendLocals(messageDefinitionRestrict, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain(".references((): AnyPgColumn => conversations.id, { onDelete: 'restrict' })");
  });

  it('emits .references() with onDelete: set null for set_null relation', () => {
    const locals = buildBackendLocals(childDefinitionSetNull, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain(".references((): AnyPgColumn => posts.id, { onDelete: 'set null' })");
  });

  it('defaults to restrict when on_delete is not specified in YAML', () => {
    const locals = buildBackendLocals(messageDefinitionNoOnDelete, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // Should still emit references with restrict
    expect(output).toContain(".references((): AnyPgColumn => conversations.id, { onDelete: 'restrict' })");
  });

  it('emits .notNull() for non-nullable FK columns', () => {
    const locals = buildBackendLocals(messageDefinitionCascade, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain("conversationId: uuid('conversation_id').notNull().references(");
  });

  it('omits .notNull() for nullable FK columns', () => {
    const locals = buildBackendLocals(childDefinitionSetNull, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // nullable: true — no .notNull()
    expect(output).toContain("postId: uuid('post_id').references(");
    expect(output).not.toContain("postId: uuid('post_id').notNull()");
  });

  it('does NOT emit soft-delete warning when entity has no soft_delete behavior', () => {
    const locals = buildBackendLocals(messageDefinitionCascade, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).not.toContain('WARNING: on_delete');
    expect(output).not.toContain('ADR-021');
  });
});

describe('soft-delete FK warning (issue #41)', () => {
  it('emits WARNING comment before FK column on soft-delete entity with cascade', () => {
    const locals = buildBackendLocals(messageDefinitionSoftDeleteCascade, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain('WARNING: on_delete:');
    expect(output).toContain('ADR-021');
    // Comment must appear before the column definition
    const warningPos = output.indexOf('WARNING: on_delete:');
    const columnPos = output.indexOf("conversationId: uuid('conversation_id')");
    expect(warningPos).toBeLessThan(columnPos);
  });

  it('warning comment names the YAML on_delete value', () => {
    const locals = buildBackendLocals(messageDefinitionSoftDeleteCascade, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain("on_delete: 'cascade'");
  });

  it('emits warning on restrict relation with soft_delete too', () => {
    const softDeleteRestrict = {
      ...messageDefinitionRestrict,
      behaviors: ['soft_delete'],
    };
    const locals = buildBackendLocals(softDeleteRestrict, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // Any belongs_to on a soft-delete entity gets the warning
    expect(output).toContain('WARNING: on_delete:');
  });

  it('still emits the FK column after the warning', () => {
    const locals = buildBackendLocals(messageDefinitionSoftDeleteCascade, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain(".references((): AnyPgColumn => conversations.id, { onDelete: 'cascade' })");
  });
});

// ============================================================================
// external_id_tracking unique index emission
//
// The external_id_tracking behavior declares external_id with
// drizzleImports: ['varchar', 'index'] — it INTENDS an index. The entity
// template now emits a unique index over (provider, external_id), the
// ON CONFLICT target the integration sink's integrationUpsert relies on.
// ============================================================================

// Integrated entity declaring the behavior explicitly.
const integratedExplicitDefinition = {
  entity: { name: 'contact', plural: 'contacts', pattern: 'Integrated' },
  fields: { email: { type: 'string', required: true } },
  relationships: {},
  behaviors: ['timestamps', 'external_id_tracking'],
};

// Integrated entity that does NOT re-declare external_id_tracking — the pattern
// implies it (impliedBehaviors fold).
const integratedImpliedDefinition = {
  entity: { name: 'contact', plural: 'contacts', pattern: 'Integrated' },
  fields: { email: { type: 'string', required: true } },
  relationships: {},
  behaviors: ['timestamps'],
};

// Plain Base entity carrying the behavior directly (no pattern).
const baseWithBehaviorDefinition = {
  entity: { name: 'widget', plural: 'widgets', pattern: 'Base' },
  fields: { label: { type: 'string', required: true } },
  relationships: {},
  behaviors: ['external_id_tracking'],
};

// Plain Base entity WITHOUT the behavior — must emit no index.
const baseNoBehaviorDefinition = {
  entity: { name: 'widget', plural: 'widgets', pattern: 'Base' },
  fields: { label: { type: 'string', required: true } },
  relationships: {},
  behaviors: [],
};

describe('external_id_tracking unique index emission', () => {
  it('emits uniqueIndex over (provider, external_id) when behavior is declared explicitly', () => {
    const locals = buildBackendLocals(integratedExplicitDefinition, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain(
      "uniqueIndex('uq_contacts_provider_external_id').on(tCols.provider, tCols.externalId)",
    );
  });

  it('imports uniqueIndex from drizzle-orm/pg-core', () => {
    const locals = buildBackendLocals(integratedExplicitDefinition, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(locals.drizzleImports).toContain('uniqueIndex');
    expect(output).toContain('uniqueIndex,');
    expect(output).toContain("from 'drizzle-orm/pg-core';");
  });

  it('passes the index as the pgTable extra-config callback returning an array', () => {
    const locals = buildBackendLocals(integratedExplicitDefinition, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // (tCols) => [ ... ] form — the modern Drizzle extra-config signature.
    expect(output).toMatch(/\},\s*\(tCols\) => \[\s*[\s\S]*uniqueIndex\(/);
    // The index follows the column block (appears after providerMetadata).
    const colPos = output.indexOf("providerMetadata: jsonb('provider_metadata')");
    const idxPos = output.indexOf("uniqueIndex('uq_contacts_provider_external_id')");
    expect(colPos).toBeGreaterThan(-1);
    expect(idxPos).toBeGreaterThan(colPos);
  });

  it('emits the index for a pattern: Integrated entity that does NOT re-declare the behavior', () => {
    const locals = buildBackendLocals(integratedImpliedDefinition, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // impliedBehaviors fold — pattern: Integrated implies external_id_tracking.
    expect(locals.hasExternalIdTracking).toBe(true);
    expect(output).toContain("externalId: varchar('external_id')");
    expect(output).toContain("provider: varchar('provider')");
    expect(output).toContain("providerMetadata: jsonb('provider_metadata')");
    expect(output).toContain(
      "uniqueIndex('uq_contacts_provider_external_id').on(tCols.provider, tCols.externalId)",
    );
  });

  it('emits the index for a non-Integrated entity carrying the behavior directly', () => {
    const locals = buildBackendLocals(baseWithBehaviorDefinition, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain(
      "uniqueIndex('uq_widgets_provider_external_id').on(tCols.provider, tCols.externalId)",
    );
  });

  it('does NOT emit an index or uniqueIndex import without the behavior', () => {
    const locals = buildBackendLocals(baseNoBehaviorDefinition, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(locals.drizzleImports).not.toContain('uniqueIndex');
    expect(output).not.toContain('uniqueIndex');
    // pgTable closes with no extra-config callback.
    expect(output).not.toMatch(/\},\s*\(tCols\) => \[/);
  });
});

// ============================================================================
// belongs_to FK column inherits the underlying field's required + index
//
// When the FK column is ALSO declared as a `fields:` entry (e.g.
// `conversation_id: { type: uuid, required: true, index: true }`), the
// relationship moves that column out of processedFields into belongsTo.
// The belongs_to column must still inherit the field's `required` (→ .notNull())
// and `index: true` (→ a `<table>_<col>_idx` index) — otherwise both are
// silently dropped. The .references() FK stays intact; the v1 `relations()`
// const is no longer emitted at all (DRZ-1, #583 — Drizzle 1.0 removes the
// v1 API; REL-1/#586 refills the slot with a v2 `defineRelations()` manifest).
// ============================================================================

// Fixture: message with conversation_id declared as a required, indexed field
// AND as a belongs_to relationship (no nullable on the relationship).
const messageDefinitionFieldBackedFk = {
  entity: { name: 'message', plural: 'messages', pattern: 'Base' },
  fields: {
    body: { type: 'string', required: true },
    conversation_id: { type: 'uuid', required: true, index: true },
  },
  relationships: {
    conversation: {
      type: 'belongs_to',
      target: 'conversation',
      foreign_key: 'conversation_id',
      on_delete: 'cascade',
    },
  },
  behaviors: [],
};

describe('belongs_to FK inherits field required + index (#34 follow-on)', () => {
  it('emits .notNull() for a required:true field-backed FK (no rel.nullable)', () => {
    const locals = buildBackendLocals(messageDefinitionFieldBackedFk, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain(
      "conversationId: uuid('conversation_id').notNull().references((): AnyPgColumn => conversations.id, { onDelete: 'cascade' })",
    );
  });

  it('derives nullable:false on the belongsTo entry from the field required flag', () => {
    const locals = buildBackendLocals(messageDefinitionFieldBackedFk, EMPTY_BASE_LOCALS);
    const rel = (locals.belongsTo as any[]).find((r: any) => r.field === 'conversation_id');

    expect(rel).toBeDefined();
    expect(rel!.nullable).toBe(false);
  });

  it('emits a <table>_<col>_idx index for the field-backed FK', () => {
    const locals = buildBackendLocals(messageDefinitionFieldBackedFk, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain("index('messages_conversation_id_idx').on(tCols.conversationId)");
    // index() must be imported from drizzle-orm/pg-core
    expect(locals.drizzleImports).toContain('index');
    expect(output).toContain('index,');
  });

  it('still emits the .references() FK and emits NO v1 relations() const', () => {
    const locals = buildBackendLocals(messageDefinitionFieldBackedFk, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // .references() DB FK preserved — belongs_to still drives the FK column
    expect(output).toContain(".references((): AnyPgColumn => conversations.id, { onDelete: 'cascade' })");
    // DRZ-1 (#583): the v1 relations() const and its drizzle-orm import are gone.
    expect(output).not.toContain('Relations = relations(');
    expect(output).not.toMatch(/import \{[^}]*\brelations\b[^}]*\} from 'drizzle-orm'/);
    // The only drizzle-orm root import left is the type-only InferSelectModel.
    expect(output).toContain("import { type InferSelectModel } from 'drizzle-orm';");
  });

  it('does NOT emit the FK column twice (it stays out of processedFields)', () => {
    const locals = buildBackendLocals(messageDefinitionFieldBackedFk, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // Exactly one `conversation_id` column definition (from the belongs_to loop).
    const occurrences = output.split("uuid('conversation_id')").length - 1;
    expect(occurrences).toBe(1);
  });

  it('an explicit rel.nullable:true overrides the field required flag (no .notNull())', () => {
    const override = {
      ...messageDefinitionFieldBackedFk,
      relationships: {
        conversation: {
          type: 'belongs_to',
          target: 'conversation',
          foreign_key: 'conversation_id',
          nullable: true,
          on_delete: 'cascade',
        },
      },
    };
    const locals = buildBackendLocals(override, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    expect(output).toContain("conversationId: uuid('conversation_id').references(");
    expect(output).not.toContain("conversationId: uuid('conversation_id').notNull()");
  });

  it('emits the index for a nullable indexed FK (index independent of nullability)', () => {
    const nullableIndexed = {
      entity: { name: 'message', plural: 'messages', pattern: 'Base' },
      fields: {
        body: { type: 'string', required: true },
        conversation_id: { type: 'uuid', index: true, nullable: true },
      },
      relationships: {
        conversation: {
          type: 'belongs_to',
          target: 'conversation',
          foreign_key: 'conversation_id',
          on_delete: 'cascade',
        },
      },
      behaviors: [],
    };
    const locals = buildBackendLocals(nullableIndexed, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // nullable (no .notNull()) but indexed
    expect(output).toContain("conversationId: uuid('conversation_id').references(");
    expect(output).not.toContain("conversationId: uuid('conversation_id').notNull()");
    expect(output).toContain("index('messages_conversation_id_idx').on(tCols.conversationId)");
  });

  it('emits one when the field-backed FK says nothing about an index', () => {
    const noIndex = {
      entity: { name: 'message', plural: 'messages', pattern: 'Base' },
      fields: {
        body: { type: 'string', required: true },
        conversation_id: { type: 'uuid', required: true },
      },
      relationships: {
        conversation: {
          type: 'belongs_to',
          target: 'conversation',
          foreign_key: 'conversation_id',
          on_delete: 'cascade',
        },
      },
      behaviors: [],
    };
    const locals = buildBackendLocals(noIndex, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // required → notNull, and indexed
    expect(output).toContain("conversationId: uuid('conversation_id').notNull().references(");
    expect(output).toContain("index('messages_conversation_id_idx').on(tCols.conversationId)");
    expect(locals.drizzleImports).toContain('index');
  });

  it('does NOT emit one when the field says index: false', () => {
    const noIndex = {
      entity: { name: 'message', plural: 'messages', pattern: 'Base' },
      fields: {
        body: { type: 'string', required: true },
        conversation_id: { type: 'uuid', required: true, index: false },
      },
      relationships: {
        conversation: {
          type: 'belongs_to',
          target: 'conversation',
          foreign_key: 'conversation_id',
          on_delete: 'cascade',
        },
      },
      behaviors: [],
    };
    const locals = buildBackendLocals(noIndex, EMPTY_BASE_LOCALS);
    const output = render(locals as Record<string, unknown>);

    // required → notNull, but no index
    expect(output).toContain("conversationId: uuid('conversation_id').notNull().references(");
    expect(output).not.toContain('_idx');
    expect(locals.drizzleImports).not.toContain('index');
  });
});

// #850 — a reference is NOT NULL unless it says otherwise (Rails 5 `belongs_to`).
describe('belongs_to FK nullability default (#850)', () => {
  const undeclared = (fields: Record<string, unknown> = {}) => ({
    entity: { name: 'message', plural: 'messages', pattern: 'Base' },
    fields: { body: { type: 'string', required: true }, ...fields },
    relationships: {
      conversation: { type: 'belongs_to', target: 'conversation', foreign_key: 'conversation_id' },
    },
    behaviors: [],
  });

  it('an undeclared FK is NOT NULL and its key is required on create', () => {
    const locals = buildBackendLocals(undeclared(), EMPTY_BASE_LOCALS);
    expect(render(locals as Record<string, unknown>)).toContain(
      "conversationId: uuid('conversation_id').notNull().references(",
    );
    const fk = (locals.createFkFields as any[]).find((f) => f.camelName === 'conversationId');
    // The chain, then the API-docs description (its example is a placeholder id; src/derived/examples/).
    expect(fk.zodChainCreate).toMatch(/^z\.guid\(\)\.meta\(\{ description: /);
  });

  it('an FK field declared without nullable: is still NOT NULL', () => {
    const locals = buildBackendLocals(
      undeclared({ conversation_id: { type: 'uuid', index: true } }),
      EMPTY_BASE_LOCALS,
    );
    expect(render(locals as Record<string, unknown>)).toContain(
      "conversationId: uuid('conversation_id').notNull().references(",
    );
  });

  it('nullable: true on the FK field opts out: nullable column, optional create key', () => {
    const locals = buildBackendLocals(
      undeclared({ conversation_id: { type: 'uuid', nullable: true } }),
      EMPTY_BASE_LOCALS,
    );
    expect(render(locals as Record<string, unknown>)).toContain(
      "conversationId: uuid('conversation_id').references(",
    );
    const fk = (locals.createFkFields as any[]).find((f) => f.camelName === 'conversationId');
    expect(fk.zodChainCreate).toMatch(/^z\.guid\(\)\.nullable\(\)\.optional\(\)\.meta\(\{ description: /);
  });
});

describe('prompt-extension processBelongsTo on_delete propagation', () => {
  it('includes onDelete in belongsTo entries', () => {
    const locals = buildBackendLocals(messageDefinitionCascade, EMPTY_BASE_LOCALS);
    const rel = (locals.belongsTo as any[]).find((r: any) => r.field === 'conversation_id');

    expect(rel).toBeDefined();
    expect(rel!.onDelete).toBe('cascade');
    expect(rel!.onDeleteYaml).toBe('cascade');
  });

  it('maps set_null to Drizzle set null', () => {
    const locals = buildBackendLocals(childDefinitionSetNull, EMPTY_BASE_LOCALS);
    const rel = (locals.belongsTo as any[]).find((r: any) => r.field === 'post_id');

    expect(rel).toBeDefined();
    expect(rel!.onDelete).toBe('set null');
    expect(rel!.onDeleteYaml).toBe('set_null');
  });

  it('defaults onDelete to restrict when on_delete absent from YAML', () => {
    const locals = buildBackendLocals(messageDefinitionNoOnDelete, EMPTY_BASE_LOCALS);
    const rel = (locals.belongsTo as any[]).find((r: any) => r.field === 'conversation_id');

    expect(rel).toBeDefined();
    expect(rel!.onDelete).toBe('restrict');
    expect(rel!.onDeleteYaml).toBe('restrict');
  });
});
