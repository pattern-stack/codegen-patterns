/**
 * TEN-1 (#585) — what `tenant_scoped: true` emits (ADR-042 §5, the backend pipeline).
 *
 * One YAML flag drives five emissions, and this file is the contract for each:
 * the nullable column, its index, the `BehaviorConfig` field, the STRICT
 * enforcement override, and the per-tenant rewrite of every uniqueness
 * constraint (#784; IDENT-1: when two empty values collide). It also pins the two negative cases — a `clean` project is
 * refused outright, and an entity with a `unique: true` field emits only the
 * tenant-prefixed unique, never a bare single-column one (#511: field uniques go
 * through the same builder as `unique_indexes:`, which applies ADR-042 §5(c)).
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import {
  buildBackendLocals,
  buildIntegrationSurface,
} from '../../../templates/entity/new/backend/entity-locals.js';

function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  const end = lines.indexOf('---', 1);
  return end === -1 ? source : lines.slice(end + 1).join('\n');
}
import { withEntities } from './_entity-lookup';


const ENTITY_TEMPLATE = extractBody(
  readFileSync(
    resolve(import.meta.dir, '../../../templates/entity/new/backend/entity.ejs.t'),
    'utf8',
  ),
);
const REPOSITORY_TEMPLATE = extractBody(
  readFileSync(
    resolve(import.meta.dir, '../../../templates/entity/new/backend/repository.ejs.t'),
    'utf8',
  ),
);

const renderEntity = (locals: Record<string, unknown>): string =>
  ejs.render(ENTITY_TEMPLATE, locals, { rmWhitespace: false });
const renderRepository = (locals: Record<string, unknown>): string =>
  ejs.render(REPOSITORY_TEMPLATE, locals, { rmWhitespace: false });

/** A minimal tenant-scoped entity; `extra` layers on the case under test. */
const noteDefinition = (extra: Record<string, unknown> = {}) => ({
  entity: { name: 'note', plural: 'notes', pattern: 'Base' },
  fields: { title: { type: 'string', required: true } },
  relationships: {},
  behaviors: ['timestamps'],
  tenant_scoped: true,
  ...extra,
});

const localsFor = (def: Record<string, unknown>) => buildBackendLocals(def, withEntities());

// ============================================================================
// (a) The column
// ============================================================================

describe('tenant_scoped — the tenant_id column', () => {
  it('emits a NULLABLE uuid tenant_id', () => {
    const out = renderEntity(localsFor(noteDefinition()));
    expect(out).toContain("tenantId: uuid('tenant_id'),");
    // Nullable on purpose: flipping the flag on a live table must be an
    // additive ADD COLUMN, tightened to NOT NULL by the host after backfill.
    expect(out).not.toContain("uuid('tenant_id').notNull()");
  });

  it('emits NO .references() — the tenants table is host-owned (#636)', () => {
    const out = renderEntity(localsFor(noteDefinition()));
    expect(out).not.toMatch(/tenant_id'\)\.references/);
  });

  it('emits nothing at all when the flag is absent', () => {
    const def = noteDefinition();
    delete (def as Record<string, unknown>)['tenant_scoped'];
    const out = renderEntity(localsFor(def));
    expect(out).not.toContain('tenant_id');
  });

  it('indexes tenant_id — every scoped read filters on it', () => {
    const out = renderEntity(localsFor(noteDefinition()));
    expect(out).toContain("index('notes_tenant_id_idx').on(tCols.tenantId)");
    expect(out).toMatch(/import \{[\s\S]*\bindex,/);
  });
});

// ============================================================================
// (b) The repository
// ============================================================================

describe('tenant_scoped — the repository', () => {
  it('emits tenantScoped: true in the BehaviorConfig literal', () => {
    const out = renderRepository(localsFor(noteDefinition()));
    expect(out).toContain('tenantScoped: true');
  });

  it('emits scopeEnforcement: strict — there is no lenient opt-down', () => {
    const out = renderRepository(localsFor(noteDefinition()));
    expect(out).toContain("protected override readonly scopeEnforcement = 'strict' as const;");
  });

  it('emits the literal even for an otherwise behaviorless entity', () => {
    // The guard used to fire on timestamps/softDelete/userTracking only, which
    // would have dropped `tenantScoped: true` on the floor for this entity.
    const def = noteDefinition({ behaviors: [] });
    const out = renderRepository(localsFor(def));
    expect(out).toContain('protected override readonly behaviors: BehaviorConfig');
    expect(out).toContain('tenantScoped: true');
    // REL-2 (#587) added `ListOptions` to the same import — the typed `with`
    // include's `list` override takes it — so match the NAME, not the whole line.
    expect(out).toMatch(
      /import type \{[^}]*BehaviorConfig[^}]*\} from '@shared\/base-classes\/base-repository';/,
    );
  });

  it('a non-tenant entity states tenantScoped: false and stays lenient', () => {
    const def = noteDefinition({ tenant_scoped: false });
    const out = renderRepository(localsFor(def));
    expect(out).toContain('tenantScoped: false');
    expect(out).not.toContain('scopeEnforcement');
  });
});

