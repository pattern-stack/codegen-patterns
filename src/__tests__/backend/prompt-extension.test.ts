/**
 * Unit tests for backend/entity-locals.js
 */

import { describe, it, expect } from 'bun:test';
import {
  buildBackendLocals,
  identifierRef,
} from '../../../templates/entity/new/backend/entity-locals.js';
import { resolveImpliedBehaviors } from '../../patterns/implied-behaviors';
import { PROJECT_CONFIG_LOCALS, withEntities } from './_entity-lookup';
import { entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';

// Minimal base locals (the real version has many more fields, but we only need
// the shape to test the extension itself). `runtimeMode: 'vendored'` keeps the
// base-class import assertions on the `@shared/*` form the pattern library
// authors — i.e. these tests verify the vendored emission stays byte-identical
// (ADR-037). The package-mode rewrite has its own dedicated test below.
const EMPTY_BASE_LOCALS = withEntities({ runtimeMode: 'vendored' });

// ============================================================================
// Contact entity definition matching test/fixtures/entities/contact-v2.yaml
// ============================================================================

const contactDefinition = {
  entity: {
    name: 'contact',
    plural: 'contacts',
    pattern: 'Integrated',
  },
  fields: {
    user_id: { type: 'uuid', required: true },
    account_id: { type: 'uuid', nullable: true },
    first_name: { type: 'string', required: true },
    last_name: { type: 'string', required: true },
    email: { type: 'string', required: true },
    title: { type: 'string', nullable: true },
    phone: { type: 'string', nullable: true },
    linkedin_url: { type: 'string', nullable: true },
  },
  relationships: {
    account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id', nullable: true },
    user: { type: 'belongs_to', target: 'user', foreign_key: 'user_id', nullable: false },
  },
  behaviors: ['timestamps', 'soft_delete'],
};

// Entity without pattern key
const noFamilyDefinition = {
  entity: { name: 'task', plural: 'tasks' },
  fields: { title: { type: 'string', required: true } },
  relationships: {},
  behaviors: [],
};

// Activity pattern entity
const activityDefinition = {
  entity: { name: 'note', plural: 'notes', pattern: 'Activity' },
  fields: { body: { type: 'string', required: true } },
  relationships: {},
  behaviors: ['timestamps'],
};

// ============================================================================
// Tests
// ============================================================================

// ADR-046: the `queries:` use cases and the capability forwarders, read from the derivation.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const queryUseCases = (locals: any) =>
  locals.apiSurface.useCases.filter((u: { kind: string }) => u.kind === 'query');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const capabilityForwarders = (locals: any) =>
  locals.apiSurface.service.methods
    .filter((m: { kind: string }) => m.kind === 'capability_forwarder')
    .map((m: { name: string; origin: { capability: string } }) => ({ capability: m.origin.capability, method: m.name }));

describe('buildBackendLocals', () => {
  it('derives correct class names from entity name', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.entityName).toBe('contact');
    expect(locals.entityNamePascal).toBe('Contact');
    expect(locals.entityNamePlural).toBe('contacts');
    expect(locals.entityNamePluralPascal).toBe('Contacts');

    expect(locals.classNames.entity).toBe('Contact');
    expect(locals.classNames.repository).toBe('ContactRepository');
    expect(locals.classNames.service).toBe('ContactService');
    expect(locals.classNames.controller).toBe('ContactController');
    expect(locals.classNames.module).toBe('ContactsModule');
    expect(locals.classNames.findByIdUseCase).toBe('FindContactByIdUseCase');
    expect(locals.classNames.listUseCase).toBe('ListContactsUseCase');
    expect(locals.classNames.createDto).toBe('CreateContactDto');
    expect(locals.classNames.updateDto).toBe('UpdateContactDto');
    expect(locals.classNames.outputDto).toBe('ContactOutputDto');
    expect(locals.classNames.createSchema).toBe('CreateContactSchema');
    expect(locals.classNames.updateSchema).toBe('UpdateContactSchema');
    expect(locals.classNames.outputSchema).toBe('ContactOutputSchema');
  });

  it('maps Integrated pattern to IntegratedEntityRepository and IntegratedEntityService', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.patternName).toBe('Integrated');
    expect(locals.repositoryBaseClass).toBe('IntegratedEntityRepository');
    expect(locals.serviceBaseClass).toBe('IntegratedEntityService');
    expect(locals.repositoryBaseImport).toBe('@shared/base-classes/integrated-entity-repository');
    expect(locals.serviceBaseImport).toBe('@shared/base-classes/integrated-entity-service');
  });

  it('maps Activity pattern to ActivityEntityRepository and ActivityEntityService', () => {
    const locals = buildBackendLocals(activityDefinition, EMPTY_BASE_LOCALS);

    expect(locals.patternName).toBe('Activity');
    expect(locals.repositoryBaseClass).toBe('ActivityEntityRepository');
    expect(locals.serviceBaseClass).toBe('ActivityEntityService');
    expect(locals.repositoryBaseImport).toBe('@shared/base-classes/activity-entity-repository');
    expect(locals.serviceBaseImport).toBe('@shared/base-classes/activity-entity-service');
  });

  it('defaults to base when pattern key is absent', () => {
    const locals = buildBackendLocals(noFamilyDefinition, EMPTY_BASE_LOCALS);

    expect(locals.patternName).toBe('Base');
    expect(locals.repositoryBaseClass).toBe('BaseRepository');
    expect(locals.serviceBaseClass).toBe('BaseService');
    expect(locals.repositoryBaseImport).toBe('@shared/base-classes/base-repository');
    expect(locals.serviceBaseImport).toBe('@shared/base-classes/base-service');
  });

  it('generates correct output paths for entity with plural name', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.outputPaths.entity).toBe('src/modules/contacts/contact.entity.ts');
    expect(locals.outputPaths.repository).toBe('src/modules/contacts/contact.repository.ts');
    expect(locals.outputPaths.service).toBe('src/modules/contacts/contact.service.ts');
    expect(locals.outputPaths.controller).toBe('src/modules/contacts/contact.controller.ts');
    expect(locals.outputPaths.module).toBe('src/modules/contacts/contacts.module.ts');
    expect(locals.outputPaths.findByIdUseCase).toBe('src/modules/contacts/use-cases/find-contact-by-id.use-case.ts');
    expect(locals.outputPaths.listUseCase).toBe('src/modules/contacts/use-cases/list-contacts.use-case.ts');
    expect(locals.outputPaths.createDto).toBe('src/modules/contacts/dto/create-contact.dto.ts');
    expect(locals.outputPaths.updateDto).toBe('src/modules/contacts/dto/update-contact.dto.ts');
    expect(locals.outputPaths.outputDto).toBe('src/modules/contacts/dto/contact-output.dto.ts');
  });

  it('processes belongs_to relations into BelongsToRelation shape', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.belongsTo).toHaveLength(2);

    const accountRel = locals.belongsTo.find((r: any) => r.relatedEntity === 'account');
    expect(accountRel).toBeDefined();
    expect(accountRel!.field).toBe('account_id');
    expect(accountRel!.camelField).toBe('accountId');
    expect(accountRel!.relatedEntityPascal).toBe('Account');
    expect(accountRel!.relatedTable).toBe('accounts');
    expect(accountRel!.nullable).toBe(true);
    expect(accountRel!.importPath).toBe('../accounts/account.entity');

    const userRel = locals.belongsTo.find((r: any) => r.relatedEntity === 'user');
    expect(userRel).toBeDefined();
    expect(userRel!.nullable).toBe(false);
  });

  it('excludes id and behavior fields from create DTO field list', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    const fieldNames = locals.createDtoFields.map((f: any) => f.name);

    // Must not include these
    expect(fieldNames).not.toContain('id');
    expect(fieldNames).not.toContain('created_at');
    expect(fieldNames).not.toContain('updated_at');
    expect(fieldNames).not.toContain('deleted_at');

    // Must include entity fields (FK fields handled separately in belongsToFkFields)
    expect(fieldNames).toContain('first_name');
    expect(fieldNames).toContain('last_name');
    expect(fieldNames).toContain('email');
    expect(fieldNames).toContain('title');
  });

  it('includes all fields including id in output DTO field list', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    const fieldNames = locals.outputDtoFields.map((f: any) => f.name);

    // All entity fields appear (id is added via template literal, not in processedFields)
    expect(fieldNames).toContain('first_name');
    expect(fieldNames).toContain('last_name');
    expect(fieldNames).toContain('email');
    expect(fieldNames).toContain('title');
    // Behavior fields NOT in outputDtoFields (they come from hasTimestamps/hasSoftDelete)
    // FK fields come from belongsToFkFields
  });

  it('derives nullable correctly for fields with nullable: true', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    const titleField = locals.createDtoFields.find((f: any) => f.name === 'title');
    expect(titleField).toBeDefined();
    expect(titleField!.nullable).toBe(true);
    expect(titleField!.zodChainCreate).toContain('.nullable()');
    // nullable AND not required → must also be optional, so the create payload
    // can omit the key entirely (not forced to send an explicit null).
    expect(titleField!.zodChainCreate).toContain('.optional()');

    const firstNameField = locals.createDtoFields.find((f: any) => f.name === 'first_name');
    expect(firstNameField).toBeDefined();
    expect(firstNameField!.nullable).toBe(false);
    expect(firstNameField!.zodChainCreate).not.toContain('.nullable()');
    // required → neither nullable nor optional.
    expect(firstNameField!.zodChainCreate).not.toContain('.optional()');
  });

  it('sets hasTimestamps and hasSoftDelete flags from behaviors', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.hasTimestamps).toBe(true);
    expect(locals.hasSoftDelete).toBe(true);
  });

  it('sets hasTimestamps false when timestamps behavior absent', () => {
    const locals = buildBackendLocals(noFamilyDefinition, EMPTY_BASE_LOCALS);

    expect(locals.hasTimestamps).toBe(false);
    expect(locals.hasSoftDelete).toBe(false);
  });

  // ============================================================================
  // Declarative queries
  // ============================================================================

  it('processes declarative queries from queries block', () => {
    const withQueries = {
      ...contactDefinition,
      queries: [
        { by: ['user_id'] },
        { by: ['email'], unique: true },
        { by: ['account_id'], order: 'created_at desc' },
        { by: ['user_id', 'account_id'] },
      ],
    };
    const locals = buildBackendLocals(withQueries, EMPTY_BASE_LOCALS);

    expect(locals.hasDeclarativeQueries).toBe(true);
    expect(locals.processedQueries).toHaveLength(4);
    expect(queryUseCases(locals)[0].calls.method).toBe('findByUserId');
    expect(queryUseCases(locals)[1].calls.method).toBe('findByEmail');
    expect(locals.processedQueries[1].isUnique).toBe(true);
    expect(locals.processedQueries[1].returnType).toBe('Contact | null');
    expect(locals.processedQueries[2].hasOrder).toBe(true);
    expect(locals.processedQueries[2].orderBy).toBe('createdAt');
    expect(locals.processedQueries[2].orderDirection).toBe('desc');
    expect(locals.processedQueries[3].hasMultipleParams).toBe(true);
    expect(queryUseCases(locals)[3].calls.method).toBe('findByUserIdAndAccountId');
  });

  it('processes via-table and select queries', () => {
    const withViaQueries = {
      ...contactDefinition,
      queries: [
        { by: ['opportunity_id'], via: 'opportunity_contact_link' },
        { by: ['opportunity_id'], select: ['email'], via: 'opportunity_contact_link' },
      ],
    };
    const locals = buildBackendLocals(withViaQueries, EMPTY_BASE_LOCALS);

    expect(locals.hasViaQuery).toBe(true);
    expect(locals.processedQueries[0].hasVia).toBe(true);
    expect(locals.processedQueries[0].viaTable).toBe('opportunity_contact_link');
    expect(queryUseCases(locals)[0].calls.method).toBe('findByOpportunityId');
    expect(locals.processedQueries[1].hasSelect).toBe(true);
    expect(queryUseCases(locals)[1].calls.method).toBe('findEmailsByOpportunityId');
  });

  it('generates entity-prefixed use case class names from queries', () => {
    const withQueries = {
      ...contactDefinition,
      queries: [{ by: ['user_id'] }, { by: ['email'], unique: true }],
    };
    const locals = buildBackendLocals(withQueries, EMPTY_BASE_LOCALS);

    // Names are prefixed with the entity to avoid collisions across modules
    // and read as English: "Find contact by user id".
    expect(queryUseCases(locals).map((u: { className: string }) => u.className)).toEqual([
      'FindContactByUserIdUseCase',
      'FindContactByEmailUseCase',
    ]);
  });

  it('generates entity-prefixed class names for composite queries', () => {
    const withQueries = {
      ...contactDefinition,
      queries: [{ by: ['user_id', 'account_id'] }],
    };
    const locals = buildBackendLocals(withQueries, EMPTY_BASE_LOCALS);

    expect(queryUseCases(locals).map((u: { className: string }) => u.className)).toEqual([
      'FindContactByUserIdAndAccountIdUseCase',
    ]);
    expect(queryUseCases(locals)[0].className).toBe(
      'FindContactByUserIdAndAccountIdUseCase',
    );
  });

  it('generates entity-prefixed class names for select + via queries', () => {
    const withQueries = {
      ...contactDefinition,
      queries: [
        { by: ['opportunity_id'], select: ['email'], via: 'opportunity_contact_link' },
      ],
    };
    const locals = buildBackendLocals(withQueries, EMPTY_BASE_LOCALS);

    // methodName 'findEmailsByOpportunityId' → 'FindContactEmailsByOpportunityIdUseCase'
    expect(queryUseCases(locals).map((u: { className: string }) => u.className)).toEqual([
      'FindContactEmailsByOpportunityIdUseCase',
    ]);
  });

  it('produces collision-free class names for different entities sharing a query', () => {
    const accountDef = {
      entity: { name: 'account', plural: 'accounts', pattern: 'Integrated' },
      fields: { domain: { type: 'string', required: true } },
      relationships: {},
      behaviors: [],
      queries: [{ by: ['domain'], unique: true }],
    };
    const opportunityDef = {
      entity: { name: 'opportunity', plural: 'opportunities', pattern: 'Integrated' },
      fields: { domain: { type: 'string', required: true } },
      relationships: {},
      behaviors: [],
      queries: [{ by: ['domain'], unique: true }],
    };

    const accountLocals = buildBackendLocals(accountDef, EMPTY_BASE_LOCALS);
    const opportunityLocals = buildBackendLocals(opportunityDef, EMPTY_BASE_LOCALS);

    expect(queryUseCases(accountLocals).map((u: { className: string }) => u.className)).toEqual(['FindAccountByDomainUseCase']);
    expect(queryUseCases(opportunityLocals).map((u: { className: string }) => u.className)).toEqual(['FindOpportunityByDomainUseCase']);
    // Different entities must not produce colliding class names
    expect(queryUseCases(accountLocals)[0].className).not.toBe(
      queryUseCases(opportunityLocals)[0].className,
    );
  });

  it('sets hasDeclarativeQueries false when no queries block', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.hasDeclarativeQueries).toBe(false);
    expect(locals.processedQueries).toEqual([]);
    expect(queryUseCases(locals).map((u: { className: string }) => u.className)).toEqual([]);
  });

  it('includes declarativeQueries output path when queries exist', () => {
    const withQueries = {
      ...contactDefinition,
      queries: [{ by: ['user_id'] }],
    };
    const locals = buildBackendLocals(withQueries, EMPTY_BASE_LOCALS);

    expect(locals.outputPaths.declarativeQueries).toBe(
      'src/modules/contacts/use-cases/declarative-queries.ts',
    );
  });

  it('sets declarativeQueries output path to null when no queries', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.outputPaths.declarativeQueries).toBeNull();
  });

  it('places the module under the modulesDir local (paths.modules_dir, PATH-1)', () => {
    const locals = buildBackendLocals(contactDefinition, withEntities({ modulesDir: 'app/domain' }));

    expect(locals.outputPaths.entity).toBe('app/domain/contacts/contact.entity.ts');
    expect(locals.outputPaths.service).toBe('app/domain/contacts/contact.service.ts');
  });

  it('defaults modulesDir to the schema default (src/modules) when not specified', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);

    expect(locals.outputPaths.entity).toBe('src/modules/contacts/contact.entity.ts');
  });
});


