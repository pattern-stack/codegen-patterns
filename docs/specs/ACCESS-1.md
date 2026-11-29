# ACCESS-1: the permission catalog, the access config and the printed table

**Status:** implemented · **Depends on:** ADR-049 · **Next:** ACCESS-2 (the check), ACCESS-3 (identity on the catalog)

## What this step is

ADR-049 §4 decides access by permission: a service names a permission, a role is granted permissions in config, and
"who can do what" is a printed table. This step builds everything that can be said without running the app:

- the `ACTIONS` table and `permissions:` on an entity;
- the permission catalog, derived once from the API surface, each entry with why it exists;
- the `access:` and `contexts:` blocks of `codegen.config.yaml`, and `access:` on a base entity;
- the resolved table, role by permission, with where each tick came from;
- four printers: `codegen project access`, `<generated>/permissions.ts`, `<generated>/ACCESS.md`, Studio's Access tab.

**Nothing in a generated app checks a permission yet.** No service calls `require`, no way in carries roles. The
generated services, controllers, routes and commands are byte for byte what they were (the baseline gains two files and
changes none). The check is ACCESS-2, which needs an actor at every way in and so lands after the layer steps.

## Permissions

A permission is atomic and named `<entity>.<action>`.

### `ACTIONS` (`src/access/actions.ts`)

One row per built-in action. A row says what the action means, whether it writes, the effect of a command it gates,
what a part's operation gated by it checks on the part's owner, and the generated operations it gates, by derived kind.

| Action | About | Writes | Command effect | On a part's owner | Gates: use cases | Gates: service methods |
|---|---|---|---|---|---|---|
| `read` | See it. | no | `read` | `read` | `find_by_id`, `list`, `find_by_id_with_fields`, `list_with_fields`, `query`, `search` | `read`, `finder`, `relation_one`, `relation_many`, `junction_list`, `eav_read`, `with_base`, `list_flat`, `count_flat`, `all_kinds`, `kind_by_id`, `list_kind`, `count_kind`, `orphans` |
| `create` | Add one. | yes | `side-effect` | `update` | `create` | `pair_create`, `upsert_own`, `upsert_through_base`, `eav_write` |
| `update` | Change one. | yes | `idempotent` | `update` | `update` | `pair_update`, `upsert_own`, `upsert_through_base`, `eav_write`, `junction_attach`, `junction_detach`, `junction_set_primary` |
| `delete` | Remove one. | yes | `side-effect` | `update` | `delete` | `pair_delete` |

- An upsert may add a row or change one, so two rows gate it and it requires both permissions.
- A junction's fan-out onto a parent's service changes the parent's links, so it checks the parent's `update`. A junction
  is not an entity and has no permissions.
- **A command's effect comes from this table.** `COMMAND_SHAPES` (`src/derived/api/entity.ts`) no longer carries
  `effect`; `deriveCommands` reads `ACTIONS[actionGatingUseCase(kind)].effect`. Exactly one row gates each use case
  kind (`actionGatingUseCase` refuses a kind in none or in two, and a test pins the nine).
- **Every kind has a place.** A service method kind is gated by a row or named in `UNGATED_SERVICE_KINDS` with its
  reason; `tsc` refuses a kind in neither (`_everyServiceKindIsPlaced`), and a use case kind no row gates
  (`_everyUseCaseKindIsGated`).

Two kinds are named as ungated, and both wait for ACCESS-2:

| Kind | Why no row gates it |
|---|---|
| `inherited` | A pattern's base-class method, listed by name only. It is not generated code: the base class checks its own methods when the check lands. |
| `capability_forwarder` | A capability declares its forwarders by name, with no read-or-write. Its definition gains an action per forwarder when the check is printed. Until then the catalog lists each such method under `ungated`, and every printer shows them, so none is silently missing. |

### The catalog (`src/derived/access/catalog.ts`, `derivePermissionCatalog`)

A permission exists for one of two reasons, and its `origin` says which:

1. **A generated operation needs it** (`origin: { from: 'action', action }`). Every use case and every emitted service
   method on the surface is looked up in `ACTIONS` by kind. The permission's `gates` lists those operations.
2. **The entity's YAML declares it** (`origin: { from: 'yaml', at }`), for a hand-written method to check.

