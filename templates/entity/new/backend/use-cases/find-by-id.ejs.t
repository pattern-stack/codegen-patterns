---
to: "<%= outputPaths.findByIdUseCase %>"
force: true
---
<%- generatedBanner %>
<% if (patternStackWiring) { -%>
import { NotFoundError } from '<%= errorsImport %>';
<% } else { -%>
import { Injectable, NotFoundException } from '@nestjs/common';
<% } -%>
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
<% if (isInheritanceChild) { -%>
import type {
  <%= classNames.entity %>Include,
  <%= classNames.entity %>NoInclude,
  <%= classNames.entity %>Flat,
} from '../<%= entityFileStem %>.repository';
<% } else { -%>
import { <%= shapes.shapesConst %>, type <%= classNames.entity %>ReadOptions, type <%= classNames.entity %>ResultOfRead } from '../<%= entityFileStem %>.shapes';
<% } -%>

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.findByIdUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

<% if (isInheritanceChild) { -%>
  /**
   * RFC-0006 §3.2, §5: a <%= entityName %> is read FLAT — `findWithBase`, one statement, the base's columns
   * hoisted to the root — so the base relation is never an include. `include` is a typed include TREE, not a client
   * string: the controller already resolved `?include=` against the route's allowlist (REL-2 §5).
   */
  async execute<TWith extends <%= classNames.entity %>Include & { <%= familyChild.relKey %>?: never } = <%= classNames.entity %>NoInclude>(
    id: string,
    include?: TWith,
  ): Promise<<%= classNames.entity %>Flat<TWith>> {
    const entity = await this.service.<%= apiSurface.useCases.find((u) => u.kind === 'find_by_id').calls.method %><TWith>(
      id,
      include === undefined ? undefined : { with: include },
    );
<% } else { -%>
  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a <%= entityName %> comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends <%= classNames.entity %>ReadOptions = typeof <%= shapes.shapesConst %>.detailed>(
    id: string,
    read?: R,
  ): Promise<<%= classNames.entity %>ResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? <%= shapes.shapesConst %>.detailed) as never)) as unknown as
      | <%= classNames.entity %>ResultOfRead<R>
      | null;
<% } -%>
    if (entity === null || entity === undefined) {
      throw new <%= patternStackWiring ? 'NotFoundError' : 'NotFoundException' %>(`<%= classNames.entity %> not found: ${id}`);
    }
    return entity;
  }
}
