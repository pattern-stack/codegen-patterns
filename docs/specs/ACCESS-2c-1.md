# ACCESS-2c-1 — every permission is somebody's

**Status:** built, reviewed, and joined to ACCESS-2b-1 on LAYER-3 and the line (see "Run before the branch is ready" for what ran)
**Depends on:** ADR-049 §4, ACCESS-1 (the catalog and the table), ACCESS-2a (`project init` writes `permissions.ts`), ACCESS-2b-1 (what the app's own
work needs)
**Next:** ACCESS-2c-2 (every service asks). **The two are released together, never one alone.**

## What this step does

ACCESS-2c-2 makes a service refuse whoever wasn't granted the permission. So before it, everybody's table has to be written, and has to be true.

- **A permission no role is granted stops generation**, before a file is written, and the message prints the lines that fix it.
- **The table says nothing that isn't so.** Some declarations it accepts today promise a protection no check would give. They are refused, or closed.

**This step alone makes no service ask, and changes no HTTP answer.** ACCESS-2c-2 does. An app that had only this step would have to write its table
while nothing reads it. That is why it isn't released alone.

## What it needs under it

| | |
|---|---|
| **To be built** | ACCESS-2b-1 and what that stands on, LAYER-3 among it: an app told to turn `events.multi_tenant` on has to be able to save. Nothing here touches a service, a use case, a surface or a command, so none of LAYER-3b, 4, 5 and 5b, and not ACCESS-2b-2 |
| **To be released** | ACCESS-2c-2 |

What the layer steps change when they meet it: LAYER-3b takes permissions out of the catalog, and LAYER-5 turns `ACTIONS`' lists of use cases into
lists of service methods. This step edits one entry of that table (`upsert_own`, below).

## Coverage is an error

`ISSUE_RULES.coverage` becomes `error`. An undeclared `system` role shares the row (ACCESS-2b-1), so it stops generation too. `unused` stays a
warning.

**So is an app with tenants whose events don't say whose they are** (ACCESS-2b-1's other problem, `unnamed_tenant`, a row of its own). A handler or a
triggered job that reads a tenant's row then fails, with nobody there to see it. It could only become an error on LAYER-3: before that, a generated
write named no tenant for its event, and the option made the typed bus refuse it. See "An event says whose it is".

Revised 27 Dec 2026: sync runs follow the same rule (`integration.multi_tenant`). The two are rows of `TENANT_NAMERS`
(`src/derived/access/own-work.ts`), which the problem, the lines to paste and `subsystem install` all read.

**It stops before anything is written.** The pre-flight runs every whole-set step on a dry run (CLI-2), the access step among them. What the step
throws is a rejection like any other, so `entity new`, `junction new`, their dry runs and `entity validate` give one answer. Its text is printed as
written, not cut into bullets: the lines to paste have columns.

- It is over the whole set, also when one entity is generated. A `reference` problem stops there too.
- A definition that doesn't load is still the first thing said, and nothing is written.
- **A set whose table can't be derived is refused, with what is wrong with it**: an include that names nothing, a pattern that isn't there, two edges
  with one name. Going on would write services nobody has decided anything about, beside an old `permissions.ts`.
- Every pre-flight stop says `nothing was written.`, whatever the reason.
- **`entity new <file>` refuses a file outside the entities folder**, as `junction new` does. It would have had a service and routes, and been in no
  table: `drafts/secret.yaml is not an entity file under entities/, so nothing else would know it: not the schema, not the relations, not the access
  table. Move the file there.`
- A storage-only target has no services and no table, so its list of steps has no access step.
- The step after rendering stays, and writes the two files.

So an app that takes this release and runs `entity new --all` is left exactly as it was, with one message.

## What the message says

One issue for each entity, not one for each permission. The terminal says them together, once for each place in the file:

```
access: no role is granted these, so nobody could use them:

  contact.merge
  invoice.read, invoice.create, invoice.update, invoice.delete

Grant them.
In codegen.config.yaml, after line 14, in access.grant_sets.do_the_work.grants:

        - { entity: contact, actions: [merge] }
        - { entity: invoice, actions: [read, create, update, delete] }

The roles member, admin, owner and system then have them. member is the default role, so everybody who signs in does.

Or say that no role has them.
In codegen.config.yaml, line 31 becomes:

  nobody: [image.delete, contact.merge, invoice.read, invoice.create, invoice.update, invoice.delete]
```

