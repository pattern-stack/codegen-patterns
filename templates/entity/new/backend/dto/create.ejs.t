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
<% } -%>
<% if (dtoRequestImports.create.length > 0) { -%>
import { <%= dtoRequestImports.create.join(', ') %> } from '<%= requestImport %>';
<% } -%>
<% if (customFieldStore) { -%>
import { customFieldsInputSchema } from '<%= customFieldsBodyImport %>';
<% } -%>
<%_ createParts.forEach(p => { _%>
import { <%= p.createSchema %> } from '<%= p.createImport %>';
<%_ }) _%>

<%_ const _in = familyChild ? '    ' : '  '; _%>
<% if (familyChild) { -%>
// RFC-0006 §5: the base's schema is the owner of every base field; this child extends it. The kind is fixed
// ('<%= familyChild.as %>') and the tenant column is stamped, so neither is a key here; like any key the schema
// does not declare, one in a body is refused by name (HTTP-1).
export const <%= classNames.createSchema %> = <%= familyChild.baseCreateSchema %>
  .omit({ <%= familyChild.discriminatorProp %>: true<% basePartKeys.forEach((k) => { %>, <%= k %>: true<% }) %> })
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
<%_ createParts.forEach(p => { _%>
<%= _in %><%= p.key %>: z.array(<%= p.createSchema %>).max(<%= maxPartsPerList %>).optional(),
<%_ }) _%>
<% if (familyChild) { -%>
  })
<% } else { -%>
})
<% } -%>
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: <%- dtoExamples.create %><%- descriptionMeta %> });
<% if (withOwner) { -%>

// The same body inside its owner's create (PART-4), which gives the owner's id.
export const <%= withOwner.schema %> = <%= classNames.createSchema %>
  .omit({ <%= withOwner.omit.map((k) => `${k}: true`).join(', ') %> })
  .meta({ example: exampleOf(<%= classNames.createSchema %>, <%- withOwner.omit.map((k) => `'${k}'`).join(', ') %>)<%- descriptionMeta %> });
<% } -%>

export type <%= classNames.createDto %> = z.infer<typeof <%= classNames.createSchema %>>;
