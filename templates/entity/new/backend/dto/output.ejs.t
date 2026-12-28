---
to: "<%= outputPaths.outputDto %>"
force: true
---
<%- generatedBanner %>
import { z } from 'zod';
<% if (dtoExamples.importsExampleOf.output) { -%>
import { exampleOf } from '<%= openApiImport %>';
<% } -%>
<% if (familyChild) { -%>
import { <%= familyChild.baseOutputSchema %> } from '<%= familyChild.baseOutputImportPath %>';
<% } -%>
<% if (customFieldStore) { -%>
import { customFieldsOutputSchema } from '<%= customFieldsBodyImport %>';
<% } -%>
<%_ createParts.forEach(p => { _%>
import { <%= p.outputSchema %> } from '<%= p.outputImportPath %>';
<%_ }) _%>

<% if (familyChild) { -%>
// RFC-0006 §5: the columns THIS table owns, alone. `<%= familyChild.baseClass %>OfKindSchema` nests it under the kind key.
<% } -%>
export const <%= familyChild ? classNames.ownOutputSchema : classNames.outputSchema %> = z.object({
  id: z.guid(),
<%_ belongsToFkFields.forEach(fk => { _%>
  <%= fk.camelName %>: <%- fk.zodChainOutput %>,
<%_ }) _%>
<%_ outputDtoFields.forEach(field => { _%>
  <%= field.camelName %>: <%- field.zodChainOutput %>,
<%_ }) _%>
<%_ if (outputBehaviors.externalId) { _%>
  // external_id_tracking behavior — external_id is the public cross-entity join
  // key (a referenced entity exposes it so consumers can join), so it rides the
  // output DTO read-only. provider / provider_metadata stay internal.
  externalId: z.string().nullable(),
<%_ } _%>
<%_ if (outputBehaviors.timestamps) { _%>
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
<%_ } _%>
<%_ if (outputBehaviors.softDelete) { _%>
  deletedAt: z.coerce.date().nullable(),
<%_ } _%>
<%_ if (customFieldStore) { _%>
  fields: customFieldsOutputSchema,
<%_ } _%>
})
  // The response sample in the API docs (src/derived/examples/).
  .meta({ example: <%- familyChild ? dtoExamples.ownOutput : dtoExamples.output %><%- descriptionMeta %> });
<% if (familyChild) { -%>

// The flat shape every HTTP read and write of a <%= entityName %> returns: the base's output with the kind fixed, and
// this table's columns at the same level.
export const <%= classNames.outputSchema %> = <%= familyChild.baseOutputSchema %>.extend({
  <%= familyChild.discriminatorProp %>: z.literal('<%= familyChild.as %>'),
  ...<%= classNames.ownOutputSchema %>.omit({ id: true }).shape,
}).meta({ example: <%- dtoExamples.output %><%- descriptionMeta %> });
<% } -%>

export type <%= classNames.outputDto %> = z.infer<typeof <%= classNames.outputSchema %>>;
<% if (created) { -%>

// What a create answers with (PART-4): the row, and each list of parts in the order sent.
export const <%= created.schema %> = <%= classNames.outputSchema %>.extend({
<%_ createParts.forEach(p => { _%>
  <%= p.key %>: z.array(<%= p.outputSchema %>),
<%_ }) _%>
}).meta({ example: { ...exampleOf(<%= classNames.outputSchema %>), <%- dtoExamples.partOutputs %> }<%- descriptionMeta %> });

export type <%= created.dto %> = z.infer<typeof <%= created.schema %>>;
<% } -%>