### Where the lines go

**Who a list reaches is never read from its name.** For each list, codegen puts the entity's line in, derives the table again, and takes the
difference: what each role has then and hadn't before. So an include, a list two sets share by a YAML anchor, and a base that passes its grants on to
its kinds all count. The place is chosen in this order:

| | |
|---|---|
| 1. | **A list that gives the default role anything loses,** as soon as there is another one that somebody works with: held by a role other than `system`, and naming `create` or `update` on anything. It loses to that one also when that one gives more than was asked for. The default role is who somebody is when nothing is known about them: a `guest`, or identity's `visitor` |
| 2. | A list that gives only what the message lists beats one that gives more. `image` is admin's alone, and a base `asset` goes over it: a line for `asset` in the members' list would hand them every image |
| 3. | The score: how many of the missing actions its lines name, on another entity or a context; then how many of this entity's other permissions they grant (`contact.merge`: whoever changes contacts is the best guess); then how many actions they name at all; then the order in the file |

- The score counts what the lines **name**, not what they reach: in a new project the `work` context is empty, and init's set still names all four.
- **A list only `system` has says nothing about people.** It is chosen when there is no other.
- **With no `default_role`, nobody says who is least known.** Between lists of different roles none is chosen: the lines are printed without a place,
  as when no role is granted anything. The message says why, and names the lists with the roles each one reaches.
- **While `access:` names something that isn't there, no list is chosen** (a `reference` problem at `access.…`: a misspelled `default_role`, set, entity
  or role, an entry of `nobody` that a role is granted). With `default_role: gest`, no list reaches the default role, so the guests' could win. The
  message begins with what to correct (`fix.first`), and says to run the command again.
- When the default role's list is the only one, as in init's config, that is where they go, and the message says that everybody who signs in then has
  them.
- **What this costs:** where the default role does the work and admin has a full list of its own, a new entity goes to admin only. That is the side to
  be wrong on, and the message says it.

**The message is that same difference.** The roles it names are the ones that gain the lines. What a role gets besides is named, with the reason and
the way out:

```
The role member then has them.
member then also has image.read: asset passes its grants on.
To keep a base and its kinds apart, write `access: { grant_children_automatically: false }` on the base first, and run this again.
```

A kind that its base's own line covers gets no line, and the message says so: `They cover clip.read, clip.create too: asset passes its grants on.`

**Without a place, what the lines bring is said of whoever gets them.** It is the table of one role that has these lines and nothing else, so it holds for
every list they can go in:

```
No default_role is named, so codegen can't tell which of these lists they are for:
  access.grant_sets.do_the_work.grants: member and admin have it
  access.grant_sets.manage.grants: admin has it
In codegen.config.yaml, in the grants of a role:

- { entity: asset, actions: [read, create, update, delete] }

Whoever gets them then also has image.read, image.create, image.update, image.delete: asset passes its grants on.
```

**When `nobody` lists what a base's line gives,** the pasted lines contradict it, and generation stops once more. The message says so before it happens:
`access.nobody lists image.read, so generation stops there next, unless you take it out of that list too.` Codegen doesn't take it out itself: somebody
decided it.

**What the app's own work lacks is one more of the same edits**, in both ways, and in an app with no `access:` block beside it: a missing `system`
role (`addToAccessMap`, at the column its neighbours have), and `events.multi_tenant` (below). `system` is given the set `do_the_work` when a role
has it, and nothing otherwise: a set no role has holds what the second way says nobody has. Each way's edits are printed from the last line of the
file up, so a line number is still right when the one before is pasted. When the role gets the set the other lines go into, it is among the roles the
message names.

### One function edits the text

`addToAccessList(source, path, groups)` (`src/cli/shared/access-edit.ts`) reads the file with the YAML parser's own ranges and returns what to change
in the text: `{ line, replaces, lines }`. The installs apply it. The message prints it. So what a person pastes is what codegen would have written.

| The list is | The edit |
|---|---|
| One item to a line | New lines after the last item, at the column its dashes have |
| On one line (`grants: [do_the_work]`), or empty | That line again, with the items in it and its comment kept |
| Not there | The key, at its neighbours' column, and its items |

