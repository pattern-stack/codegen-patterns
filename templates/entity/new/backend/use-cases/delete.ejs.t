---
to: "<%= outputPaths.deleteUseCase %>"
skip_if: "<%= !outputPaths.deleteUseCase %>"
force: true
---
<%- generatedBanner %>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.deleteUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

  async execute(
    id: string,
  ): Promise<void> {
    return this.service.delete(id);
  }
}