// ============================================================================
// PATTERN-5 — registry-driven resolution + patternConfig emission
// ============================================================================

import { registerLibraryPattern, _resetRegistryForTests } from '../../patterns/registry.ts';
import { z } from 'zod';
import {
  LIBRARY_PATTERN_DEFINITIONS,
} from '../../patterns/library/index.ts';

describe('buildBackendLocals — PATTERN-5 registry integration', () => {
  it('exposes `patternName` verbatim from the pattern registry', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);
    expect(locals.patternName).toBe('Integrated');
  });

  // ADR-041 §2 — positional selection is gone. Two inheritable bases is a hard
  // error at generation; before CAP-1 this quietly emitted the first one and
  // dropped the second pattern's entire contribution.
  it('two inheritable spine bases throw at generation', () => {
    const def = {
      entity: {
        name: 'deal',
        plural: 'deals',
        patterns: ['Integrated', 'Activity'],
      },
      fields: {},
      relationships: {},
      behaviors: ['timestamps'],
    };
    expect(() => buildBackendLocals(def, EMPTY_BASE_LOCALS)).toThrow(
      /inheritable spine bases \(Integrated, Activity\)/,
    );
  });

  it('hasPatternConfig is false for patterns that declare no config', () => {
    const locals = buildBackendLocals(contactDefinition, EMPTY_BASE_LOCALS);
    expect(locals.hasPatternConfig).toBe(false);
    expect(locals.patternConfig).toBeNull();
  });

  it('hasPatternConfig is true + patternConfig populated when YAML supplies a config block', () => {
    // Register a synthetic pattern with a configSchema to drive the test.
    registerLibraryPattern({
      name: 'CrmEntityTest',
      repositoryClass: 'CrmEntityRepository',
      repositoryImport: '@/patterns/crm-entity.pattern',
      serviceClass: 'CrmEntityService',
      serviceImport: '@/patterns/crm-entity.pattern',
      repositoryInheritedMethods: [],
      serviceInheritedMethods: [],
      configSchema: z.object({ entityType: z.string() }),
    });

    const def = {
      entity: {
        name: 'opportunity',
        plural: 'opportunities',
        pattern: 'CrmEntityTest',
      },
      fields: {},
      relationships: {},
      behaviors: [],
      config: { CrmEntityTest: { entityType: 'opportunity' } },
    };
    const locals = buildBackendLocals(def, EMPTY_BASE_LOCALS);
    expect(locals.hasPatternConfig).toBe(true);
    expect(locals.patternConfig).toEqual({ entityType: 'opportunity' });
    expect(locals.repositoryBaseClass).toBe('CrmEntityRepository');
    expect(locals.repositoryBaseImport).toBe('@/patterns/crm-entity.pattern');
    expect(locals.patternName).toBe('CrmEntityTest');
  });

  it('base-class output is byte-identical to the pre-PATTERN-5 FAMILY_MAP for library patterns', () => {
    // This test nails down the PATTERN-5 integration gate: the values
    // returned for library patterns must match what the old FAMILY_MAP
    // produced. Any future library-pattern edit that drifts the strings
    // will fail here, which is the desired alarm.
    const want = {
      integrated: {
        repositoryBaseClass: 'IntegratedEntityRepository',
        serviceBaseClass: 'IntegratedEntityService',
        repositoryBaseImport: '@shared/base-classes/integrated-entity-repository',
        serviceBaseImport: '@shared/base-classes/integrated-entity-service',
      },
      activity: {
        repositoryBaseClass: 'ActivityEntityRepository',
        serviceBaseClass: 'ActivityEntityService',
        repositoryBaseImport: '@shared/base-classes/activity-entity-repository',
        serviceBaseImport: '@shared/base-classes/activity-entity-service',
      },
      metadata: {
        repositoryBaseClass: 'MetadataEntityRepository',
        serviceBaseClass: 'MetadataEntityService',
        repositoryBaseImport: '@shared/base-classes/metadata-entity-repository',
        serviceBaseImport: '@shared/base-classes/metadata-entity-service',
      },
      knowledge: {
        repositoryBaseClass: 'KnowledgeEntityRepository',
        serviceBaseClass: 'KnowledgeEntityService',
        repositoryBaseImport: '@shared/base-classes/knowledge-entity-repository',
        serviceBaseImport: '@shared/base-classes/knowledge-entity-service',
      },
      base: {
        repositoryBaseClass: 'BaseRepository',
        serviceBaseClass: 'BaseService',
        repositoryBaseImport: '@shared/base-classes/base-repository',
        serviceBaseImport: '@shared/base-classes/base-service',
      },
    } as const;

    for (const [lowerName, expected] of Object.entries(want)) {
      const pascal = lowerName.charAt(0).toUpperCase() + lowerName.slice(1);
      const def = {
        entity: { name: 't', plural: 'ts', pattern: pascal },
        fields: {},
        relationships: {},
        behaviors: [],
      };
      const locals = buildBackendLocals(def, EMPTY_BASE_LOCALS);
      expect(locals.repositoryBaseClass).toBe(expected.repositoryBaseClass);
      expect(locals.serviceBaseClass).toBe(expected.serviceBaseClass);
      expect(locals.repositoryBaseImport).toBe(expected.repositoryBaseImport);
      expect(locals.serviceBaseImport).toBe(expected.serviceBaseImport);
      expect(locals.patternName).toBe(pascal);
    }
  });

  it('package mode rewrites library base-class imports to @pattern-stack/codegen/runtime (ADR-037)', () => {
    const def = {
      entity: { name: 'contact', plural: 'contacts', pattern: 'Integrated' },
      fields: {},
      relationships: {},
      behaviors: [],
    };
    const locals = buildBackendLocals(def, { ...PROJECT_CONFIG_LOCALS, runtimeMode: 'package' });
    // Class names are unchanged; only the import specifier flips.
    expect(locals.repositoryBaseClass).toBe('IntegratedEntityRepository');
    expect(locals.repositoryBaseImport).toBe(
      '@pattern-stack/codegen/runtime/base-classes/integrated-entity-repository',
    );
    expect(locals.serviceBaseImport).toBe(
      '@pattern-stack/codegen/runtime/base-classes/integrated-entity-service',
    );
  });

  // ACTIVITY-SUBJECT-1 — Activity inherited-method strings are config-driven now.
  it('Activity advertises the config-driven subject finders (not the CRM names)', () => {
    const def = {
      entity: { name: 'meeting', plural: 'meetings', pattern: 'Activity' },
      fields: {},
      relationships: {},
      behaviors: [],
    };
    const locals = buildBackendLocals(def, EMPTY_BASE_LOCALS);
    const repoLines = (locals.repositoryInheritedMethods ?? []).join(' | ');
    const serviceLines = (locals.serviceInheritedMethods ?? []).join(' | ');
    expect(repoLines).toContain('findBySubjectId');
    expect(repoLines).toContain('findRecentBySubjectId');
    expect(repoLines).not.toContain('Opportunity');
    expect(serviceLines).not.toContain('Opportunity');
  });

  // ADR-041 §2 names `patterns: [Integrated, Activity]` as its worked example:
  // two config-bearing bases, and it fails "until one is authored as a
  // capability". What it used to do — emit `Integrated` and silently ignore the
  // `config: { Activity: ... }` block below, since `patternConfig` is looked up
  // under the SPINE's name — is the defect, not the contract.
  it('patterns: [Integrated, Activity] throws instead of silently dropping Activity', () => {
    const def = {
      entity: {
        name: 'message',
        plural: 'messages',
        patterns: ['Integrated', 'Activity'],
      },
      fields: {},
      relationships: {},
      behaviors: ['timestamps'],
      config: { Activity: { subject: 'person' } },
    };
    expect(() => buildBackendLocals(def, EMPTY_BASE_LOCALS)).toThrow(
      /pattern composition failed for 'message'/,
    );
  });

  // LAYER-2: the same check `entity validate` runs. A pattern's service method named like one of the generated
  // service's API reads would never run.
  it("a pattern's service method named `get` throws; `search` only where the entity declares one", () => {
    registerLibraryPattern({
      name: 'PeKeyed',
      extends: ['Base'],
      repositoryClass: 'BaseRepository',
      serviceClass: 'PeKeyedService',
      repositoryImport: '@shared/base-classes/base-repository',
      serviceImport: '@shared/custom/pe-keyed-service',
      serviceInheritedMethods: ['findByKey, search'],
    });
    registerLibraryPattern({
      name: 'PeGetter',
      kind: 'capability',
      mixin: 'WithPeGetter',
      mixinImport: '@shared/base-classes/with-pe-getter',
      forwarderMethods: [{ name: 'get', action: 'read' }],
    });
    const def = (patterns: string[], queries: unknown[] = []) => ({
      entity: { name: 'page', plural: 'pages', patterns },
      fields: { title: { type: 'string' } },
      behaviors: ['timestamps'],
      queries,
    });
    expect(() => buildBackendLocals(def(['PeGetter']), EMPTY_BASE_LOCALS)).toThrow(
      /pattern composition failed for 'page':\n {2}Method 'get' is contributed by capability 'PeGetter' and the generated service's own API reads/,
    );
    expect(() => buildBackendLocals(def(['PeKeyed']), EMPTY_BASE_LOCALS)).not.toThrow();
    expect(() => buildBackendLocals(def(['PeKeyed'], [{ name: 'search', filters: ['title'] }]), EMPTY_BASE_LOCALS)).toThrow(
      /Method 'search' is contributed by the spine 'PeKeyed' \(service\)/,
    );
  });

  // LAYER-3b: on every entity, its writes on or off: the generated service declares its own.
  it("a pattern's service method named `create` throws, whether or not the entity has writes", () => {
    registerLibraryPattern({
      name: 'PeWriter',
      extends: ['Base'],
      repositoryClass: 'BaseRepository',
      serviceClass: 'PeWriterService',
      repositoryImport: '@shared/base-classes/base-repository',
      serviceImport: '@shared/custom/pe-writer-service',
      serviceInheritedMethods: ['count, create'],
    });
    for (const writes of [true, false]) {
      const def = {
        entity: { name: 'letter', plural: 'letters', patterns: ['PeWriter'] },
        fields: { title: { type: 'string' } },
        generate: { writes },
      };
      expect(() => buildBackendLocals(def, EMPTY_BASE_LOCALS)).toThrow(
        /Method 'create' is contributed by the spine 'PeWriter' \(service\) and the generated service's own writes\. Take it off/,
      );
    }
  });

  // The spine still resolves when only ONE pattern is inheritable, wherever it
  // sits — `Integrated` is second here, and its implied behavior + integration
  // write surface still land.
  it('a capability before the spine does not change the base class', () => {
    registerLibraryPattern({
      name: 'PeLead',
      kind: 'capability',
      mixin: 'WithPeLead',
      mixinImport: '@shared/base-classes/with-pe-lead',
      forwarderMethods: [{ name: 'leads', action: 'read' }],
    });
    const def = {
      entity: {
        name: 'message',
        plural: 'messages',
        patterns: ['PeLead', 'Integrated'],
      },
      fields: {},
      relationships: {},
      behaviors: ['timestamps'],
    };
    const locals = buildBackendLocals(def, EMPTY_BASE_LOCALS);
    expect(locals.patternName).toBe('Integrated');
    expect(locals.repositoryBaseClass).toBe('IntegratedEntityRepository');
    expect(locals.hasExternalIdTracking).toBe(true);
    expect(locals.capabilityMixins.map((c) => c.name)).toEqual(['PeLead']);
  });
});