Nothing else in the file moves, comments and line endings included. (A file with Windows line endings and none at its end keeps both: the line that was
last gets one, and the new last has none.) A parent written on one line (`access: { … }`) is the case it doesn't edit: the
message then prints the items and names the place, without a line number, and an install says them instead of writing.

**A list that is only an alias has no line to add to** (`grants: *all`), so the place is the list its anchor is on (`writtenAt`): the message names that one.

**Two edits never replace the same line.** Each is made from the file as it is, so the second would undo the first. The first keeps its line; for the
other the message names the list and prints the items (`oncePerLine`).

**Where several edits go after one line, the outermost comes first** (`fromTheLastUp`): `nobody:`, then a role, then an item of the last role's list.
Each one pasted after it lands above. The message and the installs use the one order.

The edits are data (`ProjectAccess.fix`: the file, what is ungranted, both ways, the commands to run after them, the message's own text), one object
beside the issues and not one in each: two entities' lines can meet on one line of the file. `project access --json` has it, a stopped run's `--json`
has it on the rejection (`failed[].fix`), and Studio's Access tab shows its text.

### An app with no `access:` block

It gets a whole one. The function that prints `project init`'s block prints it, with one line for each entity in place of the `work` context:

```
access: this app says nowhere who can do what, and its services are about to ask.

Paste this at the end of codegen.config.yaml. It lets everybody who is signed in do what they could do before, which is
everything, but for what identity brought (under nobody, at the end). Then take away what they shouldn't have.

access:
  default_role: member
  grant_sets:
    do_the_work:
      about: Read and change everything.
      grants:
        - { entity: account, actions: [read, create, update, delete] }
        - { entity: contact, actions: [read, create, update, delete, merge] }
  roles:
    member: …
  # Identity's own operations don't need these. A sign-in that adds people through UserService needs user.read (it
  # looks them up first) and user.create: take those two out of this list, and grant them to the role system.
  nobody: [user.read, user.create, user.update, user.delete, workspace.read, membership.read]
```

**It leaves `contexts:` out when the config has one**: a second would break the file. The words "but for what … brought" are there when the block
lists something under `nobody`.

**What an install brought isn't granted.** `user` belongs to no tenant, so `user.read` for a member would show them every workspace's people.

### An event says whose it is

```
access: task belongs to a tenant, and this app's events don't say whose they are, so a handler or a triggered job that reads one fails, and its event is
not handled again. Turn it on, then run `codegen subsystem install events --force`; on the Drizzle backend, migrate too: domain_events gains tenant_id.
From then on, an event published with nobody asking and no tenant named (a webhook, a script) is refused: docs/CONSUMER-SETUP.md, "To the release where
every permission is somebody's".

In codegen.config.yaml, line 41 becomes:

  multi_tenant: true
```

- **It edits the `events:` block that is there** (`setInBlock`): the value on its line, the key in the block, or the block when there is none. Never a
  second one. A block that is an anchor's copy isn't edited, and the message names the key.
- **With `runtime: vendored` there is a second half:** the project has its own copy of the table, with a `tenant_id` only when the option was on at
  the install, so the message says to run that install again, and `fix.then` has the command for a harness. The packaged table always has the column.
- **No install leaves a config generation refuses.** `subsystem install events` writes `multi_tenant: true` in a project that has tenants (an entity
  is `tenant_scoped`, or identity is installed), and the column with it, from one answer (`hasTenants`). A block that is there is kept, as before;
  `--force-config` asks the project again. `install identity` turns the option on in an app that has events, and writes that app's table again.

## `project init`, then the first entity

- An entity that says `context: work`, as init's README example does, is covered.
- **An entity in no context is stopped, with the message above.** Init's grants don't cover it. Who may use a new entity is the decision this rule
  exists for, and it is one line.
- `project init` over a project that already has entities still writes `permissions.ts`: the file is true without the grants, and the composition
  imports it. `entity new`, its next step, stops with the message.

## An install brings its entities' lines

One table, `INSTALLED_ENTITIES` (`src/derived/access/installed-entities.ts`), says what each install adds and what to tell its author. The installs,
the block above and the message read it.

| Install | Its entities | The note |
|---|---|---|
| `identity` | `user`, `workspace`, `membership` | As in the block above |
| `auth-integrations` | `connection` | `The connection store doesn't need this. A page that lists somebody's own accounts does: take connection.read out of this list, and grant it to whoever uses that page.` |

**An install is known by one rule in both runtime modes** (`isSubsystemInstalled`): the config's `subsystems.install` in package mode, the copied files
in vendored mode. The connections starter is the app's own files in either, so its files say it is there in package mode too.

After writing the YAML, each install derives the access table and puts whatever is ungranted **on its own entities** under `access.nobody`, through
the one edit above. The permission names are derived, never listed. A second install adds nothing, and a dry run says what it would list. With no
`access:` block it writes none, and the next `entity new` asks for the whole of it. ACCESS-3 replaces identity's lines with grants and `visitor`.

**The starter's `connection` has one permission, `connection.read`.** It has no routes, no commands and no generated writes (USER-1: a column of
ciphertext never leaves the app, and generation refuses an older copy that is open), so there is nothing else for a role to hold.

