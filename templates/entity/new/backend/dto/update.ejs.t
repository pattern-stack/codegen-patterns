---
to: "<%= outputPaths.updateDto %>"
force: true
---
<%- generatedBanner %>
import { z } from 'zod';
<% if (dtoExamples.importsExampleOf.update) { -%>
import { exampleOf } from '<%= openApiImport %>';
<% } -%>
<% if (familyChild) { -%>
import { <%= familyChild.baseUpdateSchema %> } from '<%= familyChild.baseUpdateImportPath %>';
<% } else { -%>
import { <%= classNames.createSchema %> } from './create-<%= entityFileStem %>.dto';
<% } -%>
<% if (dtoRequestImports.update.length > 0) { -%>
import { <%= dtoRequestImports.update.join(', ') %> } from '<%= requestImport %>';
<% } -%>

<% if (familyChild) { -%>
// RFC-0006 §5: the base's update is the owner of every base field; this child extends it with its own fields, each
// optional and without a default, so a PATCH leaves an omitted field as it is (ZOD-1a).
export const <%= classNames.updateSchema %> = <%= familyChild.baseUpdateSchema %>.extend({
<%_ createFkFields.forEach(fk => { _%>
  <%= fk.camelName %>: <%- fk.zodChainUpdate %>,
<%_ }) _%>
<%_ createDtoFields.forEach(field => { _%>
  <%= field.camelName %>: <%- field.zodChainUpdate %>,
<%_ }) _%>
})
  // A minimal PATCH is what Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: <%- dtoExamples.update %><%- descriptionMeta %> });
<% } else { -%>
<% if (familyBase) { -%>
// RFC-0006 §4.1: a row does not change kind, so the update takes no `<%= familyBase.discriminatorProp %>`; one in a body is refused (HTTP-1).
<% } -%>
<%_ const _omitted = [...(familyBase ? [familyBase.discriminatorProp] : []), ...createParts.map((p) => p.key)]; _%>
<% if (createParts.length > 0) { -%>
// PART-4: only a create takes parts. A list in an update is refused by name (HTTP-1).
<% } -%>
export const <%= classNames.updateSchema %> = <%= classNames.createSchema %><% if (_omitted.length > 0) { %>.omit({ <%- _omitted.map((k) => `${k}: true`).join(', ') %> })<% } %>.partial()<% if (updateRestated.length > 0) { %>.extend({
  // A PATCH leaves an omitted field as it is: these restate the create schema's fields without what only a create says
  // of them, a default (ZOD-1a) or how a number left out is given.
<%_ updateRestated.forEach(field => { _%>
  <%= field.camelName %>: <%- field.zodChainUpdate %>,
<%_ }) _%>
})<% } %>
  // A minimal PATCH is what Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: <%- dtoExamples.update %><%- descriptionMeta %> });
<% } -%>

export type <%= classNames.updateDto %> = z.infer<typeof <%= classNames.updateSchema %>>;
