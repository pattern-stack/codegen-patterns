# ACCESS-2c-2 — every service asks

**Status:** built, with all its gates: every service's lines, the bases, the kinds, the links, the starter's facade, the live feeds, and the app nobody can
sign in to.
**Depends on:** ADR-049 §4 and §5, ACCESS-2c-1 (every permission is somebody's), ACCESS-2a (`Access`, `grantedLevels`), ACCESS-2b-1 and 2b-2 (every
way in has an actor), LAYER-3b (a generated service declares its own writes). Not LAYER-4, 5 or 5b: each use case calls only its own service today.
**Next:** ACCESS-3 (identity on the catalog, `visitor`)

## What this step does

The first line of every public method of a generated service asks for its permission:

```ts
async create(input: CreateInput<ContactRepository>, tx?: DrizzleTx): Promise<Contact> {
  this.access.require('contact.create');
  return this.createRow(input, tx);
}
```

**This is the step that turns access on.** Before it, a service answers whoever the app's sign-in lets through. After it, a service answers only what
the app's `access:` block grants. ACCESS-2c-1 made everybody write that block. The two are released together, and an app is guarded whole or not at
all.

## The rule

> A public method of a service asks for a permission before it writes anything, and before it reads anything unless the permission depends on a row.

A repository asks nothing. It decides which rows (ADR-049 §5), and that stays where it is.

**Where the permission's name comes from.** The catalog's requirements, and nothing else. Today `derivePermissionCatalog` resolves them for the whole
set. Its rules read only the definitions, so they move to one function that the catalog and a service's render both call:
`requirementsFor(definitions)`. It returns the junctions' methods too. The templates print; a test holds the rendered lines to it.

| The method | Asks for |
|---|---|
| A read | `contact.read`. A part: its owner's, `invoice.read` |
| `create`, `update`, `delete` | `contact.create`, … A part: `invoice.update` |
| `upsertByNaturalKey` | Both `create` and `update`: two lines. On an `insert_only` entity, `create` alone (`ACCESS-2c-1.md`) |
| A part that names `create`, `update` or `delete` in `permissions:` | Its own, `invoice_note.delete`. `read` too, on a part its owner's read leaves out (a version, `insert_only`: ACCESS-2c-1) |
| A version's operations (`publish`, `freeze`, `withdraw`, `draftFrom`, …) | `update`; a version is a part, so its owner's |
| `upsertFieldsTransactional`, on a custom-field value table, and `requireFieldsWrite`, which asks the same and writes nothing | `create` and `update`: two lines |
| A capability's forwarder | The action its definition names |
| `draftFrom`, which copies what is under a version | That, and what `create` asks of the version, of each part under it and of each part's kinds: `nobody: [edition.create]` means nobody drafts an edition either. `ACCESS.md` says it, under "Asks for more than one" |
| An operation with custom fields (`findByIdWithFields`, `listWithFields`, a create or update that sends some) | Its own. `FieldValueService` then asks for `field_value.read`, or its `create` and `update`; the catalog lists both. A create or update asks for all of them before its first write (`requireFieldsWrite`): on a bus that isn't part of the transaction (Redis, memory) the record's event would be out before a later refusal |
| A junction's methods on a parent | The parent's `read` or `update` |
| A junction's own service | What the same operation asks through either end's service |

**The generated text.** `declare protected readonly access: RuntimeAccess<AppPermission>` narrows the base's field to the app's permissions, so a name
the catalog doesn't have doesn't compile. Both types are imported under those aliases: an entity may be called `access` or `permission`, and its class
would collide (as `page` would have in LAYER-2). No constructor, module or class-graph edge changes (ACCESS-2a).

**A refusal is a rejected promise.** `require` throws at once. In a method that isn't `async`, that error leaves before there is a promise, and
`service.findById(id).catch(…)` never sees it (ran). So every generated method that returns a promise is `async`. The three LAYER-3b prints, `create`,
`update` and `delete`, aren't yet: they become `async` with their first line, as do the plain forwarders. A capability's forwarder can't be, because
its result may not be a promise. `attempt` catches both (ran).

**It costs a map lookup**: 16 to 25 ns (ran, twice).

### What the base classes still offer

After LAYER-3b the base's public methods are reads only: `findById`, `findByIds`, `list`, `count`, `exists`, and the families' finders. A generated
service declares the first three itself and inherits the rest. So the base needs one fact, and asks for it as a method:

```ts
// BaseService
protected readonly access: Access<string> = new Access<string>();
/** Asks for the permission every read of this entity needs. The first line of every public read, here and in a base of your own. */
protected abstract requireRead(): void;

async count(where?) { this.requireRead(); return this.repository.count(where); }
```

```ts
// contact.service.ts
protected override requireRead(): void {
  this.access.require('contact.read');
}
```

- **`abstract`**, so a class that extends the base by hand and says nothing doesn't compile. It is seen through `WithAnalytics` too (ran: TS2515).
- **A method, not a field**, for two reasons. A junction asks for one of two permissions. And a method is on the prototype, so the base's constructor
  can see that it is missing (ran). Generated code from before this step, on a new runtime, doesn't start:

  ```
  ContactService: this app's generated code is from an older codegen, and this version can't run it. Run `codegen entity new --all`, then `codegen
  junction new --all` if the app has junctions, and start it again. …
  ```
- The other way round (new files on a vendored runtime nobody updated) doesn't compile (ran: TS4113), and run anyway it fails on the first line of
  every method, since that base has no `access`.

**Nothing in between may replace one of them.** A pattern's own service base can override `exists` or a finder, and answer without asking, while
`ACCESS.md` says it is gated (ran in review). The generated constructor already refuses that for the reads and the four writes it declares itself.
It now passes the permission its reads ask for, and two more things are refused at start:

