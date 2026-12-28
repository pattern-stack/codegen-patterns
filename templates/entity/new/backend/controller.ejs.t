---
to: "<%= outputPaths.controller %>"
skip_if: "<%= !apiSurface.http.enabled %>"
force: true
---
<%- generatedBanner %>
<%_
// ADR-046 — this template PRINTS the controller's routes. Which routes exist,
// their verb, path, handler, operationId and include wiring come from
// `apiSurface.http` (`src/derived/api/`); a route is looked up by the kind of
// the use case it runs. The Swagger text and the handler bodies stay here.
const _route = (kind) => {
  const uc = apiSurface.useCases.find((u) => u.kind === kind);
  return uc ? apiSurface.http.routes.find((r) => r.useCase === uc.className) : undefined;
};
const _list = _route('list');
const _findById = _route('find_by_id');
const _listWithFields = _route('list_with_fields');
const _customFields = _route('custom_fields');
const _findByIdWithFields = _route('find_by_id_with_fields');
const _create = _route('create');
const _update = _route('update');
const _delete = _route('delete');
// Create and the two changes come and go separately: a base whose every kind has a child table has no create route
// (RFC-0006 §4.1), and an entity whose rows are only ever added has only that one (`insert_only`).
const _changes = !!(_update && _delete);
const _body = !!_create || _changes;
// The controller prefix is the list route's path; every other route's
// decorator argument is its path below that prefix. (With `api: false` there
// are no routes and the file is skipped; the body below is guarded on `_list`
// because hygen renders it before it reads `skip_if`.)
const _prefix = _list ? _list.path : '';
const _decorator = (r) => {
  const verb = { GET: 'Get', POST: 'Post', PATCH: 'Patch', DELETE: 'Delete' }[r.verb];
  const sub = r.path === _prefix ? '' : r.path.slice(_prefix.length + 1);
  // The status is the command's (`SUCCESS_STATUS`); Nest sends 201 for a POST and 200 for any other verb by itself.
  const { success } = apiSurface.commands.find((c) => c.useCase === r.useCase).http;
  const status = success === (r.verb === 'POST' ? 201 : 200) ? '' : `\n  @${nestName('HttpCode')}(${success})`;
  const decorator = nestName(verb);
  return `${sub ? `@${decorator}('${sub}')` : `@${decorator}()`}${status}`;
};
const _typedInclude = apiSurface.repository.typedInclude;
const _includeRoutes = apiSurface.http.includeRoutes;
const _allow = (r) => (r.includeRoute ? `${apiSurface.http.includesConst}.${r.includeRoute}` : 'undefined');
// H-1a: each operation's summary is its command's (`apiSurface.commands`), the one MCP and the CLI describe it by.
const _summary = (kind) => apiSurface.commands.find((c) => c.kind === kind).summary;
// H-1b2: each handler's Swagger decorators, printed from its OpenAPI operation (`openApiOperations`), the one the
// Hono app's document is printed from too.
const _docs = (kind) => openApiDocs.nestDecorators(openApiOperations.find((o) => o.command.kind === kind).items);
// HTTP-1: the answers that are whole rows (a write's, a child's, one with its fields) go through `public<Entity>`.
const _wholeRows = _body || _listWithFields || isInheritanceChild;
const _publicName = `public${classNames.entity}`;
_%>
<% if (_list) { -%>
import { <%= nestImport('BadRequestException') %>, <%= nestImport('Controller') %>, <%= nestImport('Get') %><% if (_create) { %>, <%= nestImport('Post') %><% } %><% if (_changes) { %>, <%= nestImport('Patch') %>, <%= nestImport('Delete') %><% } %><% if (_body) { %>, <%= nestImport('Body') %><% } %><% if (_changes) { %>, <%= nestImport('HttpCode') %><% } %>, <%= nestImport('Param') %>, <%= nestImport('ParseUUIDPipe') %>, <%= nestImport('Query') %><% if (_customFields) { %>, <%= nestImport('Res') %><% } %>, <%= nestImport('UseGuards') %> } from '@nestjs/common';
import { ApiBearerAuth, <% if (_body) { %>ApiBody, <% } %>ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
<% if (_body) { -%>
import { JsonBodyGuard } from '<%= jsonBodyGuardImport %>';
<% } -%>
import { SignedInGuard } from '<%= signedInGuardImport %>';
import { ZodValidationPipe } from '<%= zodValidationPipeImport %>';
<%_ /* Aliased, as is the include's type: an entity named `page` declares a class `Page`, imported below */ _%>
import type { Page as RuntimePage } from '<%= paginationImport %>';
import { includeQuerySchema, <% if (_listWithFields || _customFields) { %>noQuerySchema, <% } %>type IncludeQuery as RuntimeIncludeQuery } from '<%= requestImport %>';
<% if ((answers.picks && _wholeRows) || (createAnswers.picks && _create)) { -%>
<%_ // The types are a write's and a row with its fields': a child's reads name `<Entity>ApiResult`. _%>
<%_ const _typesRow = _body || _listWithFields; _%>
import { <%= _publicName %><% if (_typesRow) { %>, type Public<%= classNames.entity %> as RuntimePublicRow<% } %> } from '<%= publicImport %>';
<% if (isInheritanceChild && answers.picks) { -%>
import { publicPage } from '<%= outputImport %>';
<% } -%>
<% } -%>
import { <%= classNames.listQuerySchema %> } from './dto/list-<%= entityPluralFileStem %>.query';
import type { <%= classNames.listQueryDto %> } from './dto/list-<%= entityPluralFileStem %>.query';
import { <%= classNames.findByIdUseCase %> } from './use-cases/find-<%= entityFileStem %>-by-id.use-case';
import { <%= classNames.listUseCase %> } from './use-cases/list-<%= entityPluralFileStem %>.use-case';
<% if (_customFields) { -%>
import { FIELDS_VERSION_HEADER as RUNTIME_FIELDS_VERSION_HEADER, fieldsVersionOf, type CustomFieldDescription as RuntimeCustomFieldDescription } from '<%= customFieldsImport %>';
import { <%= classNames.customFieldsUseCase %> } from './use-cases/list-<%= entityFileStem %>-custom-fields.use-case';
<% } -%>
<% if (_findByIdWithFields || _listWithFields) { -%>
import { <%= classNames.findByIdWithFieldsUseCase %> } from './use-cases/find-<%= entityFileStem %>-by-id-with-fields.use-case';
import { <%= classNames.listWithFieldsUseCase %> } from './use-cases/list-<%= entityPluralFileStem %>-with-fields.use-case';
<% } -%>
<% if (_create) { -%>
import { <%= classNames.createUseCase %> } from './use-cases/create-<%= entityFileStem %>.use-case';
<% } -%>
<% if (_changes) { -%>
import { <%= classNames.updateUseCase %> } from './use-cases/update-<%= entityFileStem %>.use-case';
import { <%= classNames.deleteUseCase %> } from './use-cases/delete-<%= entityFileStem %>.use-case';
<% } -%>
<% if (_create) { -%>
import { <%= classNames.createSchema %> } from './dto/create-<%= entityFileStem %>.dto';
import type { <%= classNames.createDto %> } from './dto/create-<%= entityFileStem %>.dto';
<% } -%>
<% if (_changes) { -%>
import { <%= classNames.updateSchema %> } from './dto/update-<%= entityFileStem %>.dto';
import type { <%= classNames.updateDto %> } from './dto/update-<%= entityFileStem %>.dto';
<% } -%>
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat } from './<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= savedRow.type %> } from './<%= entityFileStem %>.<%= savedRow.file %>';
<% } -%>
// REL-2 (#587): the HTTP include allowlist (charter I6). A client sends dot
// PATHS; this controller looks each one up in a compile-time literal map and
// merges the fragments. It never builds an include tree from client input, and a
// path the allowlist does not name is a 400.
import {
  IncludeNotAllowedError,
  resolveAllowedInclude,
<% if (!isInheritanceChild) { -%>
  withInclude,
<% } -%>
} from '<%= includesImport %>';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>ApiResult } from './<%= entityFileStem %>.repository';
<% } else { -%>
// SHAPES-1: each read route's default is a shape (`<%= shapes.shapesConst %>.http`), widened by an allowlisted `?include=`.
import { <%= shapes.shapesConst %> } from './<%= entityFileStem %>.shapes';
import type { <%= classNames.entity %>ApiResult, <%= classNames.entity %>ApiSummary } from './<%= entityFileStem %>.repository';
<% } -%>
<%_ if (_typedInclude && _includeRoutes.length > 0) { _%>
import { <%= apiSurface.http.includesConst %> } from '<%= apiIncludesImport %>';
<%_ } _%>

