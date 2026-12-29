# LAYER-2 — the reads live in the service

**Status:** built (this file is what was built)
**Depends on:** ADR-049, LAYER-1
**Builds on:** READ-1 (§2.3: a read with no options is the plain row), SHAPES-1 (`<Entity>Shapes`, S6), RFC-0006
(the family reads), PW-1 (the class graph), ACCESS-1 (`ACTIONS`)
**Next:** LAYER-3 (writes and events move into the service)

## What this step does

ADR-049 §1 puts an entity's operations in its service: its public methods are the entity's API. Until now the
read defaults lived in the use cases. The find-by-id use case defaulted to `detailed` and threw not-found, and the
list use case defaulted to `summary` and did the paging, the sort and the count (ADR-048 §3, which ADR-049 amends).

This step moves those bodies into the service, as they were, and leaves each read use case as one line that calls
the service. **Nothing a surface binds to changes.** The controller and the commands still call the use cases
(LAYER-5 rebinds them), so every HTTP answer is the same. The parity gate and the scaffold HTTP tests prove it.

## The service's API reads

The service keeps its plain forwarders exactly as they were. `findById`, `findByIds` and `list` take no options and
return the plain row, or `null` for a missing one (READ-1 §2.3). `BaseService.readBeforeUpdate`, the family services
and hand-written callers depend on that. Beside them, the service gains the entity's API reads:

| Method | Signature (plain entity) | Default | Missing row | Body came from |
|---|---|---|---|---|
| `get` | `get<R extends <E>ReadOptions = typeof <E>Shapes.detailed>(id: string, read?: R): Promise<<E>ResultOfRead<R>>` | `detailed` | throws `NotFoundException` (Nest) / `NotFoundError` (pattern-stack), `<E> not found: <id>` | `use-cases/find-by-id.ejs.t` |
| `page` | `page<R extends <E>ReadOptions = typeof <E>Shapes.summary>(listQuery?: ListQuery, listOptions?: { read?: R; where?: RowFilter<typeof <table>> }): Promise<Page<<E>ResultOfRead<R>>>` | `summary` | — | `use-cases/list.ejs.t` |
| `search` | `search<R extends <E>ReadOptions = typeof <E>Shapes.summary>(searchInput: Search<Plural>Input, searchOptions?: { read?: R }): Promise<Page<<E>ResultOfRead<R>>>` | `summary` | — | `use-cases/search.ejs.t` |

`search` exists only when the YAML declares `queries: - name: search` with filters. It ANDs the declared filters into
a row filter and calls `this.page`, so paging, sort and the envelope are the list's (#744). Its input type,
`Search<Plural>Input`, moved with it into `<entity>.service.ts`; the search use case imports it from there. Its default is
`summary`, as `page`'s is: a service doesn't know which surface called it (ADR-049 §1). The search use case is reached only
from the route and the command, so it passes `<E>Shapes.http.summary`, and HTTP answers are what they were.

**Each reads its own repository.** `get` calls `this.repository.findById`, and `page` calls `this.repository.list` and
`this.repository.count`. The use cases called the service's forwarders, which forward to the same repository methods,
so the rows are the same. ADR-049's table says a service calls its own repository, and ACCESS-2 will print one check
per public method, which a call through another public method would run twice. `search` is the exception: it is the list
with a filter, so it calls `this.page`, and ACCESS-2's check (the same `<entity>.read`) will run twice there.

**The EAV read.** `findByIdWithFields` is an API read too: it now throws not-found itself, with the message the
controller and the command used (`<E> <id> not found`). The controller's `if (!entity) throw` and the command's
`orNotFound` for it are gone. `listWithFields` and the declarative-query finders needed no move: each was already one
service call.

## Roles

A `cardinality: one` role is an edge of the relation graph and a reference hop in the shapes (LAYER-1). `get` and
`page` default to `<E>Shapes.detailed` / `summary` (*since HTTP-1* the `http` ones), so they carry each role as the actor's reference with no code of
their own. `role-reads.test.ts` RR-4 holds it on Postgres: `service.get(id)` in one statement and `service.page()` in
two (rows, count), each row's `caller` and `handler` the actor's `{ id, name }`.

## A base's reads and its kinds' permissions

ACCESS-1 records which of a base's operations reach a kind's row (`ACTIONS[action].onKindRows`). A base's `get` and
`page` read its own shape (its columns and references), never a kind's row, so like `findById` and `list` they require
the base's `read` only (`catalog.test.ts`).