describe('impliedBehaviors fold — pattern-implied behaviors merge into emit', () => {
  // A pattern: Integrated entity with NO explicit external_id_tracking behavior.
  const integratedNoExplicitBehavior = {
    entity: { name: 'account', plural: 'accounts', pattern: 'Integrated' },
    fields: { name: { type: 'string', required: true } },
    relationships: {},
    behaviors: ['timestamps'],
  };

  it('resolveImpliedBehaviors returns external_id_tracking for pattern: Integrated', () => {
    expect(resolveImpliedBehaviors(integratedNoExplicitBehavior.entity)).toContain(
      'external_id_tracking',
    );
  });

  it('resolveImpliedBehaviors walks the patterns: [...] array form', () => {
    const multi = { name: 'deal', plural: 'deals', patterns: ['Integrated'] };
    expect(resolveImpliedBehaviors(multi)).toContain('external_id_tracking');
  });

  it('resolveImpliedBehaviors returns [] for a pattern with no impliedBehaviors', () => {
    expect(resolveImpliedBehaviors({ name: 'task', plural: 'tasks', pattern: 'Base' })).toEqual([]);
  });

  it('a Integrated entity gets hasExternalIdTracking even without re-declaring the behavior', () => {
    const locals = buildBackendLocals(integratedNoExplicitBehavior, EMPTY_BASE_LOCALS);
    expect(locals.hasExternalIdTracking).toBe(true);
  });

  it('explicit external_id_tracking declaration stays a no-op (silent dedup)', () => {
    const explicit = {
      ...integratedNoExplicitBehavior,
      behaviors: ['timestamps', 'external_id_tracking'],
    };
    const implied = buildBackendLocals(integratedNoExplicitBehavior, EMPTY_BASE_LOCALS);
    const declared = buildBackendLocals(explicit, EMPTY_BASE_LOCALS);

    // Re-declaring the implied behavior must not change the resolved flag or
    // the Drizzle imports — explicit and implied paths converge.
    expect(declared.hasExternalIdTracking).toBe(true);
    expect(implied.hasExternalIdTracking).toBe(true);
    expect(declared.drizzleImports).toEqual(implied.drizzleImports);
  });

  it('a Base entity (no pattern) does NOT gain external_id_tracking', () => {
    const base = {
      entity: { name: 'task', plural: 'tasks', pattern: 'Base' },
      fields: { title: { type: 'string', required: true } },
      relationships: {},
      behaviors: [],
    };
    const locals = buildBackendLocals(base, EMPTY_BASE_LOCALS);
    expect(locals.hasExternalIdTracking).toBe(false);
  });
});

