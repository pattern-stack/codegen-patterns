# ADR-049 — One owner per operation, and access by permission

**Status:** Draft
**Date:** 2026-11-29
**Owner:** Doug
**Supersedes:** ADR-003 (service vs use case boundary)
**Amends:** ADR-042 (its 2026-09-17 revision note: "a use-case may inject a repository directly"), ADR-043 (§Neutral:
"per-action authorization … remains a consumer concern"), ADR-048 (§3: "defaults belong in the use case")
**Related:** ADR-004 (cross-domain access), ADR-044 (cross-entity access contract), ADR-046 (derived once, templates
print), ADR-048 (entities, parts and links), `docs/specs/{H-1,ID-1,SHAPES-1,PART-2,READ-1}.md`
**Spec keys:** `LAYER-N` (the layers), `ACCESS-N` (permissions, roles, the check)

## Context

ADR-003 (April 2026, never accepted) holds two rules that contradict each other. Its section on simple CRUD says a
use case that only wraps one service call "does not exist" and the controller calls the service. Its section on reads
says "Controllers ALWAYS call use cases … no exceptions", with pass-through read use cases generated so the use-case
folder lists the whole API. Codegen built the second rule, for writes as well as reads. Every entity gets six to nine
use cases. In the baseline fixtures, 1 of 84 generated use-case files does more than call one service method: it
publishes an event in a transaction.

Since then, three things moved.

1. **Reads moved down to the repository.** ADR-044 and ADR-048 make a repository return its entity whole, in one
   statement. Services no longer stitch rows, so there is less and less for a use case to do.
2. **The owner's rules for his own apps changed.** Written for hand-built backends in November 2026, they say: use
   cases and queries exist only for multi-service or multi-step work; a pass-through goes straight from the surface to
   the service; a service's public methods are the API; authorization lives in the service. Codegen still emits the
   opposite.
3. **Codegen gained commands and a second HTTP layer.** Under `target.wiring: pattern-stack`, every way in (HTTP, MCP,
   a CLI) goes through a command (H-1). Commands are derived one per use case today, so the pass-through use cases
   became load-bearing.

There is also no authorization. Repositories scope rows (tenant, user, soft delete, owner), and ADR-043 proves there
is a principal. Nothing decides whether that principal may perform an operation, apart from identity's hand-written
`ROLE_RIGHTS` table in `WorkspaceService`. ADR-043 left it to the app. It should not be left to each app, and it must
not be hand-waved: roles must be extensible without editing services.

This ADR settles both: where each operation lives, and how access to it is decided.

## Decision

### 1. One owner per operation: the layers

| Layer | Owns | Calls | Never |
|---|---|---|---|
| **Repository** | Every database statement for its entity. Returns the entity whole in one statement: parts in full, each referred entity as its `reference` (ADR-048). Writes only its own entity: the root and its parts (the entity, not a single table). Scopes rows from the requester, as today. | The database, through the transaction handle it is given. | Business rules. Writing another entity. |
| **Service** | The entity's operations. **Its public methods are the entity's API**; private methods are helpers that never leave it. An operation that is one call lives here, even when it owns a transaction. Checks access first (§4). Emits its own entity's events (§2). | Its own repository. | Another service. Another entity's repository. Knowing which surface called it. |
| **Use case / query** | A named workflow of two or more service calls (a use case: writes, their order, the transaction they share) or a read composed from two or more services (a query). A write plus a follow-up after its commit counts. | Services only. | A repository or a port. Another use case or query. A rule of its own. An access check of its own. Wrapping one service call. |
| **Surface** | The wire: HTTP (Nest or Hono), MCP, a CLI, a job step, an event handler. Sets the requester at its boundary, makes **one** call (a service method or a use case) and formats the answer. Under `wiring: pattern-stack` the call goes through its command (H-1). The Nest wiring has no commands, so a Nest controller calls the service directly, and the HTTP parity gate keeps the two targets' answers equal. | One service method or one use case. | Business logic, access decisions, a second call. |

Two rules follow from the table and are worth stating on their own:

- **A service never calls another service.** Work that combines two entities is a use case (writes) or a query
  (reads). A cycle between two modules is the sign this rule was broken.
- **A lower context never calls up.** When a change in one context must cause work in another, the first emits an
  event and the second's handler starts its own work.

A surface needs more than one call only when something is missing below it. Add it to the service, or write the use
case.

**Named exceptions, each temporary.** The layer check that enforces these rules on the class graph carries a list of
exceptions, each with the step that removes it, and the list only shrinks:

- **Junction fan-out.** A parent's service calls its junction's service until links become parts (ADR-048 step 5).
- **Integration sinks.** A sink writes through the entity's repository, so it skips the service's events and access
  check. It moves onto the service, running as the `system` actor, in a follow-up.
- **Custom fields (EAV), until LAYER-4.** An entity with custom fields takes `FieldValueService` and the field
  definition repository, both owned by another module. LAYER-4 moves those writes into the owner's repository.

**Custom fields (EAV) belong to the entity they're attached to.** They sit in one shared table keyed by entity type
and id, so they can't be a `part_of`. The owner's repository still writes them, in the owner's transaction, which is
what makes create and update one call.

### 2. Services emit their own entity's events

A service writes its entity's events to the outbox in the same transaction as the change. This replaces both of
today's paths: the generated create use case that publishes a typed event when the entity declares `emits:`, and
`BaseService`'s lifecycle events fired after the fact without a transaction (`emitSafely`, errors swallowed). An event
is a fact about the entity that changed, so its owner records it. ADR-003's "services may not emit domain events" is
withdrawn.

With this, **codegen generates no use cases.** Each one it generates today is one service call. Use cases are written
by the app when it has a workflow.

### 3. Related data comes through the owner's repository

A service reads related data through its own repository's declared edges, as ADR-048 sets out: the parts in full, a
referred entity as its `reference`, anything further when the reader asks for it. A service does not read another
entity's repository. A read port for another context's facts is the rare exception, and it is declared, not reached
for.

### 4. Access by permission

Three layers, each knowing only the one below it.

**Permissions are what gets gated.** A permission is atomic and named `<entity>.<action>`.

- The actions come from one codegen table, `ACTIONS`, with rows `read`, `create`, `update`, `delete`. Each row says
  which generated operations it gates, whether it reads or writes, and what it means in plain words. A command's
  effect and its permission come from the same row.
- An entity may declare more actions for its hand-written methods: `permissions: [reassign]` gives `task.reassign`.
- The catalog is derived once, with provenance (ADR-046), from the API surface. `generate: { writes: false }` gives no
  write permissions. Nothing is hand-listed.
- Codegen prints the catalog into the app as `<generated>/permissions.ts`: a `const` array and a union type, so an
  unknown permission is a compile error.
- Identity's `ROLE_RIGHTS` becomes `workspace.manage_members` and `workspace.manage_owners` in the same catalog.

**Services name permissions, never roles.** Each public method begins with `this.access.require('<permission>')`.
The base service's generated operations do this themselves. `Access` is one shared runtime class. It reads the actor
from the requester (principal, tenant, roles, and kind: user, agent or system), gets the grants of the actor's roles
from the role source, and either returns or throws `ForbiddenError`, which `refusalOf` already turns into a refusal.
Agents and jobs are principals with a role. A `system` role is granted what it needs like any other role; nothing
bypasses the check.

**Roles are data.** They are declared in `codegen.config.yaml`:

```yaml
access:
  grant_sets:
    do_the_work:
      about: Read and change everything in the work context.
      grants:
        - { context: work, actions: [read, create, update, delete] }

  roles:
    member:
      about: Does the work in a workspace. Can't change who's in it.
      grants: [do_the_work, { entity: workspace, actions: [read] }]
    admin:
      about: Runs the workspace. Adds and removes members, but not owners.
      includes: [member]
      grants: [{ entity: workspace, actions: [manage_members] }]
    owner:
      about: Owns the workspace. The only role that can add or remove owners.
      includes: [admin]
      grants: [{ entity: workspace, actions: [manage_owners] }]

contexts:
  work:
    grant_children_automatically: true     # so "{ context: work }" also covers entities added to work later
```

- **Grants only add.** There are no wildcards and no exclusions. Each line reads as a sentence.
- **A grant set** is a named, described list of grants. A role's grant is either a set's name or a line. Sets do not
  include sets.
- **`includes:`** is the one inheritance, and only roles have it.
- **A grant names only permissions that exist.** `workspace` is `writes: false`, so there is no `workspace.update`
  to grant; its member management is the declared actions `manage_members` and `manage_owners`.
- **The defaults keep today's behaviour:** a member may do everything in the work context except manage the
  workspace.