- **A read the library has, on an app's class between it and the generated one.** Which reads those are is asked of the classes: each library base says
  its own (`declareLibraryReads`), so a pattern that forgets to say what it extends hides nothing.
- **A field named like any method the generated service declares** (`publish`, `findAllKinds`, a finder, `requireRead`): it would hide the method, and what
  that asks for.

```
DealService: CrmEntityService.exists replaces a read that asks for deal.read. Give yours its own name and start it with this.requireRead(), or override it on a subclass of DealService.
```

In the catalog a name counts as gated when `Base`, or a library pattern that the entity's pattern extends, lists it. Every generated service extends
`BaseService`, so `count` and `exists` always are. An app pattern that lists a finder the library also has, and doesn't say it extends that pattern,
keeps its own under "Not gated by codegen".

**Rejected: the generated service declares the inherited reads too**, as LAYER-3b did for the writes. It needs an action for every name in every
pattern and two to six more methods on every service, and it leaves a class that extends the base by hand with five public reads that ask nothing, and
no compile error.

### What everybody else must do

| Who | What |
|---|---|
| **A subclass of a generated service** | Its own public method starts with `this.access.require('task.reassign')`, a permission `task.yaml` declares. An override that calls `super` is already covered |
| **…that writes** | Calls `this.updateRow(…)`. Calling `this.update(…)` asks for `task.update` as well, so somebody who may only hand tasks on would be refused |
| **An app's own pattern base** | Its public reads start with `this.requireRead()`. Codegen can't see them, so the names its pattern lists stay under "Not gated by codegen" in `ACCESS.md`, and the helper below finds the ones that don't ask |
| **A service that extends nothing** | `new Access<Permission>()`, as ACCESS-2a's docs show |
| **A use case** | Nothing. Each service it calls asks |

### A method that calls another of its own

`search` calls `page`, and both ask. That is one more lookup, and it can't refuse what the first allowed: a generated method calls only its
repository, or a method that asks for the same permission. A test holds that over the derivation.

### Links

A junction is not an entity and has no permissions. A parent's `attachContact` asks for `account.update` and calls the junction's service, which its
module exports, so anybody can call it. **Each of its methods asks for one of what the same operation asks through either parent**: `ofLink(ends, kind)`
takes the kind of the parent's method (`junction_attach`, `junction_list`) and reads the same rows of `ACTIONS`, so there is no second list. That is
exactly who can do the same through one of the parents, so the second question never refuses what the first allowed. A part's permission is its
owner's, there as here.

`Access` gains `requireAny(permissions)`, on the same reader. Its refusal names them all: `this needs one of the permissions account.update,
contact.update, …`, and carries them as `permissions`. Two sides that resolve to one permission (a self-link, two parts of one owner) print `require`.
`ACCESS.md` has a "Links" section with both lists for each link.

**What a link gives out.** Its list has the other end's rows whole, and asks for one end's `read` alone. So somebody who may read invoices and not
vaults sees the vaults an invoice is linked to: also when `vault` says `api: false`, and when the end is a kind whose base doesn't grant it (`image`:
its own columns, since the child's table is what is read). No route or command returns such a list; in-process code does. It is ACCESS-2c-1's rule for
everything reached through an owner's edge, and it is printed: "What a read also shows" names the other end and the roles that see it no other way, the
link's own `listAssoc` too where the end's service has no list (`expose_on_parent: false`).

## A base is no way round its kinds

`asset` says `grant_children_automatically: false`, and `nobody: [image.delete]`. An admin holds `asset.delete`. Deleting an image through its base
must be refused. **And so it must whenever holding the base's permission doesn't mean holding the kind's**, whatever the flag. The first build looked at
the flag alone, and its review walked round it. One function has the cases, `kindsAskedFor(base)`; the service's lines, `kindOf`, the include rules and
"What a read also shows" all read it:

| The kind is asked for when | Because |
|---|---|
| The base says `grant_children_automatically: false` | A grant on it stays there |
| The base has a context, and the kind isn't in it | `{ context: work }` reaches the base and not the kind |
| The kind is a part | Its permission is its owner's, which no grant on the base gives |
| The base is a part | It has no permission to be granted, and its owner's gives the kind's to nobody |

**A kind of a base that is a part follows that base's owner.** Its row is the base's, so its own service asks what the base's asks: `folder.read` and
`folder.update`. It has no permission of its own, but for an action it names in `permissions:`. When the base also says
`grant_children_automatically: false`, its author tells the kinds apart: each keeps its permission, and its operations ask for both, on its own service
and through the base. A kind that is a part of something else as well asks both owners. **A base that names an action
itself** (`permissions: [delete]` on `document`, a part of a folder) keeps it for its kinds too: a memo's delete asks for `document.delete`, on its own
service as through the base, because it is the same row.

A kind whose permissions the base's operation asks for anyway is left out, so nothing is asked twice.

**What holds it is a sweep, not the list above** (`kinds-asked.test.ts`): every shape of a family (the flag, the contexts, which of the two is a part, an
action kept) crossed with every way to grant (by each entity, one action or all, by context, by a set of an included role). For each it takes what the
resolved table gives the role and what each operation asks, both derived, and looks both ways. It names each of the four when it is taken out.

```ts
// asset.service.ts
async delete(id: string, tx?: DrizzleTx): Promise<void> {
  this.access.require('asset.delete');
  await this.requireForKindOf(id, { image: ['image.delete'] }, tx);
  return this.deleteRow(id, tx);
}
```

