---
to: "<%= outputPaths.searchController %>"
skip_if: "<%= !apiSurface.http.routes.some((r) => r.useCase === apiSurface.useCases.find((u) => u.kind === 'search')?.className) %>"
force: true
---
<%- generatedBanner %>
<%_
// ADR-046 — the search route (its controller, handler, path and use case) is
// the derivation's `search` route (`src/derived/api/`); its filters schema is
// type text and stays in `searchQuery` (slice 2).
const _searchUseCase = apiSurface.useCases.find((u) => u.kind === 'search');
const _search = _searchUseCase && apiSurface.http.routes.find((r) => r.useCase === _searchUseCase.className);
// The controller prefix is the list route's path (`GET /<prefix>`); a search
// route exists only beside it (the body renders before hygen reads `skip_if`).
const _listUseCase = apiSurface.useCases.find((u) => u.kind === 'list');
const _list = apiSurface.http.routes.find((r) => r.useCase === _listUseCase.className);
const _prefix = _list ? _list.path : '';
// H-1b2: its Swagger decorators, printed from its OpenAPI operation as the entity controller's are.
const _docs = () => openApiDocs.nestDecorators(openApiOperations.find((o) => o.command.kind === 'search').items);
_%>
<% if (_search) { -%>
import { <%= nestImport('Controller') %>, <%= nestImport('Get') %>, <%= nestImport('Query') %>, <%= nestImport('UseGuards') %> } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
<% if (searchQuery.requestImports.length > 0) { -%>
import { <%= searchQuery.requestImports.join(', ') %> } from '<%= requestImport %>';
<% } -%>
import { SignedInGuard } from '<%= signedInGuardImport %>';
import { ZodValidationPipe } from '<%= zodValidationPipeImport %>';
import { listQuerySchema, type Page } from '<%= paginationImport %>';
<% if (searchQuery.ranged) { -%>
import { ranged } from '<%= rangedImport %>';
<% } -%>
<% if (searchQuery.customFields) { -%>
import { customFieldsFilterSchema } from '<%= customFieldsBodyImport %>';
<% } -%>
<% if (searchQuery.queryReader) { -%>
import { queryReader } from '<%= queryFieldsImport %>';
<% } -%>
import { <%= _search.useCase %> } from './use-cases/search-<%= entityPluralFileStem %>.use-case';
<% if (isInheritanceChild) { -%>
<% if (answers.picks) { -%>
import { public<%= classNames.entity %>, type Public<%= classNames.entity %> as RuntimePublicRow } from '<%= publicImport %>';
import { publicPage } from '<%= outputImport %>';
<% } -%>
import type { <%= classNames.entity %>Flat } from './<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= classNames.entity %>ApiSummary } from './<%= entityFileStem %>.repository';
<% } -%>

/**
 * The list endpoint's query (page / pageSize / cursor / sort_by / sort_order)
 * extended with <% if (searchQuery.filters.length > 0) { %>the filters declared in <%= entityName %>.yaml<% if (searchQuery.customFields) { %> and its custom fields<% } %><% } else { %>its custom fields<% } %> — so search pages
 * and sorts exactly as `GET /<%= entityNamePlural %>` does (#744). Any other key is refused by name (HTTP-1).
 */
const <%= searchQuery.filtersSchemaName %> = listQuerySchema({
<% searchQuery.filtersSchemaFields.forEach((line) => { -%>
<%- line %>
<% }) -%>
});

/**
<% if (searchQuery.filters.length > 0) { -%>
 * Filtered search controller — generated from the `queries: - name: search`
 * block in <%= entityName %>.yaml. Returns<% } else { -%>
 * Search by custom fields (`custom_fields:` in <%= entityName %>.yaml). Returns<% } -%> the same `Page<T>` envelope as the
 * list endpoint.
 */
@ApiBearerAuth()
@ApiTags('<%= apiSurface.http.tag %>')
@<%= nestName('UseGuards') %>(SignedInGuard)
@<%= nestName('Controller') %>('<%= _prefix.slice(1) %>')
export class <%= _search.controller %> {
  constructor(private readonly searchUseCase: <%= _search.useCase %>) {}

<%- _docs() %>
  @<%= nestName('Get') %>('<%= _search.path.slice(_prefix.length + 1) %>')
  async <%= _search.handler %>(
    @<%= nestName('Query') %>(new ZodValidationPipe(<%= searchQuery.filtersSchemaName %><% if (searchQuery.queryReader) { %>, <%- searchQuery.queryReader %><% } %>))
    query: z.infer<typeof <%= searchQuery.filtersSchemaName %>>,
  ): Promise<Page<<%- isInheritanceChild ? answers.type(`${classNames.entity}Flat`) : `${classNames.entity}ApiSummary` %>>> {
    return <%- isInheritanceChild ? answers.page('this.searchUseCase.execute(query)') : 'this.searchUseCase.execute(query)' %>;
  }
}
<% } -%>