## What the table must not promise

### A part's own `read`

A part may take a built-in action back from its owner. Not `read`: a part is read with its owner's permission. An invoice's `detailed` has its notes in
full, and `detailed` is what `GET /invoices/:id` sends. In the review's run, `permissions: [read]` on `invoice_note` with `nobody: [invoice_note.read]` printed "nobody", and every
reader of an invoice got the notes. It is refused, as a `reference` problem:

```
entity invoice_note: permissions[0]: invoice_note is a part, read with the permission of its invoice. Only a log (insert_only) or a version can have a read permission
of its own. Make it an entity of its own, or drop the line.
```

**A version and a part that is `insert_only` can have one**, as ACCESS-1 had it. Their owner's read leaves them out, because both only grow
(VERSION-1), so the permission protects them: an audit log only an admin reads. An include that names one still shows it, and the table says so
(`comesWithOwner`, `src/schema/parts.ts`).

`create`, `update` and `delete` stay: only the part's own service does those. ACCESS-1's rule for a part's own `read` goes.

### A capability's forwarder

`forwarderMethods: ['findByRole']` becomes `[{ name: 'findByRole', action: 'read' }]`, for library and app-defined capabilities, and the catalog gates
each one by its action. The action is one of the four built-in ones, because a capability doesn't know which entity it will be on. A name without one
is refused when the pattern file loads:

```
capability 'Ladder' (src/patterns/ladder.pattern.ts): forwarderMethods[0] 'rungs' says no action. Write { name: 'rungs', action: read | create | update | delete }.
```

An entity with `generate: { writes: false }` gets no forwarder whose action writes, and one that is `insert_only` none that changes a row that is
there.

### A base that doesn't pass a grant on to its kinds

`asset` says `grant_children_automatically: false`, and `nobody: [image.read]` or `[image.delete]`. The operations that reach an image through its
base ask for the image's permission (ACCESS-1), from ACCESS-2c-2. These get round that, and are closed here:

| The way round | Closed by |
|---|---|
| `api.includes: { find_by_id: { paths: [image] } }` on `asset` is accepted, and `GET /assets/:id?include=image` would send the whole image | Refused, beside the refusal for `api: false`: `asset.api.includes.find_by_id: 'image' reads the image itself, and asset doesn't pass a grant on to its kinds. Read it through image's own routes, or drop the path`. A path through another entity (`asset.image`) is refused too |
| `default: image` on the kind column. An input that names no kind passes "a kind with a child is created through the child", and Postgres fills in `image`: the base's create leaves an image with no row of its own, and its natural-key upsert changes one | The default is refused for a kind that has a table: `asset: kind has the default 'image', a kind with a table of its own. Leave the default out, or name a kind that has none`. On every base: an orphan is wrong whatever the grants |
| A sync's upsert (`integrationUpsertOne`) writes the kind it is sent, on a new row and on an existing one, and never asks | It asks `assertBaseOnlyKind` first, as the base's create and upsert do. A record that comes back as another kind is a `KindMismatchError` (UPSERT-1) |

With those closed, a base's own `upsertByNaturalKey` never reaches a kind's row: it refuses a kind that has a child, and a key held by another kind is
a `KindMismatchError`. `upsert_own` leaves `ACTIONS.update.onKindRows`, which asked for something that can't happen.

