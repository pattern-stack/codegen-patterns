# ACCESS-2a — the runtime answer to "may this actor do this, and on which rows"

**Status:** built
**Depends on:** ADR-049 §4 and §5, ACCESS-1 (the catalog, the table, `permissions.ts`), LAYER-2, WAYS-1 (who is asking, on
Hono: `resolveRequester`)
**Builds on:** ID-1 (the requester and `runtime/errors.ts`), PW-3 and S-1 (the composition's systems), H-1 (`refusalOf`)
**Next:** ACCESS-2b (an actor with grants at every other way in), ACCESS-2c (every service checks, and coverage becomes an
error)

## What this step does

ACCESS-1 derives who may do what and prints it. This step makes a running app able to answer from the same data.

**An actor's grants are resolved once, where the requester is resolved, and travel on it.** Nothing below that point asks
where roles come from, so the answer is synchronous everywhere and the same for a whole request.

```
way in ─► who is asking ─► withGrants ─► withRequester ─► … ─► access.require('invoice.delete')
          (the port)       (roles → grants)                    reads the requester, nothing else
```

- **The edge step**, `withGrants`, is the app's `access` system (pattern-stack) or Nest's `ACCESS`. It is the only thing
  that knows a role source. Hono requests go through it when this lands; the other ways in are ACCESS-2b.
- **The reader**, `grantedLevels(requester, permission)`, is a pure function. `Access` (`require`, `allows`) is written on
  it.
- The refusal `require` throws has the same HTTP answer on both targets, and so has every other error the runtime knows.

**No generated code asks for a permission.** Generated services, controllers, commands and use cases are byte for byte
what they were. The check itself is ACCESS-2c. ADR-049 has this as one step, ACCESS-2; it is cut in three so that each cut
has gates of its own.

**Three answers change, all on Nest, all from a 500.** Hono already answers each so ("Every error the runtime knows").

- A tenant-scoped operation for a requester that named no workspace is a 400 `workspace_required`.
- An include outside the allowlist, thrown by hand-written code, is a 400 `include_not_allowed`.
- An application error (`NotFoundError`, `ForbiddenError`, …) thrown by hand-written code has its own status and body.

## The reader (`runtime/access/`)

Framework-free. It imports the requester (`base-classes/tenant-context`), the errors and the logger port, nothing else.

```ts
// names.ts: a leaf, importing nothing: the config schema builds its enum from it (as identity/names.ts), and
// tenant-context.ts takes Grants from it
export const ROLE_SOURCE_NAMES = ['config'] as const;
export type RoleSourceName = (typeof ROLE_SOURCE_NAMES)[number];
export const DEFAULT_ROLE_SOURCE: RoleSourceName = 'config';
/** Which of an entity's rows a grant covers. `tenant` is built in: every row of the tenant. */
export const TENANT_LEVEL = 'tenant';
export type RowLevel = typeof TENANT_LEVEL | (string & {});
/** Permission → the levels held: a role's, and a requester's. Shared between requests, so never written to. */
export type Grants = ReadonlyMap<string, ReadonlySet<RowLevel>>;

// access.ts
/** The one reader. Empty: not granted. A requester with no `grants` throws MissingGrantsError. */
export function grantedLevels(requester: RequesterContext, permission: string): ReadonlySet<RowLevel>;

/** The ambient requester's permissions. It holds nothing, so there is nothing to inject. */
export class Access<P extends string> {
  allows(permission: P): boolean;      // false for anyone anonymous
  require(permission: P): void;        // throws when not granted
}
export class MissingGrantsError extends Error { constructor(readonly permission: string) }
```

`index.ts` exports `Access`, `grantedLevels`, `MissingGrantsError`, `createGrantResolver` and the type `GrantResolver`. The
rest is internal.

- **One rule.** `allows` and `require` ask `grantedLevels`. A caller that needs rows (a sync feed's token step) calls
  `grantedLevels` itself.
- **It is synchronous**, so `require` can be the first line of a method that is not `async`.
- An app's own code writes `new Access<Permission>()`. The type argument has no default, so an unknown permission is always
  a compile error; the base service (2c) writes `Access<string>` out.

### What each requester gets

| The ambient requester | `grantedLevels` | `require` | `allows` |
|---|---|---|---|
| None | — | `UnauthorizedError` (401) | `false` |
| Has no `grants` (a way in skipped the step) | `MissingGrantsError` | the same | the same |
| `grants` without the permission, and it names nobody: no `userId` and no role | empty | `UnauthorizedError` (401) | `false` |
| `grants` without the permission, and it names somebody: a `userId`, or a role without one | empty | `ForbiddenError` (403) | `false` |
| `grants` with it | its levels | returns | `true` |

`allows` is for a question ("show the button?"), so anyone anonymous is simply `false`. A missing `grants` map still throws.

**A missing step is never an answer.** `MissingGrantsError` is a programming error, as `MissingTenantIdError` is: a plain
`Error`, so both targets answer 500 and log it. It is not a 401 or a 403, because nobody has decided anything. It fires
only when something asks; a requester that is never asked needs no grants.

```
grantedLevels('invoice.delete'): this requester carries no grants, so nobody has decided what it may do. The way in that
set it skipped a step: run the requester through withGrants(…) before withRequester(…). It is on the `access` system
(app.system('access')) or, under Nest, on ACCESS.
```

### What a refusal says

`require` throws `ForbiddenError` with `code: 'not_granted'` and the detail `permission`, so a surface can tell it from
the other 403s without reading the sentence. It names the permission and the actor's own roles. It never says who does
hold the permission: that is a map of the app for someone who may not use it.

```json
{ "statusCode": 403, "error": "Forbidden", "code": "not_granted", "permission": "invoice.delete", "message": "…" }
```

| Actor | Message |
|---|---|
| One role | `this needs the permission invoice.delete, which the role member doesn't have: ask whoever manages access for a role that does` |
| Several | `this needs the permission invoice.delete, which none of the roles member, bookkeeper has: ask whoever manages access for a role that does` |
| No role | `this needs the permission invoice.delete, and whoever is asking has no role: ask whoever manages access for one that has it` |
| Nobody (401, no code) | `nobody is signed in, and this needs the permission invoice.delete: sign in, then try again` |

## The edge step (`runtime/access/`)

```ts
// role-sources.ts: the port, and its registry
export interface RoleSource {
  /** Every role declared in this tenant and what it holds. May read a database, so it may be async. */
  rolesIn(tenantId: string | null | undefined): ReadonlyMap<string, Grants> | Promise<ReadonlyMap<string, Grants>>;
}
/** The shape of `ROLE_GRANTS` in `<generated>/permissions.ts`: role → permission → levels. */
export type RoleGrants = Readonly<Record<string, Readonly<Record<string, readonly RowLevel[]>>>>;
export const ROLE_SOURCES: Readonly<Record<RoleSourceName, (grants: RoleGrants) => RoleSource>>;

// grant-resolver.ts
export interface GrantResolver {
  /** The requester with `roles` (the ones used, so the default role shows) and `grants`: the union over them. */
  withGrants(requester: RequesterContext): Promise<RequesterContext>;
}
export interface GrantResolverOptions {
  readonly source: RoleSourceName;
  readonly grants: RoleGrants;
  readonly defaultRole: string | null;
}
/** The one construction: both wirings call it. */
export function createGrantResolver(options: GrantResolverOptions): GrantResolver;
```

What `withGrants` returns, the rest of the requester unchanged:

| The requester it is given | `roles` | `grants` |
|---|---|---|
| Names nobody: no `userId`, no `roles` (a boundary that set only a tenant, ADR-042's 2026-11-11 revision) | `[]` | An empty map. `default_role` is not for nobody. |
| A `userId`, and `roles` **absent**: the way in names no role | `[default_role]` | The default role's. With none configured: `[]` and an empty map. |
| `roles: []`: somebody looked, and there are none | `[]` | An empty map. No default. |
| `roles: [a, b]` | `[a, b]` | The union of `a`'s and `b`'s, level by level. `default_role` is not added. |
| A role the source does not declare | Kept | Nothing from it. |

**Absent and empty are different answers.** "The way in names no role" is ADR-049's case for the default role: a signed-in
Nest user in an app with no notion of roles. "Looked, and there are none" is a person whose last role was taken away, or
who is in no workspace. So three requesters that look alike get three answers, with init's `default_role: member`:

| Requester | Gets |
|---|---|
| Identity's, signed in and naming no workspace: `{ userId, roles: [] }` | nothing |
| Built by hand, saying nothing of roles: `{ userId, tenantId }` | `member` |
| A sign-in that found none: `{ userId, tenantId, roles: [] }` | nothing |

- **`grants` is always resolved, never taken.** A requester that arrives with `grants` has them replaced, so a port cannot
  hand itself permissions. Running the step twice gives the same requester.
- **It asks for the requester's own tenant**, every time: `rolesIn(requester.tenantId)`, `null` and absent included. It
  keeps nothing between calls but the names it has warned about.
- **A requester with one role shares that role's map** with every other request; a union is built only for several.
- **An undeclared role is logged, once per name**, through `runtime/logger.ts`. The refusal cannot say it, because the
  reader knows only the actor's roles.

  ```
  [access] the role 'auditor' is not declared, so it grants nothing. Declared roles: member, admin, owner, system. Declare
  it, or correct the name where the requester's roles are set.
  ```
- **The `config` source** turns `ROLE_GRANTS` into Maps once, when it is made, and ignores `tenantId`. A role name from a
  token is looked up in a Map, never on an object, so a role called `constructor` is undeclared rather than inherited.
- **The port returns the tenant's whole table**, not one role's grants. The warning needs the declared names, and a source
  that keeps roles per workspace reads and caches one workspace at a time.
- **Grants are as fresh as the requester.** A changed role takes effect at the next request, or the next job run.

### Where Hono calls it

WAYS-1 gives every way in one call, `resolveRequester(port, facts)` in `runtime/requester.ts`, and names the line where
what a requester carries is resolved. This step fills that line:

```ts
export async function resolveRequester(
  port: RequesterPort,
  access: GrantResolver,
  facts: RequestFacts,
): Promise<RequesterContext>;
```

`access` is a required argument, so nothing that calls `resolveRequester` can skip it. `requesterStep(port, access)`
(`runtime/http/hono.ts`) passes it on, and `createApp` prints `app.system('access')` beside the port in both of its forms
(identity's `requester` system, and the app's own port). An app with no port still runs its commands with no requester.

**`requesterFor` is the other way to a requester**, for a job or an agent, and it does not pass here: what it returns has
no grants. The four texts that describe it say "then `withGrants`" (`runtime/requester.ts`, the requester system's doc
comment, `ID-1.md`, `ID-1b.md`), and ACCESS-2b gives those ways in the step.

### For tests (`runtime/access/testing.ts`)

```ts
/** Run `fn` as an actor that holds these permissions, each at `tenant`. `[]`: somebody who may do nothing. */
export function asActor<T>(actor: TestActor, fn: () => PromiseLike<T> | T): Promise<T>;
export interface TestActor extends Omit<RequesterContext, 'grants'> { readonly holds: readonly string[] }
```

A test says what the actor holds, not a role, and needs no source and no config. This step's own specs use it. It is not
vendored and not in `index.ts`: 2c's conformance helper is its first outside caller and settles its shape.

## The actor (`runtime/base-classes/tenant-context.ts`)

```ts
export type RequesterKind = 'user' | 'agent' | 'system';
// RequesterContext: `role?: string` is gone. In its place:
readonly roles?: readonly string[];
readonly kind?: RequesterKind;                                  // absent: a person
readonly grants?: Grants;                                       // permission → levels; set by withGrants

export const SYSTEM_ROLE = 'system';
/** The actor of work no person started, in this tenant (`null`: the system partition). It has no grants yet. */
export function systemActor(tenantId: string | null): RequesterContext;
```

`systemActor` returns `{ userId: SYSTEM_ACTOR_ID, kind: 'system', roles: [SYSTEM_ROLE], organizationId: null, scope:
'superuser', tenantId }`. `tenantRunScope` (jobs) is its one caller here; it built the same object by hand, without the
role. Its grants are set where the job starts, in ACCESS-2b: until then a job whose own code asks for a permission gets
`MissingGrantsError`. Nothing reads `kind` in this step.

**Which scope helpers keep `roles` and `grants`:**

| Helper | Kept? | Why |
|---|---|---|
| `withTenantScope`, `withAllTenants` | Yes | Server code chose to act for this same actor in another tenant. Both doc comments say it plainly: the roles and grants are those of the workspace the request named, not of the one entered. |
| `withUserScope`, `withOrgScope`, `withSuperuserScope` | No | They build a new requester from their arguments. A permission check inside one throws `MissingGrantsError`. |
| `withRequester` | As given | It is the boundary itself. |

Each helper's doc comment says its row, and for the three that build a new one, what to write instead. **The recipe names
where the roles come from**, because leaving `roles` out means the default role:

```ts
// with identity: the membership decides (a stranger is a refusal, not a member)
const who = await app.system('requester').requesterFor({ principalId, workspaceId });
if ('refusal' in who) throw requesterError(who.refusal);
await withRequester(await app.system('access').withGrants(who.requester), fn);
// without: write them out
await withRequester(await access.withGrants({ userId, tenantId, roles: ['member'] }), fn);
```

Every field of `RequesterContext` is optional, so `tsc` does not find a leftover `role` in an object held in a variable or
built with a spread. The readers and writers that move, by name:

- `LookupRequesterResolver`: `roles: [role]` in a workspace, and `roles: []` when the request names none, until ACCESS-3
  brings `visitor`. The requester cache still holds one role per membership.
- `WorkspaceService.actor()`: its rights are the union over `roles` in `ROLE_RIGHTS`; absent or empty is still
  `role_unresolved`, an unknown one still `unknown_role`. ACCESS-3 deletes the table.
- `test/smoke/fixtures-pattern-stack-usage/crud-check.ts`: `roleOf`, the owner assertion, and `memberB`, whose refusal is
  now asserted not to be `role_unresolved` (also a `ForbiddenError`, so a stale `role` would pass).
- `fake-workspaces.ts`, `workspace-commands.test.ts`, `identity.test.ts`, `requester.spec.ts`, `http/hono.spec.ts`,
  `targets/http.test.ts`; `ID-1.md`.

`IUserContext.resolveRequester` returns a `RequesterContext`, so a Nest app can already return `roles` from it. Its doc
comment says so, and that ACCESS-2b resolves them.

## What this fixes for ACCESS-2c: a service's constructor does not change

`Access` holds nothing, so nothing passes it. The base service has it as a field, and a generated service narrows the
type to the app's permissions, with no code emitted for it:

```ts
// BaseService (2c)
protected readonly access: Access<string> = new Access<string>();
// a generated service (2c)
declare protected readonly access: Access<Permission>;
async archive(id: string) { this.access.require('project.archive'); /* … */ }
```

ADR-049's `this.access.require('<permission>')` stays as written. What goes from the plan is everything that carried it:
the constructor argument and its "throws when missing", the `@Inject`, the entity modules' `uses: ['access']`, and the
`access` dependency on the service node of the class graph. A hand-written service subclass keeps its constructor. The
ADR has a dated note saying so.

## From the grant to the answer

One vocabulary. `GrantScope` (`'all'`) is deleted.

- **`Tick.scope: 'all'` becomes `Tick.levels: RowLevel[]`**, today always `['tenant']`. `RowLevel` is a type import
  from `runtime/access/names.ts`. `AccessTable.source` is `RoleSourceName`.
- **`ROLE_GRANTS` becomes role → permission → levels:**

  ```ts
  export const ROLE_GRANTS = {
  	member: {
  		'task.read': ['tenant'],
  		'task.reassign': ['tenant'],
  	},
  	guest: {},
  } as const satisfies globalThis.Readonly<
  	globalThis.Record<Role, globalThis.Readonly<globalThis.Partial<globalThis.Record<Permission, readonly string[]>>>>
  >;
  ```

  A later `rows: [listed, own]` on a grant line changes the list and nothing else. A permission the catalog does not have
  is still a compile error. The file still imports nothing.
- **`readPermissionOf(catalog: PermissionCatalog, entity: string): string`** (`src/derived/access/`): the permission a
  read of the entity checks. It reads the catalog's own requirement for the entity's `get`, which every entity has, so it
  never resolves a chain a second time: `task` → `task.read`; a part → its top owner's (`invoice_line` →
  `invoice.read`); a part that declares `read` → its own; a kind → its own. A name with no entity in the catalog throws,
  naming the entities there are.

## The config

- **`access.role_source`**: `z.enum(ROLE_SOURCE_NAMES)`, default `config`. One function, `roleSourceOf(access)`
  (`src/derived/access/`), gives the value with or without an `access:` block, for the table, the barrel and the
  composition. `project init` does not write the key; the README documents it.
- **`project init` writes a `system` role**, because its actor now exists:

  ```yaml
      system:
        about: What jobs, integration runs and event handlers run as. No person has it.
        grants: [do_the_work]
  ```
- **`project init` writes `<generated>/permissions.ts`**, for the reason it writes `relations.ts`: the composition of a new
  project imports it, and must compile before the first `entity new`. It is the same derivation and printer as `entity
  new`'s, over the project's own entities (none, in a new one) and the config in effect: on a new project, the block init
  is about to write, so `ROLES` and `DEFAULT_ROLE` are init's from the start. Never overwritten, `--force` included. When
  the project's definitions don't load, init skips the file and says that `entity new` writes it.
- `just gen-config-schema`.

## The wiring

### Nest

`runtime/constants/tokens.ts` gains `ACCESS`. `runtime/nest-access.module.ts`:

```ts
@Module({})
export class AccessModule {
  /** Global. Provides and exports ACCESS: `createGrantResolver(options)`. */
  static forRoot(options: GrantResolverOptions): DynamicModule;
}
```

The barrel generator lists it second, as `subsystems.ts` lists each subsystem's `forRoot`:

```ts
import { KnownErrorsModule } from '@shared/nest-error-filter';
import { AccessModule } from '@shared/nest-access.module';
import { DEFAULT_ROLE, ROLE_GRANTS } from './permissions';

export const GENERATED_MODULES = [
	KnownErrorsModule,
	AccessModule.forRoot({ source: 'config', grants: ROLE_GRANTS, defaultRole: DEFAULT_ROLE }),
	AccountsModule,
```

A way in takes it with `@Inject(ACCESS) private readonly grants: GrantResolver`, importing no module. Nothing generated
under Nest calls it until ACCESS-2b puts it in the requester middleware.

### Pattern-stack

`<generated>/access-system.ts`, in `SYSTEMS` after `settings`, in `SystemApis`, in `GENERATED_SYSTEM_NAMES` and
`GENERATED_SYSTEM_FILES` (so a switch to Nest removes it):

```ts
import { createGrantResolver, type GrantResolver } from '@shared/access/index';
import { DEFAULT_ROLE, ROLE_GRANTS } from './permissions';
import { defineSystem } from './wiring';

export const accessSystem = defineSystem({
  name: 'access',
  uses: [],
  create: (): GrantResolver => createGrantResolver({ source: 'config', grants: ROLE_GRANTS, defaultRole: DEFAULT_ROLE }),
});
```

Every composition has it, the empty one `project init` writes included: `CompositionInput.access` is required, so a
caller that forgets it does not compile. A way in reads it as `app.system('access')`. No module `uses` it, now or in 2c.

### Both runtime modes

The specifier is `runtimeImport(mode, 'access/index')`, with the `/index`: the package's `./runtime/*` export maps to one
file, so a bare folder does not resolve there. Vendored mode adds `access/*` (not `testing.ts`), `known-errors.ts`,
`requester.ts` under Nest too (it builds `workspace_required`), and, under Nest only, `nest-access.module.ts` and `nest-error-filter.ts` to `VENDORED_RUNTIME_FILES`, which `project init` writes
and `project update` syncs. `access/index.ts`, `access/testing.ts` and `known-errors.ts` join the Nest-free list.

`relationship new` rewrites `modules.ts` and never runs the access step, so in a project that has no `permissions.ts` yet
its barrel would import a file that is not there. That kind is being deleted (ADR-048 step 2); `project init` and every
`entity new` write the file.

### An app with no `access:` block

It boots. `permissions.ts` has `ROLE_GRANTS = {}` and `DEFAULT_ROLE = null`, and the resolver is built from them, so every
requester gets an empty grants map and every permission is refused. There is no branch for this case and so none to get
wrong. Whether such an app may still generate once the check is on is 2c's to decide.

## Every error the runtime knows

Which errors are the caller's, and the body each gets, is one fact. It was written twice: `refusalOf`
(`runtime/commands.ts`) knew four kinds, and Nest's filter one of them.

**`runtime/known-errors.ts`** (framework-free, vendored for both wirings) holds it once:

```ts
/** What the runtime answers an error with; null when it is a crash. Call it inside the request's requester. */
export function knownErrorAnswer(err: unknown): KnownErrorAnswer | null;
export interface KnownErrorAnswer {
  readonly key: KnownErrorKey;       // 'include_not_allowed' | a constraint violation's code | an application error's status
  readonly status: ErrorBodyStatus;
  readonly body: object;
  readonly message: string;
}
```

| Error, in this order | Answer |
|---|---|
| `IncludeNotAllowedError` | 400 `include_not_allowed`, with its `path` |
| `MissingTenantIdError`, for a requester that named no tenant | 400 `workspace_required` (WAYS-1). With no requester, with one that has a tenant, or thrown inside `withAllTenants`, it is a mistake in the app: a crash. |
| An `AppError` | its `status` and `errorBody` |
| A constraint violation | its own 409 / 422 |

`refusalOf` turns the answer into a refusal by one table over `KnownErrorKey` (a key without a reason does not compile).
`KnownErrorFilter` sends it. The 400 is built by `workspaceRequired`, which stays in `requester.ts`.

**A missing tenant is also logged**, as a warning with the original error's message, once per repository. From here, a
caller who named no workspace and an app whose way in never sets a tenant look the same, and no caller can fix the second.

**One filter, not a second one.** Nest runs exactly one filter per exception: the first match, trying the last registered
first. `DbConstraintFilter` is `@Catch()`, so it matches everything. A second global filter for `AppError` works or not
by the order of two modules in the list. Tried on Nest 10.4 with both orders: 403, and 500.

So `runtime/nest-db-constraint-filter.ts` becomes `runtime/nest-error-filter.ts`: `KnownErrorFilter` sends
`knownErrorAnswer`'s answer and passes anything else to Nest unchanged; `KnownErrorsModule` registers it (`APP_FILTER`) and
is first in `GENERATED_MODULES`. `MissingGrantsError` is no known error, so it stays a logged 500. No generated class names
the filter. The generated controllers already answer their own not-founds and includes, so no route's answer moves but the
two named at the top. `project update` does not delete a renamed file, so a vendored Nest app deletes its old
`nest-db-constraint-filter.ts` by hand; nothing imports it once the barrel is regenerated. The packaged runtime keeps a file of
that name which only throws: a package-mode app that took the new package and didn't generate again reads there what to run.

## What is refused

| When | Message |
|---|---|
| `access.role_source` with no row | `access.role_source: 'database' isn't a role source: use one of config` (the schema's own message; Zod's for a one-value enum does not name the value) |
| Nest: an entity whose module class is a runtime module's (`plural: access` → `AccessModule`) | `entity 'access_pass' (plural: access) would generate AccessModule, the name of a runtime module <generated>/modules.ts lists: give it another plural:` |
| Pattern-stack: a context named `access` | The composition's existing refusal, which names the reserved names and says to rename the context. |
| `readPermissionOf` of a name that is no entity | `'invoice_tag' has no permission to read it: it is not an entity. Entities: …. A junction is read through one of its parents: ask for the parent's` |

At run time, the two refusals above under "What a refusal says".

## Decisions

| # | Decision | Alternative | To flip |
|---|---|---|---|
| 1 | A requester that names nobody gets no grants, and `require` answers 401 | It gets `default_role`, so with init's block an unauthenticated webhook could do everything in `work` | One condition in the edge step and its test |
| 2 | Only an absent `roles` gets `default_role`; `roles: []` holds nothing | Treat both as "names no role": a person stripped of their last role is a member again | One condition |
| 3 | One Nest filter for every known error, renamed | A second filter, held in place by module order | A new file; the order becomes a rule to keep |
| 4 | The 403 carries `code` and `permission` | The message only | Two arguments; clients then parse the sentence |
| 5 | `createGrantResolver` is the one construction | Each wiring prints `ROLE_SOURCES['config'](…)` itself | Two generated lines |
| 6 | Init grants `system` the `do_the_work` set | Grant it nothing: jobs are refused from 2c until the author decides | One YAML line |
| 7 | Levels are a list on the tick | A set of levels per provenance chain | Waits for `rows:`, which is what would make chains differ |
| 8 | `withTenantScope` and `withAllTenants` keep the actor's roles and grants | Drop them, so a check inside throws until the code resolves the actor for that tenant | One line in each helper |
| 9 | The role source answers for a whole tenant | One role at a time | The port's one method; the warning then needs a second one for the declared names |

Roles already differ by workspace (identity reads them per membership), so decision 8 has a cost today: from 2c, an
owner of one workspace holds an owner's grants inside `withTenantScope` of another. It is a hatch that server code opens
on purpose, for the same actor, and its doc comment says whose roles they are.

## Where the code disagrees with the plan

1. **The plan resolves grants inside each check, from an injected `Access` over a synchronous source.** Here they are
   resolved once at the edge, so the source may be async and no service, module or class-graph edge carries `Access`.
2. **`RoleSource` returned a set of permissions and a grant had an unread `scope?: 'all'`.** It returns permission →
   levels, so a row level never needs a second format.
3. **"A Nest filter wired as `DbConstraintErrorsModule` is" cannot be a second module**, and an `AppError` is not the only
   answer Nest was missing. See "Every error the runtime knows".
4. **The composition's empty form needs `permissions.ts`**, which `project init` did not write.
5. **`ACCESS-1.md` left the runtime reading a flat `ROLE_GRANTS`.** Its shape changes; ACCESS-1's own fixture
   (`access-check.ts`) indexes it as lists and is rewritten to the new shape.

## Gates

Each names how it fails on its own subject. During the build each new one is broken once and seen to name the thing.

| Gate | What it holds | It fails when |
|---|---|---|
| `runtime/access/access.spec.ts` (new) | Every cell of "What each requester gets", a role without a `userId` among them (403, not 401), and every message; `require` throws synchronously; `MissingGrantsError` is a crash to `knownErrorAnswer` | A missing `grants` reads as empty or as everything, "nobody" is decided on `userId` alone, or a message lists another role |
| `runtime/access/grant-resolver.spec.ts` (new) | Every row of what `withGrants` returns, the three look-alike requesters by name; the union of levels; `grants` it came with are replaced; twice is the same; the warning, once per name; roles named `constructor` and `toString` are undeclared; **an async source with a different table per tenant**, two requesters resolved at once, the tenants asked for asserted, `null` and absent included | The default reaches `[]` or nobody, a port's own `grants` survive, an undeclared role is silent, or the wrong tenant is asked |
| `derived/access/access-answers.test.ts` (new) | For the baseline and the access fixture, every role × permission: the emitted `permissions.ts`, imported and run through `createGrantResolver`, gives exactly the table's **levels**, both ways. The cell count is roles × permissions, not zero | The printer drops or renames a level or a permission: the cell is named |
| `emitters/access-wiring.test.ts` (new) | The generated files themselves, run: an app with the block and one without. Pattern-stack: `permissions.ts`, `access-system.ts` and `wiring.ts` composed with `@pattern-stack/wiring`. Nest: `modules.ts` booted, a probe controller injecting `ACCESS` with no import | The system is missing from `SYSTEMS`, the module is not global, or the app with no block grants anything |
| `targets/http.test.ts` | The printed `createApp`, run, for identity's requester and for an app's own port: its stand-in route answers with the requester it runs as, so the roles and grants a command would see are the assertion | The step is not printed, or its result is dropped before `withRequester` |
| The Hono smoke's `requester-check.ts` | The real app over Postgres: a generated use case, wrapped to note its requester, sees the owner's roles and grants | The composition's `access` system does not reach the route |
| `runtime/nest-error-filter.spec.ts` (new) | Over HTTP, for every error `refusalOf` knows: the status and body are `refusalOf(err)`'s; an `HttpException`, a crash and `MissingGrantsError` are Nest's own answers | An arm is missing on one side, or the filter swallows a crash |
| `nest-free.test.ts` | `access/index.ts`, `access/testing.ts`, `known-errors.ts` | Any reaches `@nestjs` (the chain is named) |
| `tenant-context.spec.ts`, `tenant-scoping.test.ts` | `systemActor`'s fields; every row of the scope-helper table; inside a real job run the requester has `kind: 'system'`, `roles: ['system']` | A hatch drops the grants, a fresh scope keeps the outer actor's, or `tenantRunScope` builds its own object again |
| `identity.test.ts` | The resolver's `roles`, `[]` with no workspace; two roles give the union of rights | |
| `catalog.test.ts` | `readPermissionOf` for an entity, a part, a chain, a part with its own `read`, a kind, an unknown name; and a catalog whose `get` requirement was edited gives the edit back | It walks the owner chain itself instead of reading the requirement |
| `access-config.test.ts`, `config-census.test.ts`, the editor-schema drift test | `role_source`'s default and refusal; it has a reader; init's block with `system` parses and resolves clean | |
| `barrel-generator.test.ts`, `emit-composition.test.ts`, `project.test.ts` | The two first modules in both runtime modes, and one filter module only; the plural clash; the access system in a full and an empty composition; init writes `permissions.ts` with its own `ROLES` and `DEFAULT_ROLE`, over a project's entities too, and never overwrites it | |
| `access-golden`, `test-baseline` | `permissions.ts` and the `levels` in `access.json`; `permissions.ts` and `modules.ts` in the baseline | |
| `test-smoke-pattern-stack` | `access-check.ts` on the real app: a `member` through `app.system('access').withGrants` may `invoice.update` and is refused `account.update`; an unknown permission is a compile error; a class with `declare protected readonly access: Access<Permission>` over a base with `Access<string>` compiles and runs, as 2c will print it | The generated grants, the compile error or the narrowing breaks |
| `test-integration` | The parity gate boots both generated apps, Nest from its real `GENERATED_MODULES`, with `known-differences.ts` unchanged. (The scaffold's HTTP tests run a hand-written `AppModule`, `test/scaffold/src/app.module.ts`, not the barrel; their assertions are unchanged.) | An HTTP answer changed |
| `test-smoke`, `-hono`, `-capability` (its package leg), `test-studio`; in CI also `-subsystems`, `test-post-publish` | The barrel and the system compile in fresh projects, in both runtime modes and from the tarball | A specifier does not resolve |

A regenerated snapshot cannot hold "nothing else changed", so that is a review step: the PR body carries `git diff
--name-only` over `test/baseline`, which must be `modules.ts` and `permissions.ts` alone.

**What was run, and what is left to CI.** The new unit gates were each broken (35 broken builds, every one red, the
failing test naming the subject); the smokes' new checks were not. Run on the final code: `typecheck`, the unit suite and
`test-baseline`. Run during the build and passed, before the branch was rebased and merged up: `test-smoke`,
`test-smoke-pattern-stack`, and `test-smoke-hono` without its Postgres leg. **Left to CI:**

- `test-smoke` and `test-smoke-pattern-stack` on the final code.
- `test-smoke-hono` as it is now, Postgres leg included: the requester check's own look at a command's roles and grants
  has compiled and not run.
- `test-studio`: it failed once on init's new `system` role; the expectation is corrected and not rerun.
- `test-integration` (the parity gate, the scaffold, `crud-check.ts` on Postgres): never run here.
- `test-smoke-capability`, `-subsystems`, `-relationship`, `-junction`, `-junction-cross-domain`, `-integration`,
  `-frontend`, `test-junction`, `test-sqlite`, `test-integration-emit`, `test-wiring`, `test-jobs`, `test-post-publish`:
  never run here as recipes.

## Docs changed in this branch

ADR-049 (its dated note), `ACCESS-1.md`, `ID-1.md` and `ID-1b.md` (`roles`, and `requesterFor` "then `withGrants`"),
`WAYS-1.md` (the line it named), `PW-4.md` (the filter's name), the repo `CLAUDE.md` (Access, identity, and the 4xx section),
`README.md` and `docs/CONSUMER-SETUP.md` (the block, the filter, asking for a permission in your own code: **on Nest every
such call is a 500 `MissingGrantsError` until ACCESS-2b**), the entity `yaml-reference.md` and `SKILL.md`, the codegen
skill. Each keeps its sentence that generated services check nothing yet. The rename also touches
`runtime/db-constraint-errors.ts`, `test/scaffold/src/app.module.ts`, `constraint-violations-http.test.ts` and
`project.test.ts`.

## Left open

**For ACCESS-2b, an actor at every way in**

- Nest HTTP (`IUserContext` and its middleware), jobs, integration runs, bridge and event handlers, a CLI and MCP, each
  through `withGrants`. The ones nobody started use `systemActor`; `tenantRunScope` then needs the resolver, so it stops
  being a constant.
- **`requesterFor`**: whether it takes the resolver, as `resolveRequester` does, or its callers keep the second step.
- **Job retries.** A job retries `ForbiddenError` and `MissingGrantsError` three times by default (only
  `JobDefinitionError` is exempt), and neither can succeed on a retry.
- **An app that already has an `access:` block has no `system` role.** Its jobs then hold nothing, and the log says the
  role is not declared. 2b decides whether generation says so first, when jobs, integration or the bridge is installed.
- `auth.devAllowAnonymous`: a named dev actor with a role, or it goes.

**For ACCESS-2c, the check**

- `requires[]` printed into every service method, `onRowKind` included; the base classes; an action per capability forwarder.
- `ISSUE_RULES.coverage` becomes `error`; what a project with no `access:` block does; the YAML the coverage error prints.
- `asActor`'s place in an app's own tests, with the conformance helper.

**For ACCESS-3**

- `visitor`, for a signed-in user in no workspace, who holds nothing until then.
- The check that `membership.role`'s choices equal the config's roles must leave out `system`.
- Removing `ROLE_RIGHTS` closes the last way round "no unchecked role" (`ID-1.md`): until then a requester built by hand,
  with a workspace and no `roles`, gets the default role from `withGrants`, and the table reads it as a membership role.

**For a sync feed:** a junction has no permission of its own, so `readPermissionOf` refuses one. A feed of link rows needs
a decision about which parent's `read` it checks, or both.
