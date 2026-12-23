# IDENT-1 — a synced row is matched by its own identity, in its own tenant

**Status:** built. **Closes:** #702 (the entity half; junctions are LINK-1's), #931, #829.
**Does TGT-1b** (`docs/specs/TGT-1.md`). **Revises:** ADR-042 (the #784 note), TEN-1 §5.1 and RFC-0006's R11, and **reverses
decision D1 of #784**: an optional unique field allowed one empty value per tenant.

> **Later change — 2026-12-23 (UPSERT-1).** `conflictTarget` moved up to `BaseRepository`, unchanged, and so did the read behind a refused upsert: the
> runtime's `upsertRows` calls `holdsInserted`, for every key an upsert names, and its test is `upsert.spec.ts`. A batch has one target, as the closing note
> says, except inside `withAllTenants()`, where each row names its tenant. Spec: `docs/specs/UPSERT-1.md`.

A row's **identity** is `(provider, external_id)`: what the provider calls it. It is NULL on a row made by hand and on a detached one.

## The problem

Measured on Postgres 16, with `IntegratedEntityRepository` as it is on `main`, over tables with the constraints the generator emits today.

| | Today |
|---|---|
| Tenant A syncs a purchase whose supplier is `s-1`. Only tenant B has an `s-1`. | A's purchase is written with **B's supplier id**. The same through a family base (`vehicle`, looked up on `assets`). |
| Two suppliers in one tenant are removed at the provider (tombstone: identity set to NULL) | the second fails: `23505`, `(tenant_id, provider, external_id)=(A, null, null) already exists` |
| Two suppliers are created by hand in one tenant | the second fails, on the same constraint |
| A sink writes a record with no external id, after a tombstone | it **overwrites the detached row**: its name becomes the new record's |
| Two suppliers without an `email` (optional, `unique: true`) in one tenant | the second fails, on `suppliers_tenant_id_email_uniq` |

Two causes:

1. **The parent lookup has no tenant.** `FK_LOOKUPS.parent` and `.base` (`runtime/base-classes/integrated-entity-repository.ts`) select on the
   identity alone, `limit(1)`, so another tenant's row can win even when the caller's tenant has its own. The parent's tenancy was not
   available as generated data then. It is now: the relations manifest's `SCOPES.<table>`.
2. **NULLS NOT DISTINCT covers every column of a unique, and we want it for one.** It is there because `tenant_id` can be NULL and rows with no
   tenant are a partition of their own (ADR-042 §3). It also makes two empty identities equal, and two empty emails.

## The decision

**1. A parent is found by its identity, in the caller's tenant.** An identity is unique per tenant, so the lookup is the identity AND the looked-up
table's tenant predicate (`tenantAxisPredicate`), and nothing else. It is the question the upsert's own conflict target asks, and one rule for the
three lookups. So:

- A parent only another tenant has is **unresolved**, with today's words: a required key throws `unresolved parent 's-1' (provider 'crm') for
  'supplierId' — parent not integrated yet`, a nullable one stays null. Nothing says the row exists elsewhere.
- **The lifecycle and the user are not part of it.** A soft-deleted parent resolves, as the differ sees it. So does a parent another user owns: the
  upsert would update that same row. Scoping it by user would call an integrated parent "not integrated yet", and a job with a tenant and no user
  could name no `user_tracking` parent at all.
- `self` therefore loses the user axis it had through `scopeAnd`.
- A row with no tenant finds only parents with no tenant. A parent that isn't tenant-scoped is found from any tenant.
- With no requester, or one that carries no tenant, a tenant-scoped parent's lookup throws instead of reading every tenant (charter I3). Today a child
  that isn't tenant-scoped itself reads them all.
- Inside `withAllTenants()` it throws `CrossTenantWriteError`: the filter is off, so one external id names a row in every tenant.

**2. When two empty values collide, in one sentence** (the same one in `consumer-skills/entities/yaml-reference.md`):

> Two empty values never collide, except that rows with no tenant count as one tenant; write `nulls_not_distinct: true` to make every empty value
> equal, or `false` to make none equal.

It holds for every unique on a `tenant_scoped` entity: the identity's, a field's `unique: true` and a `unique_indexes:` entry. What is emitted:

| The author wrote | When | Emitted |
|---|---|---|
| nothing | no author column can be empty, and no `where:` | one `UNIQUE NULLS NOT DISTINCT (tenant, cols)`, as today |
| nothing | otherwise | a unique index `(tenant, cols)`, and, if the tenant column can be empty, a second one `(cols) WHERE tenant IS NULL` |
| `nulls_not_distinct: true` | always | one `UNIQUE NULLS NOT DISTINCT (tenant, cols)`, as today |
| `nulls_not_distinct: false` | always | one unique index `(tenant, cols)`, as today |

- **A composite rule is freed by any one empty column.** A tenant-scoped `folder` with `unique_indexes: [{ fields: [parent_id, name] }]` and a nullable
  `parent_id` refuses two root folders called "Docs" today, and allows them after. If "no parent" is itself a place, write
  `nulls_not_distinct: true`. This is the one change an author can lose a rule by, so the upgrade notes lead with it.
- A `where:` entry gets the second index too, `(cols) WHERE (<where>) AND tenant IS NULL`; until now it never covered rows with no tenant.
- *Why not one index:* Postgres can say it (`NULLS NOT DISTINCT WHERE provider IS NOT NULL AND …`, checked), but drizzle-orm rc.4 has no NULLS option on an
  index. *Why not always two:* the first row is exact as it stands. It keeps every such constraint unchanged.
- *Why D1 goes.* It was chosen over this for two reasons. "It leaves rows with no tenant open": the second index closes that. "Two indexes break
  `ON CONFLICT` inference": natural keys keep one target (below), and an identity upsert knows its tenant before it writes. What an author means by an
  optional unique field is "unique when present", and D1 made them leave the field flag to say it.

**3. An empty value can be part of a natural key, when the author says so (R11).** `upsertByNaturalKey` has one conflict target, so its key must be one
constraint that every row takes part in. Each column of a `natural_key: true` entry is NOT NULL, **or the entry says `nulls_not_distinct: true`**. The
need is a lookup keyed by `(source, group, value)` where some sources have no groups: "no group" is a value, and two such rows must be one.

- Without `nulls_not_distinct: true`, a nullable column is still refused. The message now says both ways out: `required: true`, or the key.
- `natural_key: true` with `nulls_not_distinct: false` over a tenant column that can be empty is refused (C6, at generation: the project's tenancy column
  decides it). Rows with no tenant never conflict under it, so each upsert with no tenant would insert another row. It does today.
- The generated upsert's one read of a refused row looks it up by what the insert carried (`holdsInserted`): `IS NULL` for an empty value, the column's default
  for one left out.

**4. An identity upsert needs an identity.** `integrationUpsertOne` throws before any statement when `externalId` or `provider` is empty. Without
that, a plain unique would insert a new row on every run.

## The shape

**The resolver carries the parent's table and scope as one value** (`integration-upsert-config.ts`). `refTable?: PgTable` becomes
`ref?: TableScope<PgTable>`, printed as the manifest's entry by name:

```ts
{ column: 'supplierId', writeKey: 'supplierExternalId', lookup: 'parent', ref: SCOPES.suppliers, strict: true }
```

A `TableScope` holds its table, so a config can't pair one table with another's scope, and leaving it out is refused by name as today. `SCOPES`
lists every entity, `UNSCOPED` ones included, so the template has no condition. A `base` lookup names the base (`ref: SCOPES.assets, via: vehicles`): the
child's tenant is pinned to its base's. In `entity-locals.js`, `PARENT_KEY_RESOLVERS` returns `ref` and `via`; the repository imports `SCOPES` when it has a
`ref`, and a parent's table only for `via`. The manifest imports the schema barrel and no repository, so this adds no import cycle (PART-2 already does it).

**One owner for what a declared unique becomes: `src/derived/constraints/uniques.ts`** (new). `uniqueFactsOf(rule)` returns
the one or two `UniqueFact`s of the table above, reading nullability from the table's column facts (`deriveTableColumns`). `processUniqueIndexes` keeps the
checks (C1, C2, C6, the `where:` scanner) and renders each fact.

- **The identity is an ordinary entry** of that list, `{ fields: ['provider', 'external_id'], names, note, source: 'external_id_tracking' }`, last as now.
  Its inline Drizzle text and its hand-recorded fact go, and with them TGT-1b. An unscoped entity's Drizzle file is byte-identical. Facts are recorded in
  render order, so in the SQLite DDL its index moves up, above the `belongs_to` indexes: an order change only.
- `UniqueFact.tenantScoped: boolean` became `tenant: 'each' | 'none' | null`: within each tenant, among rows with no tenant, or not a tenant rule. The
  note beside the constraint is read off it and the shape. A NULLS NOT DISTINCT constraint keeps today's. An index `'each'` says it doesn't cover rows with
  no tenant, which is true of the paired index, of the `false` opt-out and of a NOT NULL tenant column; an index `'none'` says it is the same rule for them.
- **Names.** The second index has the name the rule would have on an unscoped entity: `uq_suppliers_provider_external_id`, `suppliers_email_uniq`. It is
  shorter than the first. Where the author wrote `name:`, it is `<name>_no_tenant`, ten bytes longer, so on Postgres an entry that gets a second index needs a
  `name:` of at most 53 characters. C5 refuses a longer one and says so: that `name:` and 53, not `entity.table:`. C3 still refuses two entries with one name.

**The conflict target is read off the same facts.** `integrationConfig` keeps `conflictTarget: ['tenantId', 'provider', 'externalId']` and gains
`noTenantIndex: true`, printed only when the second index exists. `conflictTarget(cfg, values)` returns `{ target, targetWhere? }`: for a row stamped with
no tenant, the target without the tenant column and `WHERE tenant IS NULL`. The runtime derives that list, so a config can't state two that disagree. The
flag is a printed fact, not a look at the Drizzle column (charter I1), and it is needed: on a NOT NULL tenant column the second target gives Postgres's
`42P10` (no matching constraint) in place of the `23502` that names the column (ADR-042, 2026-11-11 note, point 5).

**SQLite** renders the same facts, and its partial index behaves the same. `ifnull(…, X'00')` stays for the shapes that remain NULLS NOT DISTINCT.

## Tests

Postgres, `test/scaffold/tests/integration-identity.test.ts`, on generated code. New fixtures: `supplier` (Integrated, `tenant_scoped`, optional unique
`email`, no soft delete), `asset` / `vehicle` (a tenant-scoped family whose base tracks external ids), `purchase` (Integrated; `supplier` required,
`backup_supplier` and `vehicle` nullable), `tag_alias` and `unit_alias` (a natural key with an optional column, tenant-scoped and not). Each failed on the unfixed generator,
the two aliases by being refused (R11):

- **I-1** two tenants each have `s-1`; each one's purchase gets its own supplier. **I-2** the same for `vehicle`, through `assets`.
- **I-3** only B has `s-9`: A's purchase throws `unresolved parent` and writes nothing; as `backup_supplier` it is written with null.
- **I-4** a purchase with no tenant doesn't resolve a tenant's supplier.
- **I-5** two tombstones succeed, in one tenant and with no tenant. **I-6** two `POST /suppliers` with no external id are both 201.
- **I-7** a write with no external id is refused, and the detached row keeps its name.
- **I-8** two suppliers without an `email` are allowed in one tenant and with no tenant. The same email twice is still refused in both.
- **I-9** two `upsertByNaturalKey` calls with the optional key column empty leave one row, on `tag_alias` (in a tenant, and with no tenant) and on `unit_alias`.
- **I-10** the definitions, read back from `pg_indexes` and `pg_get_constraintdef`.
- `unique-indexes.test.ts` **P5**: a `where:` entry on `category` refuses a duplicate with no tenant, by `<name>_no_tenant`. **C1, C2**: a composite entry
  allows two rows with one column empty and refuses two with both filled, in a tenant and with no tenant.

Must keep passing: a re-sync updates one row, in a tenant and with no tenant (`tenancy-column`, `tenant-scoping`; the hand-written table in
`test/scaffold/schema.ts` and its hand-written config take the new shape, `noTenantIndex: true`); a soft-deleted parent resolves; `unique-indexes` N1 to O3,
`field-unique` T1 to T3. `integration-local-parent.test.ts` asserts `fk.ref.table` in place of `fk.refTable`.

Unit:

- `derived/constraints/uniques.test.ts` (new): every row of the rule, tenant column nullable or not, `where:`, both written values, the names.
- `tenant-scoping-templates.test.ts`: the identity as two indexes over a nullable tenant column and one over a NOT NULL one; `noTenantIndex` printed and left
  out to match; the test named D1 turns over; a partial entry has its second index; C5 at 53 and 54 characters, partial and not; C6; a clash with a second index's name.
- `inheritance-schema.test.ts`: R11 with and without `nulls_not_distinct: true`, and its message. `inheritance-ddl.test.ts`: the read of a refused row, on a
  user-tracked family base with an optional key column; `inheritance-writes.spec.ts`: what it renders for a value, an empty one and one left out.
- `integration-repository-template.test.ts`: `ref: SCOPES.<table>` for `parent` and `base`, none for `self`; `SCOPES` imported once.
- `integrated-entity-repository.spec.ts`: each lookup's SQL has the tenant, and neither `deleted_at` nor `user_id`; a `user_tracking` parent resolves for a
  requester with a tenant and no user; from a child that isn't tenant-scoped, the refusals with no requester, with no tenant (naming the resolver) and
  inside `withAllTenants()`; the conflict target per tenant; the empty identity.
- The two `drizzle-*-constraints` tests (the notes) and `sqlite-ddl.test.ts`: both indexes, on rows; and the upgrade below, the old DDL and then the new.

`test/smoke/run-smoke.ts` moves its `org_lead` and `tenant_note` assertions. In the committed goldens: one comment, the note above `integrationConfig`, and
in the SQLite DDL the order of the identity indexes. The baseline has no resolver and no tenant-scoped unique over a nullable column, and the notes on its
NULLS NOT DISTINCT constraints stay. `entity-definition.schema.json` regenerates (descriptions).

Gates: typecheck, `test-unit`, `test-baseline`, `test-integration`, `test-sqlite`, `test-smoke`, `test-smoke-integration`, `test-integration-emit`.

Docs in the same branch: dated notes in ADR-042 and TEN-1; TGT-1, TGT-2a and ADR-047 (TGT-1b done); `integration-local-parent-keys.md`; RFC-0006's R11 and
upsert table; `yaml-reference.md` (field `unique:`, `unique_indexes:`, `natural_key:`); the codegen and integration skills; `CONSUMER-SETUP.md`,
`CLAUDE.md`, `CHANGELOG.md`.

## What an upgrading app sees

- **A composite unique with a column that can be empty stops refusing rows where it is empty**, on a tenant-scoped entity. `nulls_not_distinct: true`
  keeps the old rule. The migration shows each one: a `DROP CONSTRAINT "x"` with a `CREATE UNIQUE INDEX "x"` over the tenant column and two or more others
  (the `uq_…_provider_external_id` ones are the identity). Where the tenant column can be empty, a second index follows it.
- An optional unique field allows any number of empty values per tenant. For one at most, write `nulls_not_distinct: true` on a `unique_indexes:` entry.
- **A migration**, for each tenant-scoped unique over a column that can be NULL, the identity included. drizzle-kit drops the constraint, then creates
  the index under the same name (checked: generated and applied over rows, and pushed). It can't fail on data, because the new rule is weaker. **One
  exception:** a `where:` entry now also covers rows with no tenant, so duplicates among those must go first.
- **Between the migration and the deploy, syncs with no tenant fail, in either order** (checked, with the code of both sides): the new code on the old database is
  a `42P10`, the old code on the new one a `23505`. A tenant's rows sync in both. A job run under `SYSTEM_TENANT` has no tenant, so a single-tenant app's syncs of
  tenant-scoped entities are all of this kind, and `IntegrationRunner` saves its cursor even when every record failed, so their changes are skipped, not retried.
  Ship the two together, or pause those syncs.
- **An existing SQLite database must drop the old indexes itself.** The DDL is `CREATE … IF NOT EXISTS`, and the changed index keeps its name, so
  applying the new file leaves the old rule in place. Drop every unique index whose SQL holds `ifnull(`, then apply the files again; the ones that
  still are NULLS NOT DISTINCT come back. A new name would not help: the old index would still be there, refusing rows.
  Apply them one statement at a time: `bun:sqlite` reports no error when one of several statements fails, so an index that duplicates kept from being created
  would be missing without a word.
- An entry that gets a second index and whose own `name:` is 54 to 63 characters stops generating: shorten it to 53. That is a `where:` entry, or one that lists
  an optional column, on a tenant-scoped entity whose tenant column can be empty.
- **Rows already pointing at another tenant's parent are not repaired.** A sync skips a record the provider hasn't changed, and an unresolved nullable key
  never clears a column. Find them by joining child to parent where the two tenant columns differ, and fix them in SQL.
- A sync that resolves a tenant-scoped parent needs a requester with a tenant (`null` counts: no tenant).
- A self-reference to a row another user owns now resolves: in the same tenant, or anywhere in the table when the entity is not tenant-scoped. That is the reach the
  identity's own unique has, and the `parent` lookup had it already.
- `natural_key: true` with `nulls_not_distinct: false`, where the tenant column can be empty, is a generation error: drop the second key.
- A hand-written `integrationConfig` replaces `refTable: accounts` with `ref: SCOPES.accounts` (a compile error until it does). When its table has the
  second index, as a generated one does over a nullable tenant column, it adds `noTenantIndex: true`; without it, the second sync of a row with no tenant is a
  `23505`, never a duplicate. A hand-written table that keeps its NULLS NOT DISTINCT constraint leaves the flag out: with it, every upsert with no tenant is a `42P10`.

## Not in this

- The junction half of #702 (LINK-1). `MetadataEntityRepository.upsertMany` (#687, #703). A **local** parent key pinned to the tenant (#787).
- A user-axis guard on `integrationUpsertOne`'s update, which `upsertByNaturalKey` has. *Done in USER-1: the conflict carries the row's scope, so a request
  can't update another user's row. An identity still belongs to the tenant: a second user's record with it is that same row, and is refused.*
- A joined-table child's uniques, which carry no tenant column.
- **For the open stack #935–#937** (Integrated on a family child), which rewrites this area:
  - `writeIntegrationRow`'s default body spreads `conflictTarget(cfg, values)` where it passes `target:`.
  - Adopting the identity as the base's natural key means not adding the behavior's entry. Its `nulls_not_distinct: false` override can go: a base's tenant
    column is NOT NULL (R10), so the default is already one plain index, and C6 never applies to it. Its RFC line "a plain Integrated entity keeps its
    `NULLS NOT DISTINCT` unique" is no longer true.
  - Its R11 exemption for `(provider, external_id)` sits beside this one's. The empty-identity check runs before the hook, so it covers a child too, and
    `NaturalKeyNullError` must not fire for a key that says `nulls_not_distinct: true`.
- **For a batch upsert on a tenant-scoped table:** over NOT NULL columns, `(tenant, cols)` serves any tenant. Over a nullable one, a batch with no tenant needs the second
  index as its target. A batch has one ambient tenant, so it has one target.

## The critique, answered

Every point was right and is folded in above: the lookup on the tenant axis alone (it was the parent's whole scope), R11 and C6, the SQLite upgrade, the 53-character
`name:`, the composite rule, the one sentence, the SQLite golden's order, the two extra tests, and one printed flag in place of a second target list. Two
answers differ from what was suggested. For R11 we allow the empty value under `nulls_not_distinct: true` instead of only correcting the message, because the
need is real and the constraint already means it. For SQLite the answer is the upgrade note, not a new index name, because a new name leaves the old index
refusing rows.