describe('renderPatternConfigLiteral — idiomatic TS literal emission', () => {
  // Import the helper through the same extension barrel the templates do.
  const mod = require('../../../templates/entity/new/backend/entity-locals.js') as {
    buildBackendLocals: typeof buildBackendLocals;
  };
  // The helper is exposed via the locals object; grab it by rendering a
  // throwaway entity.
  const sampleLocals = mod.buildBackendLocals(
    {
      entity: { name: 'x', plural: 'xs', pattern: 'Base' },
      fields: {},
      relationships: {},
      behaviors: [],
    },
    { ...PROJECT_CONFIG_LOCALS },
  ) as { renderPatternConfigLiteral: (v: unknown) => string };
  const render = sampleLocals.renderPatternConfigLiteral;

  it('emits bare identifier keys + single-quoted strings', () => {
    expect(render({ entityType: 'opportunity' })).toBe(
      "{\n  entityType: 'opportunity',\n}",
    );
  });

  it('quotes keys that are not valid identifiers', () => {
    expect(render({ 'with-dash': 1 })).toBe("{\n  'with-dash': 1,\n}");
  });

  it('handles nested objects', () => {
    expect(
      render({
        states: { qualifying: ['developing', 'closed_lost'] },
        initial_state: 'qualifying',
      }),
    ).toBe(
      "{\n  states: {\n    qualifying: [\n      'developing',\n      'closed_lost',\n    ],\n  },\n  initial_state: 'qualifying',\n}",
    );
  });

  it('handles numbers, booleans, and nulls without quotes', () => {
    expect(render({ count: 3, active: true, note: null })).toBe(
      "{\n  count: 3,\n  active: true,\n  note: null,\n}",
    );
  });

  it('emits empty objects and arrays compactly', () => {
    expect(render({})).toBe('{}');
    expect(render({ arr: [] })).toBe("{\n  arr: [],\n}");
  });

  it('escapes single quotes within string values', () => {
    expect(render({ note: "it's" })).toBe("{\n  note: 'it\\'s',\n}");
  });
});

