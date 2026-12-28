/**
 * Identity's registry keys (ID-1): the one list of each port's backends. Leaf module, importing nothing, so the config
 * schema builds its enums from these and each registry is typed `Record<Name, Factory>` over them: a name with no row
 * fails `tsc`, and a config value with no name is refused by the schema, naming the rows.
 */

/** How a request names its workspace. */
export const WORKSPACE_SOURCE_NAMES = ['header', 'path'] as const;
export type WorkspaceSourceName = (typeof WORKSPACE_SOURCE_NAMES)[number];

/** How the requester is checked. */
export const REQUESTER_RESOLVER_NAMES = ['lookup'] as const;
export type RequesterResolverName = (typeof REQUESTER_RESOLVER_NAMES)[number];

/** Where the `lookup` resolver caches memberships. */
export const REQUESTER_CACHE_NAMES = ['postgres', 'memory'] as const;
export type RequesterCacheName = (typeof REQUESTER_CACHE_NAMES)[number];

/** Identity's entities: the YAMLs `subsystem install identity` vendors, and what the composition needs of them. */
export const IDENTITY_ENTITIES = ['user', 'workspace', 'membership'] as const;
export type IdentityEntity = (typeof IDENTITY_ENTITIES)[number];

/**
 * How long a cached membership may be served, at most (ms). Eviction is what keeps the cache right; this bounds what a
 * notification that never arrives can cost (a quietly dead listener, a delete outside the workspace operations).
 */
export const REQUESTER_CACHE_MAX_AGE_MS = 30_000;

/** The `postgres` cache's listener heartbeat: a `SELECT 1` this often, dead after the timeout (ms). */
export const REQUESTER_LISTENER_HEARTBEAT = { everyMs: 10_000, timeoutMs: 5_000 } as const;

/** The membership roles: `membership.yaml`'s `role` choices must be exactly these (the rights table is keyed by them). */
export const ROLES = ['owner', 'admin', 'member'] as const;
export type Role = (typeof ROLES)[number];

/**
 * Where each workspace command is routed (ID-1b): its verb, where its path sits (the app's root, or under the workspace
 * source's `routePrefix`), its path there, and what the path and the body carry. Each path starts with a plural of
 * identity's own entities (`workspaces`, `memberships`, `users`; all `api: false`). A generated route starts with its entity's
 * plural, and no second entity can take one of those (the class graph refuses it, naming both), so no generated route
 * can sit on these.
 */
export const WORKSPACE_ROUTES = {
  'workspace create': { tag: 'workspaces', verb: 'POST', under: 'root', path: '/workspaces', pathFields: [], body: true },
  'workspace list-mine': { tag: 'workspaces', verb: 'GET', under: 'root', path: '/workspaces/mine', pathFields: [], body: false },
  'membership add': { tag: 'memberships', verb: 'POST', under: 'workspace', path: '/memberships', pathFields: [], body: true },
  'membership change-role': { tag: 'memberships', verb: 'PATCH', under: 'workspace', path: '/memberships/:userId', pathFields: ['userId'], body: true },
  'membership remove': { tag: 'memberships', verb: 'DELETE', under: 'workspace', path: '/memberships/:userId', pathFields: ['userId'], body: false },
  'membership list': { tag: 'memberships', verb: 'GET', under: 'workspace', path: '/memberships', pathFields: [], body: false },
  'user me': { tag: 'users', verb: 'GET', under: 'root', path: '/users/me', pathFields: [], body: false },
} as const;
export type WorkspaceCommandName = keyof typeof WORKSPACE_ROUTES;

/** Whether running each twice is safe (`Effect`): a read, a write that lands once, or neither. */
export const WORKSPACE_COMMAND_EFFECTS = {
  'workspace create': 'side-effect',
  'workspace list-mine': 'read',
  'membership add': 'side-effect',
  'membership change-role': 'idempotent',
  'membership remove': 'side-effect',
  'membership list': 'read',
  'user me': 'read',
} as const satisfies Record<WorkspaceCommandName, 'read' | 'idempotent' | 'side-effect'>;

/**
 * Where each workspace command is offered besides its route, in the commands' order (ADR-051 §2): its tRPC procedure and
 * its MCP tool. Making a workspace, listing your own, listing who is in one and reading who you are are offered to both.
 * Changing who is a member is not offered to an agent.
 */
export const WORKSPACE_EXPOSE = {
  'workspace create': { trpc: 'workspaces.create', mcp: 'create_workspace' },
  'workspace list-mine': { trpc: 'workspaces.listMine', mcp: 'list_my_workspaces' },
  'membership add': { trpc: 'memberships.add' },
  'membership change-role': { trpc: 'memberships.changeRole' },
  'membership remove': { trpc: 'memberships.remove' },
  'membership list': { trpc: 'memberships.list', mcp: 'list_members' },
  'user me': { trpc: 'users.me', mcp: 'get_me' },
} as const satisfies Record<WorkspaceCommandName, { trpc?: string; mcp?: string }>;

/**
 * The workspace commands that ask for a permission, and which. Every other one is decided by the service itself: the
 * caller's role in the workspace (`ROLE_RIGHTS`), or that the row is the caller's own (`user me`). `list_members` is
 * `membership.yaml`'s own `permissions:`, not the built-in `membership.read`, which also opens the generated service's
 * reads over every workspace's memberships.
 */
export const WORKSPACE_COMMAND_PERMISSIONS = {
  'membership list': 'membership.list_members',
} as const satisfies Partial<Record<WorkspaceCommandName, string>>;

/** The workspace's field limits the `workspace create` input checks: the project's `workspace.yaml` `max_length`s. */
export interface WorkspaceFieldLimits {
  readonly name: number;
  readonly slug: number;
}

/** The config defaults: an `X-Workspace` header, checked on every request through the Postgres-invalidated cache. */
export const IDENTITY_DEFAULTS = {
  workspace_from: 'header',
  requester: { resolver: 'lookup', cache: 'postgres' },
} as const satisfies {
  workspace_from: WorkspaceSourceName;
  requester: { resolver: RequesterResolverName; cache: RequesterCacheName };
};