So `generate: { writes: false }` gives no write permissions: the entity has no write use cases, and nothing is
hand-listed. A base whose every kind has a child has no `create`, for the same reason (`createDisabledBy`).

One consequence to know: an entity keeps a write permission when a generated write on it still exists with writes
off. A read-only owner of a writable part has `update` (the part's writes check it), and a `writes: false` entity with
a natural-key upsert keeps `create` and `update` (the upsert is a public service method). Something has to gate a
method that can be called.

The catalog also carries `requirements` (every gated operation and the permissions it checks, with the part → owner
path when the permission is an owner's), `ungated`, and `entities` (context, owner, base, kinds, the base's flag).

### `permissions:` on an entity

```yaml
# entities/task.yaml
permissions: [reassign]                      # task.reassign

# entities/project.yaml
permissions:
  - name: archive                            # project.archive
    about: Put a finished project away, out of every list.
```

- A name is snake_case. The long form adds `about:`, printed wherever the permission is.
- A name listed twice is refused by the entity schema.
- A built-in action (`read`, `create`, `update`, `delete`) on an entity that is not a part is refused: the entity has
  that permission whenever it has an operation the action gates.

### Parts follow their owner

A part has no permission of its own. A part's read checks its owner's `read`; a part's create, update or delete
checks its owner's `update` (the row's `onOwner`). A chain resolves upward to the first entity that is not a part.

A part "declares its own" by naming a built-in action in `permissions:`:

```yaml
# entities/invoice_note.yaml: a part of invoice
permissions: [delete]                        # invoice_note.delete gates its delete; the rest follow the invoice
```

A part that names a built-in action it has no operation for is refused (the permission would check nothing). A part's
own action also stops a chain below it: a part of that part checks it.

## Roles and grants

### `access:` and `contexts:` in `codegen.config.yaml`

```yaml
access:
  default_role: member                       # optional: the role of an actor whose way in names none
  grant_sets:
    do_the_work:
      about: Read and change everything in the work context.
      grants:
        - { context: work, actions: [read, create, update, delete] }
  roles:
    member:
      about: Does the work.
      grants: [do_the_work, { entity: task, actions: [reassign] }]
    admin:
      about: Runs the app.
      includes: [member]
      grants: [{ entity: invoice, actions: [delete] }]
  nobody: [image.delete]                     # granted to no role, on purpose

contexts:
  work:
    grant_children_automatically: true       # a grant may name this context; it covers entities added later
```

Schemas: `AccessConfigSchema`, `ContextsConfigSchema` (`src/schema/codegen-config.schema.ts`), both strict.

- **A role** has `about` (required), `includes` (roles only) and `grants`.
- **A grant** is a grant set's name or a line. A line is `{ entity, actions }` or `{ context, actions }`. There is no
  wildcard and no exclusion.
- **A grant set** has `about` (required) and `grants`, which are lines only: a set does not include a set.
- **`nobody`** lists permissions, each `<entity>.<action>`.
- **`contexts.<name>.grant_children_automatically`** defaults to `false`.

On a base entity (one with `discriminator:`):

```yaml
access:
  grant_children_automatically: false        # default true
```

`access:` on an entity that is not a base is refused by the entity schema.

### Resolution (`src/derived/access/table.ts`, `resolveAccessTable`)

| Parent | Children | Rule |
|---|---|---|
| Owner (`part_of`) | its parts | Always, and in the catalog, not here: a part's operations require the owner's permission, so a grant on the owner covers them. |
| Base (`discriminator:`) | its kinds | A grant on the base also ticks the same action on each kind that has it. Default on; `access: { grant_children_automatically: false }` on the base turns it off, and then each kind is granted by name. |
| Context | its entities | A grant may name a context only when `contexts:` turns its flag on; it then covers every entity in the context, including ones added later. Default off: a grant lists the context's entities. |

Each tick carries every way the role got the permission, as a chain of steps (`role`, `grant_set`, `context`, `base`),
shortest first: `admin ← member ← do_the_work ← context work ← base document`. A tick also carries `scope: 'all'`.

Two rules follow from "a grant names only permissions that exist":

- A grant on a base may name an action only its kinds have (a base whose every kind has a child has no `create`). It
  is refused only when neither the base nor a covered kind has the action.
- A grant on a context may name any built-in action, even when no entity in the context has it yet (a new project's
  context is empty). An action that is not built-in must be one some entity in the context declares.

