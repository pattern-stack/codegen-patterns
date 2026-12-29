# ACCESS-1: the permission catalog, the access config and the printed table

**Status:** implemented · **Depends on:** ADR-049 · **Next:** ACCESS-2 (the check; `ACCESS-2a.md` is its runtime), ACCESS-3
(identity on the catalog)

**Revised by ACCESS-2c-1 (23 December 2026, `ACCESS-2c-1.md`)**, and corrected in place below: coverage is an error, one issue
for each entity, and it stops generation before a file is written; the message prints the lines to paste; a capability's
forwarders are gated by the action each names; only a part that is a log or a version can have a `read` of its own; a base's natural-key upsert reaches no
kind's row; the table also lists what a read shows of other entities.

## What this step is

ADR-049 §4 decides access by permission: a service names a permission, a role is granted permissions in config, and
"who can do what" is a printed table. This step builds everything that can be said without running the app:

- the `ACTIONS` table and `permissions:` on an entity;
- the permission catalog, derived once from the API surface, each entry with why it exists;
- the `access:` and `contexts:` blocks of `codegen.config.yaml`, and `access:` on a base entity;
- the resolved table, role by permission, with where each tick came from;
- four printers: `codegen project access`, `<generated>/permissions.ts`, `<generated>/ACCESS.md`, Studio's Access tab.

**The check came after this step, with ACCESS-2c-2:** every public method of a generated service starts by asking for its
permission, a 401 with nobody signed in and a 403 when their roles don't grant it. This step alone left the generated
services, controllers, routes and commands byte for byte what they were (the baseline gained two files and changed none).

## Permissions

A permission is atomic and named `<entity>.<action>`.

### `ACTIONS` (`src/access/actions.ts`)

One row per built-in action. A row says what the action means, whether it writes, the effect of a command it gates,
what a part's operation gated by it checks on the part's owner (`onOwner`), which of a part's operations are part of the
operation on the owner itself and ask for this same action there (`asOwner`, PART-4), the generated operations it gates,
by derived kind, and which of a base's operations among those reach a kind's row (`onKindRows`).

| Action | About | Writes | Command effect | On a part's owner | Gates: use cases | Gates: service methods |
|---|---|---|---|---|---|---|
| `read` | See it. | no | `read` | `read` | `find_by_id`, `list`, `find_by_id_with_fields`, `list_with_fields`, `query`, `search` | `read`, `get`, `page`, `search`, `finder`, `junction_list`, `eav_read`, `with_base`, `list_flat`, `count_flat`, `all_kinds`, `kind_by_id`, `list_kind`, `count_kind`, `orphans` |
| `create` | Add one. | yes | `side-effect` | `update` | `create` | `create`, `create_with_owner`, `create_with_owner_ask`, `upsert_own`, `upsert_add`, `upsert_through_base`, `eav_write`, `eav_ask` |
| `update` | Change one. | yes | `idempotent` | `update` | `update` | `update`, `upsert_own`, `upsert_through_base`, `eav_write`, `eav_ask`, `junction_attach`, `junction_detach`, `junction_set_primary`, `version_operation` |
| `delete` | Remove one. | yes | `side-effect` | `update` | `delete` | `delete` |

- An upsert may add a row or change one, so two rows gate it and it requires both permissions. Where rows are only ever
  added (`insert_only`) it changes none: it is a kind of its own, `upsert_add`, and requires `create` alone.