**An actor with no role.** Some ways in name no role: a signed-in user under the Nest wiring with no identity
subsystem, or a user with no workspace yet (identity's `workspace create` and `workspace list-mine`). They get
`access.default_role`, which is shown in the printed table like any other role. The init scaffold sets it to `member`,
so today's behaviour holds; identity sets it to a small `visitor` role that can only create a workspace and list its
own. With no `default_role`, such an actor is refused. **An anonymous request is always refused.** The dev switch
`auth.devAllowAnonymous` becomes a named dev actor with a role, or it goes.

**Children.** A grant on a parent can cover its children:

| Parent | Children | Rule |
|---|---|---|
| Owner (`part_of`) | its parts | Always. A part has no life outside its owner, so writing a part checks the owner's `update`, and reading it the owner's `read`. A part may declare its own permission. |
| Base (`inherits:`) | its kinds | `access: { grant_children_automatically: true }` on the base. Default **true**. |
| Context | its entities | `contexts: { <name>: { grant_children_automatically: … } }` in `codegen.config.yaml`. Default **false**, and then a grant may not name the context: it lists the context's entities, and the coverage error asks about each new one. With **true**, `{ context: <name> }` covers every entity in it, including later ones. |

**Nothing is open or closed by accident.** Generation fails on a permission no role grants, naming it: grant it, or
mark it `nobody`.

**What it means is printed.** `codegen project access` (and `--json`), Studio, and a generated `ACCESS.md` show the
resolved table, role by permission, with where each tick came from ("member ← do_the_work ← work context"). That
table is the answer to "who can do what". It is also the diff to review when a role changes.

**Where roles come from is a port.** `ROLE_SOURCES = { config, database }`, a registry like every other option. Only
`config` is built now. `database` (roles and grant sets as rows per workspace, so a workspace admin can make roles) is
the next step, and nothing above the port changes for it. A stored grant's permission is text checked against the
catalog, not a database enum, because the catalog changes with every generation.

**Left room for, not built:** a grant limited to the actor's own rows (`task.update` on rows they own), sharing a
single record with a person, and field-level permissions. The types leave a place for each; none is designed here.

### 5. The two checks stay separate

The repository decides **which rows** the actor can see, from the requester, on every hop. The service decides
**whether the actor may do this**. They are not merged. A foreign row still reads as nothing; a refused operation is
a `forbidden` refusal.

## What changes in codegen

- Every generated use case becomes a service method or is deleted: create, update, delete, find by id, list, search,
  the with-fields reads and the declarative queries.
- The service gains two API reads: `get(id, read?)` (default `detailed`, throws not-found) and
  `page(query, { read, where })` (default `summary`, returns a page). The plain `findById` and `list` stay as they
  are, with no options meaning the plain row and a missing row meaning `null` (READ-1 §2.3). The base classes and
  internal callers depend on that.
- Commands derive from service methods. The Nest controller, the Hono routes, and every other surface call the service
  (or an app-written use case) once.
- The base service checks access in each generated operation and emits events in its transaction.
- New: `ACTIONS`, the permission catalog, `permissions:` on an entity, the `access:` and `contexts:` config blocks, the
  `config` role source, `Access`, `codegen project access`, `ACCESS.md`, and the coverage error.
- ADR-048 step 4 (deleting the two-query relation methods from services) is done in the same work, since it touches
  the same files.
- The skills and docs that say "controllers call use cases only" are corrected.

The order and the PRs are in the implementation plan; each step ships with its spec.

## Consequences

**Positive**

- The generated folder lists only real work. An app-written use case is visibly a workflow.
- Every operation has one owner, so every surface gives the same answer.
- Access is decided in one place per operation, before any surface can forget it. Adding a role, or tightening one,
  is a config change, then a database row, never a service change.
- "Who can do what" is a printed table, not something to reconstruct from code.

**Negative**

- A large generated diff: every entity's use cases, controllers, commands and services change.
- A service is now a little thicker: access checks and event writes join the data calls.
- The coverage error makes every new permission a decision. That is intended, but it is friction.

**Neutral**

- Row scoping (ADR-042) is unchanged.
- ADR-043's guard is unchanged: it proves there is a principal. This ADR decides what that principal may do.

## Alternatives considered

- **Keep generated pass-through use cases so the use-case folder lists the API.** Rejected. The service's public
  methods already are the API, and the derived surface (`codegen project surface`, Studio) lists it. A forwarding
  file is a cost with nothing to show for it.
- **Check access in the use case.** Rejected. It splits authorization between use cases and services as soon as a
  surface may call a service directly, and every composed caller (another workflow, a job) is another chance to
  forget the check. The service is written once per operation.
- **Name roles in the service (`require('admin')`).** Rejected. Adding a role would mean editing services.
- **Wildcard and exclusion grants (`'*'`, `'!workspace.*'`).** Rejected. Short, but nobody can tell what they mean
  without expanding them by hand.
- **A grant on a context always covers entities added to it later.** Rejected as the default. A new entity in a
  context should be a decision; the context declares when it isn't (`grant_children_automatically: true`).
