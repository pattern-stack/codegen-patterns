---
to: "<%= outputPaths.listUseCase %>"
force: true
---
<%- generatedBanner %>
<%_ const _page = apiSurface.useCases.find((u) => u.kind === 'list').calls.method; _%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import type { ListQuery, Page } from '<%= paginationImport %>';
import type { RowFilter } from '<%= baseRepositoryImport %>';
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= entityNamePlural %> } from '../<%= entityFileStem %>.entity';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat, <%= classNames.entity %>Include, <%= classNames.entity %>NoInclude } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= shapes.shapesConst %>, <%= classNames.entity %>ReadOptions, <%= classNames.entity %>ResultOfRead } from '../<%= entityFileStem %>.shapes';
<% } -%>

/** One line (LAYER-2): the service's `<%= _page %>` owns the default shape, the paging, the sort and the count. */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.listUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

<% if (isInheritanceChild) { -%>
  execute<TWith extends <%= classNames.entity %>Include & { <%= familyChild.relKey %>?: never }<%- serviceAccess.readApart %> = <%= classNames.entity %>NoInclude>(
    listQuery?: ListQuery,
    listOptions: { include?: TWith; where?: RowFilter<typeof <%= entityNamePlural %>> } = {},
  ): Promise<Page<<%= classNames.entity %>Flat<TWith>>> {
    return this.service.<%= _page %>(listQuery, listOptions);
  }
<% } else { -%>
  execute<R extends <%= classNames.entity %>ReadOptions = typeof <%= shapes.shapesConst %>.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof <%= entityNamePlural %>> } = {},
  ): Promise<Page<<%= classNames.entity %>ResultOfRead<R>>> {
    return this.service.<%= _page %>(listQuery, listOptions);
  }
<% } -%>
}
