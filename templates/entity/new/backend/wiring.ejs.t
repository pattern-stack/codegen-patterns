---
to: "<%= outputPaths.wiring %>"
force: true
---
<%- generatedBanner %>
<%_ if (patternStackWiringParts) { _%>
/**
 * <%= classNames.entity %>'s pattern-stack wiring (PW-3): how its classes are constructed, with no DI container.
 *
 * Two phases: every repository is built first, then every service and its use cases (a junction's service takes
 * both ends' repositories, and each end's service the junction's). The context's composition (`module.ts` beside
 * this context's folders) calls both, in that order.
 */
import type { DrizzleClient } from '<%= drizzleTypeImport %>';
import type { Relations } from '<%= relationsImport %>';
import type { OpenApiRegistry } from '<%= openApiImport %>';
import { <%= classNames.repository %> } from './<%= entityFileStem %>.repository';
import { <%= classNames.service %> } from './<%= entityFileStem %>.service';
<%_ if (familyChild) { _%>
import type { <%= familyChild.baseRepositoryClass %> } from '<%= familyChild.baseRepositoryImportPath %>';
<%_ } _%>
<%_ patternStackWiringParts.junctionServices.forEach((j) => { _%>
import type { <%= j.serviceClass %> } from '<%= j.importPath %>';
<%_ }) _%>
<%_ patternStackWiringParts.partServices.forEach((p) => { _%>
import type { <%= p.serviceClass %> } from '<%= p.importPath %>';
<%_ }) _%>
<%_ const _eav = patternStackWiringParts.eav; const _eavDef = patternStackWiringParts.eavDefinition; _%>
<%_ if (_eav) { _%>
import type { <%= _eav.serviceClass %> } from '<%= _eav.importPath %>';
<%_ } _%>
<%_ if (_eavDef) { _%>
import type { <%= _eavDef.repositoryClass %> } from '<%= _eavDef.importPath %>';
<%_ } _%>
import type { ServiceEventBus } from '<%= baseServiceImport %>';
<%_ if (patternStackWiringParts.systemDeps.some((s) => s.type === 'TypedEventBus')) { _%>
import type { TypedEventBus } from '<%= typedEventBusImport %>';
<%_ } _%>
<%_ openApiSchemas.forEach((s) => { _%>
import { <%= s.schemaName %> } from '<%= s.importFile %>';
<%_ }) _%>
<%_ const _queries = patternStackWiringParts.useCases.filter((u) => u.kind === 'query'); _%>
<%_ patternStackWiringParts.useCases.filter((u) => u.kind !== 'query').forEach((u) => { _%>
import { <%= u.className %> } from '<%= u.importPath %>';
<%_ }) _%>
<%_ if (_queries.length > 0) { _%>
import { <%= _queries.map((u) => u.className).join(', ') %> } from '<%= _queries[0].importPath %>';
<%_ } _%>

/**
 * <%= classNames.entity %>'s repository as its context holds it (PW-3b): the class's public members, structurally, so
 * a context's code and its tests can take any object with them. The context's `<Context>Repositories` bundle lists one
 * per entity.
 */
export type <%= patternStackWiringParts.repositoryPort %> = { [K in keyof <%= classNames.repository %>]: <%= classNames.repository %>[K] };

/** Builds <%= classNames.entity %>'s repository<% if (familyChild) { %>; a <%= entityName %> is a kind of <%= familyChild.baseName %>, so it takes the base's<% } %><% if (_eav) { %>; its custom fields are written through <%= _eav.serviceClass %> (EAV)<% } %>. */
export function <%= patternStackWiringParts.repositoryFactory %>(
  db: DrizzleClient<Relations>,
<%_ if (familyChild) { _%>
  baseRepository: <%= familyChild.baseRepositoryClass %>,
<%_ } _%>
<%_ if (_eav) { _%>
  fieldValues: <%= _eav.serviceClass %>,
<%_ } _%>
): <%= classNames.repository %> {
  return new <%= classNames.repository %>(db<% if (familyChild) { %>, baseRepository<% } %><% if (_eav) { %>, fieldValues<% } %>);
}

/**
 * What <%= classNames.entity %>'s service takes: its own repository<% if (patternStackWiringParts.junctionServices.length > 0) { %>, each junction's service it fans out to
 * (PW-3c)<% } %>, and the bus it records its writes' events on.
 */
export interface <%= classNames.entity %>ServiceDeps {
  repository: <%= classNames.repository %>;
<%_ if (_eav) { _%>
  /** EAV: the custom-field values. */
  <%= patternStackWiringParts.fieldValuesField %>: <%= _eav.serviceClass %>;
<%_ } _%>
<%_ patternStackWiringParts.systemDeps.forEach((s) => { _%>
  /** <%- s.about %> */
  <%= s.field %>: <%- s.type %>;
<%_ }) _%>
<%_ if (_eavDef) { _%>
  /** EAV value table: resolves a definition's id from its key. */
  <%= _eavDef.property %>: <%= _eavDef.repositoryClass %>;
<%_ } _%>
<%_ patternStackWiringParts.junctionServices.forEach((j) => { _%>
  <%= j.property %>: <%= j.serviceClass %>;
<%_ }) _%>
<%_ patternStackWiringParts.partServices.forEach((p) => { _%>
  /** Its create saves these parts with it (PART-4). */
  <%= p.property %>: <%= p.serviceClass %>;
<%_ }) _%>
}

/** Builds <%= classNames.entity %>'s service and its use cases. */
export function <%= patternStackWiringParts.servicesFactory %>(deps: <%= classNames.entity %>ServiceDeps) {
  const service = new <%= classNames.service %>(<%= patternStackWiringParts.serviceArgs.join(', ') %>);
  return {
    service,
    useCases: {
<%_ patternStackWiringParts.useCases.forEach((u) => { _%>
      <%= u.key %>: new <%= u.className %>(<%= u.args.join(', ') %>),
<%_ }) _%>
    },
  };
}

export type <%= classNames.entity %>Services = ReturnType<typeof <%= patternStackWiringParts.servicesFactory %>>;

/** Registers <%= classNames.entity %>'s DTO schemas, as the Nest module's constructor does; `<generated>/openapi.ts` calls every entity's.<% if (openApiSchemas.length === 0) { %> None: it has no HTTP surface.<% } %> */
export function <%= patternStackWiringParts.registerSchemas %>(<%= openApiSchemas.length === 0 ? '_openApi' : 'openApi' %>: OpenApiRegistry): void {
<%_ openApiSchemas.forEach((s) => { _%>
  openApi.registerSchema('<%= s.dtoName %>', <%= s.schemaName %>);
<%_ }) _%>
}
<%_ } _%>