// Restore the canonical library registry after this file runs — several
// library patterns were registered above via `registerLibraryPattern` which
// would otherwise leak into the next test file in the Bun process.
import { afterAll as _afterAllForCleanup } from 'bun:test';
_afterAllForCleanup(() => {
  _resetRegistryForTests({ includeLibrary: true });
  for (const p of LIBRARY_PATTERN_DEFINITIONS) registerLibraryPattern(p);
});

// ============================================================================
// ADR-041 — capability composition emission
// ============================================================================

describe('capability composition emission (ADR-041)', () => {
  const registerCapabilities = (): void => {
    registerLibraryPattern({
      name: 'CeGroup',
      kind: 'capability',
      mixin: 'WithCeGroup',
      // Authored as a library capability would be, so the package-mode rewrite
      // below has something to act on.
      mixinImport: '@shared/base-classes/with-ce-group',
      forwarderMethods: [{ name: 'members', action: 'read' }],
    });
    registerLibraryPattern({
      name: 'CeIndividual',
      kind: 'capability',
      mixin: 'WithCeIndividual',
      mixinImport: '@shared/base-classes/with-ce-individual',
      forwarderMethods: [{ name: 'principal', action: 'read' }],
    });
    registerLibraryPattern({
      name: 'CeAudited',
      kind: 'capability',
      mixin: 'WithCeAudited',
      // An APP capability's alias — must survive both runtime modes untouched.
      mixinImport: '@modules/capabilities/with-audited',
      forwarderMethods: [{ name: 'auditCount', action: 'read' }],
    });
  };

  const entityWith = (patterns: string[], extra: Record<string, unknown> = {}) => ({
    entity: {
      name: 'account',
      plural: 'accounts',
      patterns,
      ...extra,
    },
    fields: { name: { type: 'string', required: true } },
    relationships: {},
    behaviors: ['timestamps'],
  });

  it('no capability → the extends clause is the bare spine, REL-2 arity', () => {
    registerCapabilities();
    const locals = buildBackendLocals(entityWith([]), EMPTY_BASE_LOCALS);
    expect(locals.repositoryExtendsClause).toBe(
      'BaseRepository<Account, typeof accounts, Relations>',
    );
    expect(locals.composedBaseClass).toBeNull();
    expect(locals.outputPaths.composedBase).toBeNull();
    expect(locals.capabilityMixins).toEqual([]);
    expect(capabilityForwarders(locals)).toEqual([]);
  });

  it('one capability → inline wrap, still no composed-base file', () => {
    registerCapabilities();
    const locals = buildBackendLocals(entityWith(['CeGroup']), EMPTY_BASE_LOCALS);
    expect(locals.repositoryExtendsClause).toBe(
      'WithCeGroup(BaseRepository<Account, typeof accounts, Relations>)',
    );
    expect(locals.composedBaseClass).toBeNull();
    expect(locals.outputPaths.composedBase).toBeNull();
  });

  it('two or more capabilities → a composed-base file, rightmost outermost', () => {
    registerCapabilities();
    const locals = buildBackendLocals(
      entityWith(['CeGroup', 'CeIndividual', 'CeAudited']),
      EMPTY_BASE_LOCALS,
    );
    expect(locals.composedBaseClass).toBe('AccountComposedBase');
    expect(locals.composedBaseImport).toBe('./account.composed-base');
    expect(locals.outputPaths.composedBase).toMatch(
      /modules\/accounts\/account\.composed-base\.ts$/,
    );
    // The repository extends the generated base; the chain lives in that file.
    expect(locals.repositoryExtendsClause).toBe('AccountComposedBase');
    expect(locals.composedBaseExtendsClause).toBe(
      'WithCeAudited(WithCeIndividual(WithCeGroup(BaseRepository<Account, typeof accounts, Relations>)))',
    );
  });

  it('the Integrated spine keeps its four-argument multi-line form inside the chain', () => {
    registerCapabilities();
    const locals = buildBackendLocals(
      entityWith(['CeGroup', 'Integrated', 'CeIndividual']),
      EMPTY_BASE_LOCALS,
    );
    expect(locals.patternName).toBe('Integrated');
    expect(locals.composedBaseExtendsClause).toBe(
      [
        'WithCeIndividual(',
        '  WithCeGroup(',
        '    IntegratedEntityRepository<',
        '      Account,',
        '      typeof accounts,',
        '      Relations,',
        '      AccountIntegrationWrite,',
        '      AccountIntegrationProjection',
        '    >,',
        '  ),',
        ')',
      ].join('\n'),
    );
  });

  it('`generate: { writes: false }` takes a forwarder that writes off the service, and `insert_only` one that changes a row', () => {
    registerLibraryPattern({
      name: 'CeArchived',
      kind: 'capability',
      mixin: 'WithCeArchived',
      mixinImport: '@shared/base-classes/with-ce-archived',
      forwarderMethods: [
        { name: 'archivedSince', action: 'read' },
        { name: 'archiveAll', action: 'update' },
        { name: 'importArchive', action: 'create' },
      ],
    });
    const forwarders = (declared: Record<string, unknown>) =>
      capabilityForwarders(buildBackendLocals({ ...entityWith(['CeArchived']), ...declared }, EMPTY_BASE_LOCALS)).map((f: { method: string }) => f.method);
    expect(forwarders({})).toEqual(['archivedSince', 'archiveAll', 'importArchive']);
    expect(forwarders({ insert_only: true })).toEqual(['archivedSince', 'importArchive']);
    expect(forwarders({ generate: { writes: false } })).toEqual(['archivedSince']);
  });

  it('forwarders carry the contributing capability, in declaration order', () => {
    registerCapabilities();
    const locals = buildBackendLocals(
      entityWith(['CeGroup', 'CeIndividual', 'CeAudited']),
      EMPTY_BASE_LOCALS,
    );
    expect(capabilityForwarders(locals)).toEqual([
      { capability: 'CeGroup', method: 'members' },
      { capability: 'CeIndividual', method: 'principal' },
      { capability: 'CeAudited', method: 'auditCount' },
    ]);
  });

  it('a library capability mixinImport is rewritten per runtime mode; an app alias is not', () => {
    registerCapabilities();
    const vendored = buildBackendLocals(
      entityWith(['CeGroup', 'CeAudited']),
      { ...PROJECT_CONFIG_LOCALS, runtimeMode: 'vendored' },
    );
    expect(vendored.capabilityMixins.map((c) => c.importPath)).toEqual([
      '@shared/base-classes/with-ce-group',
      '@modules/capabilities/with-audited',
    ]);

    const pkg = buildBackendLocals(entityWith(['CeGroup', 'CeAudited']), {
      ...PROJECT_CONFIG_LOCALS,
      runtimeMode: 'package',
    });
    expect(pkg.capabilityMixins.map((c) => c.importPath)).toEqual([
      '@pattern-stack/codegen/runtime/base-classes/with-ce-group',
      // An app capability's own alias is NOT a package path — untouched.
      '@modules/capabilities/with-audited',
    ]);
  });

  it('per-capability config resolves to `<camelName>Config` by default', () => {
    registerLibraryPattern({
      name: 'CeConfigured',
      kind: 'capability',
      mixin: 'WithCeConfigured',
      mixinImport: '@shared/base-classes/with-ce-configured',
      configSchema: z.object({ membersColumn: z.string() }),
    });
    const locals = buildBackendLocals(
      entityWith(['CeConfigured'], { config: { CeConfigured: { membersColumn: 'status' } } }),
      EMPTY_BASE_LOCALS,
    );
    const cap = locals.capabilityMixins[0];
    expect(cap.configProperty).toBe('ceConfiguredConfig');
    expect(cap.hasConfig).toBe(true);
    expect(cap.config).toEqual({ membersColumn: 'status' });
  });

  it('an explicit `configProperty` wins, and no config block means nothing is emitted', () => {
    registerLibraryPattern({
      name: 'CeNamed',
      kind: 'capability',
      mixin: 'WithCeNamed',
      mixinImport: '@shared/base-classes/with-ce-named',
      configProperty: 'actorConfig',
    });
    const locals = buildBackendLocals(entityWith(['CeNamed']), EMPTY_BASE_LOCALS);
    expect(locals.capabilityMixins[0].configProperty).toBe('actorConfig');
    expect(locals.capabilityMixins[0].hasConfig).toBe(false);
  });

  // #688: without a configSchema the mixin declares no config property, so the
  // emitted `override <cap>Config` would not compile and nothing validates it.
  it('a `config:` block for a capability with no configSchema throws at generation', () => {
    registerLibraryPattern({
      name: 'CeSchemaless',
      kind: 'capability',
      mixin: 'WithCeSchemaless',
      mixinImport: '@shared/base-classes/with-ce-schemaless',
    });
    expect(() =>
      buildBackendLocals(
        entityWith(['CeSchemaless'], { config: { CeSchemaless: { anything: true } } }),
        EMPTY_BASE_LOCALS,
      ),
    ).toThrow(/capability 'CeSchemaless' declares no `configSchema`/);
  });

  // #688 review nit 1: the repository and service sides are separate
  // vocabularies, so the message names the side that actually clashes.
  // `integrationUpsert` is on Integrated's repository side only.
  it('names the spine side a capability method collides with', () => {
    registerLibraryPattern({
      name: 'CeRepoColliding',
      kind: 'capability',
      mixin: 'WithCeRepoColliding',
      mixinImport: '@shared/base-classes/with-ce-repo-colliding',
      forwarderMethods: [{ name: 'integrationUpsert', action: 'read' }],
    });
    expect(() =>
      buildBackendLocals(entityWith(['CeRepoColliding', 'Integrated']), EMPTY_BASE_LOCALS),
    ).toThrow(/the spine 'Integrated' \(repository\)/);
  });

  it('a capability method colliding with a `queries:` method throws at generation', () => {
    registerLibraryPattern({
      name: 'CeColliding',
      kind: 'capability',
      mixin: 'WithCeColliding',
      mixinImport: '@shared/base-classes/with-ce-colliding',
      forwarderMethods: [{ name: 'findByName', action: 'read' }],
    });
    const def = {
      ...entityWith(['CeColliding']),
      queries: [{ by: ['name'] }],
    };
    expect(() => buildBackendLocals(def, EMPTY_BASE_LOCALS)).toThrow(
      /Method 'findByName' is contributed by capability 'CeColliding'/,
    );
  });

  // #688: the FK-traversal `findBy<Fk>` methods repository.ejs.t emits for every
  // belongs_to are part of the vocabulary — a clash used to reach consumer tsc.
  it('a capability method colliding with an FK-traversal method throws at generation', () => {
    registerLibraryPattern({
      name: 'CeFkColliding',
      kind: 'capability',
      mixin: 'WithCeFkColliding',
      mixinImport: '@shared/base-classes/with-ce-fk-colliding',
      forwarderMethods: [{ name: 'findByOwnerId', action: 'read' }],
    });
    const def = {
      ...entityWith(['CeFkColliding']),
      relationships: {
        owner: { type: 'belongs_to', target: 'user', foreign_key: 'owner_id', nullable: true },
      },
    };
    expect(() => buildBackendLocals(def, EMPTY_BASE_LOCALS)).toThrow(
      /Method 'findByOwnerId' is contributed by capability 'CeFkColliding' and an FK-traversal method/,
    );
  });

  // #688: the spine's declared inherited methods are part of the vocabulary —
  // redeclaring one would override the base with an unrelated signature.
  it('a capability method colliding with a spine-inherited method throws at generation', () => {
    registerLibraryPattern({
      name: 'CeSpineColliding',
      kind: 'capability',
      mixin: 'WithCeSpineColliding',
      mixinImport: '@shared/base-classes/with-ce-spine-colliding',
      forwarderMethods: [{ name: 'findByExternalId', action: 'read' }],
    });
    expect(() =>
      buildBackendLocals(entityWith(['CeSpineColliding', 'Integrated']), EMPTY_BASE_LOCALS),
    ).toThrow(/Method 'findByExternalId' is contributed by capability 'CeSpineColliding' and the spine 'Integrated'/);
  });
});