The access fixture's comment says an image is "only ever removed by the storage sweep". A sweep is a job, a job runs as `system`, and `nobody` means
`system` too. It becomes: no role may remove an image, and neither may the app's own jobs.

### Rows that are only ever added

`insert_only: true` (VERSION-1, part 2) takes an entity's update and delete away. Its `upsertByNaturalKey` stays, and never changes a row: it adds
one, or returns the one that is there. Gated by `create` and `update` like any other, it would give the entity an `update` permission no operation
uses, and generation would stop until somebody was granted it.

- **Its upsert is a service method kind of its own, `upsert_add`,** which the `create` row of `ACTIONS` gates and `update` doesn't. The method
  ACCESS-2c-2 prints then asks for `create` only. The repository's method keeps its kind.
- **`update` still exists where something is changed under the row**: a part that isn't `insert_only`, or a link. It gates that, and the table names
  it.
- **With LAYER-3b**, the declared `update` and `delete` follow `changesDisabledBy` too, or the two permissions come back through them.

### The operations on a version

`publish`, `freeze`, `goLive`, `withdraw`, `retire`, `draftFrom` and `lockDraft` are one kind, `version_operation`, in the `update` row. A version is
a part, so each checks its owner's `update`; a version that names `update` itself has its own, for editing a draft and publishing it alike.
`ACCESS.md` lists each beside the permission that covers it.

**An action named like a generated operation is refused**, on any entity. `permissions: [publish]` on a version would be a row in the table, granted
to whoever may publish, and `publish()` would go on asking for the owner's `update`:

```
entity price_list_version: permissions[0]: codegen generates publish() for price_list_version, and it checks price_list.update, so a permission 'publish' would
check nothing. Name an action of your own, or drop the line.
```

### What has no permission

Everything a caller can run is an entity's operation, or it is named here with what decides instead, in the same printouts:

```
Has no permission, and what decides instead
  workspace create, workspace list-mine, membership add, membership change-role, membership remove: the caller's role in that workspace (ROLE_RIGHTS)
  describe_entities: whoever is signed in; it names entities and fields, and no row
```

`OUTSIDE_ACTIONS` (`src/cli/shared/outside-actions.ts`) has a row for every subsystem and every way in, `null` when it adds nothing: `tsc` refuses a
new one that doesn't say. REST, tRPC and MCP add nothing of their own but MCP's `describe_entities`. Every other call of theirs runs an entity's
command, and so its service. An app's own routes and `mayJoin` are its own to check.

### What a read also shows

`invoice.read` shows more than invoices. **The check is on the entity that was asked for.** ADR-049 §3 has related data come through the owner's
edges, and the include list is the author's own. But then the table alone misleads, so `ACCESS.md`, `project access` and Studio print the rest beside
it:

```
What a read also shows (the check is on the entity asked for)
  asset.read
    image: asset's own columns of each
  invoice.read
    account: the account, as a reference
    contact: ?include=contact
    clerk can't read contact, and sees it here

Live feeds and what opens each (for every row of the workspace: a grant for some of them opens none)
  contacts: contact.read
```

| Derived from | |
|---|---|
| The relationships and roles | An entity's references and a single role's actor, its parts' too. A part itself has its owner's permission, so it isn't listed, unless it has a `read` of its own |
| `eav: true` | Its custom fields, which are rows of the value table |
| `api.includes` | What a caller may ask for |
| The junctions | What a parent's list of links shows |
| `access.grant_children_automatically: false` | A base's own columns of its kinds' rows |
| The sync derivation (SYNC-1) | The live feeds, each with the permissions that read it: a link's is either end's. No service runs for a feed, so it asks for itself (ACCESS-2c-2) |

The last line under an entry is printed when some role holds the one permission and not the other. `ProjectAccess.alsoShown` and `feeds` are the data.

## Gates

Each new gate is broken once in the build, and what it named is recorded here.

