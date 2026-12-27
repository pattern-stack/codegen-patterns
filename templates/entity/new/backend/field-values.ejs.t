---
to: "<%= outputPaths.fieldValues %>"
skip_if: "<%= !outputPaths.fieldValues %>"
force: true
---
<%- generatedBanner %>
<%_ if (customFieldStore) { const _s = customFieldStore; const _t = (t) => `{ table: ${t.export}, tenant: ${t.tenantProp === null ? 'null' : `'${t.tenantProp}'`} }`; _%>
import { customFieldsOf, type CustomFieldTables } from '<%= customFieldsImport %>';
import { <%= _s.choices %>, <%= _s.values %> } from './<%= entityFileStem %>.custom-fields';
<%_ _s.imports.forEach((imp) => { _%>
import { <%= imp.export %> } from '<%= imp.from %>';
<%_ }) _%>
<%_ if (_s.references.length > 0) { _%>
import { SCOPES } from '<%= relationsImport %>';
<%_ } _%>

/** Where the custom fields of a <%= entityName %> are kept (`custom_fields:`, FIELDS-2). Only the store writes the two tables. */
export const <%= _s.tablesConst %>: CustomFieldTables = {
  entity: '<%= entityName %>',
  record: <%- _t(_s.record) %>,
  values: <%= _s.values %>,
  choices: <%= _s.choices %>,
  recordId: '<%= _s.recordIdProp %>',
  definitions: <%- _t(_s.definitions) %>,
  options: <%- _t(_s.options).replace(' }', `, entity: '${_s.options.entity}' }`) %>,
<%_ if (_s.references.length === 0) { _%>
  references: {},
<%_ } else { _%>
  references: {
<%_ _s.references.forEach((r) => { _%>
    <%= r.entity %>: <%- _t(r).replace(' }', `, prop: '${r.prop}', scope: SCOPES.${r.export} }`) %>,
<%_ }) _%>
  },
<%_ } _%>
};

/** Beside the columns of a read, its custom fields as `fields`: `{ extras: <%= _s.extrasConst %> }`. The shapes ask for them. */
export const <%= _s.extrasConst %> = customFieldsOf(<%= _s.tablesConst %>);
<%_ } _%>
