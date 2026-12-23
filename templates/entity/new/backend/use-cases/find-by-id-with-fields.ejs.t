---
to: "<%= outputPaths.findByIdWithFieldsUseCase %>"
skip_if: "<%= !outputPaths.findByIdWithFieldsUseCase %>"
force: true
---
<%- generatedBanner %>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= classNames.entity %> } from '../<%= entityFileStem %>.entity';

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
/** One line: the service's `findByIdWithFields` merges the custom fields and throws on a missing row (LAYER-2). */
export class <%= classNames.findByIdWithFieldsUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

  async execute(
    id: string,
  ): Promise<<%= classNames.entity %> & { fields: globalThis.Record<string, unknown> }> {
    return this.service.findByIdWithFields(id);
  }
}