## Family children (S6)

A family child has no shapes (S6): it reads flat. Its `get` and `page` keep its use cases' signatures:

```ts
get<TWith extends <E>Include & { <base>?: never } = <E>NoInclude>(id: string, include?: TWith): Promise<<E>Flat<TWith>>
page<TWith extends <E>Include & { <base>?: never } = <E>NoInclude>(
  listQuery?: ListQuery,
  listOptions?: { include?: TWith; where?: RowFilter<typeof <table>> },
): Promise<Page<<E>Flat<TWith>>>
search<TWith extends <E>Include & { <base>?: never } = <E>NoInclude>(
  searchInput: Search<Plural>Input,
  searchOptions?: { include?: TWith },
): Promise<Page<<E>Flat<TWith>>>
```

So a child's second argument is the typed include tree, not read options; there is no `read` to default. `get`
reads `findWithBase`. `page` keeps both roots (S5): base-rooted by default (`listFlat` / `countFlat`, the base's
`listKind`), child-rooted for a child-column sort or any `where` (`list` with the base joined, then `flattenBase`).
The `sort_not_combinable` 400 moved with it. A base (`discriminator:`) reads plain, like any entity.

## The derivation (`src/derived/api/`)

- `ServiceMethod.kind` gains `get`, `page` and `search`. Their names are one table, `API_READ_METHOD` (`names.ts`). Their
  origin is the use case's: `base` for `get` / `page`, the `queries:` entry for `search`.
- `get.delegatesTo` is the repository's `findById` (a child's `findWithBase`). `page.delegatesTo` is the repository's
  `list`. `search.delegatesTo` is the service's own `page`.
- `ServiceMethod.alsoCalls` is new: the other methods a read calls on another path. A child's `page` lists the
  repository's `count`, `listFlat` and `countFlat`; any other entity's lists `count`. The whole-set link pass
  (`project.ts`) resolves `alsoCalls` as it resolves `delegatesTo`, so a wrong second path is a warning by name.
  `UseCase.alsoCalls` is deleted: the list use case now calls one method.
