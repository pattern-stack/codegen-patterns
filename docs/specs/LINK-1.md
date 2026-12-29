# LINK-1 — a link is in scope exactly when both its ends are

**Status:** built. **Closes:** #704, #862, the junction half of #702. **Follows:** PART-2 (`docs/specs/PART-2.md`), whose
mechanism it reuses. **Revises:** REL-1 (`optional`), REL-2 §1.5, TEN-1 §11, READ-1 §5.1, ADR-042 "Open follow-ups", and the `via:` shape in
ADR-041.1 and CAP-3.

A **link** here is a row of a `pattern: Junction` table. Its **ends** are the two entities `between:` names.

## The problem

A junction table has no tenant column and no `deleted_at`, and every reader takes that to mean "unscoped". The generated repository
declares `tenantScoped: false` (`templates/junction/new/repository.ejs.t`), and `buildRelationGraph` gives both parent → link-row edges
`targetScope: null` (`src/emitters/relations/build-graph.ts`). REL-2 §1.5 judged that safe because a link is reached through a scoped
parent. That holds only when both ends are tenant-scoped. A global end is anyone's to read, and today so are all its links.

Measured on Postgres 16 with generated code: `part_type` (global), `workshop` (tenant-scoped, soft delete), their junction, and a global
`webinar` whose `attendees` role is a junction to a tenant-scoped `person`. The caller is tenant A.

| | Before | After |
|---|---|---|
| `partTypes.findById(id, { with: { workshopPartTypes: true } })` | A's and B's links | A's |
| `links.findByPartTypeId(id)`, `list()`, `count()` | A's and B's | A's |
| `service.listAssoc('right', id)` | B's link, as `{ entity: undefined, link }` | A's |
| the same with `limit: 1`, first counterparty soft-deleted | one row, `entity: undefined` | one row, the next workshop |
| `attach` to B's workshop | written; a 409 if B already has that link | 422, as for an id that names no row |
| `updateLink(a, p, { workshopId: <B's> })` | the link moves to B's workshop | the same 422 |
| `integrationUpsertOne` for `shop-1`, which only B has | links B's workshop | "unresolved parent 'shop-1'" |
| `softDeleteByExternalId('shop-1::bolt')` | deletes B's link | `null`, nothing deleted |
| `webinars.participants(id)`, `findByRole('attendees', <B's>)` | B's person id; a match | A's only; no match |
| `attach` inside `withAllTenants()` | written | `CrossTenantWriteError` |
| any of these reads with no requester | every row | throws, as every strict read does |

`updateLink`, `participants` and `findByRole` are not in the issues. They are the same hole, through other users of the same table.

## The decision

**A link's scope is its ends' scopes: one `EXISTS` per end, on the end's row, under the end's own whole scope.** No tenant column on the
link, no stored copy. It is one more conjunct of `scopeFilter`, so it rides every root read, count and hop from one place, and the
subquery is `followedRowPredicate`, which a family child's base and a part's owner already use. Soft-deleting an end writes nothing to
the link, and restoring the end brings the link back. A `tenant_id` on the link would be a copy that can disagree with either end, and
would say nothing about an end's soft delete or its user.

It differs from `ownerScope` in three ways. **The end's tenant axis stays on**: a composite key pins a part's tenant to its owner's, and
nothing pins a link's. **It is a list**, in `between:` order. **A create checks its ends**, which PART-2 left as a follow-up for parts.
An end that can drop no row is left out, so a link between two unscoped entities has no `ends` and runs today's SQL.

This is short-lived: ADR-048 replaces the junction with an ordinary entity that is part of one side and refers to the other, with its
own tenant column. So no new YAML key, no option, and no work on `cursor`, ordering or `listAssoc`'s two statements.

## The shape

**The predicate: `runtime/base-classes/scope-filters.ts`.** `ScopeConfig` gains `ends`, as does `BehaviorConfig` (read by `scopeConfigFor`):