| # | Gate | What it holds | It fails when |
|---|---|---|---|
| 1 | **`access-fix.test.ts`** (new). For each config, each way, the test reads the printed message, puts the lines into the text where it says, and derives the project again | Over: init's config; `nobody` there already, as a block, on one line and empty; `grants` on one line; dashes at the key's column, and further in; Windows line endings; a declared action; two entities; `default_role: guest`; no `access:` block, with and without identity installed, and with a `contexts:` of its own; a list whose last item starts with an anchor or a comment; the `system` role alone, beside an ungranted entity, and with no `nobody:` yet; `events.multi_tenant` in an `events:` block written five ways, beside all of that, and with no `access:` block. **Twenty-two shapes of who has what** (a tie, its order swapped, an include, a shared anchor, a base over a granted kind, a context, a part, several entities at once): the roles and permissions the message names are exactly the table's difference after pasting. No place: the reason, and the lines put in each list in turn. A misspelled name first. A kind under `nobody`, both ways out. Every comment is still there. The roles named are the ones the table then ticks | The YAML doesn't parse, lands elsewhere, or doesn't clear the problem |
| 1b | **`access-fix-random.test.ts`** (new). 160 configs, each made from its number: shared anchors, includes, sets no role uses, contexts, bases, parts, `nobody`, no default role, a misspelled name, both line endings | The same comparison: what the message's words say is the table's difference after pasting, and it generates, or stops where the message said. Where no list is named, the lines go into every list in turn. The last test counts the cases that came up | A right the message didn't name, or a case the generator stopped making |
| 2 | `access-post-step.test.ts`, rewritten | A stopped `entity new`, for the set and for one entity, and a stopped `junction new` leave the tree byte for byte as it was, and their `--json` has the fix. So do three sets whose table can't be derived, real run and dry run, and a file outside the entities folder. A definition that doesn't load is said instead. A SQLite project generates | A file is written, or the wrong thing is said first |
| 3 | **`install-access.test.ts`** (new) | Each install alone, both, twice, and into a config with grants of its own: nothing stops `entity new` straight after, no permission of theirs is granted to a role, and the note is said. Following the note to the letter clears it, and a dry run says what it would list. In `subsystem.test.ts`: `events` into a project with tenants and without, then `--force` and `--force-config`; `identity` into an app with events, vendored and packaged, dry run and twice | An install leaves a project that can't generate, or a table without the column its config says |
| 4 | `catalog.test.ts`, `actions.test.ts`, `registry.test.ts`, `prompt-extension.test.ts` | A part's `read` is refused and its `delete` isn't. A forwarder's action gates it, and one without is refused. `writes: false` drops a writing forwarder, and `insert_only` one that changes a row. An upsert of rows that are only added is `upsert_add` and asks for `create`. Each version operation checks the owner's `update`, or the version's own; an action named like one is refused. A version's and a log's own `read` is theirs | |
| 5 | `build-includes.test.ts`, `validate-inheritance.test.ts` | A path to a kind is refused directly and through a neighbour, and accepted when the base passes its grants on. A default on the kind column is refused only for a kind that has a table | |
| 6 | `integrated-entity-repository.spec.ts` | A sync's upsert on a base: a kind that has a table is refused before a statement, a base-only kind is written | An orphan is written |
| 7 | **`also-shown.test.ts`** (new), and the access goldens | Each way a read shows another entity, the role that sees more than it may read, the feeds, both printers | |
| 8 | **`outside-actions.test.ts`** (new), and `tsc` | What has no permission is what the project installed and generates. A subsystem or a way in without a row doesn't compile | |
| 9 | Every smoke, by `grantEverything` | The first `entity new` passes on what `project access --json` printed | The printed fix doesn't fix it |

## The harness

Eleven scripts generate a project, and passed on the warning. Each calls `grantEverything(dir)` (`test/_grant-everything.ts`) before its first `entity
new`: it runs `project access --json`, applies the edits that prints and runs what it says to run after. So every smoke also proves the message. Unit
tests that generate a project use the same helper.

- The pattern-stack smoke keeps its grant on `billing`. The crm context's permissions go under `nobody`, because `access-check.ts` is refused one of
  them.
- The Studio demo grants its entities by name, by `addToAccessList`. No module folder moves.

## What an app has to change

1. **A capability of your own**: give each forwarder an action. The pattern file is refused until you do.
2. **Run `codegen entity new --all`.** It writes nothing, and prints what to paste.
3. **Take `read` out of the `permissions:` of a part that comes with its owner**, an action named like a generated operation too, a path to a kind out
   of `api.includes`, and a `default:` off a base's kind column, when it names a kind with a table. Each is refused by name.
