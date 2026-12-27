/**
 * The access vocabulary (ACCESS-2a, `docs/specs/ACCESS-2a.md`). A leaf that imports nothing, so the config schema builds
 * `access.role_source`'s enum from it, the registry is typed `Record<Name, Factory>` over it, and the requester
 * (`base-classes/tenant-context.ts`) takes `Grants` from it.
 */

/** Where an app's roles and their grants come from. A name with no row in `ROLE_SOURCES` does not compile. */
export const ROLE_SOURCE_NAMES = ['config'] as const;
export type RoleSourceName = (typeof ROLE_SOURCE_NAMES)[number];

/** `access.role_source` when the config doesn't say: the `access:` block of `codegen.config.yaml`. */
export const DEFAULT_ROLE_SOURCE: RoleSourceName = 'config';

/** The role the app's own work runs as (ADR-049 §4): granted what it needs in `access.roles`, like any other. */
export const SYSTEM_ROLE = 'system';

/** The built-in level: every row of the tenant. The only one until an entity can declare its own. */
export const TENANT_LEVEL = 'tenant';

/** Which of an entity's rows a grant covers. */
export type RowLevel = typeof TENANT_LEVEL | (string & {});

/** Permission → the levels held: a role's, and a requester's. Shared between requests, so never written to. */
export type Grants = ReadonlyMap<string, ReadonlySet<RowLevel>>;
