---
to: "<%= outputPaths.findByIdUseCase %>"
force: true
---
<%- generatedBanner %>
<%_ const _get = apiSurface.service.methods.find((m) => m.name === apiSurface.useCases.find((u) => u.kind === 'find_by_id').calls.method); _%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Include, <%= classNames.entity %>NoInclude, <%= classNames.entity %>Flat } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= shapes.shapesConst %>, <%= classNames.entity %>ReadOptions, <%= classNames.entity %>ResultOfRead } from '../<%= entityFileStem %>.shapes';
<% } -%>

/** One line (LAYER-2): the service's `<%= _get.name %>` owns the default shape and the not-found. */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.findByIdUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

<% if (isInheritanceChild) { -%>
  execute<TWith extends <%= classNames.entity %>Include & { <%= familyChild.relKey %>?: never } = <%= classNames.entity %>NoInclude>(
    id: string,
    include?: TWith,
  ): Promise<<%= classNames.entity %>Flat<TWith>> {
    return this.service.<%= _get.name %>(id, include);
  }
<% } else { -%>
  execute<R extends <%= classNames.entity %>ReadOptions = typeof <%= shapes.shapesConst %>.detailed>(
    id: string,
    read?: R,
  ): Promise<<%= classNames.entity %>ResultOfRead<R>> {
    return this.service.<%= _get.name %>(id, read);
  }
<% } -%>
}
