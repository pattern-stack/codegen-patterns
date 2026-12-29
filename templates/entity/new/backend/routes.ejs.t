---
to: "<%= outputPaths.routes %>"
skip_if: "<%= !apiSurface.http.routesFunction %>"
force: true
---
<%- generatedBanner %>
<%_ if (outputPaths.routes) { _%>
<%_
// H-1b — this template PRINTS the entity's Hono routes from `apiSurface.commands` (`src/derived/api/`): each routed
// command's verb, path, binding and success status are the derivation's. A route only hands its command what the
// request sent and the id its path carries (`runRouted`); validation, includes and error bodies are the command's.
// Static paths are registered before `/:id` ones, so `/<plural>/search` is never read as an id.
const _routed = apiSurface.commands
  .map((c, index) => ({ c, index }))
  .filter(({ c }) => c.http);
const _ordered = [
  ..._routed.filter(({ c }) => !c.http.path.includes('/:')),
  ..._routed.filter(({ c }) => c.http.path.includes('/:')),
];
// A search's `fields.<key>`, and the words of a range, are taken apart before its command reads them.
const _reader = _routed.some(({ c }) => c.kind === 'search') ? searchQuery.queryReader : null;
const _query = (c) => (c.kind === 'search' && _reader ? `${_reader}(queryOf(c))` : 'queryOf(c)');
_%>
/**
 * <%= classNames.entity %>'s HTTP routes (H-1b), as views of its commands: each hands its command what the request sent,
 * runs it, and answers with the result or the refusal (the bodies are the Nest target's). `step` runs before
 * each (WAYS-1: who is asking). `<generated>/http.ts` mounts them.
 */
import { Hono, type MiddlewareHandler } from 'hono';
import { <% if (_routed.some(({ c }) => c.http.binding.body)) { %>jsonBody, <% } %><% if (_routed.some(({ c }) => c.http.binding.query === 'all')) { %>queryOf, <% } %>runRouted } from '<%= httpRuntimeImport %>';
<% if (_reader) { -%>
import { queryReader } from '<%= queryFieldsImport %>';
<% } -%>
import type { OpenApiRegistry } from '<%= openApiImport %>';
import { <%= apiSurface.commandsConst %> } from './<%= entityFileStem %>.commands';
import type { <%= classNames.entity %>Services } from './<%= entityFileStem %>.wiring';

export function <%= apiSurface.http.routesFunction %>(useCases: <%= classNames.entity %>Services['useCases'], step: MiddlewareHandler): Hono {
  const app = new Hono();
<% _ordered.forEach(({ c, index }) => { -%>

  // <%= c.name %>: <%= c.summary %>
  app.<%= c.http.verb.toLowerCase() %>('<%= c.http.path %>', step, async (c) => {
<% if (c.http.binding.body) { -%>
    const read = await jsonBody(c);
    if (!read.ok) return read.response;
<% } -%>
    return runRouted(c, <%= apiSurface.commandsConst %>[<%= index %>], useCases, { sent: <%- c.http.binding.body ? 'read.body' : c.http.binding.query === 'all' ? _query(c) : '{}' %><%- c.http.binding.path.includes('id') ? ", id: c.req.param('id')" : '' %> }, <%= c.http.success %>);
  });
<% }) -%>
  return app;
}

/**
 * <%= classNames.entity %>'s operations in the OpenAPI document (H-1b2): the paths, parameters, bodies and responses
 * the Nest target's controller decorators document, from the same source (`openApiOperations`).
 */
export function <%= apiSurface.http.registerPathsFunction %>(openApi: Pick<OpenApiRegistry, 'registerPath'>): void {
<% openApiOperations.forEach((o) => { -%>
  openApi.registerPath('<%= openApiDocs.openApiPath(o.route.path) %>', '<%= o.route.verb.toLowerCase() %>', <%- JSON.stringify(openApiDocs.openApiPathSpec(o), null, 2).replace(/\n/g, '\n  ') %>);
<% }) -%>
}
<%_ } _%>
