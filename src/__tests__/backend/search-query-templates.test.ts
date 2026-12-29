/**
 * Template rendering tests for backend YAML filter/search query
 * generation (task #16).
 *
 * A `queries: - name: search` block in entity YAML should emit:
 *   - the service's `search` with filter-AND + optional ilike, paged through the
 *     service's `page` so it returns the list's own `Page<T>` (#744), and
 *     SearchXsUseCase calling it in one line (LAYER-2)
 *   - <entity>-search.controller.ts validating the list's keys
 *     (`listQuerySchema`) and the filters
 *   - Module wires both into controllers[] and providers[]
 *
 * Entities without a search query keep the existing shape; non-search
 * queries (the by-column form) pass through the union unchanged.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { z } from 'zod';
import { ranged } from '../../../runtime/http/ranged';
import { requestDecimal, requestDay, requestMoment, requestWallClock } from '../../../runtime/http/request';
import { nestDecorators, openApiPathSpec } from '../../../templates/_shared/openapi-operations.mjs';
import { inputJsonSchema } from '../../../runtime/shared/openapi/registry';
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
    channel: { type: 'string', nullable: true },
    user_id: { type: 'uuid', required: true },
  },
  relationships: {
    account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' },
  },
  behaviors: ['timestamps'],
  queries: [
    {
      name: 'search',
      filters: ['user_id', 'account_id', 'canonical_state', 'is_closed', 'is_won', 'channel'],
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

  it('resolves belongs_to FKs in filters (account_id → a uuid)', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const accountIdFilter = locals.searchQuery.filters.find((f: any) => f.camelName === 'accountId');

    expect(accountIdFilter).toBeDefined();
    expect(accountIdFilter).toMatchObject({ kind: 'uuid', tsType: 'string' });
  });

  it('resolves enum filter with choices', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const enumFilter = locals.searchQuery.filters.find((f: any) => f.camelName === 'canonicalState');

    expect(enumFilter).toBeDefined();
    expect(enumFilter.kind).toBe('enum');
    expect(enumFilter.choices).toContain('qualifying');
  });

  // HIDDEN-1: a filter's type is its column's, whoever put the column there.
  it('a column codegen adds is filtered as what it is, not as text', () => {
    const { searchQuery } = buildBackendLocals(
      {
        ...baseEntity,
        behaviors: ['timestamps', 'soft_delete'],
        queries: [{ name: 'search', filters: ['id', 'created_at', 'updatedAt', 'deleted_at', 'external_id'] }],
      },
      withEntities(),
    );
    expect(searchQuery.filters.map((f: any) => [f.camelName, f.kind, f.tsType])).toEqual([
      ['id', 'uuid', 'string'],
      ['createdAt', 'moment', 'Date'],
      ['updatedAt', 'moment', 'Date'],
      ['deletedAt', 'moment', 'Date'],
      ['externalId', 'string', 'string'],
    ]);
    expect(searchQuery.filtersSchemaFields[0]).toBe('  id: z.guid().optional(),');
    expect(searchQuery.filtersSchemaFields[1]).toBe('  createdAt: ranged(requestMoment).optional(),');
    expect(searchQuery.requestImports).toEqual(['requestMoment']);
  });

  it('a column codegen adds is a moment also where it is stored with no zone, so its filter takes an offset', () => {
    const { searchQuery } = buildBackendLocals(
      { ...baseEntity, behaviors: ['timestamps'], queries: [{ name: 'search', filters: ['created_at'] }] },
      withEntities({ behaviorsTimezone: false }),
    );
    expect(searchQuery.filtersSchemaFields).toEqual(['  createdAt: ranged(requestMoment).optional(),', ...(searchQuery.searchField ? ['  search: z.string().optional(),'] : [])]);
  });

  it.each([
    ['json', { type: 'json' }],
    ['string[]', { type: 'string_array' }],
    ['enum[]', { type: 'string_array', choices: ['a', 'b'] }],
  ])('a filter on a column of kind %s is refused by name', (kind, field) => {
    const definition = { ...baseEntity, fields: { ...baseEntity.fields, extra: field }, queries: [{ name: 'search', filters: ['extra'] }] };
    expect(() => buildBackendLocals(definition, withEntities())).toThrow(`'opportunity' search filter 'extra': type '${kind}'`);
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
    // Public columns by default (`http.summary`, HTTP-1) and the caller's own read otherwise, as `page` is.
    expect(output).toContain('async search<R extends OpportunityReadOptions = typeof OpportunityShapes.http.summary>(');
    expect(output).toContain('searchOptions: { read?: R } = {},');
    // The service claims the names it defines (READ-1 §3.4), the search's among them.
    expect(output).toContain("this.claimGeneratedReads(OpportunityService, ['get', 'page', 'search'], 'opportunity.read');");
    // The list endpoint's envelope, from the list's own specifier — never a
    // consumer-owned module (#744).
    expect(output).toContain(`import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '${locals.paginationImport}';`);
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

  it('applies every filter that is given: 0, false and empty text are values, and only undefined means no filter', () => {
    const withNumber = {
      ...baseEntity,
      fields: { ...baseEntity.fields, size: { type: 'integer' } },
      queries: [{ name: 'search', filters: ['user_id', 'canonical_state', 'is_closed', 'channel', 'size'], search: 'name' }],
    };
    const output = render('service.ejs.t', buildBackendLocals(withNumber, withEntities()));

    for (const filter of ['userId', 'canonicalState', 'isClosed', 'channel', 'size']) {
      const condition = filter === 'size' ? 'columnFilter' : 'eq';
      expect(output).toContain(`if (searchInput.${filter} !== undefined) whereTerms.push(${condition}(t.${filter}, searchInput.${filter}));`);
      expect(output).toContain(`searchInput.${filter} !== undefined,`);
      // By truth, `size: 0` would be no filter at all, and the caller would get every row.
      expect(output).not.toContain(`if (searchInput.${filter})`);
      expect(output).not.toContain(`Boolean(searchInput.${filter})`);
    }
    // The free text is the exception: an empty search box is no search.
    expect(output).toContain('if (searchInput.search) whereTerms.push(');
  });

  it('an entity with no search has no search method and imports no drizzle operators', () => {
    const locals = buildBackendLocals(entityWithoutSearch, withEntities());
    const output = render('service.ejs.t', locals);

    expect(output).not.toMatch(/\basync search\b/);
    expect(output).toContain("this.claimGeneratedReads(OpportunityService, ['get', 'page'], 'opportunity.read');");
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
    // The list's query keys and the filters — same paging + sort params (#744), and no other key (HTTP-1).
    expect(output).toContain('const OpportunityFiltersSchema = listQuerySchema({');
    expect(output).toContain(
      `import { listQuerySchema, type Page } from '${locals.paginationImport}';`,
    );
    expect(output).not.toContain('@shared/http/pagination');
    expect(output).toContain('@Query(new ZodValidationPipe(OpportunityFiltersSchema))');
    expect(output).toContain('): Promise<Page<OpportunityApiSummary>> {');
  });

  it('emits correct zod types per filter kind', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('search-controller.ejs.t', locals);

    // UUID (belongs_to FK)
    expect(output).toContain('userId: z.guid().optional()');
    expect(output).toContain('accountId: z.guid().optional()');
    // Enum with choices
    expect(output).toContain("canonicalState: z.enum(['qualifying', 'developing', 'proposing', 'negotiating', 'closed_won', 'closed_lost']).optional()");
    // Plain string
    expect(output).toContain('channel: z.string().optional()');
    // Search field
    expect(output).toContain('search: z.string().optional()');
  });

  // The emitted lines, run: a filter that is misread answers with rows nobody asked for.
  describe('the filters a caller sends, as text in a URL or as values in a command', () => {
    const { filtersSchemaFields } = buildBackendLocals(
      {
        ...baseEntity,
        fields: {
          ...baseEntity.fields,
          size: { type: 'integer' },
          price: { type: 'decimal' },
          due_on: { type: 'date' },
          opens_at: { type: 'datetime' },
          rings_at: { type: 'datetime', timezone: false },
        },
        queries: [{ name: 'search', filters: ['is_closed', 'size', 'channel', 'price', 'due_on', 'opens_at', 'rings_at'] }],
      },
      withEntities(),
    ).searchQuery;
    const emitted = new Bun.Transpiler({ loader: 'ts' }).transformSync(`export default z.object({\n${filtersSchemaFields.join('\n')}\n});`);
    const schema = new Function('z', 'ranged', 'requestDecimal', 'requestDay', 'requestMoment', 'requestWallClock', emitted.replace('export default', 'return'))(z, ranged, requestDecimal, requestDay, requestMoment, requestWallClock) as z.ZodType;

    it.each([
      ['isClosed', 'false', false],
      ['isClosed', '0', false],
      ['isClosed', 'true', true],
      ['isClosed', false, false],
      ['size', '0', 0],
      ['size', '12', 12],
      ['size', 0, 0],
      ['size', '-4', -4],
      ['channel', '', ''],
      ['price', '12.50', '12.50'],
      ['price', '-3', '-3'],
      ['price', 0, '0'],
      ['dueOn', '2027-03-12', '2027-03-12'],
      ['opensAt', '2027-03-12T09:30:00+01:00', new Date('2027-03-12T08:30:00.000Z')],
      ['ringsAt', '2027-03-12T09:30:00', new Date('2027-03-12T09:30:00.000Z')],
    ])('%s: %p is read as %p', (name, sent, read) => {
      expect(schema.parse({ [name]: sent })).toEqual({ [name]: read });
    });

    it.each([
      ['isClosed', '', 'expected true or false'],
      ['isClosed', 'open', 'expected true or false'],
      ['isClosed', null, 'expected true or false'],
      ['size', '', 'expected a whole number'],
      ['size', ' ', 'expected a whole number'],
      ['size', 'large', 'expected a whole number'],
      ['size', null, 'expected a whole number'],
      ['size', '5.5', 'expected a whole number'],
      ['size', 5.5, 'expected a whole number'],
      ['size', '99999999999', 'Too big: expected number to be <=2147483647'],
      // Postgres can't read these as the column's type: past the schema they would be a 500.
      ['price', '', 'expected a number, as 12.50'],
      ['price', 'abc', 'expected a number, as 12.50'],
      ['price', null, 'expected a number, as 12.50'],
      ['price', ['5'], 'expected a number, as 12.50'],
      ['price', 12345678901234567000, 'expected a number; one this long or this large goes as text, "1200.50"'],
      ['dueOn', '', 'expected a day, as 2027-03-12'],
      ['dueOn', 'friday', 'expected a day, as 2027-03-12'],
      ['dueOn', '1', 'expected a day, as 2027-03-12'],
      ['dueOn', '2027-02-30', 'expected a day, as 2027-03-12'],
      ['opensAt', '', 'expected a moment with its zone, as 2027-03-12T09:30:00Z'],
      ['opensAt', null, 'expected a moment with its zone, as 2027-03-12T09:30:00Z'],
      // A moment is no day: it picked the UTC day.
      ['dueOn', '2027-03-12T23:00:00-05:00', 'expected a day, as 2027-03-12'],
      // A day is no moment: it only ever matched midnight.
      ['opensAt', '2027-03-12', 'expected a moment with its zone, as 2027-03-12T09:30:00Z'],
      ['ringsAt', '2027-03-12T09:30:00+01:00', 'expected a time with no zone, as 2027-03-12T09:30:00'],
    ])('%s: %p is refused, never read as something else', (name, sent, message) => {
      expect(schema.safeParse({ [name]: sent }).error?.issues.map((i) => i.message)).toEqual([message]);
    });

    it('documents a moment and a time on a wall by the one form each takes', () => {
      const { filterParams } = buildBackendLocals(
        {
          ...baseEntity,
          fields: { ...baseEntity.fields, opens_at: { type: 'datetime' }, rings_at: { type: 'datetime', timezone: false } },
          queries: [{ name: 'search', filters: ['opens_at', 'rings_at'] }],
        },
        withEntities(),
      ).searchQuery;
      expect(filterParams.filter((p) => !p.name.includes('.')).slice(0, 2)).toEqual([
        { name: 'opensAt', type: 'string', format: 'date-time', description: 'Only rows whose opensAt is this.' },
        { name: 'ringsAt', type: 'string', pattern: expect.stringContaining('T\\d{2}'), description: 'Only rows whose ringsAt is this.' },
      ]);
    });

    it('says what it takes in a JSON Schema', () => {
      expect(inputJsonSchema(schema, 'draft-2020-12').properties).toMatchObject({
        isClosed: { type: ['boolean', 'string'] },
        channel: { type: 'string' },
        opensAt: { type: 'string', format: 'date-time' },
      });
    });
  });
});

describe('backend search templates — a filter on a time', () => {
  const locals = buildBackendLocals(
    {
      ...baseEntity,
      fields: { ...baseEntity.fields, opens_at: { type: 'datetime' }, rings_at: { type: 'datetime', timezone: false } },
      queries: [{ name: 'search', filters: ['rings_at', 'opens_at'] }],
    },
    withEntities(),
  );
  const output = render('search-controller.ejs.t', locals);

  it('puts a format or a pattern in the schema of a Nest query parameter: `@nestjs/swagger` 7 types neither beside `type`', () => {
    const printed = nestDecorators(locals.searchQuery.filterParams.map((f) => ({ kind: 'query', ...f, descriptionLiteral: "'x'" })));
    expect(printed).toContain("@ApiQuery({ name: 'opensAt', required: false, schema: { type: 'string', format: 'date-time' }, description: 'x' })");
    expect(printed).toContain("@ApiQuery({ name: 'ringsAt', required: false, schema: { type: 'string', pattern: ");
    expect(nestDecorators([{ kind: 'query', name: 'title', type: 'string', descriptionLiteral: "'x'" }])).toBe(
      "  @ApiQuery({ name: 'title', required: false, type: 'string', description: 'x' })",
    );
  });

  it('imports the request schemas its filters name, sorted', () => {
    expect(output).toContain("import { requestMoment, requestWallClock } from '@shared/http/request';");
    expect(output).toContain('ringsAt: ranged(requestWallClock).optional(),');
  });

  it('writes a wall clock’s pattern into the API document: a decorator and a registered path', () => {
    expect(output).toContain(String.raw`pattern: '^\\d{4}-`);
    const path = openApiPathSpec(locals.openApiOperations.find((o: any) => o.command.kind === 'search')) as any;
    expect(path.parameters.find((p: any) => p.name === 'ringsAt').schema).toEqual(requestWallClock.meta()!.sentAs);
  });

  it('the commands file imports them too, beside `requestSchema`', () => {
    const commands = render('commands.ejs.t', { ...locals, outputPaths: { ...locals.outputPaths, commands: 'opportunity.commands.ts' }, generatedBanner: '' });
    expect(commands).toMatch(/^import \{ [^}]*requestMoment[^}]*requestWallClock[^}]*\} from '@shared\/http\/request';$/m);
  });

  it('a search that filters by no time imports none', () => {
    expect(render('search-controller.ejs.t', buildBackendLocals(baseEntity, withEntities()))).not.toContain('@shared/http/request');
  });
});

describe('backend search templates — a filter whose type has an order', () => {
  const withFilters = (filters: string[]) =>
    buildBackendLocals(
      {
        ...baseEntity,
        fields: { ...baseEntity.fields, size: { type: 'integer' }, price: { type: 'decimal' }, due_on: { type: 'date' } },
        queries: [{ name: 'search', filters }],
      },
      withEntities(),
    );
  const rendered = (locals: Record<string, any>) => ({
    service: render('service.ejs.t', locals),
    controller: render('search-controller.ejs.t', locals),
    commands: render('commands.ejs.t', { ...locals, outputPaths: { ...locals.outputPaths, commands: 'opportunity.commands.ts' }, generatedBanner: '' }),
  });

  it('takes a range: in the schema, the query string and the statement', () => {
    const { service, controller, commands } = rendered(withFilters(['size', 'price', 'due_on', 'provider']));

    for (const file of [controller, commands]) {
      expect(file).toContain("import { ranged } from '@shared/http/ranged';");
      expect(file).toContain('size: ranged(z.union([');
      expect(file).toContain('dueOn: ranged(requestDay).optional()');
      expect(file).toContain('provider: z.string().optional()');
    }
    expect(controller).toContain("new ZodValidationPipe(OpportunityFiltersSchema, queryReader(['size', 'price', 'dueOn', 'provider'], false))");
    expect(service).toContain('price?: RuntimeRanged<string>;');
    expect(service).toContain('if (searchInput.price !== undefined) whereTerms.push(columnFilter(t.price, searchInput.price));');
    expect(service).toContain('if (searchInput.provider !== undefined) whereTerms.push(eq(t.provider, searchInput.provider));');
    // The words are the runtime's: no template prints one.
    expect(service).not.toMatch(/\b(from|to|over|under):/);
  });

  it('imports no eq where every filter is compared by the runtime', () => {
    expect(rendered(withFilters(['size'])).service).toContain("import { and, type SQL } from 'drizzle-orm';");
  });

  it('prints none of it where no filter has an order', () => {
    const { service, controller, commands } = rendered(withFilters(['user_id', 'canonical_state', 'is_closed', 'provider']));
    for (const file of [service, controller, commands]) expect(file).not.toMatch(/ranged|columnFilter|queryReader|Ranged/);
    expect(service).toContain("import { and, eq, type SQL } from 'drizzle-orm';");
    expect(controller).toContain('@Query(new ZodValidationPipe(OpportunityFiltersSchema))');
  });

  it('lists the four words of each in the API document', () => {
    const { filterParams } = withFilters(['price', 'provider']).searchQuery;
    expect(filterParams.map((p: any) => [p.name, p.type, p.description])).toEqual([
      ['price', 'string', 'Only rows whose price is this.'],
      ['price.from', 'string', 'Only rows whose price is this or more.'],
      ['price.to', 'string', 'Only rows whose price is this or less.'],
      ['price.over', 'string', 'Only rows whose price is more than this.'],
      ['price.under', 'string', 'Only rows whose price is less than this.'],
      ['provider', 'string', 'Only rows whose provider is this.'],
    ]);
    // A decimal is documented as the text a body sends for one (NUM-1).
    expect(filterParams[0].pattern).toBe((requestDecimal.meta() as any).sentAs.pattern);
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