// OPENAPI-3: decorators reference registered schemas by `$ref` because
// the DTOs are Zod-derived types (OPENAPI-2 registers them by name at
// onModuleInit). `ErrorResponseDto` is auto-registered by the shared
// registry.
@ApiBearerAuth()
@ApiTags('<%= apiSurface.http.tag %>')
@<%= nestName('UseGuards') %>(SignedInGuard)
@<%= nestName('Controller') %>('<%= _prefix.slice(1) %>')
export class <%= _list.controller %> {
  constructor(
    // All routes go through use cases (ADR-003 — no controller → service shortcuts)
    private readonly findByIdUseCase: <%= classNames.findByIdUseCase %>,
    private readonly listUseCase: <%= classNames.listUseCase %>,
<% if (_customFields) { -%>
    private readonly customFieldsUseCase: <%= classNames.customFieldsUseCase %>,
<% } -%>
<% if (_findByIdWithFields || _listWithFields) { -%>
    private readonly findByIdWithFieldsUseCase: <%= classNames.findByIdWithFieldsUseCase %>,
    private readonly listWithFieldsUseCase: <%= classNames.listWithFieldsUseCase %>,
<% } -%>
<% if (_create) { -%>
    private readonly createUseCase: <%= classNames.createUseCase %>,
<% } -%>
<% if (_changes) { -%>
    private readonly updateUseCase: <%= classNames.updateUseCase %>,
    private readonly deleteUseCase: <%= classNames.deleteUseCase %>,
<% } -%>
  ) {}