- The read use cases point at the new methods: `find_by_id → get`, `list → page`, `search → search`.
- **A name an API read owns is refused.** A pattern's service method named `get`, `page` or (when the entity has a
  search) `search` would never run, so there are two refusals. One it **declares** (a capability's `forwarderMethods`, a
  spine's `serviceInheritedMethods`) is an error of ADR-041 §4's collision check, `detectMethodCollisions`, at
  `entity validate` and at generation: the API reads are a vocabulary the service owns (`apiReadVocabulary`). One it
  **doesn't declare** is refused by the generated service's constructor, whose `claimGeneratedReads` lists the API reads
  it defines (READ-1 §3.4). A pattern's *repository* may use those names.
- `src/access/actions.ts`: the `read` row gates `get`, `page` and `search` (`tsc` refuses a service kind in no row).
  Each entity's `read` permission now gates two more operations, three with a search.

## The class graph and the wiring (`src/derived/wiring/`)

- The `list_use_case` edge reason is deleted. The search use case takes the service, like every other use case.
- `<entity>.wiring.ts` (pattern-stack) builds every use case the same way. It no longer builds the list use case
  first to hand it to the search.

## The templates

- `service.ejs.t` prints the three reads from the derivation, in their own section after the read surface. It imports
  `hasColumn`, `buildPage` and `resolveListQuery`, the entity table as a value (and a child's base table and
  `flattenBase`), the shapes (plain entity), `drizzle-orm`'s operators (search only), and the not-found and bad-request
  classes of the wiring target. The runtime types it names (`Page`, `ListQuery`, `RowFilter`, `SortTerm`) are imported
  as `Runtime<Name>`, because an entity named `page` declares a class `Page` in the same file; the Nest controller imports
  `Page` that way too (the search controller doesn't import the entity's class). The names it calls (`m.delegatesTo.method`, the repository's `count` / `listFlat` /
  `countFlat` by kind) are the derivation's.
- `use-cases/find-by-id.ejs.t`, `list.ejs.t`, `search.ejs.t` are one line each:
  `return this.service.get(id, read)`, `return this.service.page(listQuery, listOptions)`,
  `return this.service.search(searchInput, { read: <E>Shapes.http.summary })`. Each still has a class and `@Injectable()` under Nest; LAYER-5 deletes them.
- `use-cases/find-by-id-with-fields.ejs.t` returns the non-nullable row.
- `controller.ejs.t`: the with-fields handler is one call. `NotFoundException` is imported only when the update
  handler (which still checks its use case's result until LAYER-3) is printed.
- `commands.ejs.t`: the with-fields command is `attempt(() => …execute(id))`; `orNotFound` is imported only for update.

## What each read use case became

| Use case | Before | After |
|---|---|---|
| `Find<E>ByIdUseCase` | default shape, `service.findById`, throw not-found | `return this.service.get(id, read)` |
| `List<Plural>UseCase` | paging, sort, child roots, `service.list` + `service.count` | `return this.service.page(listQuery, listOptions)` |
| `Search<Plural>UseCase` | filters, then `listUseCase.execute` | `return this.service.search(searchInput, { read: <E>Shapes.http.summary })` (a child: `search(searchInput)`) |
| `Find<E>ByIdWithFieldsUseCase` | `service.findByIdWithFields` (nullable) | the same call, non-nullable |
| `List<Plural>WithFieldsUseCase`, the query use cases | one call | unchanged |

## Where the code disagreed with the plan

1. **A child cannot take `read`.** The ADR and the plan write `get(id, read?)` and `page(query, { read, where })`. A
   family child has no shapes (S6), and its use cases took the typed include tree. The child's `get` and `page` keep
   that argument (`include`), so the controller, the commands and the HTTP answers are unchanged. When a child gets
   shapes, its second argument becomes `read` with its defaults.
2. **The bodies read the repository, not the service's forwarders.** The plan's table names the use-case files as the
   bodies' source; those called `this.service.findById` / `list` / `count`. Moved into the service, they call the
   repository directly (see "Each reads its own repository"). Two effects. A hand-written subclass that overrides the
   service's `findById` no longer changes what `GET /:id` returns: to change the HTTP read, override `get`. And a
   pattern's service base that overrides `count` no longer decides a page's `total`, which counts through the repository.
   The generated constructor refuses such a `count`, naming the repository base as its place (no built-in family service
   has one).
3. **The name check is narrower than planned, and catches a case the plan missed.** A finder is always `findBy…`, and
   the declared `search` query is the `search` read itself, so neither can collide. What can is a capability forwarder
   or a pattern's inherited service method. The second was not on the plan's list, and was silently dropped before.
4. **`alsoCalls` moved now, not at LAYER-5.** The child's two list roots are `page`'s now, so the field moved onto
   `ServiceMethod` with them, and the link pass checks it. The plain `page` records its `count` too, which the list use
   case never did.
5. **The with-fields 404 moved fully.** The plan had the service throw in this step and the controller's check go in
   LAYER-5. With the service throwing, the controller's check and the command's `orNotFound` could never fire, so they
   went here. The message is the controller's (`<E> <id> not found`), so the route's answer is unchanged.
6. **`list_use_case` went here**, as the plan allowed ("here is simpler").
7. **One scaffold test could not pass unedited.** The plan has `shapes.test.ts` pass as it is. It built the use cases
   over a stub service (`findById` / `list` / `count` only), so that the default each use case passed was its subject.
   That default is the service's now, so the stub had nothing to call. The test builds the generated `WorkOrderService`
   over the generated repository instead; its assertions are unchanged. The other scaffold HTTP tests (`http.test.ts`,
   `read-api.test.ts`, `inheritance-http.test.ts`, `relation-includes-http.test.ts`) pass unedited.

The two not-found messages stay, one per route (plan, "awkward" 9): `<E> not found: <id>` from `get`, `<E> <id> not
found` from the with-fields read and the update route.

## Gates

- **`src/__tests__/derived/api-reads.test.ts`** (new). Over the baseline set: every entity has one `get` and one
  `page`, the read use cases call them, the plain forwarders are untouched, `page` reads `list` and `count`, and each
  search pages through `page` (it asserts the set has searches, so that branch runs).
- **The refused names.** `compose.test.ts` (a declared service method, a forwarder, `search` with and without one, a
  repository method of that name), `validate-composition.test.ts` (at validation), `prompt-extension.test.ts` (at
  generation), `read-api-sql.spec.ts` (an undeclared one, and `count`, at construction).
- **`delegate-rules.test.ts`**: a child whose repository lacks `countFlat` gets its `page` reported, so `alsoCalls` is
  resolved.
- **A `page` entity** (`test/smoke/fixtures/page.yaml`), compiled by `test-smoke` (Nest) and `test-smoke-hono`.
- **`family-reads.test.ts`**: a child's `page` names both roots on the repository and its `get` reads `findWithBase`;
  a base reads plain.
- **Template tests rewritten to assert on the service** (not deleted): `list-default-sort.test.ts` (the sort rule, on
  `page`), `search-query-templates.test.ts` (the filters, on `search`; the use case takes only the service),
  `controller-hardening.test.ts` (`get` throws; `findById` stays nullable; the use case is one line),
  `soft-delete-404-templates.test.ts` and `eav-templates.test.ts` (the with-fields 404 is the service's),
  `junction-fan-out.test.ts`, `access/catalog.test.ts` (the read permission's gates).
- **`role-reads.test.ts`** RR-4 (scaffold, Postgres): `get` and `page` carry each role as the actor's reference.
- **`access/catalog.test.ts`**: a base's `get` and `page` require the base's `read` only.
- **`test-smoke-pattern-stack`**: the usage check asserts that the service's plain `findById` still answers `null`
  for a deleted row, that the with-fields read of a missing row is a `NotFoundError`, that a child's filtered search
  sorted by a base column is the `sort_not_combinable` 400, that `search` returns its caller's columns only, and (a
  compile error) that a child's `page` takes no include of its base.
- **`test-integration`** is the oracle: the Hono parity gate passes with `known-differences.ts` unchanged (48 answers,
  the 8 known differences and no others), and the scaffold HTTP tests pass unedited (`shapes.test.ts`: see above).
- **Studio**: `surface-view.test.ts` lists the two API rows in the service section.
- Run, one at a time: `typecheck`, `test-unit` (only the four "binding a non-loopback address" tests fail, as on main
  on this machine), `test-baseline`, `test-smoke`, `-subsystems`, `-relationship`, `-junction`,
  `-junction-cross-domain`, `-capability`, `-integration`, `-frontend`, `-pattern-stack`, `-hono`, `test-junction`,
  `test-sqlite`, `test-integration-emit`, `test-wiring`, `test-jobs`, `test-studio`, `test-integration`.

## Goldens regenerated

- `test/baseline`: 16 services (the three reads), 32 read use cases (one line), 2 search use cases, 16 controllers
  (one comment), `ACCESS.md` (each `read` gates two or three more operations).
- `test/render-golden`: every matrix's services and read use cases; the controllers' comment; the EAV matrices'
  with-fields handler; the `generate.writes: false` matrix's controller drops its unused `NotFoundException` import.
- `test/api-surface-golden`: the three service methods, `alsoCalls` on `page`, the use cases' `calls`.
- `test/access-golden`: the read operations' counts and lists.
- `test/junction` snapshots: the four parents' services.
- Studio's four surface fixtures, each regenerated from the CLI as their README says; each differs from the old one
  only by the three reads, `alsoCalls` and the use cases' targets (checked with `jq -S`). Studio reads the access
  golden directly (ACCESS-1's review), so it has no access fixture of its own.

## After the review

An independent review (2026-12-23) found the moved bodies identical on both wirings, and these points, now fixed above:

- **Names that stopped compiling.** An entity named `page`, `list_query` or `sort_term` clashed with the runtime types the
  service began to import. They are aliased; the names are not reserved. `page` under Nest never compiled, because the
  controller had the same fault, and now does.
- **`search` knew its caller.** It always returned the HTTP summary. It now takes `{ read? }` and defaults to `summary`.
- **The refusal had a gap and a twin.** An undeclared `get()` on a pattern's service base was silently never run, and the
  declared case was a second rule that `entity validate` didn't run. See "A name an API read owns is refused".
- **`count`** on a pattern's service base stopped deciding a page's `total`, unsaid. It is said, and refused.
- **`alsoCalls`** had no test of the link pass that reads it.
- Smaller: a child's `page` accepted its base as an include; three templates looked a method up by the name they then
  printed; the double check `search` will make was not said; the pattern-stack `sort_not_combinable` was in no fixture.
- `CLAUDE.md`, both skills, ADR-049's "Today" table, SHAPES-1, the vendored pagination comments and two comments printed
  into generated files still described the use cases as the owners of the reads.

## Out of scope

- Writes and events (LAYER-3), EAV's two-call writes (LAYER-4), rebinding the surfaces and deleting the use cases
  (LAYER-5), the access check (ACCESS-2).
