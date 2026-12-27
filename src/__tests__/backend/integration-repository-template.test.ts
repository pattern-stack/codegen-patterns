/**
 * Template-emission tests for the integrated-entity integration surface (#374).
 *
 * Verifies that `pattern: Integrated` repositories emit:
 *   - TIntegrationWrite / TIntegrationProjection interfaces (nullable-aware, FK write-keys,
 *     projection omits provider/providerMetadata)
 *   - the hand-emitted integrationConfig literal, each resolver naming its parent's scope in the relations manifest
 *     (`ref: SCOPES.<table>`; none for a self-FK), so the lookup reads the caller's tenant only (IDENT-1)
 *   - an import of the parent's own table for a family child (`via`), and of nothing else (#368)
 *   - the widened `extends IntegratedEntityRepository<E, EWrite, EProjection>`
 *   - the eav writeCustomFields override + FieldValueService injection
 * and that non-Integrated entities emit none of it.
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import {
  buildBackendLocals,
  buildIntegrationSurface,
} from '../../../templates/entity/new/backend/entity-locals.js';
import { renderEntities } from '../derived/_render';
import { withEntities } from './_entity-lookup';
import { entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';

const REPO_TEMPLATE = readFileSync(
  resolve(import.meta.dir, '../../../templates/entity/new/backend/repository.ejs.t'),
  'utf8',
);

function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i] === '---') { end = i; break; }
  return end === -1 ? source : lines.slice(end + 1).join('\n');
}
const render = (locals: Record<string, unknown>) =>
  ejs.render(extractBody(REPO_TEMPLATE), locals, { rmWhitespace: false });

// ============================================================================
// Fixtures
// ============================================================================

// Self-FK integrated entity (the account oracle shape).
const account = {
  entity: { name: 'account', plural: 'accounts', pattern: 'Integrated' },
  fields: {
    user_id: { type: 'uuid', required: true },
    name: { type: 'string', required: true },
    domain: { type: 'string', nullable: true },
    employee_count: { type: 'integer', nullable: true },
  },
  behaviors: ['timestamps'],
  relationships: {
    parent_account: {
      type: 'belongs_to', target: 'account', foreign_key: 'parent_account_id',
      nullable: true, on_delete: 'set_null',
    },
  },
};

// Non-self integrated FK (contact belongs_to account) + soft_delete + eav.
const contact = {
  entity: { name: 'contact', plural: 'contacts', pattern: 'Integrated' },
  eav: true,
  fields: {
    user_id: { type: 'uuid', required: true },
    email: { type: 'string', required: true },
  },
  behaviors: ['timestamps', 'soft_delete'],
  relationships: {
    account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id', nullable: true },
  },
};

// Plain Base entity — emits no integration surface.
const widget = {
  entity: { name: 'widget', plural: 'widgets', pattern: 'Base' },
  fields: { label: { type: 'string', required: true } },
  behaviors: [],
};

// ============================================================================
// buildIntegrationSurface (pure derivation)
// ============================================================================

describe('buildIntegrationSurface derivation', () => {
  it('returns null for non-Integrated patterns', () => {
    expect(buildIntegrationSurface('Base', [], [], true, false, false)).toBeNull();
  });

  it('derives writeColumns from non-FK fields and conflictTarget (provider, externalId)', () => {
    const locals = buildBackendLocals(account, withEntities());
    expect(locals.integrationConfig).not.toBeNull();
    const cfg = locals.integrationConfig as any;
    expect(cfg.conflictTarget).toEqual(['provider', 'externalId']);
    expect(cfg.writeColumns).toEqual(['userId', 'name', 'domain', 'employeeCount']);
  });

  it('names the FK write-key ${relationKey}ExternalId, and a self-FK names no ref', () => {
    const locals = buildBackendLocals(account, withEntities());
    const fk = (locals.integrationFkResolvers as any[])[0];
    expect(fk.column).toBe('parentAccountId');
    expect(fk.writeKey).toBe('parentAccountExternalId');
    expect(fk.isSelfFk).toBe(true);
    expect(fk.ref).toBeNull();
  });

  it("a non-self integrated FK names the target's scope in the manifest, and imports no parent table", () => {
    const locals = buildBackendLocals(contact, withEntities());
    const fk = (locals.integrationFkResolvers as any[])[0];
    expect(fk.column).toBe('accountId');
    expect(fk.writeKey).toBe('accountExternalId');
    expect(fk.isSelfFk).toBe(false);
    expect(fk.ref).toBe('accounts');
    expect(locals.integrationParentTableImports).toEqual([]);
  });

  it('self-FK contributes NO parent import', () => {
    const locals = buildBackendLocals(account, withEntities());
    expect(locals.integrationParentTableImports).toEqual([]);
  });

  it('projectionColumns include id/externalId/FK/timestamps, never provider', () => {
    const locals = buildBackendLocals(account, withEntities());
    const cfg = locals.integrationConfig as any;
    expect(cfg.projectionColumns).toEqual([
      'id', 'externalId', 'userId', 'name', 'domain', 'employeeCount',
      'parentAccountId', 'createdAt', 'updatedAt',
    ]);
    expect(cfg.projectionColumns).not.toContain('provider');
  });

  it('marks a NOT NULL FK resolver strict and leaves a nullable FK opportunistic', () => {
    // strictness is the FK COLUMN's nullability — `rel.nullable`, which
    // processBelongsTo resolves by `foreignKeyColumnNullable` (#613).
    const belongsTo = [
      {
        field: 'account_id', camelField: 'accountId', relationKey: 'account',
        relatedTable: 'accounts', relatedEntity: 'account', isSelfFk: false,
        nullable: false, importPath: '../accounts/account.entity',
      },
      {
        field: 'parent_id', camelField: 'parentId', relationKey: 'parent',
        relatedTable: 'leads', relatedEntity: 'lead', isSelfFk: true,
        nullable: true, importPath: '../leads/lead.entity',
      },
    ];
    const external = (rel: { isSelfFk: boolean }) =>
      rel.isSelfFk ? { kind: 'self', lookup: 'self', base: null } : { kind: 'external_id', lookup: 'parent', base: null };
    const surface = buildIntegrationSurface('Integrated', [], belongsTo, true, false, false, null, null, external) as any;
    const byCol = Object.fromEntries(surface.fkResolvers.map((r: any) => [r.column, r]));
    // NOT NULL FK column → strict (unresolved parent = failed item)
    expect(byCol.accountId.strict).toBe(true);
    // nullable FK (self-FK hierarchy) → opportunistic
    expect(byCol.parentId.strict).toBe(false);
  });
});

// ============================================================================
// Emitted output
// ============================================================================

describe('integrated repository emission — self-FK (account)', () => {
  const out = render(buildBackendLocals(account, withEntities()) as Record<string, unknown>);

  it('emits TIntegrationWrite with nullable-aware fields + FK write-key', () => {
    expect(out).toContain('export interface AccountIntegrationWrite {');
    expect(out).toContain('readonly externalId: string;');
    expect(out).toContain('readonly domain: string | null;');
    expect(out).toContain('readonly employeeCount: number | null;');
    expect(out).toContain('readonly parentAccountExternalId?: string | null;');
    expect(out).toContain('readonly fields?: globalThis.Record<string, unknown>;');
  });

  it('emits TIntegrationProjection omitting provider/providerMetadata', () => {
    expect(out).toContain('export interface AccountIntegrationProjection {');
    expect(out).toContain('readonly parentAccountId: string | null;');
    expect(out).toContain('readonly createdAt: Date;');
    expect(out).not.toContain('readonly provider:');
    expect(out).not.toContain('readonly providerMetadata');
  });

  it('widens the extends clause to the three-param base', () => {
    expect(out).toContain('extends IntegratedEntityRepository<');
    expect(out).toContain('AccountIntegrationWrite,');
    expect(out).toContain('AccountIntegrationProjection');
  });

  it('emits the integrationConfig literal with lookup: \'self\', no ref and no SCOPES import (not HTML-escaped)', () => {
    expect(out).not.toContain('SCOPES');
    expect(out).toContain("{ column: 'parentAccountId', writeKey: 'parentAccountExternalId', lookup: 'self' },");
    expect(out).not.toContain('&#39;');
    expect(out).toContain("conflictTarget: ['provider', 'externalId']");
    expect(out).toContain('protected readonly integrationConfig: IntegrationUpsertConfig = {');
  });

  it('imports IntegrationUpsertConfig + DrizzleTx', () => {
    expect(out).toContain("import type { IntegrationUpsertConfig } from '@shared/base-classes/integration-upsert-config';");
    expect(out).toContain('DrizzleTx');
  });

  it('updates the inherited-methods comment to the now-real methods', () => {
    expect(out).toContain('integrationUpsertOne, findByExternalIdProjected, softDeleteByExternalId, integrationUpsert');
  });

  it('does NOT emit an eav override for a non-eav entity', () => {
    expect(out).not.toContain('FieldValueService');
    expect(out).not.toContain('writeCustomFields');
  });
});

describe('integrated repository emission — non-self FK + eav (contact)', () => {
  const out = render(buildBackendLocals(contact, withEntities()) as Record<string, unknown>);

  it("names the parent's table and scope as the manifest's one entry, imported once (IDENT-1)", () => {
    expect(out).toContain("{ column: 'accountId', writeKey: 'accountExternalId', lookup: 'parent', ref: SCOPES.accounts }");
    expect(out.match(/import \{ SCOPES \} from '[^']*\/generated\/relations';/g)).toHaveLength(1);
    expect(out).not.toContain("import { accounts }");
  });

  it('emits eav: true + FieldValueService injection + writeCustomFields override', () => {
    expect(out).toContain('eav: true');
    expect(out).toContain("import { FieldValueService } from '../field-values/field-value.service';");
    expect(out).toContain('private readonly fieldValues: FieldValueService,');
    expect(out).toContain('protected override async writeCustomFields(');
    expect(out).toContain("this.fieldValues.upsertFieldsTransactional('contact', entityId, userId, fields, db)");
  });

  it('threads softDelete: true into the integrationConfig', () => {
    expect(out).toContain('softDelete: true');
  });
});

// ============================================================================
// Parents that are not integrated, and a family child as the parent
// (docs/specs/integration-local-parent-keys.md)
// ============================================================================

// `light` syncs from a provider; `home` is the app's own (Base), `meeting` is a family child whose base
// (`communication`) tracks external ids.
const light = {
  entity: { name: 'light', plural: 'lights', pattern: 'Integrated' },
  fields: { name: { type: 'string', required: true } },
  behaviors: ['timestamps'],
  relationships: {
    home: { type: 'belongs_to', target: 'home', foreign_key: 'home_id', nullable: false },
    meeting: { type: 'belongs_to', target: 'meeting', foreign_key: 'meeting_id', nullable: true },
  },
};
const parentDefinitions = [
  { entity: { name: 'home', plural: 'homes', pattern: 'Base' } },
  { entity: { name: 'communication', plural: 'communications' }, behaviors: ['external_id_tracking'] },
  { entity: { name: 'meeting', plural: 'meetings' }, inherits: 'communication' },
];
const lightLocals = () =>
  buildBackendLocals(light, {
    ...withEntities(),
    entityLookup: entityLookupFrom(parentDefinitions.map((d) => d.entity), { definitions: parentDefinitions }),
  }) as Record<string, unknown>;

describe('integrated repository emission — a parent that is not integrated (light under home)', () => {
  const out = render(lightLocals());

  it('writes the local key as given: a localFks entry, no resolver, no parent import', () => {
    expect(out).toContain("localFks: [\n      { column: 'homeId', strict: true },\n    ],");
    expect(out).not.toContain("writeKey: 'homeExternalId'");
    expect(out).not.toContain("import { homes }");
  });

  it('carries the local key itself on the write type, and says why', () => {
    expect(out).toContain('readonly homeId?: string | null;');
    expect(out).not.toContain('homeExternalId');
    expect(out).toContain(' * A parent that is not integrated (homeId) is named by its local');
  });
});

describe('integrated repository emission — a family child as the parent (light under meeting)', () => {
  const out = render(lightLocals());

  it("resolves in the base's scope through the parent's own table, importing only the latter", () => {
    expect(out).toContain(
      "{ column: 'meetingId', writeKey: 'meetingExternalId', lookup: 'base', ref: SCOPES.communications, via: meetings },",
    );
    expect(out).not.toContain("import { communications }");
    expect(out).toContain("import { meetings } from '../meetings/meeting.entity';");
    expect(out).toContain('readonly meetingExternalId?: string | null;');
  });
});

// An Integrated family BASE whose parent is one of its own children: the lookup table is the base's own, and the
// `via` table is a child the base's family reads already import: imported once (else TS2300).
describe('integrated repository emission — a family base whose parent is its own child (device → lamp)', () => {
  const device = {
    entity: { name: 'device', plural: 'devices', pattern: 'Integrated' },
    discriminator: 'kind',
    fields: {
      kind: { type: 'enum', choices: ['lamp', 'plug'], required: true },
      name: { type: 'string', required: true },
    },
    relationships: {
      primary_lamp: { type: 'belongs_to', target: 'lamp', foreign_key: 'primary_lamp_id', nullable: true },
    },
  };
  const family = [device, { entity: { name: 'lamp', plural: 'lamps' }, inherits: 'device', fields: {} }];
  const out = render(
    buildBackendLocals(device, {
      ...withEntities(),
      entityLookup: entityLookupFrom(family.map((d) => d.entity), { definitions: family }),
    }) as Record<string, unknown>,
  );
  const importsOf = (table: string) => out.split('\n').filter((l) => new RegExp(`^import \\{ ${table}\\b`).test(l));

  it('resolves on its own table through the child', () => {
    expect(out).toContain(
      "{ column: 'primaryLampId', writeKey: 'primary_lampExternalId', lookup: 'base', ref: SCOPES.devices, via: lamps },",
    );
  });

  it('imports each table once', () => {
    expect(importsOf('devices')).toHaveLength(1);
    expect(importsOf('lamps')).toHaveLength(1);
  });
});

describe('integrated repository emission — a base, which knows its kind column (ACCESS-2c-1)', () => {
  const integratedBase = (children: string[]) => ({
    entities: [
      {
        entity: { name: 'asset', plural: 'assets', pattern: 'Integrated' },
        discriminator: 'kind',
        fields: { kind: { type: 'enum', choices: ['image', 'upload'], required: true }, name: { type: 'string', required: true } },
        relationships: {},
        behaviors: ['timestamps'],
      },
      ...children.map((name) => ({ entity: { name, plural: `${name}s` }, inherits: 'asset', fields: { width: { type: 'integer', required: true } } })),
    ],
    junctions: [],
  });
  const repositoryOf = (children: string[]) =>
    [...renderEntities(integratedBase(children) as never, ['asset'])].find(([path]) => path.endsWith('asset.repository.ts'))![1];

  it('names what writes both rows of each kind with a table, so a sync is refused one as the base’s create is', () => {
    const repo = repositoryOf(['image']);
    expect(repo).toContain('protected override readonly childKinds = ASSET_CHILD_CREATE_PATH;');
    expect(repo).toContain("writeColumns: ['kind', 'name'],");
  });

  it('a base with no kind that has a table refuses none', () => {
    expect(repositoryOf([])).not.toContain('childKinds');
  });
});

describe('integrated repository emission — every config lists localFks', () => {
  it('emits an empty localFks for an entity whose parents are all integrated', () => {
    const out = render(buildBackendLocals(contact, withEntities()) as Record<string, unknown>);
    expect(out).toContain('localFks: [\n    ],');
    expect(out).not.toContain('A parent that is not integrated');
  });
});

describe('non-Integrated repository emission', () => {
  const out = render(buildBackendLocals(widget, withEntities()) as Record<string, unknown>);

  it('emits no integration surface', () => {
    expect(out).not.toContain('IntegrationWrite');
    expect(out).not.toContain('IntegrationProjection');
    expect(out).not.toContain('integrationConfig');
    expect(out).not.toContain('IntegrationUpsertConfig');
  });

  it('extends BaseRepository with the entity + its concrete table type (REL-0)', () => {
    expect(out).toContain('extends BaseRepository<Widget, typeof widgets, Relations> {');
  });
});

// ============================================================================
// #490 — buildIntegrationSurface: delete knob + exclude_fields
// ============================================================================

describe('#490 buildIntegrationSurface — delete knob: resolveSoftDeleteBoolean', () => {
  // Import resolveSoftDeleteBoolean and test the mapping rule directly.
  // The contract test (490-sink-knobs-contract.test.ts §d) locks the full
  // two-derivation agreement; this block tests the helper in isolation.

  it('soft → true (regardless of hasSoftDelete)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const surface = buildIntegrationSurface('Integrated', [], [], false, false, false, { delete: 'soft' }) as any;
    expect(surface.integrationConfig.softDelete).toBe(true);
  });

  it('tombstone → false (regardless of hasSoftDelete)', () => {
    const surface = buildIntegrationSurface('Integrated', [], [], false, false, true, { delete: 'tombstone' }) as any;
    expect(surface.integrationConfig.softDelete).toBe(false);
  });

  it('noop → !!hasSoftDelete (false when no soft_delete behavior)', () => {
    const surface = buildIntegrationSurface('Integrated', [], [], false, false, false, { delete: 'noop' }) as any;
    expect(surface.integrationConfig.softDelete).toBe(false);
  });

  it('noop → !!hasSoftDelete (true when soft_delete behavior present)', () => {
    const surface = buildIntegrationSurface('Integrated', [], [], false, false, true, { delete: 'noop' }) as any;
    expect(surface.integrationConfig.softDelete).toBe(true);
  });

  it('absent delete knob → !!hasSoftDelete (false)', () => {
    const surface = buildIntegrationSurface('Integrated', [], [], false, false, false) as any;
    expect(surface.integrationConfig.softDelete).toBe(false);
  });

  it('absent delete knob → !!hasSoftDelete (true)', () => {
    const surface = buildIntegrationSurface('Integrated', [], [], false, false, true) as any;
    expect(surface.integrationConfig.softDelete).toBe(true);
  });
});

describe('#490 buildIntegrationSurface — exclude_fields: writeColumns/writeFields vs projectionColumns/projectionFields', () => {
  const fields = [
    { name: 'body', camelName: 'body', tsType: 'string', nullable: false },
    {
      name: 'conversation_external_id',
      camelName: 'conversationExternalId',
      tsType: 'string',
      nullable: true,
    },
  ];
  const policy = { exclude_fields: ['conversation_external_id'] };

  const surface = buildIntegrationSurface(
    'Integrated',
    fields,
    [],
    false,
    false,
    false,
    policy,
  ) as any;

  it('writeColumns excludes conversationExternalId', () => {
    expect(surface.integrationConfig.writeColumns).not.toContain('conversationExternalId');
  });

  it('writeFields excludes conversationExternalId', () => {
    const names = surface.writeFields.map((f: any) => f.camelName);
    expect(names).not.toContain('conversationExternalId');
  });

  it('projectionColumns retains conversationExternalId', () => {
    expect(surface.integrationConfig.projectionColumns).toContain('conversationExternalId');
  });

  it('projectionFields retains conversationExternalId', () => {
    const names = surface.projectionFields.map((f: any) => f.camelName);
    expect(names).toContain('conversationExternalId');
  });

  it('non-excluded field body remains in writeColumns and projectionColumns', () => {
    expect(surface.integrationConfig.writeColumns).toContain('body');
    expect(surface.integrationConfig.projectionColumns).toContain('body');
  });
});
