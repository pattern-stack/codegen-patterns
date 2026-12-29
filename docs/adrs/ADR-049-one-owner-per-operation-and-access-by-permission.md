# ADR-049 — One owner per operation, and access by permission

**Status:** Draft
**Date:** 2026-11-29
**Owner:** Doug
**Supersedes:** ADR-003 (service vs use case boundary)
**Amends:** ADR-001 (Strict rules 1 and 2, and "use cases invoke ports": a use case takes services only, and a port
belongs to the service whose operation needs it), ADR-004 (§Reads: "services MAY import any repository for reads"; and
"side effects live in the use case"), ADR-042 (its 2026-09-17 revision note: "a use-case may inject a repository
directly"), ADR-043 (§Neutral: "per-action authorization … remains a consumer concern"), ADR-048 (§3: "defaults belong
in the use case"; §7: "any other authorization is the app's, written in a use case"). Each carries a dated note, except
ADR-048, which is still in its own open PR and gets its notes there.
**Related:** ADR-041.1 (entity `roles:`), ADR-044 (cross-entity access contract), ADR-046 (derived once, templates
print), ADR-048 (entities, parts and links), `docs/specs/{H-1,ID-1,SHAPES-1,PART-2,READ-1}.md`
**Spec keys:** `LAYER-N` (the layers), `ACCESS-N` (permissions, roles, the check). The steps are listed under "The
steps".

## Context

ADR-003 (April 2026, never accepted) holds two rules that contradict each other. Its section on simple CRUD says a
use case that only wraps one service call "does not exist" and the controller calls the service. Its section on reads
says "Controllers ALWAYS call use cases … no exceptions", with pass-through read use cases generated so the use-case
folder lists the whole API. Codegen built the second rule, for writes as well as reads.

The baseline fixtures (`test/baseline/`) have 84 generated use-case files, five to seven per entity. What they do:

- **The 16 list use cases** call the service's `list` and `count` and do the paging and the sort. That is one paged
  read, which the service will own as `page`.
- **The 2 search use cases** build a row filter and call the list use case.
- **1 create** (`contact`, which declares `emits:`) publishes its event in a transaction. The templates do the same
  for update and delete when an entity declares their events, and the delete reads the row first.
- **The rest forward one call**, adding a default shape and a 404 (find by id) or nothing.

Outside the baseline, an entity with custom fields (EAV) has a create and an update use case that call its service and
then `FieldValueService`. The second call writes the entity's own custom fields (§1).

None of these is a workflow of two services. Each body is work the entity's own service should do: the paging, a
default shape, the 404, the event, its custom fields. Once every body moves into the service, each use case is one
line, and then nothing.

Since ADR-003, three things moved.

1. **Reads moved down to the repository.** ADR-044 and ADR-048 make a repository return its entity whole, in one
   statement. Services no longer stitch rows, so there is less and less for a use case to do.
2. **What a use case is for has narrowed.** A use case or a query is worth a file only for work across services or
   steps. A one-call operation goes straight from the surface to the service. A service's public methods are the API,
   and authorization lives in the service. Hand-built backends follow these rules since November 2026; codegen still
   emits the opposite.
3. **Codegen gained commands and a second HTTP layer.** Under `target.wiring: pattern-stack`, every way in (HTTP, MCP,
   a CLI) goes through a command (H-1). Commands are derived one per use case today, so the generated use cases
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
| **Repository** | Every database statement for its entity. Asked for a shape or a `with`, it returns the entity whole in one statement: parts in full, each referred entity as its `reference` (ADR-048). With no options it returns the plain row (READ-1 §2.3). Writes only its own entity: the root and its parts (the entity, not a single table). Scopes rows from the requester, as today. | The database, through the transaction handle it is given. | Business rules. Writing another entity. |
| **Service** | The entity's operations. **Its public methods are the entity's API**; private methods are helpers that never leave it. An operation that is one call lives here, even when it owns a transaction. Checks access (§4). Emits its own entity's events (§2). | Its own repository, and the ports its own operations need, which sit beside the repository: the event bus (§2), `Access` (§4), its own entity's jobs, mail, an external system. | Another service. Another entity's repository. Knowing which surface called it. |
| **Use case / query** | A named workflow of two or more service calls (a use case: writes, their order, the transaction they share) or a read composed from two or more services (a query). A write plus a follow-up after its commit counts. | Services only. It orders their calls. | A repository or a port. Another use case or query. A rule of its own. An access check of its own. Wrapping one service call. |
| **Surface** | The wire: HTTP (Nest or Hono), MCP, a CLI, a job step, an event handler. Sets the requester at its boundary, makes **one** call (a service method or a use case) and formats the answer. Under `wiring: pattern-stack` the call goes through its command (H-1). The Nest wiring has no commands, so a Nest controller calls the service directly, and the HTTP parity gate keeps the two targets' answers equal. | One service method or one use case. | Business logic, access decisions, a second call. |

> **Revision, 2026-12-23 (FAM-1, `docs/specs/FAM-1.md`), to "writes only its own entity".** A delete also takes what the
> database would cascade to. When a cascading key reaches a family child, the repository deletes that child's base row
> too, a scanner's scans as well as a roll's photos: the child is one thing in two tables, and the database can only take
> one of them.

Three rules follow from the table and are worth stating on their own:

- **A service never calls another service.** Work that combines two entities is a use case (writes) or a query
  (reads). A cycle between two modules is the sign this rule was broken.
- **A port belongs to the service whose operation needs it.** An external system, a job starter, mail and the event
  bus are each a port with adapters. The service takes the port it needs, exactly as it takes its repository. A use
  case takes none: when a workflow must start a job, send mail or publish an event about itself (a merge), that is a
  method on the service of the entity it is about, and the use case calls that method. A follow-up after the commit
  is such a method too.
- **A lower context never calls up.** Context A depends on context B when A's classes take B's. Codegen refuses a
  cycle between contexts when it composes one module per context, so the contexts form an order, and B is the lower
  one. A use case may call services in its own context and in the contexts below it. When a change in B must cause
  work in A, B emits an event and A's handler starts its own work.

A surface needs more than one call only when something is missing below it. Add it to the service, or write the use
case.

**Custom fields (EAV) belong to the entity they're attached to.** They sit in one shared table keyed by entity type
and id, so they can't be a `part_of`. The owner's repository still writes them, in the owner's transaction, which is
what makes create and update one call.

**Where the generated code stands.** The rules are the target, and the generated code reaches them step by step (see
"The steps"). Until then it breaks them in these places, each with the step that removes it:

| Today | Removed by |
|---|---|
| ~~The generated create, update and delete use cases publish the entity's typed event; `BaseService` fires lifecycle events with `emitSafely`, outside any transaction.~~ Done. | LAYER-3 |
| Custom fields: an `eav: true` entity's repository, service, and create and update use cases take `FieldValueService` (the `eav_field_values` edge). An `eav_value_table: true` entity's service takes the field definition's repository (the `eav_definition` edge). | LAYER-4 |
| Every operation has a generated use case, and every surface calls it. | LAYER-5 |
| A parent's service calls its junction's service (junction fan-out). | ADR-048 step 5 |
| ~~No service checks a permission.~~ Done: every public method of a generated one asks first. | ACCESS-2c-2 |

**The layer check.** No check enforces the rules yet. LAYER-5 adds one on the class graph
(`src/__tests__/derived/wiring/class-graph.test.ts`): a controller's only class edge is to its own service, and a
service's only class edge is to its own repository, except the edges on a named exception list. That list holds the
four junction fan-out kinds and `junction_end`. It is asserted present and sole, so the check fails both when a new
edge appears and when an exception stops being needed, and ADR-048 step 5 deletes it.

Two known gaps sit outside the class graph, so outside the check:

- **Integration sinks** write through the entity's repository (`src/cli/shared/assembly-emission-generator.ts`), so
  they skip the service's events and its access check. They move onto the service, running as the `system` actor, in
  a follow-up after these steps.
- **Runtime subsystems' services are hand-written.** Identity's `WorkspaceService` holds `db`, writes `workspace`
  and `membership` in one transaction, and reads users. It comes onto the access check at ACCESS-3; its layering is
  the subsystem's own, and these steps do not change it.

### 2. Services emit their own entity's events

A service writes its entity's events to the outbox in the same transaction as the change. This replaces both of
today's paths: the generated create, update and delete use cases, which publish the declared typed event in a
transaction when the entity declares `emits:`, and `BaseService`'s lifecycle events fired after the fact without a
transaction (`emitSafely`, errors swallowed). An event is a fact about the entity that changed, so its owner records
it. ADR-003's "services may not emit domain events" is withdrawn. The guarantee is the Drizzle bus's: it writes the
event row with the `tx` it is given. The memory bus ignores `tx`.

*Note, 2026-12-23 (LAYER-3, built):* an event that can't be written fails the write, on every bus. The declared event is
published by the service, so every caller of `service.create`, `update` or `delete` records it, not only the generated use
case. An update or a delete of a row that isn't there is not found and records nothing. See `docs/specs/LAYER-3.md`.

With this, and with reads (LAYER-2) and custom fields (LAYER-4) moved too, **codegen generates no use cases.** Every
body a generated use case has today moves into the service, after which each one is a single line, and LAYER-5 deletes
them. This covers the entity templates. The `relationship:` kind's own use cases went with that kind (PART-3),
and `ExecuteIntegrationUseCase` is a runner, not a use case, so it is renamed (LAYER-6). Use cases are written by the
app when it has a workflow.

*Note, 2026-12-27 (PART-4, `docs/specs/PART-4.md`). The owner to confirm:* one generated use case stays, the create of an
owner whose body takes its parts. It makes the writes of two or more services in one transaction, which is what §1 has a
use case for, and each part keeps its own service's rules. LAYER-5 deletes the others.

### 3. Related data comes through the owner's repository

A service reads related data through its own repository's declared edges, as ADR-048 sets out: the parts in full, a
referred entity as its `reference`, anything further when the reader asks for it. That is where reads cross from one
entity to another: through the owner's edges, in the owner's repository, in one statement.

A **role** (ADR-041.1's `roles:`, an actor's part in a communication, such as a call's `caller`) is an edge like a
`belongs_to`. LAYER-1 adds role edges to the relations graph, so a to-one role reads through the owner's repository as
its target's `reference`, like any `belongs_to`.

A service does not read another entity's repository. A read port for another context's facts is the rare exception,
and it is declared, not reached for.

### 4. Access by permission

Three layers, each knowing only the one below it. In this section a **role** is an access role (`member`, `admin`),
not ADR-041.1's entity `roles:` of §3.

**Permissions are what gets gated.** A permission is atomic and named `<entity>.<action>`.

- The actions come from one codegen table, `ACTIONS`, with rows `read`, `create`, `update`, `delete`. Each row says
  which generated operations it gates, whether it reads or writes, and what it means in plain words. A command's
  effect and its permission come from the same row.
- An entity may declare more actions for its hand-written methods: `permissions: [reassign]` gives `task.reassign`.
- The catalog is derived once, with provenance (ADR-046), from the API surface: a permission exists when a generated
  operation needs it, or when the entity declares it. Nothing else is hand-listed.
- **What `generate: { writes: false }` gives.** It removes the entity's write use cases and routes, and the writes of
  its service: `create`, `update`, `delete` and a natural key's upsert. So the entity has no write permission of its own
  operations' making. It keeps one wherever a generated write still checks it, in three cases: a read-only owner of a
  writable part has `update` (the part's writes check it); an end of a junction has `update` for its attach, detach and
  set-primary methods; and a kind whose writable base sets `grant_children_automatically: false` has `update` and
  `delete` (the base's own check them, on a row of that kind). Until LAYER-4 there is a fourth: a custom-field value
  table keeps `create` and `update`, because its service keeps `upsertFieldsTransactional`. Otherwise a `writes: false`
  entity has only `read`. Its repository keeps every write, for a sync and for a method the app writes on the service.
  *(2026-12-23, LAYER-3b: the service used to keep all four writes, and this paragraph kept `create` and `update` for the
  upsert, "because something has to gate a method that can be called". An upsert is a create and an update, so a service
  with neither no longer has it.)*
- Codegen prints the catalog into the app as `<generated>/permissions.ts`: a `const` array and a union type, so an
  unknown permission is a compile error.
- Identity's `ROLE_RIGHTS` becomes `workspace.manage_members` and `workspace.manage_owners` in the same catalog,
  declared by identity's `workspace.yaml` (ACCESS-3).

**Services name permissions, never roles.** A public method checks a permission before it reads or writes anything
the permission guards: `this.access.require('<permission>')`. The base service's generated operations make it their
first line. A hand-written method whose permission depends on its input or on a row may read first, inside its
transaction, and then require the permission that applies; it never writes before the check. Identity's checks are of
that kind: an owner check reads the target's membership, locked, and anyone may remove themselves. Which permission
leaving requires is ACCESS-3's to decide.

`Access` is one shared, framework-free runtime class. It reads the actor from the requester (principal, tenant, roles,
and kind: user, agent or system), gets the grants of the actor's roles from the role source, and either returns or
throws `ForbiddenError` (`runtime/errors.ts`, status 403). No requester at all is `UnauthorizedError` (401). Both
wirings answer a refusal with its status:

- under `wiring: pattern-stack`, `refusalOf` already turns an `AppError` into a refusal on the command path;
- the Nest wiring has no mapping for an `AppError` today (its one exception filter is for constraint violations, so
  Nest would answer 500). ACCESS-2 adds a Nest exception filter that answers an `AppError` with its status and the
  same body the Hono route gives, and the parity gate's no-grant leg holds the two equal.

Agents and jobs are principals with a role. Jobs, integration runs and bridge handlers run as a `system` actor whose
role, `system`, is granted what it needs like any other role; nothing bypasses the check. `project init` writes that role
into the config, and `codegen project access` says when an app that needs it lacks it.

*Revision 2026-12-23 (ACCESS-2a, `docs/specs/ACCESS-2a.md`). Settled while building; the owner to confirm:*

- An actor's grants are resolved **once, where the requester is resolved**, and travel on it (`RequesterContext.grants`,
  permission → the levels held). Only that step asks the role source, so a source may be async, and one request gets one
  answer throughout. A requester that skipped the step is a programming error (500), never an answer.
- `Access` therefore reads the ambient requester and nothing else: it is not a port, and **no service takes it as an
  argument**. The base service holds it as a field and a generated service narrows its type to the app's permissions, so
  `this.access.require('<permission>')` is written as above, and a service's constructor, its module's dependencies and
  the class graph do not change for access. Where §1's table lists `Access` among a service's ports, read this.
- A requester that is there but **names nobody** (no user and no role, such as a webhook that set only a tenant) is a
  401 too, and gets no default role.
- `default_role` is for a way in that says nothing of roles. **`roles: []` gets no default**: somebody looked, and there
  are none.
- Inside `withTenantScope` and `withAllTenants` the actor **keeps the roles and grants of the workspace the request
  named**: server code chose to act for that actor in another tenant.
- A grant covers rows by **level**; the one built-in level is `tenant`, every row of the tenant.

*Revision 2026-12-23 (ACCESS-2b-1, `docs/specs/ACCESS-2b-1.md`). Settled while building; the owner to confirm:*

- Work nobody started runs as `system` **whoever caused it**: a job does what `system` may do, not what the person who
  enqueued it may, and an integration run started by a person is still the app's. Whoever may start it is decided by the
  service method that starts it.
- **`system` grants nothing to anybody else.** A requester that names the role and is not the app's own actor holds
  nothing by it.
- An actor always says its tenant, or says that it has none: a tenant, `null` for the rows that belong to none, or nobody
  said, and then a tenant-scoped read refuses. Starting a job with nobody said is refused, in an app that has tenants.
- **A job or a sync started with nobody signed in is refused, in every app, unless the start names the tenant.** It runs
  with the rights of `system`, so a public route that starts one has to say so in its code.
- **A refusal is not a failure to retry.** An error can say that trying again won't help (`nonRetryable`); a job, the
  event bridge and an integration run read it.

*Revision 2026-12-23 (ACCESS-2b-2, `docs/specs/ACCESS-2b-2.md`). Settled while building; the owner to confirm:*

- **Every request is somebody or nobody**, on both wirings, before any route. Nobody is a requester that names nobody and holds nothing.
- **The code that finds out who is asking runs as the app itself**, and what it returns never is the app.
- **An anonymous request is refused where the rows depend on who is asking** (401). On an entity nobody owns it is answered until the check
  (ACCESS-2c).
- **`auth.devAllowAnonymous` goes.** Nothing replaces it: a development sign-in is a few lines in the app's own code.

**Roles are data.** They are declared in `codegen.config.yaml`. This example is for an app with identity installed and
a `work` context:

```yaml
access:
  default_role: member                     # an actor whose way in names no role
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

  nobody: []                               # permissions granted to no role on purpose, e.g. [task.delete]

contexts:
  work:
    grant_children_automatically: true     # so "{ context: work }" also covers entities added to work later
```

- **Grants only add.** There are no wildcards and no exclusions. Each line reads as a sentence.
- **A grant set** is a named, described list of grants. A role's grant is either a set's name or a line. Sets do not
  include sets.
- **`includes:`** is the one inheritance, and only roles have it.
- **A grant names only permissions that exist.** `workspace` is `writes: false` and has no writable part, junction or
  upsert, so there is no `workspace.update` to grant; its member management is the declared actions `manage_members`
  and `manage_owners`.
- **`access.nobody`** lists permissions, each `<entity>.<action>`, that no role is granted on purpose. Listing one a
  role is granted is an error.

**What a project starts with.** `project init` writes the block above without the workspace lines and without
`nobody`: `default_role: member`, the `do_the_work` set, `member`, an `admin` that includes it, an `owner` that
includes `admin`, and a `work` context with `grant_children_automatically: true`. An entity that says `context: work`
is covered. Any other entity is reported as granted to no role until a grant names it or its context. Identity's
install adds its own lines at ACCESS-3: the workspace lines, grants for its `user` and `membership` permissions (the
example leaves those out, so they are reported as granted to no role until then), and the `visitor` role below.
ACCESS-2 adds the `system` role.

**An actor with no role.** Some ways in name no role: a signed-in user under the Nest wiring with no identity
subsystem, or a user with no workspace yet (identity's `workspace create` and `workspace list-mine`). They get
`access.default_role`, which is shown in the printed table like any other role. With no `default_role`, such an actor
is refused. Identity sets `default_role` to a small `visitor` role that can only create a workspace and list its own.
Neither is a generated operation, and neither can be a built-in action: `workspace` has no create operation, and a
built-in action may not be declared on an entity that is not a part. So identity's `workspace.yaml` declares the two
actions they check, and ACCESS-3 names them and grants them to `visitor`.

**Every way in carries a requester from ACCESS-2.** An anonymous request is then refused on both wirings, including on
an app with no auth subsystem, which answers anonymous requests today. That is the one behaviour this ADR changes for
an app that works today, and it is deliberate. The dev switch `auth.devAllowAnonymous` is gone
(ACCESS-2b-2). With init's block, a signed-in member may then do everything in the `work` context.

**Children.** A grant on a parent can cover its children:

| Parent | Children | Rule |
|---|---|---|
| Owner (`part_of`) | its parts | Always. A part has no life outside its owner, so writing a part checks the owner's `update`, and reading it the owner's `read`. A part has no permission of its own, except for a built-in action it names in `permissions:` (`permissions: [delete]` on a part `invoice_note` gives `invoice_note.delete`, which gates its delete; the rest follow the owner). That permission also stops the chain for a part below it. |
| Base (`inherits:`) | its kinds | `access: { grant_children_automatically: true }` on the base. Default **true**. |
| Context | its entities | `contexts: { <name>: { grant_children_automatically: … } }` in `codegen.config.yaml`: the key sits directly under the context. Default **false**, and then a grant may not name the context: it lists the context's entities, and the coverage problem asks about each new one. With **true**, `{ context: <name> }` covers every entity in it, including later ones. |

**Nothing is open or closed by accident.** A permission no role is granted and `access.nobody` does not list is a
coverage problem, named in its message: grant it, or list it under `nobody`. Until the check is on, an ungranted
permission refuses nobody, so at ACCESS-1 the problem is a **warning** in generation and `codegen project access
--check` exits 1 on it. **ACCESS-2 makes it a generation error**, in the same change that turns the check on.

*Revision 2026-12-23 (ACCESS-2c-1, `docs/specs/ACCESS-2c-1.md`). The owner to confirm:*

- The error comes one slice before the check, and the two are released together, so nobody meets the check without a table.
  It stops before a file is written, and prints the YAML to paste.
- Init's default context doesn't cover an entity with no `context:`: who may use a new entity is the decision this rule
  exists for.
- **A part is read with its owner's permission, so it can't have a `read` of its own.** A version and a part that is
  `insert_only` (a log) are asked for by name, so either can.
- **What a read also shows.** The check is on the entity asked for. What comes with it (a reference, a role's actor, an
  allowed include, a link's other end) isn't asked about again, and the printed table lists it, with the roles that can't read
  it otherwise. For a base that doesn't pass a grant on to its kinds, an include that reads a kind is refused.

*Revision 2026-12-23 (ACCESS-2c-2, `docs/specs/ACCESS-2c-2.md`). The owner to confirm:*

- **A base is no way round its kinds, whatever its flag.** The flag says what a grant on the base passes on. It doesn't decide
  what the base's operations ask: they ask for the kind's permission too wherever holding the base's doesn't mean holding the
  kind's (the flag is off; the kind is in another context; the kind is a part; the base is one). An include is refused by the same rule.
- **A kind of a base that is a part follows that base's owner**, as the part does: its row is the base's. It has no permission of
  its own, but for an action it names. With `grant_children_automatically: false` on such a base the kinds are told apart: each
  keeps its own permission, and its operations ask for the owner's as well.
- **A junction's own service** asks for one of what the same operation asks through either end.
- **`requireRead`**: a base class's public reads ask through one method every service has to have. One without it doesn't start.

**What it means is printed.** `codegen project access` (and `--json`), Studio, and a generated `ACCESS.md` show the
resolved table, role by permission, with where each tick came from ("member ← do_the_work ← context work"). That
table is the answer to "who can do what". It is also the diff to review when a role changes.

**Where roles come from is a port.** A registry, `ROLE_SOURCES`, like every other option. It starts with one entry,
`config`, built in ACCESS-2 together with its `access.role_source` key. `database` (roles and grant sets as rows per
workspace, so a workspace admin can make roles) is a later step: it joins the registry when it is built, and nothing
above the port changes for it. A stored grant's permission is text checked against the catalog, not a database enum,
because the catalog changes with every generation.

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
  `config` role source, `Access`, Nest's mapping of an `AppError` to its status, `codegen project access`,
  `ACCESS.md`, and the coverage problem.
- ADR-048 step 4 (deleting the two-query relation methods from services) is done in the same work, since it touches
  the same files.
- The skills and docs that say "controllers call use cases only" are corrected.

## The steps

Each step ships with its spec, `docs/specs/<KEY>.md`.

| Step | What it does |
|---|---|
| LAYER-0 | This ADR. ADR-003 superseded; dated notes on ADR-001, ADR-004, ADR-042 and ADR-043; the skills corrected. Docs only. |
| LAYER-1 | A service takes only its own repository: the two-query relation methods and the other entities' repositories behind them go (ADR-048 step 4). Role edges join the relations graph. |
| ACCESS-1 | `ACTIONS`, the catalog, `permissions:`, the `access:` and `contexts:` config, and the printed table (`codegen project access`, `permissions.ts`, `ACCESS.md`, Studio). Nothing is checked; coverage warns. |
| LAYER-2 | Reads into the service: `get`, `page` and `search`. The read use cases become one line. |
| LAYER-3 | Writes and events into the service, in its transaction. `emitSafely` is deleted. The write use cases become one line. |
| LAYER-3b | `generate: { writes: false }` takes the writes off the service too. A generated service declares its own writes, over the base's protected bodies. |
| LAYER-4 | Custom fields are written and read by the owner's repository. The last two-call use cases become one line. |
| LAYER-5 | Commands and every surface call service methods; the use-case templates are deleted; the layer check is added. |
| ACCESS-2 | The check: `Access`, the `config` role source, a permission check in every public service method, a requester at every way in (and the `system` actor), Nest's 403, and coverage made fatal. |
| — 2a | `Access`, the `config` role source, grants resolved on the requester (Hono first), the `system` actor, and Nest's 403. Nothing asks until 2c-2. |
| — 2b | An actor with grants at every other way in: Nest HTTP, jobs, integration runs, event handlers, a CLI, MCP. |
| — 2c-1 | Coverage made fatal, before a file is written; what the table promised and no check could hold is refused. Released only with 2c-2. |
| — 2c-2 | The check in every public service method. |
| ACCESS-3 | Identity on the catalog: `ROLE_RIGHTS` becomes two permissions, role names come from config, and `visitor`. |
| LAYER-6 | `ExecuteIntegrationUseCase` is renamed as the runner it is. |

**Decided later, by the step named:**

- ACCESS-2c-1, 2c-2: what an app with services and no `access:` block does. **Generating stops, writes nothing, and prints the
  whole block to paste.** There is no "no block, no check": a block that is deleted, or lost in a merge, would turn the whole
  check off without a word.
- ACCESS-2: whether init's default context covers an entity with no `context:`, and the
  exact YAML the coverage error prints to paste.
- ACCESS-3: the names of identity's two `visitor` actions, and which permission leaving a workspace requires.
- After these steps: integration sinks onto the service.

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
- An app that answers anonymous requests today stops at ACCESS-2 until its ways in carry a requester.

**Neutral**

- Row scoping (ADR-042) is unchanged.
- ADR-043's guard is unchanged: it proves there is a principal. This ADR decides what that principal may do.

## Alternatives considered

- **Keep a generated use case per operation so the use-case folder lists the API.** Rejected. The service's public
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
