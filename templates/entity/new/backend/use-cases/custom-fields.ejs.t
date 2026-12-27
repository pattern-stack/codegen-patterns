---
to: "<%= outputPaths.customFieldsUseCase %>"
skip_if: "<%= !outputPaths.customFieldsUseCase %>"
force: true
---
<%- generatedBanner %>
<%_ const _use = apiSurface.useCases.find((u) => u.kind === 'custom_fields'); if (_use) { _%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import type { CustomFieldDescription as RuntimeCustomFieldDescription } from '<%= customFieldsImport %>';
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.customFieldsUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

  async execute(): Promise<RuntimeCustomFieldDescription[]> {
    return this.service.<%= _use.calls.method %>();
  }
}
<%_ } _%>