### What is refused

Every problem is collected, so one run names them all. Each has a `rule`, a location (`at`) and a message that says
what exists.

`reference`: a declaration that resolves to nothing, or that the rules refuse.

| Problem | Example message |
|---|---|
| A grant on an unknown entity | `access.roles.member.grants[0]: grants on the entity 'tsak', which does not exist. Entities: audit_entry, task.` |
| A grant of a permission that does not exist | `…: grants audit_entry.update, which does not exist. audit_entry has: audit_entry.read.` |
| An unknown grant set | `…: names the grant set 'do_the_work', which does not exist. Grant sets: none.` |
| A grant on an unknown context | `…: grants on the context 'wrok', which no entity is in and \`contexts:\` does not name.` |
| A grant on a context whose flag is off | `…: grants on the context 'work', which does not grant its entities automatically. List its entities (task), or set \`contexts: { work: { grant_children_automatically: true } }\`…` |
| An action no entity of the context has | `…: grants 'reassign' on the context 'work', but no entity in it has that action.` |
| An unknown included role, or a cycle | `access.roles.b.includes[0]: roles include each other in a cycle: a → b → a.` |
| `default_role` that is not a role | `access.default_role: names the role 'visitor', which does not exist. Roles: member.` |
| `nobody` lists an unknown permission, or one a role is granted | `access.nobody[0]: lists task.delete as granted to nobody, but member is granted it.` |
| A built-in action declared on a non-part, or on a part with nothing to gate | `entity task: permissions[0]: 'delete' is a built-in action…` |

A grant set no role uses is still checked, and a bad line in a set is reported once, at the set.

`coverage`: a permission no role is granted and `nobody` does not list. "Nothing is open or closed by accident."

```
task.delete: task.delete is granted to no role. Grant it (`{ entity: task, actions: [delete] }` in a role or a grant
set), or list it under `access.nobody`.
```

### What each command does with a problem

| | `reference` | `coverage` |
|---|---|---|
| `entity new`, `junction new` (the post-step) | Fails the command. Neither file is written. | Printed as one warning line; both files are written. |
| `codegen project access` | Printed; exit 0. | Printed; exit 0. |
| `codegen project access --check` | Exit 1. | Exit 1. |

**At ACCESS-1 an ungranted permission is a warning, and `project access --check` exits 1; ACCESS-2 makes it a
generation error.**

The post-step's choice is one table, `GENERATION_SEVERITY` (`src/cli/shared/project-access.ts`). ADR-049 says
generation fails on an ungranted permission. Here it warns, because nothing checks a permission yet: an ungranted one
refuses nobody, and failing would stop every new project at its first entity (see "Decided in this step"). **ACCESS-2
turns the check on and sets that cell to `error` in the same change.** `--check` is the gate until then.

### No `access:` block

The catalog is still derived and printed. There are no roles, no ticks, and coverage is not checked
(`table.configured: false`). `permissions.ts` has `PERMISSIONS`, an empty `ROLES`, `DEFAULT_ROLE = null` and an empty
`ROLE_GRANTS`; `ACCESS.md` and the CLI say that no roles are declared. A wrong `permissions:` declaration is still
reported. This keeps every existing project generating; ACCESS-2 decides what an app with a check and no roles does.

## The printers

All four print `deriveProjectAccess` (`src/derived/access/index.ts`). None resolves a grant or builds a permission
name.

### `codegen project access [--check] [--json]`

```
Roles
  member (default)  Does the work. Hands tasks on, and sees the audit trail.
  bookkeeper        Sends invoices. Sees the work, and changes none of it.
  admin             Runs the app. Removes invoices and their notes, archives projects, and manages the asset library. (includes member, bookkeeper)

Who can do what (3 roles, 35 permissions)
  permission           member  bookkeeper  admin
  audit_entry.read     yes                 yes
  image.delete                                    nobody
  invoice.read                 yes         yes
  invoice.delete                           yes
  invoice_note.delete                      yes
  memo.read            yes     yes         yes
  task.reassign        yes                 yes
  …

Where each grant comes from
  member ← do_the_work ← context work
    document.read, document.update, document.delete, memo.read, …
  member ← do_the_work ← context work ← base document
    memo.read, memo.create, memo.update, memo.delete, report.read, …
  admin ← bookkeeper ← send_invoices
    invoice.read, invoice.create, invoice.update
  …
```