- `onKindRows`: `read` → `all_kinds`, `kind_by_id`, `list_kind`, `count_kind` (a base's own `findById`, `list` and
  `findOrphans` return its own columns only); `create` → none (a base creates only its base-only kinds); `update` →
  the `update` use case (the base's own upsert refuses a kind that has a table, and a key another kind holds); `delete` →
  the `delete` use case (the child's key cascades). Each is in its
  row's `gates` (a test holds it). See "A base that does not grant its kinds".
- A junction's fan-out onto a parent's service changes the parent's links, so it checks the parent's `update`. A junction
  is not an entity and has no permissions.
- **A command's effect comes from this table.** `COMMAND_SHAPES` (`src/derived/api/entity.ts`) no longer carries
  `effect`; `deriveCommands` reads `ACTIONS[actionGatingUseCase(kind)].effect`. Exactly one row gates each use case
  kind (`actionGatingUseCase` refuses a kind in none or in two, and a test pins the nine).
- **Every kind has a place.** A service method kind is gated by a row or named in `UNGATED_SERVICE_KINDS` with its
  reason; `tsc` refuses a kind in neither (`_everyServiceKindIsPlaced`), and a use case kind no row gates
  (`_everyUseCaseKindIsGated`).

One kind is named as ungated:

| Kind | Why no row gates it |
|---|---|
| `inherited` | A method the service inherits from its pattern's base class (`count`, `exists`, a family's finders, whatever an app's own base adds), listed by name only. It is not generated code. Since ACCESS-2c-2 the library's are gated by `read`, and an app's own base stays here: codegen can't see whether its methods ask. |

`capability_forwarder` is in neither: each forwarder names its own action (`KINDS_NAMING_THEIR_ACTION`), and is gated by it.

The catalog lists every method of that kind under `ungated`, emitted or not (an inherited method is never emitted,
and can be called all the same), each with its kind's reason. `project access` and `ACCESS.md` print them under "Not
gated by codegen", grouped by that reason, and Studio's tab lists them, so none is silently missing. `permissions.ts` does
not: it is the data app code imports.

### The catalog (`src/derived/access/catalog.ts`, `derivePermissionCatalog`)

A permission exists for one of two reasons, and its `origin` says which:

1. **A generated operation needs it** (`origin: { from: 'action', action }`). Every use case and every emitted service
   method on the surface is looked up in `ACTIONS` by kind. The permission's `gates` lists those operations.
2. **The entity's YAML declares it** (`origin: { from: 'yaml', at }`), for a hand-written method to check.

So `generate: { writes: false }` removes the write use cases and the service's writes, and with them the write
permissions, unless a generated write still checks one. There are four exceptions:

1. **It owns a part that can be written.** The part's create, update and delete check the owner's `update`.
2. **It is a parent in a junction.** The junction's attach, detach and set-primary on its service check its `update`.
3. **It is a kind of a writable base that does not grant its kinds** (below). The base's update and delete check the
   kind's own `update` and `delete`, on a row of that kind.
4. **It is a custom-field value table**, until LAYER-4. Its service keeps `upsertFieldsTransactional`, which checks `create` and `update`.

A base whose every kind has a child has no `create`, for the same reason (`createDisabledBy`).

*(2026-12-23, LAYER-3b: the service kept the base class's `create` / `update` / `delete`, listed as not gated yet, and a
natural-key upsert, which was the third exception. A generated service now declares its own writes, so they are gated
like any other method, and an entity with writes off has none.)*

The catalog also carries `requirements`, `ungated`, and `entities` (context, owner, base, kinds in kind-value order
from `inheritanceChildrenOf`, the base's flag). A requirement is every gated operation with what it checks, one entry
per permission (`Requirement`):

- `permission`;
- `through`: the part → owner path, when the permission is an owner's (each permission has its own: an upsert on a
  part that declares `create` checks the part's `create` and, through the owner, `invoice.update`);
- `onRowKind: { discriminator, value, entity, label }`: checked only on a row whose discriminator is `value`; `label` (`image.delete on a row whose kind is image`) is the line every printer shows.

### A base that does not grant its kinds

With `access: { grant_children_automatically: false }` on a base, a grant on the base does not reach its kinds, and its
own operations must not either. Each base operation that reaches a kind's row (`ACTIONS[action].onKindRows`) also
requires, for each kind with a child, that kind's permission for the same action, with `onRowKind` naming the
discriminator and the kind's value. ACCESS-2 checks it against the row it read or is about to change.

In the access fixture, `nobody: [image.delete]` says images are removed only by the storage sweep. Admin holds
`asset.delete`, and `DeleteAssetUseCase` requires `asset.delete` and, on a row whose `kind` is `image`, `image.delete`:
so an admin removes uploads and cannot remove an image through its base. `findKindById`, `listKind`, `findAllKinds`
and `countKind` check the kind's `read` the same way, and the base's update its `update`. The kind's permission lists
the base operation in its `gates`.

**With the flag on, the kind is asked for all the same wherever a grant can give the base's permission and not the kind's**
(ACCESS-2c-2, which corrects what stood here: "a grant on the base already ticks the kind" is true only of a grant that names
the base). `kindsAskedFor` has the cases: the kind is in another context than its base's, the kind is a part, or the base is
one. The flag says what a grant passes on; it never decides by itself what an operation asks.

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
One case differs: a part saved in its owner's own create (`createWithOwner`, PART-4) checks the owner's `create`, and the
part's own `create` too when it declares one.

A part "declares its own" by naming a built-in action in `permissions:`:

```yaml
# entities/invoice_note.yaml: a part of invoice
permissions: [delete]                        # invoice_note.delete gates its delete; the rest follow the invoice
```

`read` is refused: a part is read with its owner's permission, and only a log (`insert_only`) or a version can have a `read` of
its own (ACCESS-2c-1). A part that names a built-in action it has no operation for is refused too (the permission would
check nothing). A part's own action also stops a chain below it: a part of that part checks it.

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
| Owner (`part_of`) | its parts | Always, and in the catalog, not here: a part's operations require the owner's permission, so a grant on the owner covers them. A kind of a base that is a part follows that owner too (ACCESS-2c-2). |
| Base (`discriminator:`) | its kinds | A grant on the base also ticks the same action on each kind that has it. Default on; `access: { grant_children_automatically: false }` on the base turns it off, and then each kind is granted by name. |
| Context | its entities | A grant may name a context only when `contexts:` turns its flag on; it then covers exactly the entities that say `context: <name>`, including ones added later. Default off: a grant lists the context's entities. |

A context grant does not go on through a base to its kinds: a kind is in a context by its own `context:`, so the two
rules never stack. A kind in the granted context is covered by the context, whatever its base's flag says (the flag is
about grants on the base); a kind in another context is not reached through a base in this one. Only a grant on the
base entity itself reaches its kinds.

Each tick carries every way the role got the permission, shortest first, each as `{ steps, label }`: the steps (`role`,
`grant_set`, `context`, `base`) and the line every printer shows, `admin ← member ← send_invoices` or
`member ← base document`. No printer rebuilds the line from the steps. A tick also carries `levels`, the rows it covers: always
`['tenant']` today (ACCESS-2a; it was `scope: 'all'`). The table
also carries `coverage`: each permission's state, `granted`, `nobody` or `ungranted`, in catalog order.

Two rules follow from "a grant names only permissions that exist":

- A grant on a base may name an action only its kinds have (a base whose every kind has a child has no `create`). It
  is refused only when neither the base nor a covered kind has the action.
- A grant on a context may name any built-in action, even when no entity in the context has it yet (a new project's
  context is empty). An action that is not built-in must be one some entity in the context declares.

### What is refused

Every problem is collected, so one run names them all. Each has a `rule`, its rule's `severity`, a location (`at`) and
a message that says what exists. The rules and their severities are one table, `ISSUE_RULES`
(`src/derived/access/issues.ts`).

`reference`: a declaration that resolves to nothing, or that the rules refuse.

| Problem | Example message |
|---|---|
| A grant on an unknown entity | `access.roles.member.grants[0]: grants on the entity 'tsak', which does not exist. Entities: audit_entry, task.` |
| A grant of a permission that does not exist | `…: grants audit_entry.update, which does not exist. audit_entry has: audit_entry.read.` |
| A grant of a part's built-in action | `…: grants invoice_line.read, which does not exist. invoice_line has: none. invoice_line is a part of invoice, and its operations check its owner's permissions: grant invoice.read.` |
| An unknown grant set | `…: names the grant set 'do_the_work', which does not exist. Grant sets: none.` |
| A grant on an unknown context | `…: grants on the context 'wrok', which no entity is in and \`contexts:\` does not name.` |
| A grant on a context whose flag is off | `…: grants on the context 'work', which does not grant its entities automatically. List its entities (task), or set \`contexts: { work: { grant_children_automatically: true } }\`…` |
| An action no entity of the context has | `…: grants 'reassign' on the context 'work', but no entity in it has that action.` |
| An unknown included role, or a cycle | `access.roles.b.includes[0]: roles include each other in a cycle: a → b → a.` |
| `default_role` that is not a role | `access.default_role: names the role 'visitor', which does not exist. Roles: member.` |
| `nobody` lists an unknown permission, or one a role is granted | `access.nobody[0]: lists task.delete as granted to nobody, but member is granted it.` |
| A built-in action declared on a non-part, or on a part with nothing to gate | `entity task: permissions[0]: 'delete' is a built-in action…` |

A grant set no role uses is still checked, and a bad line in a set is reported once, at the set.

`coverage`: an entity with a permission no role is granted and `nobody` does not list. "Nothing is open or closed by accident." Since
ACCESS-2b-1 also what the app's own work lacks: no `system` role though something runs as it, or events that don't say
whose they are in an app whose entities have a tenant (`docs/specs/ACCESS-2b-1.md`, "What generation says").

```
task: no role is granted task.delete, so nobody could. Grant it in a role or a grant set, or list it under `access.nobody`.
```

One issue for each entity. The lines to paste are beside them (`fix`, ACCESS-2c-1).

With no `access:` block and at least one permission, coverage is one issue, at `access`: `codegen.config.yaml has no
\`access:\` block, so none of the 43 permissions is granted to a role. …`

`unused`: a declaration that reaches nothing. Today one: a `contexts:` entry no entity is in, reported once a project
has an entity (a project with none has nothing in any context, so a new one is not told).

```
contexts.wrok: no entity is in the context 'wrok', so a grant on it covers nothing. Contexts your entities are in:
work. Put an entity in it (`context: wrok`), or remove the entry.
```

`tenant_unsaid` (TEN-2): an entity of an app with tenants whose rows no tenant, owner or user holds, and that doesn't write `tenant_scoped`, so every tenant reads its
rows. Both answers end it: `tenant_scoped: true` and `tenant_scoped: false`. No grant can close it, because a grant is per entity and not
per row. The page also says which entity is the tenant, or that it is outside the app (`tenant` in the payload).

### What each command does with a problem

| | `reference`, `coverage`, `unnamed_tenant`, `kind_unasked` (`error`) | `synced_fields`, `tenant_unsaid`, `unused` (`warning`) |
|---|---|---|
| `entity new`, `junction new` | The pre-flight refuses the run, `--dry-run` and `entity validate` too (CLI-2 §2). Nothing is written. | One warning line for all of them; the run goes on. |
| `codegen project access` | Printed; exit 0. | Printed; exit 0. |
| `codegen project access --check` | Exit 1. | Exit 1. |

**At ACCESS-1 an ungranted permission was a warning. ACCESS-2c-1 made it an error, one slice before the check.**

The step reads each issue's `severity`.

Every `--json` payload of `entity new` and `junction new` (the dry runs, both wirings, the real runs) carries the step
as `access: { files, warnings }`: the two files written or planned, and every warning. An error stops the run before that
payload, in the pre-flight's `failed[]` (CLI-2 §2), with what to paste as its `fix` (ACCESS-2c-1).

### No `access:` block

The catalog is still derived and printed. There are no roles and no ticks (`table.configured: false`), every
permission's coverage is `ungranted`, and that is one `coverage` issue at `access` (none when there is no permission
yet). So `project access --check` fails, and `entity new` stops, printing a whole block to paste. `project init`
writes the file before there is an entity: with no block it has `PERMISSIONS`, an empty `ROLES`, `DEFAULT_ROLE = null` and an
empty `ROLE_GRANTS`. The CLI and Studio say the derivation's notice (`ProjectAccess.notices`) that no roles are declared. A
wrong `permissions:` declaration is still a `reference` error.

## The printers

All four print `deriveProjectAccess` (`src/derived/access/index.ts`). None resolves a grant, writes a chain's text or builds a permission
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
    contact.read, contact.create, …, document.read, document.update, document.delete, memo.read, …
  admin ← bookkeeper ← send_invoices
    invoice.read, invoice.create, invoice.update
  …

Checked on the row's kind (a base that does not grant its kinds automatically)
  asset.DeleteAssetUseCase
    image.delete on a row whose kind is image
  …

Not gated by codegen (1 service method)
  a method of the app's own service base: codegen can't see whether it asks. …:
    task: findByAssignee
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
export const ROLE_GRANTS = { member: { 'task.read': ['tenant'], /* … */ }, /* … */ } as const satisfies /* role → permission → rows */;
```

An unknown permission is a compile error. `ROLE_GRANTS` is the resolved table as data, each permission with the rows it
covers (the shape is ACCESS-2a's): what the running app's `config` role source reads.

### `<generated>/ACCESS.md`

The roles, the grant sets, the matrix, where each grant comes from, every permission with what it means and why it
exists, the actions, the contexts, the base operations checked on the row's kind, and the methods not gated by codegen with
why. It is the diff to review when a role changes.

Both files are written by a whole-set step of `entity new` and `junction new` (`access` in `WHOLE_SET_STEPS`), under
either wiring, after the relations manifest. A storage-only target (SQLite) stops at the schema barrel and writes neither.

### Studio

An **Access** tab in the bottom drawer, beside Log and Diff: it is about the whole project, so it does not sit in the
per-entity inspector. `GET /api/access` (`src/studio/server/access.ts`) shells `project access --json` and returns its
`access` payload; the wire types are re-exported from `src/derived/access/types.ts` in `src/studio/shared/api.ts`. The
tab shows the matrix, the problems (shown whether or not there is a permission yet, and counted on the tab's badge in
the tone of the loudest severity), and, for a clicked cell, every chain that granted it. It prints the payload's
facts: a chain's `label`, a problem's `severity`, a row's `table.coverage` state, the `notices`. Its vocabulary (what
each rule is called, the tone of each severity and state) is one file, `tools/studio/src/drawer/access-kinds.ts`;
`access-view.ts` is the pure view model, tested over the access golden's own `access.json` files (`fixture/` and
`fixture-with-problems/`), so it is held to what the CLI derives. Problems in the declarations are part of the payload,
not a failed request.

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
    system: { about: "What jobs, integration runs and event handlers run as. No person has it.", grants: [do_the_work] }  # ACCESS-2a

contexts:
  work:
    grant_children_automatically: true
```

An entity that says `context: work` is covered, and the example entity init writes into `<entities>/README.md` says
`context: work`, so a project started from it has no warning (a test holds the example to the block). An entity in no
context, or in another, is reported as granted to no role until a grant names it or its context, and `work` as
reaching nothing until an entity is in it.

## Decided in this step

1. **No `access:` block: the catalog, no roles, one coverage issue.** Above, and 10 below.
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
8. **A base that does not grant its kinds is not a way around them** (review A1). Its operations over a kind's row
   record the kind's permission with `onRowKind` (its `label` is the line `project access`, `ACCESS.md` and Studio
   print), so `nobody: [image.delete]` is true of what ACCESS-2 checks. There is
   no interim generation error for "the base's action is granted and the kind's is not": that is a policy the
   requirement makes hold ("admins remove uploads; nobody removes an image"), and nothing is checked anywhere until
   ACCESS-2, so an error would refuse a correct config and close no hole.
