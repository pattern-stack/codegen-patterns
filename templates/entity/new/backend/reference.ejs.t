---
to: "<%= outputPaths.reference %>"
skip_if: "<%= !outputPaths.reference %>"
force: true
---
<%- generatedBanner %>
<%_ /* SHAPES-1 (ADR-048 §3). A LEAF module: it imports only this entity's own output DTO, so every entity that refers to this one imports its reference from here without joining an import cycle. */ _%>
import { examplePick } from '<%= openApiImport %>';
import { <%= classNames.outputSchema %> } from './dto/<%= outputDtoStem %>.dto';

/**
 * How `<%= entityName %>` looks when something refers to it (ADR-048 §3): the id<% if (shapes.referenceOrigin) { %> plus the
 * columns `<%= shapes.referenceOrigin %>` lists<% } else { %>. <%= entityName %>.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does<% } %>. Every read that reaches it through a foreign key nests this.
 */
export const <%= shapes.referenceConst %> = <%- shapes.referenceLiteral %> as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const <%= shapes.referenceSchema %> = <%= classNames.outputSchema %>.pick(<%- shapes.referenceColumnsLiteral %>).meta({
  example: examplePick(<%= classNames.outputSchema %>, [<%- shapes.referenceColumns.map((c) => `'${c}'`).join(', ') %>])<%- descriptionMeta %>,
});