4. **A sync that writes to a base now fails on a record whose kind has a table of its own**, when it runs: the message is the base's create's own.
   Nothing says so before. A kind can't have a sync of its own yet (RFC-0006, S7), so the app leaves those records out, or its sink writes them
   through the kind's service.
5. **An entity file outside the entities folder** is refused. Move it there.
6. **An app with tenants and events turns `events.multi_tenant` on.** With its own copy of the table, it runs the events install again and migrates:
   `domain_events` gains `tenant_id`, and the bus writes it on every event.

`CONSUMER-SETUP.md` has the same list for the person who upgrades, and the README names it.

## Decisions

| # | Decision | Alternative | To flip |
|---|---|---|---|
| 1 | The default role's list loses to any other that somebody works with | It counts when it names every action that writes, or gives no more than was asked for. Each gave guests a new entity in review | One condition |
| 2 | Init's grants don't cover an entity in no context | They cover everything that isn't in another context | A third kind of grant line, and every new entity open to every member without a word |
| 3 | What an install brings goes under `nobody` | Grant it to `member` | One line each, and every workspace's people are readable |
| 4 | The message has two ways, not `context: work` as a third | Print it for an entity with no files yet | A generated entity's folder moves, its old files stay, and a declared action is still ungranted (ran in review) |
| 5 | A part's own `read` is refused, unless it is a log or a version | Leave such a part out of its owner's shapes | The shapes, the DTOs and the include rules |
| 6 | An include asks for no second permission, and is printed | Refuse one the caller can't read | The include tree walked to entities in each surface, and a rule for the default references |
| 7 | Generation asks for the option alone, and says the rest | Stop until the vendored table has `tenant_id`. Handlers don't need it (the tenant is in the event's metadata too); reading one tenant's events from the log does | One check of that file |
| 8 | A permission `publish` on a version is refused | It gates `publish()`, and each version operation gets a kind of its own | Seven kinds in `ACTIONS`, or an action on the method as a capability's forwarder has |

## Where the code disagrees with the plan

1. **"The generation error comes in the change that turns the check on"** (ADR-049 §4). It comes one slice earlier, in the same release. The ADR gets
   a dated note.
2. **ACCESS-1 has one issue for each permission**, and a `context:` line as a second way.
3. **ACCESS-1's requirement on a base's upsert** never applied, except through the default this step refuses.
4. **ACCESS-1 says a base's `get` and `page` "return its own columns only".** Its includes don't. The HTTP half is closed here, the service half in
   ACCESS-2c-2.
5. **`printError` cut every message at 500 characters** (ADR-016), and the rest was to be had by a `--verbose` nobody built. The lines to paste
   stopped at their second comment. An error is printed whole; the ADR has a note.

## Run before the branch is ready

Typecheck, the unit suite, and `just test-smoke`, again once ACCESS-2b-1's last head is merged in. **Left to CI:** every other recipe. That includes
every harness this step changed but that one: `test-smoke-frontend`, `-capability`, `-subsystems`, `-junction`, `-junction-cross-domain`,
`-relationship`, `-pattern-stack`, `-hono`, `-integration`, `test-junction`, `test-integration`, `test-studio` with its end-to-end run, and
`test-post-publish`.

## Docs changed in the same branch

A dated note in ADR-049 §4 (the slice, a part's `read`, what a read also shows). `ACCESS-1.md` (what each command does with a problem, a part's own
actions, `onKindRows`, the messages, the forwarders). `ADR-041`'s `forwarderMethods`. The README and
`CONSUMER-SETUP.md`: the message, what an app has to change. `yaml-reference.md`, the consumer skills for entities, codegen and subsystems, the repo's
codegen skill, and the two starters' READMEs.

## Left

- **For ACCESS-2c-2:** the check; the base's service reads, whose `with` still takes a kind; the starter's store and facade; a sign-in run with what
  the install's note says.
- **A cascade** (`on_delete: cascade`) removes rows whoever may delete those rows. The printed table doesn't say so.
- **The live feeds** were printed, not guarded, in this step. ACCESS-2c-2 made each feed ask for its `permissions` (`openFeed`).
- **In-process code that goes through another entity's `with`** can reach a kind. The include list can't.
