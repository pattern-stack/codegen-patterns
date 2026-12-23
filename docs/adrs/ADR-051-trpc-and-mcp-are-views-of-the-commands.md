# ADR-051: tRPC and MCP are views of the commands

**Status:** Proposed
**Date:** 2026-12-23
**Owner:** Doug
**Related:** ADR-020 (what a chat agent may run), ADR-043 (§6, `api: false`), ADR-046 (derived once, templates print),
ADR-048 (shapes), ADR-049 (one owner per operation, access by permission), `docs/specs/{H-1,ID-1b,WAYS-1}.md`
**Spec keys:** `TRPC-N`, `MCP-N`

## Context

An app's operations are listed once. Each is a **command** (H-1): a name (`contact create`), an effect (`read`,
`idempotent`, `side-effect`), one input schema, and an outcome that is a result or a refusal. The Hono routes are views of the
commands. ADR-049 puts the permission check in the service and the row scope in the repository, below every way in.

Two ways in are missing.

- **tRPC.** `expose: [trpc]` has been accepted since the first schema and generates nothing.
- **MCP.** The table it would read exists (`COMMANDS`), and H-1 left one question open: which commands does each way in
  offer, and to whom?

Written separately, each would bind its own input, translate its own errors and, sooner or later, decide something about
access. That is how two screens come to disagree about one fact.

## Decision

### 1. A way in is a view of the commands

| A view does | A view never does |
|---|---|
| resolves who is asking, with the step every way in shares (WAYS-1) | check a permission: the service does |
| binds its own syntax onto one command's input | filter rows: the repository does |
| calls `invokeCommand`, once | validate: the command's schema does |
| turns the outcome into its own answer: a result, or the refusal with its reason and what to do instead | word an error: the refusal already is |

So a tRPC procedure and an MCP call are each one line onto a command. When commands move from use cases to services
(ADR-049, LAYER-5), neither changes.

### 2. `expose:` says which ways in an entity has

```yaml
entity:
  expose: [rest, trpc, mcp]     # the default: every way in the project generates
```

- The values are the ways in, and nothing else: `rest`, `trpc`, `mcp`. `repository` is deleted (it is always generated).
  `electric` is deleted (`sync:` owns it, SYNC-1).
- `api: false` still means no way in over the network at all (ADR-043 §6), tRPC, MCP and sync included. Writing `expose:` beside it is an error:
  two answers to one question.
- `expose: [trpc]` means no REST routes. `expose: []` is an error (write `api: false`), and so is naming a way in the project does not
  generate: an entity never ends up with no way in and no message.
- One function answers "does this entity have this way in, and if not, which line says so", from `api:`, `expose:` and `generate.commands`. The REST
  derivation, the router, the tools, the OpenAPI document, Studio and the frontend all ask it.
- **An entity hidden from a way in can't be read through a neighbour.** A read carries its references and parts, so `contact` with its account would show an agent an
  account marked `expose: [rest]`. When a shape or an allowed include reaches an entity, that entity must be exposed everywhere the reader is, or
  generating fails, naming both and the two ways out: expose it too, or hide it everywhere (`api: false`, which every shape already leaves out).
- **A kind is not hidden where its base is exposed** (decided 2026-12-23). The base's list, update and delete reach every kind's rows, so `expose:` on the kind alone would promise something it does not do, and an agent could
  delete those rows. Generating fails, naming both and the two ways out: expose the kind there too, or hide the base there. A kind with `api: false` under an exposed base stays allowed: it has no way in of its own, and its rows
  are still its base's. So does a kind exposed where its base is hidden: the base's columns are the kind's own.
- **A hand-written command says where it is offered,** by name: `expose: { trpc: 'memberships.add', mcp: 'add_member' }`, beside its `http`. Saying nothing means no way in but the
  one it names, so writing a command never offers it to an agent by accident.
- This settles H-1's open question. Of identity's commands, creating a workspace and listing mine are offered to both; the ones that change who is a member are
  offered to tRPC and not to MCP.

A project turns each on in `codegen.config.yaml`, as it does the frontend: `generate: { trpc: true, mcp: true }`. What each
adds (its runtime files, packages, settings, and the text it emits) is a row in one table, `WAYS_IN`, with its renderer
typed so that a way in without one does not compile.

### 3. tRPC: one procedure per command

- The router is keyed by the entity's **plural**, as the REST paths, the browser's store and `db.query` are: `contacts.find`, `workOrders.create`. (The singular would also break: tRPC
  refuses a router named `call`, which is a perfectly good entity.) A `read` command is a query; any other is a mutation.