9. **A context grant covers exactly the entities in the context** (reviews A3, adherence 6). The base step applies to a
   grant on the base entity only. Otherwise a kind filed under a context whose flag is off would be granted by a
   grant on another context, breaking that context's "a grant lists its entities".
10. **No `access:` block fails `--check`** (it was "coverage is not checked", a compatibility reason). With
    permissions and no block, nothing is granted, which is what coverage exists to say.
11. **A `contexts:` entry no entity is in is a warning** (`unused`). A typo'd context name otherwise gave a grant that
    covered nothing and said nothing. It is a warning, not an error, because the scaffold's `work` is empty until the
    first entity is in it.
12. **Inherited base-class methods are listed as not gated** (review A2). They were skipped because they are not
    emitted, so a `writes: false` entity's `BaseService.create` was silently missing.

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
- **`ISSUE_RULES.coverage` becomes `error`**, in the same change that turns the check on.
- **The check reads `requires[]`**, including `onRowKind` (the row's discriminator against the kind's value, on the
  row a base operation read or is about to change). **ACCESS-2 must enforce the per-kind requirement, and a
  conformance test must hold it**: on the access fixture, an admin deleting an image through its base
  (`DeleteAssetUseCase` on a row whose `kind` is `image`) is refused for want of `image.delete`, while deleting an
  upload the same way succeeds. Until that test exists, "`image.delete`: nobody" is true of the requirements and of
  nothing that runs.

