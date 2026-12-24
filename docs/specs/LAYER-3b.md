# LAYER-3b — `generate: { writes: false }` takes the writes off the service

**Status:** built (this file is what was built)
**Depends on:** LAYER-3 (the write bodies and their events in `BaseService`), LAYER-2 after its review (the claimed names, the
one name check), ADR-049 §4, ACCESS-1 (the catalog)
**Next:** LAYER-4 (custom fields through the owner's repository)

## What this step does

`generate: { writes: false }` removes an entity's write use cases, routes and commands. Its service kept `create`, `update` and
`delete`, because it inherited them from `BaseService`, and `upsertByNaturalKey` when it had a natural key. So any class that
injected the service could still write the entity.

Now such a service has none of the four. Calling one is a compile error, and there is no such method when the app runs. Its
repository is unchanged: every write is still there.

## How: the generated service declares its own writes

`BaseService` keeps the bodies LAYER-3 gave it, under names only a subclass can call. The generated service declares the public
methods, and declares them only when the entity has them.

```ts
// runtime/base-classes/base-service.ts: LAYER-3's bodies, renamed and protected
protected createRow(input: CreateInput<TRepo>, tx?: unknown): Promise<WrittenRow<TRepo>> { … }
protected updateRow(id: string, input: UpdateInput<TRepo>, tx?: unknown): Promise<WrittenRow<TRepo>> { … }
protected deleteRow(id: string, tx?: unknown): Promise<void> { … }

// contact.service.ts: printed when the entity has the write
create(input: CreateContactDto & Partial<Contact>, tx?: DrizzleTx): Promise<Contact> {
  return this.createRow(input, tx);
}
```

- **`create` takes what a create request must have, and any other column of the row.** `Partial<Contact>` alone accepts `{}`, and the
  database then answers with a NOT NULL error no layer maps: a 500. The create use case has refused that until now, and
  LAYER-5 deletes it. A family child's takes its own flat DTO the same way. So a boolean with a `default:` has to be passed,
  as the use case asks today: the DTO's type is the parsed one, where the default is already filled in.
- **The three bodies are typed by what the service's repository takes and returns**, through three small exported types. A family child's
  repository takes the flat input and returns the flat row, so a method that calls `createRow` can set a base column and read it
  back, and the child's own `create` and `update` need no cast. They keep the repository's looser input, any part of the row.
  LAYER-4's custom fields arrive the same way.
- **The bodies check nothing.** ACCESS-2c prints the permission check in the declared `create`, so a method that calls `createRow` makes its
  own. The comment on the three says so.
- **The families need no split.** Three of the four family services add only reads. `MetadataEntityService` adds one write, `upsertValues`:
  only its own test calls it, and it records no event. It is deleted, and `repository.upsertMany` stays.

### What it was weighed against

| Shape | Why not |
|---|---|
| A read-only half of `BaseService` and of each family | Five new classes. TypeScript can't build a generic family from both halves (TS2562), so nine finders are written twice, and each pattern names a second class. |
| The base's three keep their names, `protected`, and the service re-declares them | An app's base that overrides `create` publicly brings the write back with no error, and nothing can tell the two apart when the app runs. |
| The writes as a mixin | Each entity's method needs its own permission printed in it, which a shared mixin can't hold. |
| `create` retyped as `never` | The service still passes as a `BaseService`, so a helper typed on that compiles and then fails. |
| A method that throws | Found only when the code runs. |

**The cost** is in the generated files: every service that has writes (52 of the 54 in the goldens) gains short methods it used to inherit. LAYER-5 binds
commands to them, and ACCESS-2c prints its check in them.

## Which writes a service has

The service reads the same three facts the use cases and routes read: `writesDisabledBy`, `createDisabledBy` and `changesDisabledBy`.

| Service method | Kind | The service has it when |
|---|---|---|
| `create` | `create` | writes are on, and it isn't a base whose every kind has a child |
| `update`, `delete` | `update`, `delete` | writes are on, and its rows aren't only ever added (`insert_only`) |
| `upsertByNaturalKey` | `upsert_own`, `upsert_through_base` | it has a natural key, and the service has `create` |

- `create`, `update` and `delete` replace the service kinds `pair_create`, `pair_update` and `pair_delete`. The repository keeps its
  own three. A child's keep `inherits:` as their origin.
- **A base whose every kind has a child** has no create route, but its service had `create` and the upsert, and both refuse
  every kind you name. Both go, and with the upsert its `create` permission, which gated nothing useful.
- **Rows that are only ever added** (`insert_only`, VERSION-1): the service has `create`, and its upsert, which adds a row or returns the one
  that is there. It has no `update` or `delete`, where it used to have both and answer 409. The repository keeps the two, to refuse
  them by name, so `updateRow` and `deleteRow` called from the app's own method are still that 409.
  With writes off as well, nothing is left on the service but reads, natural key or not, and the entity has `read` alone.
- **On an entity with custom fields** (`eav: true`) `update` takes a fourth argument, `{ savedBeside }` (HTTP-1), and hands it on: its update use case
  says that custom fields are saved with the row, so it is an update even when no column is named. The derivation lists the parameter
  (`options`), and both templates read it there. `use-case-calls.test.ts` holds every call a use case makes on its service to what that service takes.
- `KindRequiresChildError` tells the caller to use `MeetingService.create`, or `.upsertByNaturalKey` for an upsert. When that child's
  writes are off, it names `MeetingRepository` instead.
- **A version's operations** (`publish`, `freeze`, …) follow `generate: { writes: false }` as well (VERSION-1): off the service, still on the
  repository. Their names are held too, below.

## Events

Nothing changes from LAYER-3. The service has a `typedWriteEvents` row for every write event `emits:` names, whether or not it has the
public method, because `createRow` publishes it:

```ts
export class AuditTrail extends AuditEntryService {
  /** One transaction: the row, its lifecycle event, and `audit_entry_created` when `emits:` names it. */
  record(input: CreateInput<AuditEntryRepository>) {
    return this.createRow(input);
  }
}
```

The `no_emits` warning, which tells an author to declare `emits:`, isn't given for an entity with writes off: nothing
generated would publish the event. The parsed entity carries `writesOff` for it, from `writesDisabledBy`.

## An app's own pattern base

A pattern may name the app's own service base, which extends `BaseService` or a family. What it extends has no public writes, so a
generated service over it has the writes the generator declared. The one way back in is a `create`, `update`, `delete` or
`upsertByNaturalKey` of the app's own, so both of LAYER-2's checks refuse those four names, for every entity, with writes on or off:

| The app's base | What happens |
|---|---|
| Overrides `create` and calls `super.create` | `tsc`, in the app's own file. |
| Declares `create` any other way, as a method or as a field (`create = async () => …`) | Construction throws and says to wrap `createRow`: the generated service declares `create` itself, and only when the entity has it. |
| Declares `upsertByNaturalKey` | The same, but there is no body to wrap: it takes another name, over `this.writing(…)` (the recipe below). |
| Lists `create` in its pattern's `serviceInheritedMethods` | A composition error: take it off the list. |
| Adds a write under a name of its own (`archive`) | It stays, whatever `generate:` says. The app wrote it by name. |

`BaseService` holds the four names itself, beside `count`. The generated constructor passes nothing new, so there is nothing a template
can leave out. The check reads the instance as well as the prototypes, for the reads and the repository too: a field is on no prototype,
and would hide the generated method. A subclass of the generated service may have either, because it comes after the check. An app base that wraps `createRow` has to use the exported types: with `Partial<TEntity>` and `TEntity` it doesn't compile (TS2416).

**On a version, the names of its operations are held as well** (`publish`, `freeze`, `retire`, …), for the same reason: with writes on, the
generated `publish` would hide the base's; with writes off, the base's would open what the key closes. Only on a version: an article's own
`publish` is the app's, so these can't sit in `BaseService`'s list. The generated constructor of a version's service passes them
(`claimVersionOperations`), and takes them from the repository's operations, not the service's, because with writes off the service has none.
The composition check holds them for a version too, and a capability's forwarder of such a name is refused there, where it used to be a
duplicate method in a generated file. An app whose base has one renames it; its own goes over the repository's, in `writing(…)` with
`recordWrite(…)` to keep the events.

## What can still be written, and through what

| | |
|---|---|
| **The repository** | Every write. Syncs, identity's workspace operations and the app's own code use it. |
| **The app's own method**, on a subclass of the service | `this.createRow(…)`, with LAYER-3's whole path: the transaction, the events, the one not-found. |
| **A writable part of it** | The part's own service. That checks the owner's `update`. |
| **A junction it is an end of** | `attach…`, `detach…` and `setPrimary…` stay on its service: they change links, not its row. `expose_on_parent` on the junction takes them off. |
| **Its kinds, when it is a base** | Each child has its own `generate:`. A child with writes on creates both rows, through the two repositories. |
| **Its rows, when it is a kind of a writable base** | **The base's `update` and `delete` still reach them.** Turn the base's writes off too, or set `access: { grant_children_automatically: false }` on it: from ACCESS-2c they then need the kind's own permission. |
| **A custom-field value table** | Until LAYER-4, `upsertFieldsTransactional` stays, because the owners' use cases call it. |

**`upsertByNaturalKey` goes.** ADR-049 keeps it, with `create` and `update` permissions, because "something has to gate a method that
can be called". It is a create and an update, so a service that offers neither shouldn't offer both at once. Nothing generated calls the
service's; a sync has its own, on the repository.

**A junction's service** has `attach`, `detach` and `setPrimary`, and loses the inherited three. `update(id)` and `delete(id)` never fitted
it, since a link has no `id`.

## The access catalog

What an entity with writes off loses:

| Entity | Loses |
|---|---|
| With a natural key | `create` and `update` |
| A kind | `create`, `update` and `delete`: its service declares the three today, whatever `generate:` says |

And where one still has a write permission, because a generated write still checks it: the owner of a writable part (`update`), an end of a
junction (`update`), and a kind whose writable base has `grant_children_automatically: false` (`update`, `delete`). ADR-049 §4's paragraph is
rewritten to these three, with a dated note. A custom-field value table is a fourth until LAYER-4: it keeps `create` and `update`, because its
service keeps `upsertFieldsTransactional`, which the owners' use cases call.

- **A grant that names one of the lost permissions stops `entity new`**, by name: `access.roles.member.grants[0]: grants image.create, which
  does not exist. image has: image.read.` That is ACCESS-1's rule. It is in the list below because an app will meet it.
- **"Not gated yet"** loses `create`, `update` and `delete` for every entity: they are declared methods now, so `ACTIONS` gates them. `count`,
  `exists`, the family finders and capability forwarders stay.
- **`ACTIONS`**: the service kinds `pair_create`, `pair_update` and `pair_delete` become `create`, `update` and `delete`. A base's `update` and
  `delete` join `onKindRows`, as their use cases are there today.

## Where a permission line goes (ACCESS-2c-2)

Every write a service has is one of these. **No library base class has a public write left**: `BaseService` and the four families have
reads only (`findById`, `findByIds`, `list`, `count`, `exists` and the family finders), and the bodies are `protected`.

| Write | Where it is | In the catalog |
|---|---|---|
| `create`, `update`, `delete`, `upsertByNaturalKey` | printed in the generated service | yes |
| A version's operations | printed | yes, `version_operation` |
| A parent's `attach…`, `detach…`, `setPrimary…` | printed | yes, `junction_*` |
| `upsertFieldsTransactional`, on a custom-field value table | printed, until LAYER-4 | yes, `eav_write`: such a table keeps `create` and `update`, writes off or not |
| A junction's own `attach`, `detach`, `setPrimary` | printed in the junction's service | **no**: a junction is no entity. Its parents' methods are gated, and call these |
| A capability's forwarder | printed | no, listed with the reason until ACCESS-2c gives each an action. The library's own only read |
| Hand-written: the app's own methods, identity's `WorkspaceService`, the sign-in starter's `ConnectionsService` | not generated | no: each makes its own check |

## Two patterns list methods that don't exist

A pattern lists the methods its base classes add, and the catalog and `ACCESS.md` read that list. Metadata's service list names two that
don't exist and leaves out two that do (`listByEntity`, `listHistory`). Knowledge lists four on both classes, two of them writes, and both
classes are empty stubs. Both lists are corrected. Parity's named expectation for Metadata is deleted.

## Gates

Each but the Nest one and the baseline line was broken once in the build; what it then said is in brackets.

**A compile error.** `tsc` reports an unused `@ts-expect-error`, so these can't go quiet. `just typecheck` compiles no test, so they sit where a
generated project is compiled.

- **Pattern-stack** (`just test-smoke-pattern-stack`), `writes-off-check.ts`. Refused: `create`, `update` and `delete` on identity's `membership`
  service; `createRow` from outside it; passing it where a service that writes is asked for; `create` on a junction's service; `create({})` on
  `account`, and on `person` without its base's required field; a column of neither table; `super.create` in an app's base. Accepted: a subclass's
  own method over `createRow`, on a plain entity and on a kind with a base column, and an app's base that wraps `createRow`. The smoke also runs it:
  `'create' in service` is false for `membership` and true for `account`. [A public `create` and `createRow` on `BaseService`: four unused
  directives and TS2415. `create` typed as `Partial<Account>`: one.]
- **Nest** (`just test-smoke`), `writes-usage/writes-off.type-test.ts`: the `audit_entry` fixture has its writes off and a natural key, and the four
  are refused; the keyed upsert below compiles. No Nest entity with writes off was compiled before.
- **The baseline** (`test/baseline-type-assertions.ts`): a kind's `create` without its base's required fields.

**Unit**

- **`service-writes.test.ts`** (new): twelve entities, each with the writes it has written by hand, held against both the derivation and the
  rendered class; the repository keeps every write; the types `create` prints; the class `KindRequiresChildError` names. [Writes left on: the
  four with writes off. The upsert left on: those with a key.]
- **`api-surface-parity.test.ts`**: each rendered service against the derivation, both ways, `matrix-writes-false` now with a natural key. And,
  over every library pattern, the public methods of its service classes, read from their source, are the ones it lists, both ways. [A public
  `upsertValues` on Metadata: named. A public `createRow`: all five patterns.]
- **The claimed names**: at construction (`read-api-sql.spec.ts`: each of the four, as a method and as a field, over a service that declares
  none), in the composition check (`compose.test.ts`: each of the four), at validation (`validate-composition.test.ts`) and at generation
  (`prompt-extension.test.ts`). [Each name taken off the base's list by itself, the look at the instance's fields, the upsert taken off the
  vocabulary, the vocabulary off the check: each one's test.]
- **`catalog.test.ts`**: a keyed entity with writes off, and one that only ever adds (`insert_only`), both left with `read` alone; a kind with writes off under a base with the flag on and with it off; no write in the
  ungated list. `actions.test.ts`: `onKindRows`.
- **`validate-emits.test.ts`**: no warning with writes off, and its events are still checked. `emits-rendering.test.ts` (LAYER-3's) has
  the case of an entity with writes off that publishes.
- **Moved onto the new names**: `base-service-writes.spec.ts`, `base-service.spec.ts`, `inheritance-writes.spec.ts`.

**What changed in the goldens**: the services (the methods in 52, the comment that lists what is inherited in all 54), `ACCESS.md` (the ungated list, and one more operation for each `create`, `update` and `delete`), the
junctions' `attach`, one comment on a soft-deleting entity's foreign keys, and the table and repository of `matrix-writes-false`'s `task`,
which now has a key. No route, command, use case, DTO or `permissions.ts` changed.

## What an app has to change

A vendored app runs `codegen update` before `entity new`. Without the new `base-service.ts` a service with writes on doesn't compile, and one with
writes off still inherits the old public `create`.

1. **`service.create` asks for the create request's required fields**, on every entity that has writes. A boolean with a `default:` is one of
   them, because the type is the parsed one. Pass the field, or parse the input with `Create<Entity>Schema`, which fills the default in. A
   `Partial<Entity>` no longer compiles.
2. **A service with writes off has no `create`, `update`, `delete` or `upsertByNaturalKey`.** Give it a method named for what it does, on a
   subclass, that calls `this.createRow(…)`. It checks no permission for you: declare one (`permissions: [record]`), and require it first once
   ACCESS-2c is in. For a keyed upsert that keeps its events:

   ```ts
   return this.writing(tx, async (handle) => {
     const result = await this.repository.upsertByNaturalKey(input, handle);
     await this.emitUpserted(result.row, result.created, result.created, handle);
     return result;
   });
   ```
3. **Take a permission that is gone out of `access:`**, in grants and in `nobody`. `entity new` stops and names it.
4. **A class of your own that extends a library service base** calls and wraps `createRow`, `updateRow` and `deleteRow`. If your pattern copied the
   library's `serviceInheritedMethods` line, take the three names out. A keyed upsert of its own takes another name than `upsertByNaturalKey`.
5. **A `relationship:` service has no `create`, `update` or `delete`.** A hand-written use case writes through its repository, which records
   no event. To keep the lifecycle events, it calls a method of your own on a subclass of the service, over `this.createRow(…)`.
6. **A junction's service** has `attach`, `detach` and `setPrimary` only.
7. **A base whose every kind has a child** has no `create` or `upsertByNaturalKey` on its service, and no `create` permission.
8. **`MetadataEntityService.upsertValues`** is gone: call `upsertMany(rows, ['key'], tx)` on the repository, on Metadata entities only.
9. **The sign-in starter on Nest** (`auth-integrations`, your own copy, with `writes: false` in its `connection.yaml`): take its
   `connections-auth.module.ts` again before you deploy. The old one hands the store `ConnectionService`, which has no `create` or `update` now, so
   a refreshed token isn't saved after the provider has retired the old one. The new one hands it `ConnectionRepository`, as pattern-stack does, and
   needs the starter's current `connection-rows.ts`, token writer and three use cases.

## Docs changed in the same branch

ADR-049 §4 and its steps; a dated note on ACCESS-1; `CLAUDE.md` (layers); the comment and description of `generate.writes` in the entity schema, and
the editor schema; `README.md`; `docs/CONSUMER-SETUP.md` (app patterns: wrapping a write); the `entities` consumer skill (`generate:`, the family
table); the repo's `codegen` skill. Studio's service section says "Writes off", credited to the key, as its use cases do, and its four surface
fixtures are regenerated.

## Decisions, and what each costs to flip

| Decision | Alternative | To flip |
|---|---|---|
| The generated service declares its writes | A read-only half of each base class | The five classes, and a second class in each pattern definition |
| `upsertByNaturalKey` goes with the rest | Keep it, with `create` and `update` | One condition, and ADR-049's paragraph |
| A write event in `emits:` stays allowed with writes off | Refuse it, because nothing generated calls `createRow` | One check |
| `create` asks for the create request's required fields | `Partial<Contact>`, as the base had it | One type in the template |
| `upsertValues` is deleted | Print it for a Metadata entity with writes on | One method kind and its block |

## Left

- **The `relationship:` template** doesn't print the three methods, because that kind is being deleted. Only the comment that lists what its service
  inherits is corrected.
- **A `default:` on a discriminator** lets a base's `repository.create`, called with no kind, insert a base row with no child row. It is older than this
  step and needs its own fix.
- **Turning off one write** (`writes: [create]`, for an entity that is only ever added to).
- **A capability forwarder that writes.** Nothing says which do until ACCESS-2c gives each an action.