| The base's method | Which kind | When |
|---|---|---|
| `delete`, `update` | The row's: `repository.kindOf(id, tx)` | Before the write, on the caller's transaction when there is one |
| `listKind(kind)`, `countKind(kind)` | The argument | Before the read |
| `findAllKinds({ kinds })` | Every kind it was asked for; all of them when it names none | Before the read |
| `findKindById(id)` | The row's | After the read, before it is returned |

- **`kindOf(id, tx?)`** is new, on the repository of such a base only, and only when it has an update or a delete: `select kind … where <the rows a delete matches>`. **No row: the service's
  not-found, there and then.** Going on to the write would let a row that appears between the two statements, a restored image, be written without its
  kind being asked.
- **It takes no lock, because a row's kind can't change.** The repository's `update` refuses the column, neither upsert sets it (a sync's did, until
  ACCESS-2c-1), and for a row with a child the database refuses it. Reading it inside LAYER-3's `findForWrite` would take the weaker lock first and a
  delete's stronger one after, which is the deadlock that step avoided.
- **It is read on the caller's `tx`**, or a row created in the same transaction would look missing, and a pool of one would wait for itself.
- **Refused, not left out.** `findAllKinds()` for somebody who may not see images is a 403 that names `image.read`. They can ask for `{ kinds:
  ['upload'] }`. A list that silently drops rows reads as "there are none".