## Follow-ups (left from the review, each with its reason)

- **The Studio demo's entities are in no context**, so its Access tab shows 12 coverage warnings and `work` as
  reaching nothing. Putting them in `context: work` moves their module folders and regenerates the demo's surface
  fixtures, which LAYER-1 (#1004, stacked on this branch) also regenerates: done after it lands, to keep the rebase
  clean. A new project started from init's README example has no warning today.
- **ADR-049 §4 still says generation fails on an ungranted permission and that `writes: false` gives no write
  permission.** The ADR is on its own branch (#1002); its note that coverage warns until ACCESS-2, and the three
  `writes: false` exceptions, go in there.
- **`permissions.ts` does not list the ungated methods.** It is the data app code imports; the three printers people
  read list them.

## Where the code differed from the plan

- "`writes: false` gives no write permissions because it gives no write methods" is not what the code does:
  `BaseService` still has `create` / `update` / `delete`, listed as `inherited`. What goes is the write **use cases**.
  The catalog reads use cases and emitted service methods, so the result is what ADR-049 states.
- The plan's `ACTIONS` rows list kinds (`get`, `page`, `search`, plain `create` / `update` / `delete`) that LAYER-2
  and LAYER-3 add. Today's rows list today's kinds. LAYER-1 deleted `relation_one` and `relation_many`, and
  removed them from the `read` row. LAYER-2 added `get`, `page` and `search` to it (each entity's `read` gates two
  more operations, three with a search).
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
- **A grant limited to some of the rows.** `Tick.levels` lists the levels a grant covers, one value today (`tenant`,
  ACCESS-2a). A grant line is a strict object, so `rows:` is an added key.
- **The check in every service** (ACCESS-2c). `Access` and the step that reads `ROLE_GRANTS` and `DEFAULT_ROLE` are
  ACCESS-2a's. `catalog.requirements` is what the service template prints `require(…)` from.
- **Identity's `ROLE_RIGHTS`** (ACCESS-3) becomes `permissions: [manage_members, manage_owners]` on `workspace.yaml`:
  declared actions already work.

## Gates

| Gate | What holds ACCESS-1 |
|---|---|
| `just test-unit` | `access/actions.test.ts` (every kind placed, one row per use case kind, the nine effects, `onKindRows` inside `gates` and pinned); `derived/access/catalog.test.ts` (what exists and why, parts, chains, a base that does not grant its kinds, a junction's methods on its parents, `writes: false` exceptions, what is not gated); `derived/access/table.test.ts` (every rule and every refusal, by message; chain labels; coverage states; the context rule; no `access:` block); `derived/access/access-golden.test.ts`; `cli/project-access.test.ts` (the command, `--check`, `--json`, `regenerateAccess`); `cli/access-post-step.test.ts` (`entity new` and `junction new` at the command level: the exit code, the one warning line, the `--json` `access` report, the dry runs under both wirings); `schema/access-config.test.ts` (the schemas, the scaffold's block, the README example it covers); `emitters/access-printers.test.ts` |
| The access golden (`test/access-golden/`) | Read through the CLI's own loader (`projectAccess`). The derivation with provenance and the printed table for the baseline set and for the access fixture project (`test/fixtures/access/`, which uses every rule, a capability's forwarders included); the fixture's `ACCESS.md` and `permissions.ts` too; and `fixture-with-problems/access.json` (the fixture with two edits) for Studio. It fails on its own subject: a test removes one grant and expects `invoice.delete` named. |
| `just test-baseline` | `permissions.ts` and `ACCESS.md` are in the snapshots, and `permissions.ts` typechecks. No other baseline file changed. |
| `just test-smoke-pattern-stack` | `permissions.ts` compiles in a fresh project; `fixtures-pattern-stack-usage/access-check.ts` holds four `@ts-expect-error`s (an unknown permission, a part's, an undeclared role, a grant outside the granted context). |
| `just test-studio` | `access-view.test.ts` over the access golden's `access.json` files; the e2e's `GET /api/access` step. |
| The editor schemas | `just gen-config-schema`, `just gen-entity-schema`; a unit test fails on drift. |