// ============================================================================
// (c) Uniqueness — per tenant, not global
// ============================================================================

describe('tenant_scoped — uniqueness is per tenant', () => {
  it('prefixes tenant_id onto every unique_indexes entry, NULLS NOT DISTINCT by default (#784)', () => {
    const def = noteDefinition({
      fields: {
        title: { type: 'string', required: true },
        slug: { type: 'string', required: true },
      },
      unique_indexes: [{ fields: ['title', 'slug'] }],
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain(
      "unique('notes_tenant_id_title_slug_uniq').on(tCols.tenantId, tCols.title, tCols.slug).nullsNotDistinct()",
    );
    expect(out).not.toContain("uniqueIndex('notes_tenant_id_title_slug_uniq')");
  });

  it('opts out of NULLS NOT DISTINCT with nulls_not_distinct: false (#784)', () => {
    const def = noteDefinition({
      fields: {
        title: { type: 'string', required: true },
        slug: { type: 'string', required: true },
      },
      unique_indexes: [{ fields: ['title', 'slug'], nulls_not_distinct: false }],
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain(
      "uniqueIndex('notes_tenant_id_title_slug_uniq').on(tCols.tenantId, tCols.title, tCols.slug)",
    );
    expect(out).not.toContain('nullsNotDistinct');
  });

  it('a partial entry is a tenant-prefixed uniqueIndex with a where (#784), and a second one for the rows with no tenant (IDENT-1)', () => {
    const def = noteDefinition({
      behaviors: ['timestamps', 'soft_delete'],
      unique_indexes: [{ fields: ['title'], where: 'deleted_at IS NULL', name: 'notes_live_title_uniq' }],
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain(
      "uniqueIndex('notes_live_title_uniq').on(tCols.tenantId, tCols.title).where(sql`${tCols.deletedAt} IS NULL`)",
    );
    expect(out).toContain(
      "uniqueIndex('notes_live_title_uniq_no_tenant').on(tCols.title).where(sql`(${tCols.deletedAt} IS NULL) AND ${tCols.tenantId} IS NULL`)",
    );
    expect(out).toContain("import { sql, type InferSelectModel } from 'drizzle-orm';");
  });

  it('rejects tenant_id in fields: on a tenant-scoped entity (#784 C2)', () => {
    const def = noteDefinition({ unique_indexes: [{ fields: ['tenant_id', 'title'] }] });
    expect(() => localsFor(def)).toThrow(/tenant_id/);
  });

  it('preserves an author-supplied index name while still prefixing the column', () => {
    const def = noteDefinition({
      fields: {
        title: { type: 'string', required: true },
        slug: { type: 'string', required: true },
      },
      unique_indexes: [{ fields: ['title', 'slug'], name: 'my_constraint' }],
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain("unique('my_constraint').on(tCols.tenantId, tCols.title, tCols.slug).nullsNotDistinct()");
  });

  it('leaves unique_indexes alone when the entity is not tenant-scoped', () => {
    const def = noteDefinition({
      tenant_scoped: false,
      fields: {
        title: { type: 'string', required: true },
        slug: { type: 'string', required: true },
      },
      unique_indexes: [{ fields: ['title', 'slug'] }],
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain("uniqueIndex('notes_title_slug_uniq').on(tCols.title, tCols.slug)");
    expect(out).not.toContain('tenantId');
  });

  it('emits only the tenant-prefixed unique for a `unique: true` field (#511)', () => {
    const def = noteDefinition({
      fields: { title: { type: 'string', required: true, unique: true } },
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain(
      "unique('notes_tenant_id_title_uniq').on(tCols.tenantId, tCols.title).nullsNotDistinct()",
    );
    // no global unique that would forbid two tenants holding the same title
    expect(out).not.toContain('.unique()');
    expect(out).not.toContain("uniqueIndex('notes_title_uniq')");
  });

  it('keeps index: true alongside the tenant unique (#511)', () => {
    const def = noteDefinition({
      fields: { title: { type: 'string', required: true, unique: true, index: true } },
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain("index('notes_title_idx').on(tCols.title)");
    expect(out).toContain(
      "unique('notes_tenant_id_title_uniq').on(tCols.tenantId, tCols.title).nullsNotDistinct()",
    );
  });

  // D1 of #784 (one NULL per tenant) turned over by IDENT-1: an optional unique field is unique when present.
  it('D1: a nullable `unique: true` field allows any number of empty values: one index per tenant, one for the rows with no tenant', () => {
    const def = noteDefinition({ fields: { code: { type: 'string', unique: true } } });
    const out = renderEntity(localsFor(def));
    expect(out).toContain("uniqueIndex('notes_tenant_id_code_uniq').on(tCols.tenantId, tCols.code)");
    expect(out).toContain("uniqueIndex('notes_code_uniq').on(tCols.code).where(sql`${tCols.tenantId} IS NULL`)");
    expect(out).not.toContain('nullsNotDistinct');
    expect(out).toContain("import { sql, type InferSelectModel } from 'drizzle-orm';");
  });

  it('... and over a NOT NULL tenant column it needs no second index', () => {
    const def = noteDefinition({
      fields: { tenant_id: { type: 'uuid', required: true }, code: { type: 'string', unique: true } },
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain("uniqueIndex('notes_tenant_id_code_uniq').on(tCols.tenantId, tCols.code)");
    expect(out).not.toContain('notes_code_uniq');
  });

  it('nulls_not_distinct: true keeps every empty value equal over a nullable column', () => {
    const def = noteDefinition({
      fields: { title: { type: 'string', required: true }, shelf: { type: 'string' } },
      unique_indexes: [{ fields: ['shelf', 'title'], nulls_not_distinct: true }],
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain(
      "unique('notes_tenant_id_shelf_title_uniq').on(tCols.tenantId, tCols.shelf, tCols.title).nullsNotDistinct()",
    );
    expect(out).not.toContain("'notes_shelf_title_uniq'");
  });

  describe('the second name of a partial entry fits in 63 bytes (C5)', () => {
    const named = (length: number) =>
      noteDefinition({
        behaviors: ['timestamps', 'soft_delete'],
        unique_indexes: [{ fields: ['title'], where: 'deleted_at IS NULL', name: 'n'.repeat(length) }],
      });

    it('a name of 53 characters generates', () => {
      expect(renderEntity(localsFor(named(53)))).toContain(`'${'n'.repeat(53)}_no_tenant'`);
    });

    it('one of 54 is refused, naming the entry`s own `name:` and the limit, not the table', () => {
      expect(() => localsFor(named(54))).toThrow(
        "is 64 bytes; Postgres keeps 63 and would truncate it. It is that entry's own `name:` with '_no_tenant' added, " +
          'for the rows with no tenant: shorten that `name:` to 53 bytes or fewer.',
      );
      expect(() => localsFor(named(54))).not.toThrow(/entity\.table/);
    });

    it('... and so is a non-partial entry that gets a second index, but not one that is a single constraint', () => {
      const entry = (extra: Record<string, unknown>) =>
        noteDefinition({
          fields: { code: { type: 'string' } },
          unique_indexes: [{ fields: ['code'], name: 'n'.repeat(54), ...extra }],
        });
      expect(() => localsFor(entry({}))).toThrow('shorten that `name:` to 53 bytes or fewer.');
      expect(() => localsFor(entry({ nulls_not_distinct: true }))).not.toThrow();
    });
  });

  describe('a natural key every upsert can conflict on (C6)', () => {
    const keyed = (tenant: Record<string, unknown>, entry: Record<string, unknown>) =>
      noteDefinition({
        fields: { ...tenant, title: { type: 'string', required: true } },
        unique_indexes: [{ fields: ['title'], natural_key: true, ...entry }],
      });

    it('nulls_not_distinct: false over a tenant column that can be empty is refused', () => {
      expect(() => localsFor(keyed({}, { nulls_not_distinct: false }))).toThrow(
        "'note' unique_indexes[0]: natural_key with nulls_not_distinct: false, and the tenant column 'tenant_id' can be empty. " +
          'Rows with no tenant would never conflict, so each upsert would insert another one. Drop nulls_not_distinct.',
      );
    });

    it('it is allowed over a NOT NULL tenant column, and without the key', () => {
      expect(() => localsFor(keyed({ tenant_id: { type: 'uuid', required: true } }, { nulls_not_distinct: false }))).not.toThrow();
      expect(() => localsFor(keyed({}, {}))).not.toThrow();
    });

    it('a key that became two indexes is refused, whatever let it through (R11 does, in the schema)', () => {
      const def = noteDefinition({
        fields: { title: { type: 'string' } },
        unique_indexes: [{ fields: ['title'], natural_key: true }],
      });
      expect(() => localsFor(def)).toThrow(
        "'note' unique_indexes[0]: natural_key became 2 indexes (notes_tenant_id_title_uniq, notes_title_uniq), and an upsert has one conflict target.",
      );
    });
  });

  it('a name that clashes with a second index says which index has it: its author never wrote that name', () => {
    const def = noteDefinition({
      behaviors: ['timestamps', 'soft_delete'],
      fields: { code: { type: 'string' } },
      unique_indexes: [{ fields: ['code'] }, { fields: ['code'], where: 'deleted_at IS NULL', name: 'notes_code_uniq' }],
    });
    expect(() => localsFor(def)).toThrow(
      "constraint name 'notes_code_uniq' is used by both unique_indexes[0] (its index for the rows with no tenant) and unique_indexes[1].",
    );
  });

  it('prefixes the tenant on a unique belongs_to FK (#511)', () => {
    const def = noteDefinition({
      fields: { account_id: { type: 'uuid', required: true, unique: true } },
      relationships: {
        account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' },
      },
    });
    const out = renderEntity(localsFor(def));
    expect(out).toContain(
      "unique('notes_tenant_id_account_id_uniq').on(tCols.tenantId, tCols.accountId).nullsNotDistinct()",
    );
    expect(out).not.toContain("uniqueIndex('notes_account_id_uniq')");
  });
});

// ============================================================================
// (d) external_id_tracking — the ON CONFLICT target
// ============================================================================

describe('tenant_scoped + external_id_tracking', () => {
  const integratedDef = (tenantScoped: boolean) => ({
    entity: { name: 'lead', plural: 'leads', pattern: 'Integrated' },
    fields: { name: { type: 'string', required: true } },
    relationships: {},
    behaviors: ['timestamps', 'external_id_tracking'],
    tenant_scoped: tenantScoped,
  });

  /** The same entity with a tenant column that cannot be empty. */
  const notNullTenant = () => {
    const def = integratedDef(true);
    return { ...def, fields: { tenant_id: { type: 'uuid', required: true }, ...def.fields } };
  };

  it('two indexes, so rows with no identity never collide: one per tenant, one for the rows with no tenant (IDENT-1)', () => {
    const out = renderEntity(localsFor(integratedDef(true)));
    expect(out).toContain(
      "uniqueIndex('uq_leads_tenant_provider_external_id').on(tCols.tenantId, tCols.provider, tCols.externalId)",
    );
    expect(out).toContain(
      "uniqueIndex('uq_leads_provider_external_id').on(tCols.provider, tCols.externalId).where(sql`${tCols.tenantId} IS NULL`)",
    );
    expect(out).not.toContain('nullsNotDistinct');
  });

  it('one index over a NOT NULL tenant column', () => {
    const out = renderEntity(localsFor(notNullTenant()));
    expect(out).toContain(
      "uniqueIndex('uq_leads_tenant_provider_external_id').on(tCols.tenantId, tCols.provider, tCols.externalId)",
    );
    expect(out).not.toContain('uq_leads_provider_external_id');
  });

  it('the repository config says the second index exists, and only when it does', () => {
    expect(renderRepository(localsFor(integratedDef(true)))).toContain('    noTenantIndex: true,\n');
    expect(renderRepository(localsFor(notNullTenant()))).not.toContain('noTenantIndex');
    expect(renderRepository(localsFor(integratedDef(false)))).not.toContain('noTenantIndex');
  });

  it('keeps the plain (provider, external_id) uniqueIndex when not tenant-scoped', () => {
    const out = renderEntity(localsFor(integratedDef(false)));
    expect(out).toContain(
      "uniqueIndex('uq_leads_provider_external_id').on(tCols.provider, tCols.externalId)",
    );
    expect(out).not.toContain('nullsNotDistinct');
  });

  it('the generated integrationConfig declares the tenant-prefixed conflict target', () => {
    // Charter I1: the runtime reads the declared target rather than
    // introspecting the table to discover the entity is tenant-scoped.
    const scoped = buildIntegrationSurface(
      'Integrated', [], [], true, false, false, undefined,
      { column: 'tenant_id', prop: 'tenantId', adopted: null }, null, true,
    ) as { integrationConfig: { conflictTarget: string[] } };
    expect(scoped.integrationConfig.conflictTarget).toEqual([
      'tenantId',
      'provider',
      'externalId',
    ]);

    const unscoped = buildIntegrationSurface(
      'Integrated', [], [], true, false, false, undefined, null,
    ) as { integrationConfig: { conflictTarget: string[] } };
    expect(unscoped.integrationConfig.conflictTarget).toEqual(['provider', 'externalId']);

    expect(() =>
      buildIntegrationSurface('Integrated', [], [], true, false, false, undefined, { column: 'tenant_id', prop: 'tenantId', adopted: null }),
    ).toThrow('must be told whether the identity has an index for the rows with no tenant');
  });

  it('the emitted repository literal carries the tenant-prefixed target', () => {
    const out = renderRepository(localsFor(integratedDef(true)));
    expect(out).toContain("conflictTarget: ['tenantId', 'provider', 'externalId']");
  });
});

// ============================================================================
// (e) The refusals — never emit a repository that claims isolation it lacks
// ============================================================================

describe('tenant_scoped — generation-time guards', () => {
  it('refuses eav_value_table (an author-declared ON CONFLICT target)', () => {
    expect(() =>
      localsFor(
        noteDefinition({
          eav_value_table: true,
          eav_definition_table: 'field_definition',
        }),
      ),
    ).toThrow(/tenant_scoped: true is not supported with eav_value_table: true/);
  });

  it('the junction schema cannot declare it at all', async () => {
    // Junctions are out of scope in v1 (TEN-1 §11). `.strict()` is what makes
    // that true rather than merely intended; asserted so it stays true.
    //
    // The assertion is differential ON PURPOSE: a fixture that fails for some
    // unrelated reason would "pass" this test while proving nothing. So the
    // same document is parsed twice — valid without the key, rejected with it.
    const { JunctionDefinitionSchema } = await import(
      '../../schema/junction-definition.schema'
    );
    const { parse: parseYaml } = await import('yaml');
    const valid = parseYaml(
      readFileSync(
        resolve(import.meta.dir, '../../../test/fixtures/junctions/opportunity_contact.yaml'),
        'utf8',
      ),
    ) as Record<string, unknown>;

    expect(JunctionDefinitionSchema.safeParse(valid).success).toBe(true);

    const withFlag = JunctionDefinitionSchema.safeParse({
      ...valid,
      tenant_scoped: true,
    });
    expect(withFlag.success).toBe(false);
    expect(JSON.stringify(withFlag.error?.issues)).toContain('tenant_scoped');
  });
});
