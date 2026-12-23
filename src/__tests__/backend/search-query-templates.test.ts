/**
 * Template rendering tests for backend YAML filter/search query
 * generation (task #16).
 *
 * A `queries: - name: search` block in entity YAML should emit:
 *   - the service's `search` with filter-AND + optional ilike, paged through the
 *     service's `page` so it returns the list's own `Page<T>` (#744), and
 *     SearchXsUseCase calling it in one line (LAYER-2)
 *   - <entity>-search.controller.ts validating the list's `ListQuerySchema`
 *     extended with the filters
 *   - Module wires both into controllers[] and providers[]
 *
 * Entities without a search query keep the existing shape; non-search
 * queries (the by-column form) pass through the union unchanged.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from './_entity-lookup';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';

const TEMPLATE_ROOT = resolve(
  import.meta.dir,
  '../../../templates/entity/new/backend',
);

function readTemplate(relPath: string): string {
  return readFileSync(resolve(TEMPLATE_ROOT, relPath), 'utf8');
}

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

function render(relPath: string, locals: Record<string, unknown>): string {
  return ejs.render(extractBody(readTemplate(relPath)), locals, { rmWhitespace: false });
}

const baseEntity = {
  entity: { name: 'opportunity', plural: 'opportunities', pattern: 'Integrated' },
  fields: {
    name: { type: 'string', required: true },
    canonical_state: {
      type: 'enum',
      choices: ['qualifying', 'developing', 'proposing', 'negotiating', 'closed_won', 'closed_lost'],
      nullable: true,
    },
    is_closed: { type: 'boolean', required: true, default: false },
    is_won: { type: 'boolean', required: true, default: false },
    provider: { type: 'string', nullable: true },
    user_id: { type: 'uuid', required: true },
  },
  relationships: {
    account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' },
  },
  behaviors: ['timestamps'],
  queries: [
    {
      name: 'search',
      filters: ['user_id', 'account_id', 'canonical_state', 'is_closed', 'is_won', 'provider'],
      search: 'name',
    },
  ],
};

const entityWithoutSearch = { ...baseEntity, queries: undefined };

describe('backend search templates — prompt-extension wiring', () => {
  it('builds searchQuery locals when queries declares a search', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());

    expect(locals.hasSearchQuery).toBe(true);
    expect(locals.searchQuery).not.toBeNull();
    expect(locals.searchQuery.useCaseClassName).toBe('SearchOpportunitiesUseCase');
    expect(locals.searchQuery.filtersSchemaName).toBe('OpportunityFiltersSchema');
    expect(locals.searchQuery.inputTypeName).toBe('SearchOpportunitiesInput');
    expect(locals.searchQuery.searchField).toBe('name');
  });

  it('resolves belongs_to FKs in filters (account_id → isUuid)', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const accountIdFilter = locals.searchQuery.filters.find((f: any) => f.camelName === 'accountId');

    expect(accountIdFilter).toBeDefined();
    expect(accountIdFilter.isUuid).toBe(true);
  });

  it('resolves enum filter with choices', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const enumFilter = locals.searchQuery.filters.find((f: any) => f.camelName === 'canonicalState');

    expect(enumFilter).toBeDefined();
    expect(enumFilter.hasChoices).toBe(true);
    expect(enumFilter.choices).toContain('qualifying');
  });

  it('resolves boolean filter (isBoolean flag set)', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const isClosedFilter = locals.searchQuery.filters.find((f: any) => f.camelName === 'isClosed');

    expect(isClosedFilter).toBeDefined();
    expect(isClosedFilter.isBoolean).toBe(true);
  });

  it('exposes search use-case + controller output paths', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());

    expect(locals.outputPaths.searchUseCase).toBe(
      'src/modules/opportunities/use-cases/search-opportunities.use-case.ts',
    );
    expect(locals.outputPaths.searchController).toBe(
      'src/modules/opportunities/opportunity-search.controller.ts',
    );
  });

  it('nulls search locals when no search query is declared', () => {
    const locals = buildBackendLocals(entityWithoutSearch, withEntities());

    expect(locals.hasSearchQuery).toBe(false);
    expect(locals.searchQuery).toBeNull();
    expect(locals.outputPaths.searchUseCase).toBeNull();
    expect(locals.outputPaths.searchController).toBeNull();
  });
});

describe('backend search templates — service and use-case rendering', () => {
  it('pages the filter-AND through the service\'s page, returning its Page<T> (#744)', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('service.ejs.t', locals);

    expect(output).toContain('export interface SearchOpportunitiesInput extends RuntimeListQuery {');
    // `summary` by default and the caller's own read otherwise, as `page` is: the service doesn't know which surface
    // called it (ADR-049 §1), so the HTTP summary is the use case's to pass.
    expect(output).toContain('async search<R extends OpportunityReadOptions = typeof OpportunityShapes.summary>(');
    expect(output).toContain('searchOptions: { read?: R } = {},');
    expect(output).not.toContain('http.summary');
    // The service claims the names it defines (READ-1 §3.4), the search's among them.
    expect(output).toContain("this.claimGeneratedReads(OpportunityService, ['get', 'page', 'search']);");
    // The list endpoint's envelope, from the list's own specifier — never a
    // consumer-owned module (#744).
    expect(output).toContain(`import { buildPage, resolveListQuery, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '${locals.paginationImport}';`);
    expect(output).not.toContain('@shared/http/pagination');
    // A where only when a declared filter is set: an always-defined closure would read as "filtered" to a child's list.
    expect(output).toContain('return this.page(searchInput, { ...searchOptions, ...(hasFilter ? { where: rowFilter } : {}) });');
    expect(output).toContain('Boolean(searchInput.search),');
    expect(output).toContain('searchInput.isClosed !== undefined,');
  });

  it('the use case is one line onto the service, and takes nothing else', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('use-cases/search.ejs.t', locals);

    expect(output).toContain('export class SearchOpportunitiesUseCase');
    expect(output).toContain('constructor(private readonly service: OpportunityService) {}');
    expect(output).toContain("import { OpportunityService, type SearchOpportunitiesInput } from '../opportunity.service';");
    // SHAPES-1: a way in from outside, so it reads the HTTP summary (no hop to an `api: false` entity).
    expect(output).toContain('return this.service.search(searchInput, { read: OpportunityShapes.http.summary });');
    expect(output).not.toContain('ListOpportunitiesUseCase');
  });

  it('emits an ilike guard for the search field when declared', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('service.ejs.t', locals);

    expect(output).toContain("import { and, eq, ilike, type SQL } from 'drizzle-orm';");
    expect(output).toContain('if (searchInput.search) whereTerms.push(ilike(t.name,');
  });

  it('emits boolean-aware filter guard (`!== undefined`) for boolean columns', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('service.ejs.t', locals);

    expect(output).toContain('if (searchInput.isClosed !== undefined) whereTerms.push(eq(t.isClosed, searchInput.isClosed));');
  });

  it('emits truthy-check filter guard for non-boolean columns', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('service.ejs.t', locals);

    expect(output).toContain('if (searchInput.userId) whereTerms.push(eq(t.userId, searchInput.userId));');
    expect(output).toContain('if (searchInput.accountId) whereTerms.push(eq(t.accountId, searchInput.accountId));');
  });

  it('an entity with no search has no search method and imports no drizzle operators', () => {
    const locals = buildBackendLocals(entityWithoutSearch, withEntities());
    const output = render('service.ejs.t', locals);

    expect(output).not.toMatch(/\basync search\b/);
    expect(output).toContain("this.claimGeneratedReads(OpportunityService, ['get', 'page']);");
    expect(output).not.toContain("from 'drizzle-orm'");
  });
});

describe('backend search templates — controller rendering', () => {
  it('emits the search controller with Zod querystring schema + /search route', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('search-controller.ejs.t', locals);

    expect(output).toContain('export class OpportunitySearchController');
    expect(output).toContain("@Controller('opportunities')");
    expect(output).toContain("@Get('search')");
    // The list's query schema, extended — same paging + sort params (#744).
    expect(output).toContain('const OpportunityFiltersSchema = ListQuerySchema.extend({');
    expect(output).toContain(
      `import { ListQuerySchema, type Page as RuntimePage } from '${locals.paginationImport}';`,
    );
    expect(output).not.toContain('@shared/http/pagination');
    expect(output).toContain('@Query(new ZodValidationPipe(OpportunityFiltersSchema))');
    expect(output).toContain('): Promise<RuntimePage<OpportunityApiSummary>> {');
  });

  it('emits correct zod types per filter kind', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('search-controller.ejs.t', locals);

    // UUID (belongs_to FK)
    expect(output).toContain('userId: z.guid().optional()');
    expect(output).toContain('accountId: z.guid().optional()');
    // Enum with choices
    expect(output).toContain("canonicalState: z.enum(['qualifying', 'developing', 'proposing', 'negotiating', 'closed_won', 'closed_lost']).optional()");
    // Boolean with coerce
    expect(output).toContain('isClosed: z.coerce.boolean().optional()');
    expect(output).toContain('isWon: z.coerce.boolean().optional()');
    // Plain string
    expect(output).toContain('provider: z.string().optional()');
    // Search field
    expect(output).toContain('search: z.string().optional()');
  });
});

describe('backend search templates — module rendering', () => {
  it('registers the search controller and use case when search is declared', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('module.ejs.t', locals);

    expect(output).toContain(
      "import { SearchOpportunitiesUseCase } from './use-cases/search-opportunities.use-case';",
    );
    expect(output).toContain(
      "import { OpportunitySearchController } from './opportunity-search.controller';",
    );
    expect(output).toContain('OpportunitySearchController');
    expect(output).toContain('SearchOpportunitiesUseCase,');
  });

  it('omits search wiring when no search query is declared', () => {
    const locals = buildBackendLocals(entityWithoutSearch, withEntities());
    const output = render('module.ejs.t', locals);

    expect(output).not.toContain('SearchOpportunitiesUseCase');
    expect(output).not.toContain('OpportunitySearchController');
    expect(output).not.toContain('search-opportunities.use-case');
  });
});

describe('backend search templates — schema union with by-column queries', () => {
  it('accepts mixed search + by-column queries in the same queries: block', () => {
    const mixed = {
      ...baseEntity,
      queries: [
        ...baseEntity.queries!,
        { by: ['email'], unique: true },
      ],
    };
    const locals = buildBackendLocals(mixed, withEntities());

    expect(locals.hasSearchQuery).toBe(true);
    // Legacy shape still processes; by-column queries appear in
    // processedQueries separately.
    expect(locals.processedQueries.length).toBe(1);
    expect(locals.apiSurface.useCases.filter((u: { kind: string }) => u.kind === 'query')[0].calls.method).toBe('findByEmail');
  });
});

describe('backend search templates — declaration schema', () => {
  // Search pages and sorts by the request's ListQuery, as the list does (#744):
  // a `paginate:` or `order:` key would be a switch nothing reads, so it is an
  // unknown-key error rather than silently dropped.
  for (const key of ['paginate', 'order'] as const) {
    it(`rejects \`${key}:\` on a search declaration`, () => {
      const value = key === 'paginate' ? true : 'name asc';
      const result = EntityDefinitionSchema.safeParse({
        ...baseEntity,
        queries: [{ ...baseEntity.queries[0], [key]: value }],
      });

      expect(result.success).toBe(false);
      expect(result.error?.issues).toContainEqual(expect.objectContaining({ code: 'unrecognized_keys', keys: [key] }));
    });
  }

  it('accepts a search declaration without them', () => {
    expect(EntityDefinitionSchema.safeParse(baseEntity).success).toBe(true);
  });
});