`--json` prints `{ command, ok, access }`, where `access` is the whole `ProjectAccess`. A run with no table at all (a
definition that does not validate, a pattern that fails to load) prints `{ command, status: 'error', error }` and
exits 1, never an empty stdout.

### `<generated>/permissions.ts`

```ts
export const PERMISSIONS = ['asset.read', /* … */ 'task.reassign'] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const ROLES = ['member', 'bookkeeper', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export const DEFAULT_ROLE: Role | null = 'member';
export const ROLE_GRANTS = { member: [/* … */], /* … */ } as const satisfies globalThis.Readonly<globalThis.Record<Role, readonly Permission[]>>;
```

An unknown permission is a compile error. `ROLE_GRANTS` is the resolved table as data: what the `config` role source
reads in ACCESS-2.

### `<generated>/ACCESS.md`

The roles, the grant sets, the matrix, where each grant comes from, every permission with what it means and why it
exists, the actions and the contexts. It is the diff to review when a role changes.

Both files are written by a post-step of `entity new` and `junction new` (`runAccessPostStep`), under either wiring,
after the relations manifest. A storage-only target (SQLite) stops at the schema barrel and writes neither.

### Studio

An **Access** tab in the bottom drawer, beside Log and Diff: it is about the whole project, so it does not sit in the
per-entity inspector. `GET /api/access` (`src/studio/server/access.ts`) shells `project access --json` and returns its
`access` payload; the wire types are re-exported from `src/derived/access/types.ts` in `src/studio/shared/api.ts`. The
tab shows the matrix, the problems (counted on the tab's badge), and, for a clicked cell, every chain that granted it.
Its vocabulary is one file, `tools/studio/src/drawer/access-kinds.ts`; `access-view.ts` is the pure view model.
Problems in the declarations are part of the payload, not a failed request.

## Defaults

`project init` writes ADR-049's example, without the workspace lines (those permissions arrive with ACCESS-3):

```yaml
access:
  default_role: member
  grant_sets:
    do_the_work:
      about: Read and change everything in the work context.
      grants:
        - { context: work, actions: [read, create, update, delete] }
  roles:
    member: { about: Does the work., grants: [do_the_work] }
    admin:  { about: Runs the app. Has what a member has until you grant it more., includes: [member] }
    owner:  { about: Owns the app. Has what an admin has until you grant it more., includes: [admin] }

contexts:
  work:
    grant_children_automatically: true
```

An entity that says `context: work` is covered. An entity in no context, or in another, is reported as granted to no
role until a grant names it or its context.

## Decided in this step

1. **No `access:` block: catalog only, no coverage check.** Above.
2. **An ungranted permission warns in generation and fails `--check`.** The plan had it fail generation now. Every
   smoke and every new project runs `project init` then `entity new`, and the scaffold's grant covers the `work`
   context only; fixture entities are in no context or in their own. Failing would turn every smoke red and stop a new
   author at their first entity, in a release where no permission is checked. The rule is built and tested; one table
   cell makes it fatal.
3. **`requires` is not on `ServiceMethod` or `EntityCommand`.** The plan put it there. The catalog's `requirements`
   carries operation → permissions instead, for two reasons: a part's owner chain needs the whole set, which the
   per-entity derivation does not have; and the layer steps (LAYER-1 to LAYER-5) reshape those exact types and their
   goldens. ACCESS-2 projects it onto the surface where the template prints the check.
4. **Capability forwarders stay ungated here.** The plan changed `forwarderMethods: string[]` to `{ name, action }[]`
   in this step. It is the definition shape of library and app-defined capabilities, and nothing reads the action until
   the check is printed, so it moves to ACCESS-2. They are listed, never hidden.
5. **There is no `access.role_source` key.** One source exists (the config file), and a key nothing reads is not
   declared (CFG-0). `AccessTable.source` is `'config'`; the key arrives with the `ROLE_SOURCES` registry.
6. **`nobody` lives in config** (`access.nobody`), because who gets a permission is config.
7. **A part declares its own permission by naming a built-in action.** ADR-049 says "a part may declare its own
   permission" without the syntax.

## Open for ACCESS-2

- **The first entity outside `work`.** Once an ungranted permission is fatal, a new project's first `entity new` fails
  for any entity that is not in the scaffold's `work` context: the scaffold's grant covers that context only, and an
  entity in no context is granted by name. Two things to settle there:
  - The error must print the exact YAML that fixes it: the grant line (`{ entity: task, actions: [read, create, update,
    delete] }`, and where it goes), or the `context:` line to put on the entity. Today's message names both ways in a
    sentence; it does not print a line to paste.
  - Whether init's default context covers entities with no `context:` at all (so a new project generates without a
    decision), or whether that first decision is the point.