- **The base's other reads don't take a kind as an include.** `assets.get(id, { with: { image: true } })` returns the whole image, and so do `page`,
  `search`, `list`, `findById`, `findByIds` and the finders. On such a base each takes `AssetInclude & { image?: never }`, the way a child's reads
  already refuse the base's key: in the forwarders' generics, and once in `AssetReadOptions`, which the API reads and their use cases take.
  (`globalThis.Omit<AssetInclude, 'image'>` isn't enough: `{ image: true, tags: true }` compiles against it. Ran.) ACCESS-2c-1 refused the HTTP path.
- **Nor does a read take a version or a log that keeps a `read` of its own** (ACCESS-2c-1). `tasks.get(id, { with: { changes: true } })` is a compile error
  the same way, and so is the owner's `liveVersion`: its author wrote `permissions: [read]` to keep it apart, and its own service gives it. One that the
  owner's `api.includes` lists stays an include, in code as over HTTP, and is printed under "What a read also shows".
- **A capability's own method that updates or deletes is refused on such a base** (`kind_unasked`, an error: `entity new` stops). It would ask for the
  base's permission alone, and codegen can't tell which rows it reaches, so it can't ask for a row's kind. The author writes it on a subclass of the
  service, which reads the kind (`this.repository.kindOf(id)`) and asks. One that adds rows stays, and asks for the base's
  `create`: through `this.create` a base's repository creates no kind that has a table. One that writes by `super.create` or `this.upsertRow` goes past
  that guard, and can write a kind's row on the base's permission alone, so asking for the kind's is then its author's job. One that
  reads stays too, and asks for the base's `read`: the library's (`findByRole`, `participants`) give the base's own columns, and ids. What an app's own gives is its author's to keep to that.
- **A base's parts and links are the base's own.** A note on an asset asks for `asset.update`, also when the asset is an image. Otherwise a part would
  have one permission for each kind of its owner.

## What each answer tells a stranger

The order is: who is asking, then the input, then the permission, then the row.

| Who asks | A malformed request | A row that is there | A row that isn't, or isn't theirs |
|---|---|---|---|
| Nobody, on Hono, and on Nest with `AuthModule` or without: every generated controller has `SignedInGuard` | 401 | 401 | 401 |
| Somebody without the permission | 400 | 403 | 403 |
| Somebody with it | 400 | the answer | 404 |
| `asset.delete` and not `image.delete` | 400 | an upload is deleted; an image is a 403 | 404 |

- **A 403 never says whether a row exists**, except in the last line. That person may delete assets, so they can already tell one id from another.
- **A 400 before the rest shows only the shape of the input**, which the app's OpenAPI document already has. A refused `?include=` is the same: the
  surface resolves it before it calls the service. Checking first would need the check in every surface, which is what ADR-049 rejected.
- **Two requests are answered out of that order.** On Nest a body that isn't JSON is a 400 for nobody too, because the server reads the body before
  any guard. A `sort_by` that names no column is a 403 before it is a 400, because the service looks at it, after it has asked.
- **The 403 names the permission and the caller's own roles** (ACCESS-2a), never who does hold it.

**Signed in, with no workspace named.** With identity, somebody's roles come from their membership, so without a workspace they have none. Today they
get a 400 `workspace_required` from the repository. The check runs first, and would tell them to ask for a role they already have. So the edge step,
which knows whether the app has tenants (ACCESS-2b-1), marks a requester that has a person, no role, and no `tenantId` key (`needsWorkspace`), and
`require` answers that one with the same 400.

- `tenantId: null` is a tenant somebody named (ADR-042), so it isn't marked.
- Once a tenant has been entered, or inside `withAllTenants`, the answer is the 403: naming a workspace wouldn't help there.
- An entity that belongs to no tenant now answers it too.

**No requester at all** is not a stranger: since ACCESS-2b-2 every request has one. It is code nobody gave an actor. It stays a 401
`UnauthorizedError`, as in ACCESS-2a, and says what to do. The handler comes first, because there the caller is a stranger, and `system` would give
them everything the app's own work may do:

```
nobody has said who is asking, and this needs the permission contact.create. In a socket or message handler: access.runAs(await requesterOf(handshake), fn). In a script or a cron, where
nobody is behind it: access.runAs(systemActor(tenantId), fn). In a test: asActor(…).
```

**A write answers with the row, also to somebody who may not read it.** A create, an update, an upsert and a version's operations ask for their own
permission and return the whole row, so a `PATCH` with `{}` reads any row whose id is known. That stays, and is printed: "Who sees a row by writing it",
in `ACCESS.md`, `project access` (`shownByWriting` in `--json`) and Studio, names each role that has the write and not the read (for a part, the
owner's), `system` too, and the operations. On a base whose kinds all have a table, only a role that may write a row
of at least one kind. A delete returns nothing. Not named: a capability's own method, since codegen can't see what it returns, and a link's `attach`, which returns the new link.

```
Who sees a row by writing it (the operation answers with the whole row)
  invoice: clerk has no invoice.read, and gets the whole row back from create, update
```

## Code that acts for the app, not for the person

**Nothing skips the check.** There is no flag, and no actor that holds everything. `system` is no way round either: its grants go only to an actor
`systemActor(…)` made, by a mark a sign-in can't produce, whatever `kind` or role it names (ACCESS-2b-1). Code either calls a service as somebody, or
it is a repository's own caller, by name:

| Code | Acts as | Calls | Asked |
|---|---|---|---|
| A use case over two services | The person | Both services | Twice, each for its own. A refusal in the second throws inside the transaction they share |
| An event handler, a job step, a trigger's `map` | `system` (ACCESS-2b-1) | Services | For what `system` is granted |
| A sign-in that looks somebody up, and adds them | `system` (ACCESS-2b-2) | `UserService` | `user.read` and `user.create`, granted to `system` |
| Anything else in a person's request that is the app's own work | `system`, said out loud: `access.runAs(systemActor(tenantId), fn)` | Services | The same |
| **An integration run's sink** | `system` | The entity's repository | Nothing. ADR-049 names this gap; sinks move to the service after these steps |
| **The connection store** (a token refresh, the OAuth callback) | Whoever the request is | The connection's repository, on both targets | Nothing. See below |
| **Identity's lookups and workspace operations** | `system`; the person | Their repositories | `ROLE_RIGHTS`, until ACCESS-3 |
| **A junction's service** | The person | Both ends' repositories | Its own check, above |

**The connection store takes the repository on both targets** (LAYER-3b), so a token refreshed in the middle of a person's request asks that person
for nothing.

Two of the starter's facade methods are a person's: `listByUser` and `disconnect`. The store goes past the generated service, so the facade asks
itself, on both targets: `connection.read` and `connection.disconnect`. The second is an action `connection.yaml` declares, because its service has no
writes and so no `connection.update`; and whoever may look at accounts may not therefore end one. The other three act for the app, and their comments
say so. **Whose accounts the two reach is the rows' question, not theirs**: `connection` is `user_tracking`, so the caller's own, and a colleague's only
where the app gave the caller `'org'` or `'superuser'` scope. The install's note says it.

## Events that don't say whose they are

An app with tenants whose events don't say whose they are is stopped, with the line that turns `events.multi_tenant` on. That was planned here and came
with ACCESS-2c-1, whose spec has it.

## An app nobody can sign in to

After this step every generated route needs a permission, and nobody holds any. So an app with routes and no sign-in would answer 401 to everything. **On neither target does it start.** There is one check, `refuseToServeNobody(signInIsBound, served, words)` in `runtime/requester.ts`, with one message; each target says when it runs and how its sign-in is bound.

| | Who calls it | When | What counts as a sign-in |
|---|---|---|---|
| Nest | `AccessModule.configure()` | Nest runs it for a server alone, inside `init()` / `listen()` and before any `onModuleInit`. A worker or a script (`createApplicationContext`) has no server and starts | An `IUserContext` under `AUTH_USER_CONTEXT`, wherever it is bound, that Nest keeps one instance of |
| Hono | `createApp`'s first line, `assertSignIn(options?.requester, …)`, before the check of its address (HONO-2) | When the app is made | A `requester` in the options. With identity the port is the composition's, so the line isn't printed |

**What is served is the generator's to say** (`Served`: `routed`, `feeds`). Nest (`barrel-generator.ts`, into `AccessModule.forRoot`): each entity with REST routes; a junction has no controller, so it isn't listed. Hono (`emit-composition.ts`, into `<generated>/http.ts`): each entity with a way in that the project generates. Both: the names in `FEEDS`, when something syncs. With none of these the app starts. Its own routes don't count.

On Nest, for example:

```
nobody can sign in to this app, so every route of account, contact and invoice would answer 401. Bind an IUserContext under AUTH_USER_CONTEXT in AppModule's providers. A middleware of your own is not one: let the IUserContext read the same session or token. Is it for everybody? Declare a role 'public' under access.roles in codegen.config.yaml, with what a stranger may do, and bind one whose resolveRequester answers { roles: ['public'] }. Examples, and a sign-in for development, are in CONSUMER-SETUP.md, 'An app nobody can sign in to'.
```

Past four names it says the first three and how many more. An app that serves only live feeds isn't asked "Is it for everybody?": a role `public` opens no feed.

**On Nest, a sign-in must be an ordinary singleton.** The boundary asks it outside any request scope. For one that is request-scoped or transient, `ModuleRef.get` throws; for one that only injects something request-scoped, it answers an object whose constructor never ran, and everybody would get a 401. So `AccessModule` first asks Nest for its scope (`ModuleRef.introspect`), and with any but the default no server starts, whatever it serves: who binds a sign-in wants it asked, and the app's own guarded routes would be closed too. The error has the same first sentence (without the list, when nothing generated is served), then what is wrong with the one it bound and what to do (`nobodyCanSignIn`). An app that serves nothing which needs somebody and binds none starts, as above. A worker starts, and `REQUESTER_OF` throws the reason there.

**`main.ts` has no line for it on Nest.** ACCESS-2b-2's `assertSignIn(app)` is gone, from the scaffold and from `project upgrade-auth`: the module asks, so an app can't leave it out. On Hono `noRequesterStep` and its list of the entities whose rows depend on who is asking (WAYS-1) are gone too: `requesterStep(null, access)` refuses everybody.

**An app that is public on purpose** says so as a role: a sign-in that answers `{ roles: ['public'] }`, and a role `public` in the block with what everybody may do. It is printed in the table like any other. A stranger is then somebody to every guard, so a route of the app's own asks for a permission. `public` is no person, so a live feed is still a 401.

A pattern-stack app with no HTTP gets a first line that works: the scaffolded `run(app)` shows its call inside
`app.system('access').runAs(systemActor(null), …)`.

## The gates

**One helper, for codegen's own gates and for apps**, in `runtime/access/testing.ts`:

```ts
/** Calls each method as somebody who holds nothing, and throws naming every one that did anything but refuse. */
export async function assertEveryMethodAsks<S extends object>(service: S, calls: Calls<S>): Promise<void>;
/** One row for each public method of S, with arguments for it. */
export type Calls<S> = { readonly [K in PublicMethods<S>]: readonly unknown[] };
/** A repository or a port that throws when it is touched. */
export function untouched<T extends object>(name: string): T;
```

A program can't tell a private method from a public one when it runs, so the type does it: `keyof S` has the public ones only, and a method without a
row doesn't compile. `PublicMethods` leaves out what is typed `any`, or every service would owe a row for `analytics` (both ran). Over `untouched`
parts, a method that reads before it asks fails by name. One that has to read first gets a stub from its author.

Each new gate is broken once in the build, and what it named is recorded here.

| # | Gate | What it holds | It fails when |
|---|---|---|---|
| 1 | **`access-lines.test.ts`**: every service of the render matrix, the baseline and the access fixture, both wirings, and the two link templates, parsed | The first statements of each public method are exactly what `requirementsFor` says, nothing asks later, and every method that returns a promise is `async`. The links' services are also called: without either permission refused, with one of the two let past | A template drops, reorders or misnames a line; a new kind has none |
| 2 | **`every-method-asks.test.ts`**: the baseline's services over `untouched` repositories, their methods from the derivation, `count`, `exists` and the finders included. The number run is the number derived | Holding nothing: refused, naming its permission. Holding every permission **but** its own: refused. Holding **only** its own: the repository is reached | A check asks for the wrong permission; something else stopped the call |
| 3 | The same file, by `assertEveryMethodAsks`: one small subclass of each service base the library has. A generated junction's service, in the access smoke | Every public method of each, the inherited ones and Metadata's three finders among them. A base with no subclass here fails | A hand-written base method, or a junction's, asks nothing |
| 4 | **`asks-check.ts`**, in the access smoke: the app's own `COMMANDS`, over its composition. LAYER-5b adds Nest's | Each outcome is `forbidden`, with `code: not_granted` and the permission its method needs; holding that alone, it gets past. Every command has a row, the workspace operations left out by name | A command never reaches the check, or is stopped by its input |
| 5 | **Over HTTP, both targets** (`run-parity-hono.ts`, `fixtures-hono-parity/refusals.ts`). Ann writes the rows as an owner. Then every route in `/docs-json` once (57), with a valid request, as somebody in her workspace who holds nothing: with a role that grants nothing, and with no role. Which permission a route needs is written in the gate by hand | A 403 whose body names that route's permission, the same bytes on both. After each request every table has the rows it had. Ann then sends the same 57, and each succeeds, so nothing but the check stood in the way. Then today's script as the owner, `known-differences.ts` unchanged | A route answers; the two targets refuse differently; a refused write was saved; a route has no request, or a request no route; the document lists none |
| 6 | **`kinds-check.ts`**, in the access smoke, over the access fixture's own `asset` and `image` | An admin deletes an upload through `AssetService` and it is gone. An image: 403 `image.delete`, and raw SQL still finds both rows. The same for an update, for an image made in the caller's own transaction, for `ImageService`, and as `system`. A missing id is a 404, and nothing is written. `findAllKinds()` is refused, and `{ kinds: ['upload'] }` answers. `with: { image: true }` is a compile error on every read | "nobody deletes an image" stops being true |
| 7 | The connection store. Under pattern-stack, `crud-check.ts`'s refresh on Postgres runs as somebody who holds nothing. Under Nest, a unit test builds the store by `ConnectionsAuthModule`'s own factory and does the same | The refreshed token is saved; `listByUser` and `disconnect` are a 403 for the same person, and each works once they hold its own permission, and not on the other's | The store goes through the service again; the facade stops asking |
| 8 | `asks-check.ts` | Somebody with only the one parent's `update` may link through that parent and through the junction's service; with neither, neither | The second question refuses what the first allowed |
| 9 | The pattern-stack smoke's identity leg, on Postgres (`sign-in-check.ts`, and `followIdentityNote` in the runner, which reads the permissions and the role out of the note the install left in the config) | A sign-in that looks up a person through `UserService` and adds them is refused what the note names first, and adds nobody. With the note followed, it adds them once and finds them the second time, and they hold nothing of what `system` may do | The note is a permission short, or names another role; the look-up stops asking |
| 10 | Start-up, on both targets: `start-up.spec.ts`, `not-generated-again.spec.ts`, `read-api-sql.spec.ts`, `open-controller-check.test.ts` | No sign-in and a routed entity; no sign-in and no routes; on Nest a sign-in of each scope it can't ask, with a routed entity and without; a public role; a service without `requireRead`; a pattern base that has `exists` or a finder of its own, as a method and as a field, and one that adds its own name | |
| 11 | `access.spec.ts`, `grant-resolver.spec.ts` | `requireAny`; the 400 for somebody with no workspace: in an app with tenants and in one without, with `null`, after a tenant is entered, inside `withAllTenants`; the text for no requester | |

**The access smoke** (`just test-smoke-access`, in `test-all`) is a new Hono app with identity, tRPC and MCP, on Postgres in the check's own process
(PGlite): no container, and one connection, so a check that waits for a second one hangs. It first shows what a client sees: a member, an owner and
nobody make the same four calls over the three ways in. Gates 4, 6 and 8 and the junction of gate 3 run there.

**Each was broken once.** 1: a line left out of `update`, `delete` not `async`, and a link's writes asking to read; each named the methods. 2: contact's
update asking for `contact.create`: `refusedFor: contact.create`. 3: `requireRead` out of Metadata's `listHistory`: `failed before it asked:
rows.listHistoryByEntityId was touched`. 4: tag's update asking for `tag.create`. 6: `requireForKindOf` left out: the image's delete answered; `kindOf`
off the caller's transaction: it hangs. 8: `attach` asking for the project's alone: `ForbiddenError … project.update` for who holds `tag.update`.

5: `account.update`'s line out of Nest's service: `PATCH /accounts/{id}, for a role that grants nothing: should be a 403 not_granted that names account.update,
and was 200`, `… changed accounts, domain_events`, and that the two targets answer differently; the gate does the same to the Hono app on every run. A
note line's create asking for `note.create`: `should be a 403 not_granted that names note.update`. A memo saved before the check, on either target: `POST /memos …
was answered 403, and changed domain_events, memos`. Other words in Hono's refusal: 57 answers that differ. Memo's row out of the gate: its five routes by name.
An empty document: `the document lists no route`. 9: `user.create` out of the note: `this needs the permission user.create, which the role system doesn't have`;
`user.read` out of it: the refusal the note should name first is another; `member` in place of `system`: the sign-in is still refused `user.read`; `findByEmail`
without its line: refused `user.create`, where the note names `user.read` first.

**When a sign-in's look-up isn't granted to `system`** (run on both targets with `api_key.read` taken from it) nobody is let in. Nest answers every request
`401 unauthenticated`, and logs a warning with the cause: `this needs the permission api_key.read, which the role system doesn't have`. Hono answers its generated routes with that
sentence, as a `403 not_granted`, and a route the author mounts runs as nobody, so what needs somebody there is a 401. On both it logs a warning, once for a
request, with the method, the path and that cause (`lookUp`, `runtime/http/hono.ts`): on a mounted route the answer alone doesn't say why. A live feed, whose
step asks by itself, logs it too. What a port refuses on purpose (`{ refusal }`, or a 400, 401 or 403 of its own) is not logged, and a crash is an error in the log, once.

**Two answers of the parity script changed with the check**, the same on both targets: somebody who claims the role `system` gets a 403 (was their own rows),
and a list of somebody's own rows with no workspace named gets the 400 `workspace_required` (was the rows).

**The pattern-stack smoke's events name a tenant since ACCESS-2c-1**, whose identity install turns `events.multi_tenant` on. An invoice belongs to no tenant,
so one written by somebody in no workspace says `null` (ACCESS-2b-1), and its handler and its job run in `null`: they see the rows that belong to none and no
tenant's. The smoke expected none said, and now holds both that and an invoice written in a workspace. The job nobody named a tenant for, which can't read
such rows at all, is started by hand. Its steps go through the repositories first, or a step with no actor would be refused before the tripwire could name it.
The people its identity check needs are added as the app itself (`systemActor(null)`): with the install's note followed, `user.create` is `system`'s alone.

**The review's four.** A public member that is no method (`readonly dump = …`) fails gate 1: it failed on all 39 renders. `requireForKinds` emptied, and a
missing row that goes on to the write (`did: ['kindOf', 'delete']`), are each caught by `every-method-asks.test.ts` over a stub. The four conditions
above taken out one at a time gave the sweep 24, 176, 16 and, with the kinds not following a base's owner, 2,340 ways round.

**What no read takes as an include** is a compile error in `kinds-check.ts` for each kind of read, on an album and on a memo; with the album's refusal taken out
of the generated types `tsc` names its five lines as unused.

**A second sweep reads the printed services** (`kinds-by-text.test.ts`), and nothing of `requirementsFor`: a mistake there, or a line a template drops,
can't be on both sides. It has two kinds in a family, and the worst role there is: every grant but the ones that give the permission in question. It
found nothing new. Broken: with only the first kind printed it names `photo`, and with a kind that is a part not asked, `album.read`. A kind that needs two
permissions beside the base's (a memo in an album that is itself a kind told apart) is a case of `every-method-asks.test.ts`, which named the second,
`album.update`, when only the first was printed.

ACCESS-1's `UNGATED_SERVICE_KINDS` loses `inherited`'s library names, which `read` gates (LAYER-3b's test holds that list to the classes). An app
base's own stay ungated. `tsc` still refuses a kind in neither.

## The harness: one place each, not one for every call

No test turns the check off, and there is no switch to do it. Two things need an actor, each at the place it is made:

| | Today | After |
|---|---|---|
| **A test that builds a service**: about 50 places in 14 files, unit and scaffold | `new ContactService(repo)` | `acting({ holds: PERMISSIONS }, new ContactService(repo))`: the same service, with each call made as whoever is asking already, holding these. Its tenant and user stay (ran), so the scoping tests keep their own requesters. **The calls don't change** |
| **A test that mounts generated modules over HTTP**: 5 files | No actor | One `ScaffoldAccessModule` in their imports: `AccessModule`, and a sign-in that is an owner unless a header says otherwise |

**`acting` stays in this repo** (`test/_acting.ts`). An app that wrapped its service with it would pass a test of a job step that forgot who it runs
as. Its docs show `asActor` around the call, from outside.

A smoke that serves HTTP also binds the development sign-in that `CONSUMER-SETUP.md` shows. `tenant-scoping.test.ts` and `scope-guards.test.ts` change
by the actor alone. If an assertion in them has to move, the two checks have been merged.

## Taking this release, in order

The package and the generated code are one step. **The next `entity new --all` stops once in every app that has no `access:` block**, writes nothing, and
prints the block to paste. An app in package mode that takes the package and doesn't generate again refuses to start, and names the command.

**A vendored app is different: installing the package alone changes nothing in it.** It runs its own copy of the runtime, so the check comes
with these steps, in this order:

1. `codegen entity new --all`. It stops and prints the block. Paste it.
2. `codegen project update` and `codegen entity new --all`, together.

The two commands of step 2 each write one half. Between them, or with only one of them run, the app doesn't start: old services over the new runtime are
refused by name, new ones over an old runtime don't load.

ACCESS-2c-1's list and this one, together. Goes in the README, `CONSUMER-SETUP.md` and the changelog. Each line is where the author finds out, and
what they see.

1. **`codegen entity new --all`** stops, writes nothing, and prints what to paste. **This is the first error, and it carries its own fix.** Skipped,
   in package mode: the app doesn't start, and says to run it. Once pasted, run it again (vendored: after `project update`, as above).
2. **A kind** whose base is a part has no permission of its own any more: a line in the block that names one is refused, and says what to grant. **An
   include** that reads a kind is refused where a base's reader may not read that kind (another context, a part), whatever the base's flag.
3. **Role names of your own** (`sales_rep`) have to be roles in the block. Otherwise their holders are refused, and the log says `the role 'sales_rep'
   is not declared`.
4. **`tsc`**: a class that extends a base service by hand has to say `requireRead`. A `private readonly access` of your own on a service subclass
   goes: it has one, and TypeScript says so (TS2415).
5. **Your own service methods** compile, and ask nothing. Run `assertEveryMethodAsks` over them.
6. **Start.** A pattern base that overrides a gated read is refused by name. With no sign-in, neither a Hono app nor a Nest app starts. Public on
   purpose: the `public` role above.
7. **A Nest app that lists its entity modules by hand** needs `AccessModule` too. Without it no request has a requester, every one is a 401 with the
   script's text, and nothing logs why. Use `GENERATED_MODULES`.
8. **A socket or message handler** runs as whoever connected: `access.runAs(await requesterOf(handshake), fn)`. **Scripts, seeds and crons**, with
   nobody behind them: `access.runAs(systemActor(tenantId), fn)`.
9. **Code inside `withUserScope`, `withOrgScope` or `withSuperuserScope`** gets `MissingGrantsError`, a 500: they build a requester that nobody gave
   grants. Call `access.runAs(…)`, as their comments show.
10. **The OAuth starter**: copy the facade's two checks, and `permissions: [disconnect]` in `connection.yaml`; then grant `connection.read` and
    `connection.disconnect` to whoever uses the page.
11. **Tests** that call services: `asActor` around the call.

## Decisions

| # | Decision | Alternative | To flip |
|---|---|---|---|
| 1 | The base asks through one abstract method, `requireRead` | The generated service declares every inherited read, each with its check | An action for each name in each pattern, and two to six more methods on every service |
| 2 | A junction's service asks for either parent's | Both parents', so linking needs both | One word, and `attachContact` then refuses somebody who has only `account.update` |
| 3 | `findAllKinds` refuses | It leaves out what the caller can't see | One condition |
| 4 | Somebody signed in with no workspace is told to name one (400) | The 403 every other refusal gets | One mark on the requester, and its reader |
| 5 | An app with routes or live feeds and no sign-in doesn't start | It starts, and answers 401 | One condition, in `refuseToServeNobody` |
| 6 | The starter's facade asks for its two person's methods | The store's callers ask, in the app | Two lines |
| 7 | A pattern base may not replace a gated read | It may, and `ACCESS.md` lists it as the app's own | One list in one call |

## Where the code disagrees with the plan

1. **"`BaseService`'s constructor takes `access` and throws when it is missing."** It takes nothing (ACCESS-2a). What the constructor looks for is
   `requireRead`.
2. **"Each public method checks `this.permissions.read`"**, a table on every service. After LAYER-3b one entry would be left, and a junction doesn't
   fit it.
3. **"A helper walks the prototype chain and calls each public method."** Protected methods look the same there (`createRow` asks nothing, on
   purpose), so it would need a list of names to leave out. The type has it already.
4. **ACCESS-2b-2 has "each answer changes once".** Without `needsWorkspace`, somebody with no workspace would go from its 400 to a 403 here.
5. **The plan has a sample of role × permission cells sent over HTTP.** ACCESS-2a's tests hold that a role gets exactly its ticks, and gate 2 that a
   method asks for exactly its permission. Nothing is left between them for a sample to find.

## Size, and what is run

About ten files under `runtime/`, three templates, the starter's module and facade, 14 test files, and every generated service in the snapshots: a
line for each method and four at the top. Nothing generated changes but services, the repository of a base that doesn't grant its kinds, `modules.ts`
and `ACCESS.md`; the PR body carries the list that shows it. No package version changes.

**Run before the branch is ready:** typecheck, the unit suite, the acceptance script, `just test-smoke-access` (gates 4, 6 and 8), and
`just test-integration` (gates 5 and 9). Everything else is left to CI, and the PR says so.

## Docs changed in the same branch

ADR-049: §4 (a junction asks for either parent's, `requireRead`), "Where the generated code stands" loses its last access row, and the steps.
`ACCESS-1.md` ("Not gated yet"), `ACCESS-2a.md`, `ACCESS-2b-2.md`, `WAYS-1.md`, `S-2.md`, `ID-1.md`. The README and `CONSUMER-SETUP.md`: the upgrade, who calls what as whom, writing a service method that asks,
testing it, an app that is public on purpose. `yaml-reference.md`, whose example gives a service subclass a `private readonly access`. The consumer
skills for entities, codegen, subsystems and jobs, the repo's codegen skill, and the starters' READMEs.

## A live feed asks too

A feed streams rows with no service, so it asks for itself what the service asks.

- **One place**: `openFeed` in `runtime/sync/open-feed.ts`, which every feed request goes through. The order: nobody is a 401, a name that is no feed a 404, then the permission, then the rule.
- **In a service's words**: `requireAnyOf` (`runtime/access/access.ts`) is the one refusal, which `Access.requireAny` calls too. Without the permission: a 403 `not_granted` that names it. With nothing held because no workspace was named: the 400 `workspace_required`. No row is read.
- **The level** is `tenant`, where a service takes any. A feed sends every row its rule allows, so a grant for some of the rows isn't enough.
- **Which permissions** is the generator's (`src/derived/sync/feeds.ts`), from `requirementsFor`. `openFeed` decides none of it.

| The feed of | Asks for |
|---|---|
| An entity, a part, a kind | What its own `page` asks (`ofEveryRow`): a part's is its owner's |
| A base | Its own `read`, and that of each kind a grant on the base doesn't reach (`kindsAskedFor`): the feed carries the kinds' rows |
| A link | What its service asks for the list (`ofLink`, `junction_list`): either end's `read`. An end that needs several needs them together |

**What it costs, with nothing cached:** the sign-in's own, which every route pays, is its look-up and the read of the role `system` that the look-up runs as. The person's roles are one read more. The feed adds nothing. With `role_source: config` neither read of a role is a query.

**Held by** `runtime/sync/routes.spec.ts` (both targets), `targets/http.test.ts`, `derived/access/every-row.test.ts`, `derived/sync/feed-permissions.test.ts`. Each was broken once and went red.

## Left

What still reads or writes an entity's rows and asks nothing:

- **Integration sinks**, until they move to the service. A run writes what its repository lets it.
- **A repository, injected by anybody.** The layer check holds generated classes. An app's own controller that takes a repository asks nothing, and
  nothing says so.
- **The ladder engine** (`runtime/subsystems/ladders`) saves and publishes over a repository, and asks nothing. No generated route, command, tRPC or MCP
  reaches it: an app builds one in its own code, and starts its own method with the question.
- **Custom fields, by their own service.** `field_value.read`, `create` and `update` reach any record's fields, whoever may see the record. Printed; FIELDS-1
  replaces it. (A sync saves them as `system`, which needs the two that write: a warning says so. LAYER-4 or FIELDS-1 changes who saves them.)
- **A cascade.** `account.delete` removes the rows whose key says `on_delete: cascade`, whoever may delete those.
- **The event log**: `domain_events` holds snapshots of whole rows, and `ObservabilityService` reads the runtime's tables.
- **The generated broadcast gateway** asks for no permission itself. A socket with nobody signed in is refused, and anybody else joins a channel when
  the app's `mayJoin` says so. That may ask for one: it runs as whoever the handshake is from, with their grants.
- **An in-process `with` that goes through another entity** to a base's kind, or to a version or a log that keeps its own `read`: only the first hop is
  closed. `comments.get(id, { with: { task: { with: { changes: true } } } })` gives a task's whole log to somebody who holds `comment.read`, and neither
  `task.read` nor `change.read`; `notes.get(id, { with: { document: { with: { memo: true } } } })` gives a whole memo on `note.read`. Only an app's own
  code writes such a tree. No generated code does (a shape reads references and the parts that come with their owner). A request can only name a
  path the author listed in `api.includes`: at any depth one to such a kind is refused at generation, and one to such a log is printed.
- **A path on another entity to a version or a log that keeps its own `read`.** `tasks.changes` in `project`'s `api.includes` opens a task's log to whoever
  holds `project.read`, with nothing written on `task`. It is a line somebody wrote, and it is printed under "What a read also shows".
- **The include of a version, a log or a kind on its owner, past the compiler.** Only the compiler closes it: nothing checks at run time. An app's own code
  gets round it with a cast, or with a variable typed `Record<string, true>` or `{}`. No request can: a client's text only picks from the paths in
  `api.includes`.
- **A log's `upsertByNaturalKey`** gives back the row that is there, whole, to somebody who may add one (`task.update`) and has no `change.read`. No route or
  command calls it.

And:

- **A string given as `roles` by an untyped sign-in** (`'owner'`, not `['owner']`) is a 500 on every route, on both targets. Closed, but the answer doesn't say why.
- **Identity**: `ROLE_RIGHTS`, `visitor`, and grants for its six permissions (ACCESS-3).
- **A subclass of a generated service that overrides a method and doesn't call `super`** loses its question, and nothing says so. `assertEveryMethodAsks` over
  that subclass finds it.
- **An app base's own methods** are found by the helper and by nothing before it. A lint rule could.
- **Grants for some of the rows** (`own`). Levels stay `tenant` only.
