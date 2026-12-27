---
to: "<%= outputPaths.wiring %>"
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
<%_ if (typeof patternStackWiring !== 'undefined' && patternStackWiring) { _%>
/**
 * <%= classNames.entity %>'s pattern-stack wiring (PW-3c): how the junction's classes are constructed, with no DI container.
 *
 * Its repository is built with the other repositories; its service takes both ends' repositories, and both ends'
 * services take it (the fan-out). The module that composes this junction (see emit-composition.ts) calls these in
 * that order.
 */
import type { DrizzleClient } from '<%= drizzleTypeImport %>';
import type { Relations } from '<%= relationsImport %>';
import { <%= classNames.repository %> } from './<%= entityFileStem %>.repository';
import { <%= classNames.service %> } from './<%= entityFileStem %>.service';
import type { ServiceEventBus } from '<%= baseServiceImport %>';
import type { <%= leftRepositoryClass %> } from '<%= leftRepoImportFromJunction %>';
<%_ if (rightRepositoryClass !== leftRepositoryClass) { _%>
import type { <%= rightRepositoryClass %> } from '<%= rightRepoImportFromJunction %>';
<%_ } _%>

/** Builds <%= classNames.entity %>'s repository. */
export function <%= wiringFactories.repository %>(db: DrizzleClient<Relations>): <%= classNames.repository %> {
  return new <%= classNames.repository %>(db);
}

/** Builds <%= classNames.entity %>'s service over its repository and both ends' repositories. */
export function <%= wiringFactories.service %>(deps: {
  repository: <%= classNames.repository %>;
  left: <%= leftRepositoryClass %>;
  right: <%= rightRepositoryClass %>;
  /** The `events` system's bus, for each write's lifecycle events; `null` when the events subsystem isn't installed. */
  eventBus: ServiceEventBus | null;
}): <%= classNames.service %> {
  return new <%= classNames.service %>(deps.repository, deps.left, deps.right, deps.eventBus);
}
<%_ } _%>