- **Every smoke runs `project init` then `entity new`** on fixtures that are in no context or in their own. They pass
  today on the warning. With the error fatal they need grants (the pattern-stack smoke already points the scaffold's
  grant at its `billing` context) as well as an actor.
- **`GENERATION_SEVERITY.coverage` becomes `error`**, in the same change that turns the check on.

## Where the code differed from the plan

- "`writes: false` gives no write permissions because it gives no write methods" is not what the code does:
  `BaseService` still has `create` / `update` / `delete`, listed as `inherited`. What goes is the write **use cases**.
  The catalog reads use cases and emitted service methods, so the result is what ADR-049 states.
- The plan's `ACTIONS` rows list kinds (`get`, `page`, `search`, plain `create` / `update` / `delete`) that LAYER-2
  and LAYER-3 add. Today's rows list today's kinds. `relation_one` and `relation_many` are in the `read` row until
  LAYER-1 deletes them; `tsc` will say so when it does.
- The plan's `ungated` problem was written for forwarders only. `inherited` methods have the same gap and the same
  owner (ACCESS-2).
- The plan had `subsystem install identity` write a default block here. Identity's roles and its two workspace
  permissions are ACCESS-3, so the install is untouched. With the scaffold's block, identity's six permissions
  (`user.*`, `workspace.read`, `membership.read`) are reported as ungranted until then.
- The plan's default block had a `system` role beside member / admin / owner. A job's or an integration run's actor
  is set in ACCESS-2, and the role is written with it: a role no actor can have would only be noise in the table.

## Room left, not built

- **A role source other than config** (`database`: roles and grant sets as rows per workspace). `AccessTable.source`
  names the source; a stored grant's permission is text checked against the catalog.
- **A grant limited to the actor's own rows.** `Tick.scope` is `GrantScope`, one value today (`'all'`). A grant line
  is a strict object, so `scope:` is an added key.
- **The `Access` runtime class** (ACCESS-2). It reads `ROLE_GRANTS` and `DEFAULT_ROLE` from `permissions.ts`.
  `catalog.requirements` is what the service template prints `require(…)` from.
- **Identity's `ROLE_RIGHTS`** (ACCESS-3) becomes `permissions: [manage_members, manage_owners]` on `workspace.yaml`:
  declared actions already work.

## Gates

| Gate | What holds ACCESS-1 |
|---|---|
| `just test-unit` | `access/actions.test.ts` (every kind placed, one row per use case kind, the nine effects); `derived/access/catalog.test.ts` (what exists and why, parts, chains); `derived/access/table.test.ts` (every rule and every refusal, by message); `derived/access/access-golden.test.ts`; `cli/project-access.test.ts` (the command, `--check`, `--json`, the post-step); `schema/access-config.test.ts` (the schemas and the scaffold's block); `emitters/access-printers.test.ts` |
| The access golden (`test/access-golden/`) | The derivation with provenance and the printed table for the baseline set and for the access fixture project (`test/fixtures/access/`, which uses every rule); the fixture's `ACCESS.md` and `permissions.ts` too. It fails on its own subject: a test removes one grant and expects `invoice.delete` named. |
| `just test-baseline` | `permissions.ts` and `ACCESS.md` are in the snapshots, and `permissions.ts` typechecks. No other baseline file changed. |
| `just test-smoke-pattern-stack` | `permissions.ts` compiles in a fresh project; `fixtures-pattern-stack-usage/access-check.ts` holds four `@ts-expect-error`s (an unknown permission, a part's, an undeclared role, a grant outside the granted context). |
| `just test-studio` | `access-view.test.ts` over real `project access --json` payloads; the e2e's `GET /api/access` step. |
| The editor schemas | `just gen-config-schema`, `just gen-entity-schema`; a unit test fails on drift. |