  /**
   * Resolve `?include=` against ONE route's allowlist, or reject.
   *
   * `allow === undefined` means the route declares no `api.includes` entry, and
   * that is not "allow everything" — it is "allow nothing". Every entity that
   * exists today is in exactly that state, which is what makes REL-2 change no
   * HTTP behaviour until a consumer opts in (charter I6). With no allowlist there is
   * no fragment either: `never`, so nothing it returns can widen a read.
   */
  private resolveInclude<TFragment = never>(
    raw: string | undefined,
    allow: globalThis.Readonly<globalThis.Record<string, TFragment>> | undefined,
  ): TFragment | undefined {
    try {
      return resolveAllowedInclude(raw, allow);
    } catch (err: unknown) {
      if (err instanceof IncludeNotAllowedError) {
        throw new <%= nestName('BadRequestException') %>({ statusCode: 400, error: 'Bad Request', code: err.code, path: err.path, message: err.message });
      }
      throw err;
    }
  }

<%- _docs('list') %>
  <%- _decorator(_list) %>
  async <%= _list.handler %>(
    @<%= nestName('Query') %>(new ZodValidationPipe(<%= classNames.listQuerySchema %>)) query: <%= classNames.listQueryDto %>,
  ): Promise<RuntimePage<<%= classNames.entity %><%= isInheritanceChild ? 'ApiResult' : 'ApiSummary' %>>> {
<% if (isInheritanceChild && answers.picks) { -%>
    const included = this.resolveInclude(query.include, <%- _allow(_list) %>);
    return <%- answers.page('this.listUseCase.execute(query, { include: included })') %>;
<% } else if (isInheritanceChild) { -%>
    return this.listUseCase.execute(query, {
      include: this.resolveInclude(query.include, <%- _allow(_list) %>),
    });
<% } else { -%>
    // The default is the summary; an allowlisted `?include=` widens it (SHAPES-1). With no allowlist for this route
    // any `?include=` is a 400, and nothing widens it (charter I6).
    return this.listUseCase.execute(query, {
      read: withInclude(<%= shapes.shapesConst %>.http.summary, this.resolveInclude(query.include, <%- _allow(_list) %>)),
    });
<% } -%>
  }
<% if (_listWithFields) { %>
<%- _docs('list_with_fields') %>
  <%- _decorator(_listWithFields) %>
  async <%= _listWithFields.handler %>(
    // It takes no key, paging included: a page asked for and not given would look like one.
    @<%= nestName('Query') %>(new ZodValidationPipe(noQuerySchema)) _query: globalThis.Record<string, never>,
  ): Promise<Array<<%- answers.type(classNames.entity) %> & { fields: globalThis.Record<string, unknown> }>> {
    return <%- answers.row('this.listWithFieldsUseCase.execute()') %>;
  }
<% } %>
<% if (_customFields) { -%>
<%- _docs('custom_fields') %>
  <%- _decorator(_customFields) %>
  async <%= _customFields.handler %>(
    @<%= nestName('Query') %>(new ZodValidationPipe(noQuerySchema)) _query: globalThis.Record<string, never>,
    @<%= nestName('Res') %>({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<RuntimeCustomFieldDescription[]> {
    const fields = await this.customFieldsUseCase.execute();
    // A page tells by it whether a live feed's rows are of these fields. A list the app has copied or filtered has none.
    const version = fieldsVersionOf(fields);
    if (version !== undefined) response.setHeader(RUNTIME_FIELDS_VERSION_HEADER, version);
    return fields;
  }

<% } -%>
<%- _docs('find_by_id') %>
  <%- _decorator(_findById) %>
  async <%= _findById.handler %>(
    @<%= nestName('Param') %>('id', <%= nestName('ParseUUIDPipe') %>) id: string,
    @<%= nestName('Query') %>(new ZodValidationPipe(includeQuerySchema)) { include }: RuntimeIncludeQuery,
  ): Promise<<%= classNames.entity %>ApiResult> {
    // The service's API read throws not-found on a missing row (LAYER-2).
<% if (isInheritanceChild && answers.picks) { -%>
    const included = this.resolveInclude(include, <%- _allow(_findById) %>);
    return <%- answers.row('this.findByIdUseCase.execute(id, included)') %>;
<% } else if (isInheritanceChild) { -%>
    return this.findByIdUseCase.execute(
      id,
      this.resolveInclude(include, <%- _allow(_findById) %>),
    );
<% } else { -%>
    // The default is `http.detailed` (see the shapes file); an allowlisted `?include=` widens it (SHAPES-1).
    return this.findByIdUseCase.execute(
      id,
      withInclude(<%= shapes.shapesConst %>.http.detailed, this.resolveInclude(include, <%- _allow(_findById) %>)),
    );
<% } -%>
  }
<% if (_findByIdWithFields) { %>
<%- _docs('find_by_id_with_fields') %>
  <%- _decorator(_findByIdWithFields) %>
  async <%= _findByIdWithFields.handler %>(
    @<%= nestName('Param') %>('id', <%= nestName('ParseUUIDPipe') %>) id: string,
    @<%= nestName('Query') %>(new ZodValidationPipe(noQuerySchema)) _query: globalThis.Record<string, never>,
  ): Promise<<%- answers.type(classNames.entity) %> & { fields: globalThis.Record<string, unknown> }> {
    // The service throws not-found on a missing row (LAYER-2).
    return <%- answers.row('this.findByIdWithFieldsUseCase.execute(id)') %>;
  }
<% } %>
<%_ const _W = answers.type(savedRow.type); _%>
<%_ // PART-4: a create that takes parts answers with the row and its lists. _%>
<%_ const _C = created ? createAnswers.type(`globalThis.Awaited<globalThis.ReturnType<${classNames.createUseCase}['execute']>>`) : _W; _%>
<% if (_body) { %>
<%_ if (_create) { _%>
<%- _docs('create') %>
  <%- _decorator(_create) %>
  @<%= nestName('UseGuards') %>(JsonBodyGuard)
  async <%= _create.handler %>(
    @<%= nestName('Body') %>(new ZodValidationPipe(<%= classNames.createSchema %>)) dto: <%= classNames.createDto %>,
  ): Promise<<%- _C %>> {
    return <%- createAnswers.row('this.createUseCase.execute(dto)') %>;
  }
<% } %>
<%_ if (_changes) { _%>
<%- _docs('update') %>
  <%- _decorator(_update) %>
  @<%= nestName('UseGuards') %>(JsonBodyGuard)
  async <%= _update.handler %>(
    @<%= nestName('Param') %>('id', <%= nestName('ParseUUIDPipe') %>) id: string,
    @<%= nestName('Body') %>(new ZodValidationPipe(<%= classNames.updateSchema %>)) dto: <%= classNames.updateDto %>,
  ): Promise<<%- _W %>> {
    // The service throws not-found for a row that is missing, deleted or out of scope; so does its delete (LAYER-3).
    return <%- answers.row('this.updateUseCase.execute(id, dto)') %>;
  }

<%- _docs('delete') %>
  <%- _decorator(_delete) %>
  async <%= _delete.handler %>(
    @<%= nestName('Param') %>('id', <%= nestName('ParseUUIDPipe') %>) id: string,
  ): Promise<void> {
    return this.deleteUseCase.execute(id);
  }
<%_ } _%>
<% } %>
}
<% } -%>
