---
to: "<%= outputPaths.searchUseCase %>"
skip_if: "<%= !outputPaths.searchUseCase %>"
force: true
---
<%- generatedBanner %>
<% if (hasSearchQuery) { -%>
<%_ const _search = apiSurface.useCases.find((u) => u.kind === 'search').calls.method; _%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import type { Page } from '<%= paginationImport %>';
import { <%= classNames.service %>, type <%= searchQuery.inputTypeName %> } from '../<%= entityFileStem %>.service';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import { <%= shapes.shapesConst %>, type <%= classNames.entity %>ResultOfRead } from '../<%= entityFileStem %>.shapes';
<% } -%>

/** One line (LAYER-2): the service's `<%= _search %>` <% if (searchQuery.filters.length > 0) { %>ANDs the declared filters<% } else { %>takes the custom fields to match<% } %> and pages through the list. */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= searchQuery.useCaseClassName %> {
  constructor(private readonly service: <%= classNames.service %>) {}

  execute(searchInput: <%= searchQuery.inputTypeName %>): Promise<Page<<%- isInheritanceChild ? `${classNames.entity}Flat` : `${classNames.entity}ResultOfRead<typeof ${shapes.shapesConst}.http.summary>` %>>> {
<% if (isInheritanceChild) { -%>
    return this.service.<%= _search %>(searchInput);
<% } else { -%>
    // SHAPES-1: a way in from outside (the search route, its command), so its rows are the HTTP summary, which leaves
    // out any hop to an entity with no HTTP data plane.
    return this.service.<%= _search %>(searchInput, { read: <%= shapes.shapesConst %>.http.summary });
<% } -%>
  }
}
<% } -%>