- **The types are the reason to have it.** A procedure's input type is what a caller may send (before defaults), and its
  output is the command's result. The generated `AppRouter` type is what a frontend imports; nothing is generated for the
  client.
- A refusal is a `TRPCError` whose code comes from the refusal's own status, and whose `data.refusal` carries the reason,
  what to do instead, and the body REST sends. A crash is `INTERNAL_SERVER_ERROR` with no detail.

### 4. MCP: one tool per operation, with the entity as a parameter

| Tool | Parameters | Runs | Told to the client |
|---|---|---|---|
| `describe_entities` | `entity?` | nothing: it reads the derived tables | read only |
| `get_record` | `entity`, `id`, `include?` | `find`, or the read with custom fields where the entity has them | read only |
| `find_records` | `entity`, `filters?`, `query?`, `sort_by?`, `sort_order?`, `page?`, `page_size?`, `include?` | `search` when `filters` or `query` is given, else `list` | read only |
| `create_record` | `entity`, `values` | `create` | writes, not repeatable |
| `update_record` | `entity`, `id`, `values` | `update` | writes, repeatable, destroys: it overwrites |
| `delete_record` | `entity`, `id` | `delete` | writes, destroys |

- **Few tools, because the list is paid for on every turn.** One tool per command is about six per entity: forty
  entities make 240 descriptions the model reads before it does anything, and then it picks the wrong one. Six tools stay
  six at any size.
- **One tool per operation, because a client approves tools, not calls.** MCP clients ask "always allow this tool?", and
  the read-only and destructive hints are per tool. One `call(command, input)` tool, or one tool per entity with an `action`,
  would put a delete behind the same approval as a read.
- **The detail is asked for, not sent.** `describe_entities` with no argument lists the entities, one line each, with the
  operations each has. With an entity, it gives the fields, the filters, the includes, and each operation's input as JSON
  Schema, from the command's own schema.
- **`entity` is an enum** of the entities exposed to MCP. A tool that no exposed entity has an operation for is not listed.
- **A refusal is an answer the agent can act on:** an error result with the reason, what happened and what to do instead.
  Asking for an operation an entity does not have is one, listing the ones it has.
- **A parameter is never dropped in silence.** A filter the entity does not have, or an include beside a search that takes none, is a refusal naming what is allowed. An ignored filter
  returns rows nobody asked for, and the model believes them.
- **Whether an operation destroys something is a fact of the operation,** one column in the table of actions: it removes or
  overwrites what can't be had back. An update does. It can't be read from the effect: creating and deleting are both side effects.
- **A hand-written command is its own tool,** under the name it gives itself. Someone chose to write it, there are few, and its name says more than a parameter would.
- Once the requester carries grants (ACCESS-2), `describe_entities` and the tool list show only what this caller may do.
  That is presentation. The service still checks.

Questions that count, group or compare are not these tools' job. The semantic model answers those, with a query surface of its
own.

### 5. Both targets, in this order

Commands exist today only under `wiring: pattern-stack`, so both views land there first, mounted by `createApp`. Turning
either on under Nest is a generation error that says so. When LAYER-5 has moved commands onto services, a command file needs
nothing from the pattern-stack wiring, and Nest gets the same table and the same two views.

Both are mounted where the workspace is named. When it is in the path (`workspace_from: path`), that is `/w/<id>/trpc` and `/w/<id>/mcp`, and also the root, where only what needs no workspace
answers.

## Consequences

- A new generated operation appears in REST, tRPC and MCP at once, with the same input, refusals, permission and rows. One
  test asks all of them, and Electric, for the same entity as the same actor and compares the ids.
- `expose:` changes meaning: a project that wrote `repository` or `electric` in it gets an error that says what to write.
- The MCP tool descriptions are read by a model, so their wording is part of the product: it is held by a golden.
- An MCP client that needs OAuth discovery must get it from the app's sign-in. The endpoint answers 401 as REST does.

## Alternatives rejected

- **Generate tRPC routers that call services directly.** A second binding and a second error table, for no gain.
- **One MCP tool per command,** or **one per entity with an action.** Above.
- **Use REST's OpenAPI document to make the MCP tools.** It is a view already; a view of a view inherits what the first one
  left out (the effect, the refusals' `instead`).
- **`api: false` replaced by `expose: []`.** Cleaner in the long run, since it is one key instead of two. Not now: ADR-043 and identity use `api: false`, and the errors above stop the two from
  disagreeing.
- **`expose:` as "which operations" only,** with rows still reaching an agent through a neighbour. Simpler to build, and not what anyone writing it would expect.
- **MCP opt-in per entity.** The project already opts in, and from ACCESS-2 the actor's role decides. A second list to keep would go stale.
