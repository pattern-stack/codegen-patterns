---
to: "<%= outputPaths.createDto %>"
force: true
---
<%- generatedBanner %>
import { z } from 'zod';
<% if (dtoExamples.importsExampleOf.create) { -%>
import { exampleOf } from '<%= openApiImport %>';
<% } -%>
<% if (familyChild) { -%>
import { <%= familyChild.baseCreateSchema %> } from '<%= familyChild.baseCreateImportPath %>';
<% } else { -%>
import { requestSchema } from '<%= requestImport %>';
<% } -%>
<% if (customFieldStore) { -%>
import { customFieldsInputSchema } from '<%= customFieldsBodyImport %>';
<% } -%>

<%_ const _in = familyChild ? '    ' : '  '; _%>
<% if (familyChild) { -%>
// RFC-0006 §5: the base's schema is the owner of every base field; this child extends it. The kind is fixed
// ('<%= familyChild.as %>') and the tenant column is stamped, so neither is a key here; like any key the schema
// does not declare, one in a body is refused by name (HTTP-1).
export const <%= classNames.createSchema %> = <%= familyChild.baseCreateSchema %>
  .omit({ <%= familyChild.discriminatorProp %>: true })
  .extend({
<% } else { -%>
// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const <%= classNames.createSchema %> = requestSchema({
<% } -%>
<%_ createFkFields.forEach(fk => { _%>
<%= _in %><%= fk.camelName %>: <%- fk.zodChainCreate %>,
<%_ }) _%>
<%_ createDtoFields.forEach(field => { _%>
<%= _in %><%= field.camelName %>: <%- field.zodChainCreate %>,
<%_ }) _%>
<%_ if (customFieldStore) { _%>
  // The tenant's own fields, by key. Which there are, and what each takes, is asked of the database.
  fields: customFieldsInputSchema.optional(),
<%_ } _%>
<% if (familyChild) { -%>
  })
<% } else { -%>
})
<% } -%>
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: <%- dtoExamples.create %><%- descriptionMeta %> });

export type <%= classNames.createDto %> = z.infer<typeof <%= classNames.createSchema %>>;
