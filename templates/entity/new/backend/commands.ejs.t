---
to: "<%= outputPaths.commands %>"
force: true
---
<%- generatedBanner %>
<%_ if (outputPaths.commands) { _%>
<%_
// H-1 — this template PRINTS the entity's commands from `apiSurface.commands` (`src/derived/api/`): their names,
// summaries, effects, inputs and include allowlists are the derivation's. The use-case calls stay here.
const _cmds = apiSurface.commands;
const _of = (kind) => _cmds.find((c) => c.kind === kind);
const _typedInclude = apiSurface.repository.typedInclude;
const _allowlisted = _typedInclude && _cmds.some((c) => c.includeRoute);
const _allow = (c) => (c.includeRoute ? `${apiSurface.http.includesConst}.${c.includeRoute}` : 'undefined');
const _create = _of('create');
const _update = _of('update');
const _search = _of('search');
// The input schema, printed from the derived `input` (never decided here): a base schema chosen by the DTO or the
// query it carries, plus the `id` and `include` the flags name. Each refuses a key it doesn't take, by name (HTTP-1).
const _BASE_SCHEMAS = {
  create: classNames.createSchema,
  update: classNames.updateSchema,
  // The list's query has the include already.
  list: classNames.listQuerySchema,
  search: searchQuery ? searchQuery.filtersSchemaName : undefined,
};
const _input = (c) => {
  const base = _BASE_SCHEMAS[c.input.dto ?? c.input.query];
  const fields = [...(c.input.id ? ['id: z.guid()'] : []), ...(c.input.include && !base ? ['include: z.string().optional()'] : [])];
  if (base) return fields.length > 0 ? `${base}.extend({ ${fields.join(', ')} })` : base;
  return fields.length > 0 ? `requestSchema({ ${fields.join(', ')} })` : 'noQuerySchema';
};
const _inputs = _cmds.map(_input);
// HTTP-1: whether an answer here is made of a whole row, which then goes through `public<Entity>`.
const _publicRows = (answers.picks && _cmds.some((c) => isInheritanceChild ? c.kind !== 'delete' : ['create', 'update', 'list_with_fields', 'find_by_id_with_fields'].includes(c.kind)))
  // PART-4: a create that takes parts answers through `public<Entity>`, whatever the owner itself keeps back.
  || (createAnswers.picks && _cmds.some((c) => c.kind === 'create'));
const _requestNames = [
  ...['noQuerySchema', 'requestSchema'].filter((name) => _inputs.some((i) => i.startsWith(name))),
  ...(_search ? searchQuery.requestImports : []),
].sort();
_%>
/**
 * <%= classNames.entity %>'s commands (H-1): each of its use cases as every way in calls it (HTTP, MCP tools, a CLI),
 * with one input object checked by its schema. A refusal (a missing row, an include the allowlist doesn't name, a
 * write the database refuses on a constraint) is an outcome, never a throw; `<generated>/commands.ts` lists every
 * entity's.
 */
import { z } from 'zod';
import { defineCommand } from '@pattern-stack/wiring/commands';
import { attempt } from '<%= commandsImport %>';
import { resolveAllowedInclude<% if (!isInheritanceChild && _cmds.some((c) => c.kind === 'list' || c.kind === 'find_by_id')) { %>, withInclude<% } %> } from '<%= includesImport %>';
<% if (!isInheritanceChild && _cmds.some((c) => c.kind === 'list' || c.kind === 'find_by_id')) { -%>
// SHAPES-1: a read command's default is the entity's HTTP shape, widened by an allowlisted include. A command is a way
// in from outside (HTTP, MCP, a CLI), so it reads what the HTTP route reads.
import { <%= shapes.shapesConst %> } from './<%= entityFileStem %>.shapes';
<% } -%>
<% if (_search) { -%>
import { listQuerySchema } from '<%= paginationImport %>';
<% } -%>
<% if (searchQuery?.ranged) { -%>
import { ranged } from '<%= rangedImport %>';
<% } -%>
<% if (searchQuery?.customFields) { -%>
import { customFieldsFilterSchema } from '<%= customFieldsBodyImport %>';
<% } -%>
<% if (_publicRows) { -%>
import { public<%= classNames.entity %> } from '<%= publicImport %>';
<% if (isInheritanceChild && answers.picks) { -%>
import { publicPage } from '<%= outputImport %>';
<% } -%>
<% } -%>
<% if (_requestNames.length > 0) { -%>
import { <%= _requestNames.join(', ') %> } from '<%= requestImport %>';
<% } -%>
import { <%= classNames.listQuerySchema %> } from './dto/list-<%= entityPluralFileStem %>.query';
<% if (_create) { -%>
import { <%= classNames.createSchema %> } from './dto/create-<%= entityFileStem %>.dto';
<% } -%>
<% if (_update) { -%>
import { <%= classNames.updateSchema %> } from './dto/update-<%= entityFileStem %>.dto';
<% } -%>
<% if (_allowlisted) { -%>
import { <%= apiSurface.http.includesConst %> } from '<%= apiIncludesImport %>';
<% } -%>
import type { <%= classNames.entity %>Services } from './<%= entityFileStem %>.wiring';

/** What <%= classNames.entity %>'s commands run on: its use cases, as its context's composition builds them. */
type UseCases = <%= classNames.entity %>Services['useCases'];
<% if (_search) { -%>

/** The search's input: the list query (paging, sort) plus <% if (searchQuery.filters.length > 0) { %>the filters declared in <%= entityName %>.yaml<% if (searchQuery.customFields) { %> and its custom fields<% } %><% } else { %>its custom fields<% } %>. */
const <%= searchQuery.filtersSchemaName %> = listQuerySchema({
<% searchQuery.filtersSchemaFields.forEach((line) => { -%>
<%- line %>
<% }) -%>
});
<% } -%>

export const <%= apiSurface.commandsConst %> = [
<% _cmds.forEach((c) => { -%>
  defineCommand({
    name: '<%= c.name %>',
    summary: '<%= c.summary %>',
    effect: '<%= c.effect %>',
    input: <%- _input(c) %>,
<%_ if (c.kind === 'list') { _%>
<%_ if (isInheritanceChild && answers.picks) { _%>
    run: (useCases: UseCases, query) =>
      attempt(async () => {
        const included = resolveAllowedInclude(query.include, <%- _allow(c) %>);
        return <%- answers.page(`useCases.${c.useCaseKey}.execute(query, { include: included })`) %>;
      }),
<%_ } else if (isInheritanceChild) { _%>
    run: (useCases: UseCases, query) =>
      attempt(() => useCases.<%= c.useCaseKey %>.execute(query, { include: resolveAllowedInclude(query.include, <%- _allow(c) %>) })),
<%_ } else { _%>
    // The HTTP summary, widened by an allowlisted include (none allowlisted: any include is refused).
    run: (useCases: UseCases, query) =>
      attempt(() =>
        useCases.<%= c.useCaseKey %>.execute(query, {
          read: withInclude(<%= shapes.shapesConst %>.http.summary, resolveAllowedInclude(query.include, <%- _allow(c) %>)),
        }),
      ),
<%_ } _%>
<%_ } else if (c.kind === 'find_by_id') { _%>
<%_ if (isInheritanceChild && answers.picks) { _%>
    run: (useCases: UseCases, { id, include }) =>
      attempt(async () => {
        const included = resolveAllowedInclude(include, <%- _allow(c) %>);
        return <%- answers.row(`useCases.${c.useCaseKey}.execute(id, included)`) %>;
      }),
<%_ } else if (isInheritanceChild) { _%>
    run: (useCases: UseCases, { id, include }) =>
      attempt(() => useCases.<%= c.useCaseKey %>.execute(id, resolveAllowedInclude(include, <%- _allow(c) %>))),
<%_ } else { _%>
    run: (useCases: UseCases, { id, include }) =>
      attempt(() =>
        useCases.<%= c.useCaseKey %>.execute(id, withInclude(<%= shapes.shapesConst %>.http.detailed, resolveAllowedInclude(include, <%- _allow(c) %>))),
      ),
<%_ } _%>
<%_ } else if (c.kind === 'list_with_fields') { _%>
    run: (useCases: UseCases) => attempt(<%- answers.thunk %> <%- answers.row(`useCases.${c.useCaseKey}.execute()`) %>),
<%_ } else if (c.kind === 'custom_fields') { _%>
    run: (useCases: UseCases) => attempt(() => useCases.<%= c.useCaseKey %>.execute()),
<%_ } else if (c.kind === 'find_by_id_with_fields') { _%>
    // The service throws not-found itself (LAYER-2); `attempt` turns it into the refusal.
    run: (useCases: UseCases, { id }) => attempt(<%- answers.thunk %> <%- answers.row(`useCases.${c.useCaseKey}.execute(id)`) %>),
<%_ } else if (c.kind === 'search' && isInheritanceChild) { _%>
    run: (useCases: UseCases, query) => attempt(<%- answers.thunk %> <%- answers.page(`useCases.${c.useCaseKey}.execute(query)`) %>),
<%_ } else if (c.kind === 'search') { _%>
    run: (useCases: UseCases, query) => attempt(() => useCases.<%= c.useCaseKey %>.execute(query)),
<%_ } else if (c.kind === 'create') { _%>
    run: (useCases: UseCases, dto) => attempt(<%- createAnswers.thunk %> <%- createAnswers.row(`useCases.${c.useCaseKey}.execute(dto)`) %>),
<%_ } else if (c.kind === 'update') { _%>
    run: (useCases: UseCases, { id, ...dto }) => attempt(<%- answers.thunk %> <%- answers.row(`useCases.${c.useCaseKey}.execute(id, dto)`) %>),
<%_ } else if (c.kind === 'delete') { _%>
    run: (useCases: UseCases, { id }) => attempt(() => useCases.<%= c.useCaseKey %>.execute(id)),
<%_ } _%>
  }),
<% }) -%>
] as const;
<%_ } _%>