// ============================================================================
// CAP-2 — role-derived belongs_to rides the existing FK path
// ============================================================================

describe('roles: → belongs_to emission (CAP-2)', () => {
  // prompt.js merges derived relationships before calling the extension; this
  // reproduces that merge with the same shared function.
  const withRoles = async (roles: Record<string, unknown>, fields: Record<string, unknown> = {}) => {
    const { deriveRoleRelationships } = await import('../../roles/derive.ts');
    return {
      entity: { name: 'meeting', plural: 'meetings' },
      fields: { title: { type: 'string', required: true }, ...fields },
      relationships: { ...deriveRoleRelationships(roles as never) },
      behaviors: ['timestamps'],
    };
  };

  it('a one-role emits its FK column, keyed by the ROLE, with its key indexed', async () => {
    const locals = buildBackendLocals(
      await withRoles({ host: { target: 'contact', cardinality: 'one' } }),
      EMPTY_BASE_LOCALS,
    );
    const host = locals.belongsTo.find((r: { field: string }) => r.field === 'host_contact_id');
    expect(host).toBeDefined();
    expect(host.relationKey).toBe('host');
    expect(host.role).toBe('host');
    expect(host.onDelete).toBe('restrict');
    // A reference is NOT NULL unless it says otherwise (#850).
    expect(host.nullable).toBe(false);
    expect(
      locals.tableConstraints.map((c: { expr: string }) => c.expr),
    ).toContain("index('meetings_host_contact_id_idx').on(tCols.hostContactId)");
  });

  it('two one-roles to the same target get two distinct relation keys', async () => {
    const locals = buildBackendLocals(
      await withRoles({
        host: { target: 'contact', cardinality: 'one' },
        organizer: { target: 'contact', cardinality: 'one' },
      }),
      EMPTY_BASE_LOCALS,
    );
    expect(locals.belongsTo.map((r: { relationKey: string }) => r.relationKey).sort()).toEqual([
      'host',
      'organizer',
    ]);
  });

  it('declaring the FK field explicitly controls required, and index: false its index', async () => {
    const locals = buildBackendLocals(
      await withRoles(
        { host: { target: 'contact', cardinality: 'one' } },
        { host_contact_id: { type: 'uuid', required: true, index: false } },
      ),
      EMPTY_BASE_LOCALS,
    );
    const host = locals.belongsTo.find((r: { field: string }) => r.field === 'host_contact_id');
    expect(host.nullable).toBe(false);
    expect(locals.tableConstraints.map((c: { name: string }) => c.name)).not.toContain('meetings_host_contact_id_idx');
    // And the FK column is not emitted twice as a plain field.
    expect(
      locals.processedFields.some((f: { name: string }) => f.name === 'host_contact_id'),
    ).toBe(false);
  });

  it('role nullable: wins over the FK field required: — the same precedence as a declared belongs_to', async () => {
    const roleLocals = buildBackendLocals(
      await withRoles(
        { host: { target: 'contact', cardinality: 'one', nullable: true } },
        { host_contact_id: { type: 'uuid', required: true } },
      ),
      EMPTY_BASE_LOCALS,
    );
    const declaredLocals = buildBackendLocals(
      {
        entity: { name: 'meeting', plural: 'meetings' },
        fields: { host_contact_id: { type: 'uuid', required: true } },
        relationships: {
          host: { type: 'belongs_to', target: 'contact', foreign_key: 'host_contact_id', nullable: true },
        },
        behaviors: [],
      },
      EMPTY_BASE_LOCALS,
    );
    const role = roleLocals.belongsTo.find((r: { field: string }) => r.field === 'host_contact_id');
    const declared = declaredLocals.belongsTo.find((r: { field: string }) => r.field === 'host_contact_id');
    expect(role.nullable).toBe(true);
    // One rule, two entry points: the role and the equivalent declared
    // relationship resolve identically.
    expect(role.nullable).toBe(declared.nullable);
  });

  it('a declared (non-role) relationship is keyed by its relationship name', () => {
    const locals = buildBackendLocals(
      {
        entity: { name: 'contact', plural: 'contacts' },
        fields: {},
        relationships: { employer: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
        behaviors: [],
      },
      EMPTY_BASE_LOCALS,
    );
    expect(locals.belongsTo[0].relationKey).toBe('employer');
    expect(locals.belongsTo[0].role).toBeNull();
    expect(locals.tableConstraints.map((c: { name: string }) => c.name)).toContain('contacts_account_id_idx');
  });

  // #731 — game.home_team / game.away_team → nba_team: two edges, one table.
  it('two declared belongs_to onto one target: two keys, two write keys, one table import', () => {
    const locals = buildBackendLocals(
      {
        entity: { name: 'game', plural: 'games', pattern: 'Integrated' },
        fields: {},
        relationships: {
          home_team: { type: 'belongs_to', target: 'account', foreign_key: 'home_team_id' },
          away_team: { type: 'belongs_to', target: 'account', foreign_key: 'away_team_id' },
        },
        behaviors: [],
      },
      EMPTY_BASE_LOCALS,
    );
    expect(locals.belongsTo.map((r: { relationKey: string }) => r.relationKey)).toEqual(['home_team', 'away_team']);
    expect(locals.belongsToTableImports).toEqual([
      { relatedTable: 'accounts', importPath: '../accounts/account.entity' },
    ]);
    expect(
      locals.integrationWriteFkFields.map((f: { name: string }) => f.name),
    ).toEqual(['home_teamExternalId', 'away_teamExternalId']);
  });
});

// ============================================================================
// CAP-3 — library Actor / Communication configs are RESOLVED, not copied
// ============================================================================

describe('library capability configs (CAP-3, ADR-041.1)', () => {
  const restoreLibrary = () => {
    _resetRegistryForTests({ includeLibrary: true });
    for (const p of LIBRARY_PATTERN_DEFINITIONS) registerLibraryPattern(p);
  };

  const meeting = async (entityExtra: Record<string, unknown> = {}) => {
    const { deriveRoleRelationships } = await import('../../roles/derive.ts');
    const roles = {
      host: { target: 'contact', cardinality: 'one', column: 'host_contact_id' },
      attendees: { target: 'contact', cardinality: 'many', via: 'meeting_contact' },
      about: { target: 'account', cardinality: 'one' },
    };
    return {
      entity: {
        name: 'meeting',
        plural: 'meetings',
        patterns: ['Activity', 'Communication'],
        ...entityExtra,
      },
      fields: { title: { type: 'string', required: true } },
      roles,
      relationships: { ...deriveRoleRelationships(roles as never) },
      behaviors: ['timestamps'],
    };
  };

  const account = (actor: unknown, relationships: Record<string, unknown> = {}) => ({
    entity: {
      name: 'account',
      plural: 'accounts',
      patterns: ['Actor'],
      ...(actor === undefined ? {} : { config: { Actor: actor } }),
    },
    fields: { name: { type: 'string', required: true } },
    relationships,
    behaviors: [],
  });

  const hasManyContacts = {
    contacts: { type: 'has_many', target: 'contact', foreign_key: 'account_id' },
  };

  // What prompt.js passes: other entities' own `entity:` blocks, by name.
  const lookupOf = (...blocks: Array<Record<string, unknown>>) => entityLookupFrom(blocks as never);
  const withLookup = (...blocks: Array<Record<string, unknown>>) => ({
    ...EMPTY_BASE_LOCALS,
    entityLookup: lookupOf(...blocks),
  });

  const configOf = (locals: { capabilityMixins: Array<{ name: string; config: unknown }> }, name: string) =>
    locals.capabilityMixins.find((c) => c.name === name)?.config;

  it('Communication: config generated from roles: — one-roles reuse the derived FK, many-roles the junction', async () => {
    restoreLibrary();
    const locals = buildBackendLocals(await meeting(), EMPTY_BASE_LOCALS);
    expect(configOf(locals, 'Communication')).toEqual({
      roles: {
        host: { cardinality: 'one', target: 'contact', column: 'hostContactId' },
        attendees: {
          cardinality: 'many',
          target: 'contact',
          via: { scope: identifierRef('SCOPES.meetingContacts'), self: 'meetingId', target: 'contactId' },
        },
        about: { cardinality: 'one', target: 'account', column: 'aboutAccountId' },
      },
    });
    expect(locals.capabilityMixins[0].hasConfig).toBe(true);
    // The link's scope carries its table, so the junction's own entity file is not imported (LINK-1).
    expect(locals.capabilityConfigImports).toEqual([{ name: 'SCOPES', importPath: locals.relationsImport }]);
  });

  it('Communication: the scope import is relative to a context-nested repository', async () => {
    restoreLibrary();
    const flat = buildBackendLocals(await meeting(), EMPTY_BASE_LOCALS);
    const nested = buildBackendLocals(await meeting({ context: 'engagement' }), EMPTY_BASE_LOCALS);
    expect(nested.capabilityConfigImports).toEqual([{ name: 'SCOPES', importPath: `../${flat.relationsImport}` }]);
  });

  it('Communication: a repository with only one-roles imports no scope', async () => {
    restoreLibrary();
    const definition = await meeting();
    const { attendees: _attendees, ...oneRoles } = definition.roles;
    const locals = buildBackendLocals({ ...definition, roles: oneRoles }, EMPTY_BASE_LOCALS);
    expect(locals.capabilityConfigImports).toEqual([]);
  });

  it("Communication: the rendered literal writes the link's scope as an identifier", async () => {
    restoreLibrary();
    const locals = buildBackendLocals(await meeting(), EMPTY_BASE_LOCALS);
    const rendered = locals.renderPatternConfigLiteral(configOf(locals, 'Communication'), '  ', '  ');
    expect(rendered).toContain('scope: SCOPES.meetingContacts,');
    expect(rendered).not.toContain("'SCOPES.meetingContacts'");
  });

  it('Actor individual → { kind: individual }, no import', () => {
    restoreLibrary();
    const locals = buildBackendLocals(account({ kind: 'individual' }), EMPTY_BASE_LOCALS);
    expect(configOf(locals, 'Actor')).toEqual({ kind: 'individual' });
    expect(locals.capabilityConfigImports).toEqual([]);
  });

  it('Actor group → members resolved from the named has_many', () => {
    restoreLibrary();
    const locals = buildBackendLocals(
      account({ kind: 'group', members: 'contacts' }, hasManyContacts),
      withLookup({ name: 'contact', plural: 'contacts' }),
    );
    expect(configOf(locals, 'Actor')).toEqual({
      kind: 'group',
      members: { scope: identifierRef('SCOPES.contacts'), foreignKey: 'accountId' },
    });
    // The member's scope carries its table, so the member's own entity file is not imported (USER-1).
    expect(locals.capabilityConfigImports).toEqual([{ name: 'SCOPES', importPath: locals.relationsImport }]);
  });

  it("Actor group → the member's irregular plural: comes from ITS YAML, never re-pluralized", () => {
    restoreLibrary();
    const locals = buildBackendLocals(
      account(
        { kind: 'group', members: 'staff' },
        { staff: { type: 'has_many', target: 'person', foreign_key: 'account_id' } },
      ),
      // pluralize('person') is 'people' too — so declare something it would never produce.
      withLookup({ name: 'person', plural: 'personnel' }),
    );
    expect(configOf(locals, 'Actor')).toEqual({
      kind: 'group',
      members: { scope: identifierRef('SCOPES.personnel'), foreignKey: 'accountId' },
    });
  });

  it('Actor group whose member entity has no YAML is a generation error', () => {
    restoreLibrary();
    expect(() =>
      buildBackendLocals(
        account({ kind: 'group', members: 'contacts' }, hasManyContacts),
        withLookup(),
      ),
    ).toThrow(/targets 'contact', which has no entity YAML/);
  });

  it('Actor group over a self-referential has_many reads its own scope', () => {
    restoreLibrary();
    const locals = buildBackendLocals(
      account(
        { kind: 'group', members: 'subsidiaries' },
        { subsidiaries: { type: 'has_many', target: 'account', foreign_key: 'parent_account_id' } },
      ),
      withLookup(),
    );
    expect(configOf(locals, 'Actor')).toEqual({
      kind: 'group',
      members: { scope: identifierRef('SCOPES.accounts'), foreignKey: 'parentAccountId' },
    });
  });

  it("an app config value shaped like the old marker is rendered as data, not code", () => {
    restoreLibrary();
    const locals = buildBackendLocals(account({ kind: 'individual' }), EMPTY_BASE_LOCALS);
    expect(locals.renderPatternConfigLiteral({ $identifier: 'process.exit()' }, '  ', '')).toBe(
      "{\n  $identifier: 'process.exit()',\n}",
    );
  });

  it('Actor without config is a generation error', () => {
    restoreLibrary();
    expect(() => buildBackendLocals(account(undefined), EMPTY_BASE_LOCALS)).toThrow(
      /declares the 'Actor' capability, whose config is required/,
    );
  });

  it('Actor group whose members: is not a has_many is a generation error', () => {
    restoreLibrary();
    expect(() =>
      buildBackendLocals(account({ kind: 'group', members: 'contacts' }), EMPTY_BASE_LOCALS),
    ).toThrow(/members: 'contacts' must name one of its has_many relationships/);
    expect(() =>
      buildBackendLocals(
        account(
          { kind: 'group', members: 'owner' },
          { owner: { type: 'belongs_to', target: 'contact', foreign_key: 'owner_id' } },
        ),
        EMPTY_BASE_LOCALS,
      ),
    ).toThrow(/members: 'owner' must name one of its has_many relationships/);
  });

  it('an app capability config is still copied verbatim (CAP-1 hand-off unchanged)', () => {
    restoreLibrary();
    registerLibraryPattern({
      name: 'CeVerbatim',
      kind: 'capability',
      mixin: 'WithCeVerbatim',
      mixinImport: '@modules/capabilities/with-ce-verbatim',
      configSchema: z.object({ column: z.string() }),
    });
    const locals = buildBackendLocals(
      {
        entity: {
          name: 'note',
          plural: 'notes',
          patterns: ['CeVerbatim'],
          config: { CeVerbatim: { column: 'status' } },
        },
        fields: {},
        relationships: {},
        behaviors: [],
      },
      EMPTY_BASE_LOCALS,
    );
    expect(configOf(locals, 'CeVerbatim')).toEqual({ column: 'status' });
    restoreLibrary();
  });
});