```ts
/** One end of a link: `EXISTS (SELECT 1 FROM <end> WHERE <end>.id = <link>.<key> AND <the end's scope>)`. */
export interface LinkEnd { table: PgTable; key: string; scope: ScopeConfig } // the whole scope, tenant axis included
ends?: readonly LinkEnd[];
```

- `scopeFilter` adds the ends last, and `isUnscoped` counts them. `withoutLifecycle` recurses into them, so `deleteLink` and `updateLink`
  still match a link whose end is soft-deleted, under the tenant and user axes.
- **`ends` is required on a link's repository, and may be `undefined`.** `JunctionIntegrationRepository` redeclares `behaviors` as abstract,
  `BehaviorConfig & { readonly ends: readonly LinkEnd[] | undefined }`. A repository that doesn't say what its ends are (one generated
  before this, or a hand-written one) doesn't compile, so a missing key can never read as "unscoped".
- **A link write is refused inside `withAllTenants()` when an end is tenant-scoped.** `JunctionIntegrationRepository` overrides
  `assertTenantWritable`: a link has no tenant of its own to name, so the message says that, where the base's speaks of matching a row by
  id. Asking each end's `tenantScoped` is enough: a family child and a part carry their base's or owner's tenant on their own scope (R10, P5).

**The fact: `src/emitters/relations/scope.ts`.** `scopeOfLink(ends)`, beside `scopeOfEntity`, takes both ends with their scopes and returns
every axis off plus the `ends` that can drop a row, or `null`. `hopCanDropTarget` stops listing axes and asks `isUnscopedConfig` of the target
with its tenant axis off, so what can drop a row is listed once.

**The graph and the manifest: `build-graph.ts`, `emit-manifest.ts`.**

- Both edges into the link rows carry the link's scope. The link's own two edges become `optional: false`: a link that was read has both
  ends. A hand-written root read on a client that isn't scoped can still get `null` there (PART-2's P-7 caveat).
- `RelationGraph.entityScopes` becomes `tableScopes` and holds every link table, so `SCOPES` and `inScope` do too (`rootScope` until SCOPE-1). An unscoped link is
  listed as `UNSCOPED`: READ-1's rule is that an absent key never reads as "unscoped". So the manifest gains two lines per link table in
  every project, even where the SQL does not change.
- An end's scope is printed **by name**: `ends: [{ table: schema.workshops, key: 'workshopId', scope: WORKSHOPS_SCOPE }]`. It is exactly
  that constant. Link constants therefore print after the entity ones; sorted together, `SITE_SENSORS_SCOPE` would precede `SITES_SCOPE`.

**The repository** prints `ends: SCOPES.<table>.ends` for every junction, with no condition in the template. `entity new` rewrites the manifest
but not a junction's own files, so a condition decided by `junction new` would leave the repository unscoped after an end turned
`tenant_scoped`. Read from the manifest, it narrows at once. A junction whose YAML is deleted leaves the manifest, so its leftover repository
stops compiling, as a deleted entity's does (JUNC-0 leaves the folder on disk).

**Creates: `junction-integration-repository.ts`.** `create` (so `attach`, `service.create`, `upsertMany`) and `updateLink` first call
`assertEndsReadable`: for each of `ends` the input names, one primary-key `SELECT` under that end's read scope, on the caller's
transaction. No row, no write. `updateLink` passes the pair it addresses, and an end whose value is unchanged is not checked: writing a
link back whole keeps working when its end is soft-deleted, as `guardTenantOnUpdate` allows an unchanged tenant. Moving a link to a
soft-deleted end is refused.

*Since USER-1 the check is `BaseRepository.assertFollowedReadable`, because a part needs it for its owner too; it is the same read,
and `create` runs it for both. `enforcement` left every scope literal.*

**The refusal: `runtime/db-constraint-errors.ts`.** `MissingReferenceError(column, value, referencedTable)` carries `code: '23503'` and Postgres's
`detail`, so `constraintViolationOf` reads it as it reads the driver's error, and the Nest filter and `refusalOf` do not change. Its body has
`constraint: null`: the write never reached a constraint, and its name can't be guessed (drizzle-kit rc.4 creates `…_workshops_id_fkey`,
Drizzle's `getName()` says `…_workshops_id_fk`). The check runs for an id that exists elsewhere and for one that doesn't exist, so the two bodies are the same by
construction. An end with no scope is not checked; its foreign key answers.

*Rejected:* a scoped subquery as the inserted value, as `match:` columns do. One statement, but the refusal is then a NOT NULL error that needs a
second translation. What happens to an end between the check and the insert does no harm: hard-deleted, it fails the foreign key; soft-deleted,
it hides the link.

**A batch: `base-repository.ts`.** A create is now two statements, so `upsertMany` runs its inputs one after another. Side by side, the first
refusal rolled the transaction back while the other inputs were still between their check and their insert, and those inserts then committed
outside it (Postgres 16: a refused link and three good ones left three rows). An app that creates links side by side in one transaction has the
same to change. *Since UPSERT-1 there is no `BaseRepository.upsertMany`: a batch of links is `create`, one after another, in one transaction, which is what
K-6b runs.*

**Integration** resolves both ends by `(provider, external id)` **in the caller's tenant, and by nothing else**: `tenantAxisPredicate` over the
end's scope, found in `ends` by column. An external id is unique in a tenant, and a sync runs for one, so the other axes would only lose rows
that are there:

- the user: another user's parent would be "not integrated yet" and a job with no user would throw, where it linked both before;
- the lifecycle: the differ must still see a soft-deleted row, or its link would look new and fail on every run.

So a sync can write a link its own requester can't read, which `attach` can't: it reads as its ends do, for the user who owns the parent, or once
the parent is restored. `identityWhere` adds no scope, since both ids were found in the tenant. `integrationUpsertOne` and
`softDeleteByExternalId` call `assertTenantWritable`; `findByExternalIdProjected` doesn't, so inside `withAllTenants()` it finds its ends in any
tenant, as every read there does.

**`listAssoc`** keeps its two reads. The first is now scoped, so `limit` counts readable links. The `!` goes: a counterparty missing from the
second read (deleted in between, or narrowed by an app's `scopeAndOn`) drops its link.

**Roles.** A many-role's `via:` becomes `{ scope: SCOPES.<table>, self, target }`, printed by `resolveLibraryCapabilityConfig`. `scope` is a
`TableScope`, which carries its table, so `via.table` goes: naming the table twice would let one link's scope sit beside another's table and
still compile. The generated repository no longer imports the junction's entity file. `participants` and `findByRole` AND the scope into the
link half of their one statement.

**Unchanged:** `.through()` hops, whose source and target are both scoped already, which is the same rule; the frontend, because
`buildClientGraph` drops a link's own edges and the edges into its rows are lists, so no `optional` reaches the client; SQLite, which has no
repository or manifest.

## Tests

Postgres, `test/scaffold/tests/link-scope.test.ts`. New fixtures: `account_work_site` (global × tenant-scoped) and `org_lead_smart_light` (both
Integrated, one tenant-scoped). `site_sensor` (soft delete, user axis) existed. All failed on the code before the fix, except as noted; K-6b
and K-10c came out of the review and failed on the build it read.

- **K-1** a global row's `with` returns only the caller's links. **K-2** so do `findByAccountId`, `list` and `count`.
- **K-3** `listAssoc` with a soft-deleted counterparty: the link is gone, a page of `limit` stays full, a restore brings it back.
- **K-4** a hand-written `db.query.accountWorkSites` is scoped at the root (SCOPE-1), and through its global end. **K-5** another user's sensor hides its link.
- **K-6** `attach` and `updateLink` to another tenant's end answer as for an id that names no row (bodies equal but for the id), also when that
  tenant already has the link. Nothing is written. **K-6b** a batch in a transaction with one such link in it leaves none of its links.
- **K-7** `attach` to a soft-deleted end is refused, and so is moving a link to one with `updateLink`. `updateLink` with the whole link, its
  soft-deleted end unchanged, updates it, and `detach` removes it (both passed before; they must keep passing).
- **K-8** every link write throws inside `withAllTenants()`, saying a link has no tenant to name, and works inside `withTenantScope`.
  **K-9** a read with no requester throws.
- **K-10** two tenants share an external id: each upsert links its own row. An id only the other tenant has is unresolved, its delete `null`.
  **K-10c** a sync with a tenant and no user upserts, finds and deletes a link to a row another user owns, and only that user reads it.
- **K-11** (`communication-actor.test.ts`, a second repository whose `via` has a tenant-scoped end) `participants` and `findByRole` skip another
  tenant's attendee, and a soft-deleted one.

`relation-scope.test.ts` L6 keeps its assertions and loses "carries no scope of its own". Unit:

- `scope-filters.spec.ts`: two `EXISTS` in order, on an aliased root, tenant inside; `withoutLifecycle`, `isUnscoped`.
- `build-graph.test.ts`: `ends` derived, with a part and a family child as ends; `null` for two unscoped ends; the four edges.
  A link's constant is printed after its ends' even when its name sorts first.
- `golden-manifest.test.ts`: the link in `SCOPES` and `inScope`, an end's scope by name.
- `db-constraint-errors.spec.ts`: `MissingReferenceError` and the driver's error without a constraint name give one body.
- `junction-integration-repository.spec.ts`: the lookups' SQL has the tenant, and neither `deleted_at` nor `user_id`; `create` sends no insert
  when an end isn't there, and a batch sends nothing after it; an update checks only an end it moves. The template test beside it: the `ends:`
  line prints for a junction of two unscoped entities.
- `actor-communication-mixins.spec.ts`: both role reads carry the link's `EXISTS`.

Compiled, in the **capability smoke**: its `contact` gains `soft_delete`, so the `meeting_contact` junction has a scoped end. No other compile
gate has one, so without it the printed `ends:` would never be checked against `ScopeConfig`. `consumer/checks/links.check.ts` reads
`link.contact` with no null guard, and holds a hand-written link repository without `ends` to a `@ts-expect-error`. Each was seen to fail:
with the edge optional, `ends` optional, or a printed end whose `scope:` is not one, `tsc` stops.

Goldens that move: `relations-golden`, the repository and service snapshots in `test/junction`, and one comment line in the baseline's
manifest (its set has no junction). The `via:` literal is also asserted in `run-smoke-capability.ts`, `prompt-extension.test.ts` and
`actor-communication-mixins.spec.ts`. The frontend descriptor must not move. Gates: typecheck, `test-unit`, `test-baseline`, `test-junction`,
`test-integration`, the junction, capability, pattern-stack and frontend smokes. Docs in the same branch: dated notes in the seven the header
revises, `yaml-reference.md` (junctions), `families-and-queries.md`, the codegen skill's manifest paragraph, `CLAUDE.md`.

## What an upgrading app sees

- Run `codegen project update` (vendored runtime), then `entity new --all` and `junction new --all`. No table changes. After `entity new`
  alone, each junction's repository is a compile error ("Property 'ends' is missing") until `junction new --all` rewrites it.
- After deleting a junction's YAML, delete its folder too: the leftover repository no longer compiles.
- Links outside the caller's scope leave its reads. A link stored across two tenants is in nobody's scope, and stays until deleted in SQL.
- Reading or writing a link needs what reading its ends needs: `withRequester` when one is tenant-scoped, with a `userId` when one is
  `user_tracking`. A sync needs only the tenant. Writing a link with a tenant-scoped end is refused inside `withAllTenants()`.
- Code of its own that creates links side by side in one transaction must create them one after another.
- `link.workshop` loses its `| null`. A refused `attach` is a 422 with `constraint: null`.
- A hand-written `JunctionIntegrationRepository` must add `ends: SCOPES.<table>.ends`, and a hand-written `communicationConfig` must replace
  `via.table` with `via.scope: SCOPES.<table>`. Each is a compile error until it does.
- Cost, per scoped end: one primary-key `EXISTS` per link read, one `SELECT` per link created.

## Not in this

- A junction's payload key that names a row its writer can't read. Built since (REF-2).
- The entity side of #702 (`FK_LOOKUPS`), composite tenant keys (#787), a part's create under a soft-deleted owner (PART-2).
- **A link with a family child as an end still can't sync.** `external_id_tracking` is on the base, and the junction's `refTable` is the
  child's table, so the lookup throws "table has no column 'provider'", as it does today. Pointing `refTable` at the base is not the fix:
  the child's scope holds an `EXISTS` on that same base table, which the subquery's own `FROM` would capture, so it would always be true.
- **A group `Actor`'s members.** `memberPredicate` tests the `has_many` member table with no scope: a caller who holds another tenant's
  contact id can learn which global account it belongs to. The same kind of question as `findByRole`, but over an entity table, not a link.
  *Done in USER-1: the member is read under its own `SCOPES.<table>`.*
- **A `via:` finder** (`queries:`). It names a junction and never joins it: what it generates doesn't compile (#680). Built, it must read the
  junction under `SCOPES.<table>`, as `findByRole` does.
- Electric feeds of link tables (built in SYNC-4, on this scope), and semantic queries, which don't go through a repository (TEN-1 §11).
- Links as entities (PART-3): such a link has a scope of its own, which its YAML declares, and `ends` says nothing of it. ADR-048
  step 5 deletes `ends` and `scopeOfLink` with the junction. `via.scope` and `MissingReferenceError` stay.
