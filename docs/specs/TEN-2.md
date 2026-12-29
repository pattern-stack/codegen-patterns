# TEN-2: the tenant's own table is scoped by its own id

**Status:** built, the generator and the runtime half. **Stands on:** `TEN-1.md`, `PART-2.md`, `SCOPE-1.md`, `KEY-1.md`. **Before:** REF-2 (`dugshub/private-references`),
which takes what section 4 leaves.

## The problem

An app models `household`, sets `tenancy.column: household_id`, and gives each entity `tenant_scoped: true` and a `belongs_to: household`. `household` itself has
no tenant column, so nothing scopes it. Ann and Bob are in different households. Ann lists, renames and deletes Bob's, over REST and MCP, and `entity validate
--strict` and `project access --check` pass. A permission can't close it: a grant is per entity, not per row.

**The rule: the entity the tenant column points at is the tenant, and a requester reads and changes the one row that is their tenant.** No new YAML. Whether
somebody may name a household as their tenant stays the sign-in's to check, as for every other table.

## 1. Which entity it is

`tenantEntityOf(definitions, project)`, in `src/schema/tenant-entity.ts`, is the one derivation. It takes the tenant columns that `resolveTenancy` (`:152`) gives
the `tenant_scoped` entities, asks in this order, and stops at the first answer. A key is a `belongs_to`, a `part_of`, or a field's `foreign_key: households.id`.

1. **What does a `tenant_scoped` entity's key over its tenant column point at?** One entity saying so is enough: the others hold the same id in a plain column.
2. **What does any other entity's key over a column of that name point at?** This finds identity's `workspace`, through `membership`.
3. **Is an entity named as the column is** (`household` for `household_id`), with no such key? **Error:** is it the tenant? Add the `belongs_to`, or rename one.
   Each of these is asked for each tenant column (`tenancy.column`, unless it is the default and nothing is `tenant_scoped`, is one): with one answered, an entity that is named as another is still asked about.
4. None of these, or a key onto a table no entity owns: the tenant is outside the app, and nothing changes. `project access` prints which it is, or that it is none.

**A warning, on `entity new`, `entity validate` and `project access`:** in an app with tenants, every entity that every tenant reads and that says nothing about `tenant_scoped`. It names the
entity and the two answers: `tenant_scoped: true`, or `tenant_scoped: false`, which says it is meant so and ends the warning. Identity's `membership` and `user` say it.

- **Any entity, not only one with a key onto the tenant's.** That was the first build, and an attack on the YAML found seven shapes it passed over in silence: `tenancy.column` left out, so that `task` is scoped
  on `tenant_id` and `household` is open; only the household's `has_many`, or only a plain column, saying whose a row is; a `foreign_key:` that names the wrong table; a second tenant column; a key onto a kind or a part
  of the tenant. None can be told from a table that is shared on purpose, so the author is asked. When no key says which entity is the tenant, the message also says how to name it, and when two columns say whose a
  row is, it names both and the `tenancy:` line to write. Every shape stays as a case of `src/__tests__/schema/open-tables.cases.yaml`.
- **Where it is said:** one per entity; `entity new` lists them on a line of their own and counts them on its last.
- **Not asked:** the tenant itself, its kinds and parts; an entity with a key onto a tenant's row (KEY-1 refuses it until it answers); a part, which follows its owner; one with `user_tracking`, unless a key onto the tenant
  says its rows are a tenant's too.
- **An app has tenants** when an entity is `tenant_scoped`, or `tenancy.column` names another column than the default. One that writes the default out and scopes nothing is taken for an app without.

**Settled while building:** with no `tenant_scoped` entity at all and the default column the tenant is outside the app (a rental app's `tenant` is a person who rents). A key onto a table no entity
owns, beside one onto an entity, is two answers. A key onto another column than `id` (`households.code`) is an error, or the table would stay open without a word. While
the answer is an error, nothing is printed: a table is never written unscoped because the generator couldn't tell. A field's `foreign_key:` names the SQL table, so the
derivation takes the project's table prefix as a required argument. Question 3 isn't asked about an entity that is `tenant_scoped` over another column (an `organization`
with a `tenant_id`, beside one entity scoped on `organization_id`): its rows are a tenant's already. A link (`between: [household, user]`) is no answer to question 2,
because the derivation reads entities only. The warning is the access rule `tenant_unsaid` (`ACCESS-1.md`): `project access --check` and `entity validate --strict` fail
on it. The schema has no default for `tenant_scoped`, since `false` is an answer.

Also errors, naming the entities and columns: **two answers** to one question (a requester has one tenant id; it can't be a household's and an account's); a tenant's
entity that is itself **`tenant_scoped`**; one that is a **kind** (`inherits:`), because its base's other kinds are no tenants.

## 2. The scope

`entityScope` (`src/emitters/relations/scope.ts:194`) gives that entity `{ tenantScoped: true, tenantColumn: 'id' }`. That can mean nothing else: a declared tenant
column may not be `id` (`tenancy.ts:129`). With no new key, `scopeFilter`, the manifest, `inScope`, every hop and the feed's rule (`runtime/sync/feed-rule.ts:113`)
print it as they are, and a base's kinds, which share its id, get the same axis. The table gets no column, and its uniques no tenant: a `slug` stays unique over all.

- **A part of the household.** `followed()` (`scope.ts:131`) drops an owner's tenant because the part's key pins it. Nothing pins this one, so an axis over `id`
  stays, and the part is read only with its household, `tenant_scoped` or not, for one `EXISTS` by primary key. P5 (`validate-parts.ts:129`) must accept a
  `tenant_scoped` part whose key is its tenant column, and `keyPairsOf` (`src/schema/parts.ts:70`) must give that key no tenant pair: the household has no such column. Two checks look for the part's tenant column on the owner's table, which has none here, and would throw:
  `base-repository.ts:1479` and `versions.ts:331`. They use the owner's own axis.
- **Whose a part's rows are.** A part with no tenant column is still each one tenant's, so `scope.tenantScoped` doesn't say it: ask `hasTenantAxis`. The refusals of an
  open custom-field value table and of open definitions do, and so does the warning on a link that says less than its ends. They read the axis alone at first, and
  `eav: true` on such a part generated a table of values that every tenant could read.
- **A link** (`pattern: Junction`) is in scope when both its ends are, so one between `household` and `user` is read only by that household. Its printed scope has the
  household as an end.
- **A hop can be null.** `belongsToOptional` (`scope.ts:304`) takes it that a tenant's row never loses its target. That holds for the key that is the tenant column.
  Any other onto the household (`transfer.to_household_id`, `household.parent_id`), or one from an entity with no tenant, becomes `| null`.

| Requester | Reads | Updates and deletes |
|---|---|---|
| in a household, or `systemActor(id)` | that one; another's id is a 404 | that one; another's is a 404 |
| names no tenant, or `systemActor(undefined)` | refused, as for any tenant's entity | refused |
| `tenantId: null`; nobody signed in | none; 401, as now | the same |
| inside `withAllTenants` | all | by id refused (`CrossTenantWriteError`), a restore too; an upsert by a unique key updates whichever row has it |

**Why the two differ inside `withAllTenants`.** An id reaches it from anywhere, so by one alone nothing says which household the caller meant. A
unique key here is over all households and is what the caller wrote, so it names one (§3). No generated route or command opens `withAllTenants`; only code the app writes does.

**A part of the household with no tenant column, at any depth, isn't written inside `withAllTenants` at all,** a create and an upsert included, nor is a link onto one: nothing in the write says whose row it
is, or whose its event is (`isUnderTheTenant`, `scope-filters.ts`). Code that means one household's says so with `withTenantScope(id, fn)`. A `tenant_scoped` part names its household itself, so it may be created there.

**Somebody in two households gets one from `GET /households`: the one the request names.** To list a person's, the app writes an operation: read their `member` rows,
then `withAllTenants(() => households.findByIds(ids))`. **Identity follows the same rule, with no exception:** its one read across workspaces, `listMine`
(`workspace-service.ts:115`), must do the same, or it loses every workspace but the current one.

## 3. Create and upsert

- **Create** is a matter of `household.create`, with or without a tenant: `stampTenant` (`base-repository.ts:1521`) writes nothing and asks for nothing when the
  column is `id`. The answer is the insert's `RETURNING` row, so it works. `GET /households/<new>` is a 404 until a request names it as its tenant.
- **Its event belongs to the new household.** `inTenantOf` (`base-service.ts:451`) publishes as the requester, so `household.created` would land in the creator's
  current tenant, or be refused when they have none. For this entity it always publishes in the row's own tenant.
- **Upserts.** `keyColumns` (`base-repository.ts:839`) must not put `id` in front of the key, or Postgres finds no such unique. A new row is inserted, the caller's own
  is updated, another household's is `OutOfScopeWriteError`, of whatever kind it is. A requester who names no tenant has their upsert refused: use a create, or `withAllTenants`. One in the null partition (`tenantId: null`) updates none and may
  insert, as with a create.
- **Custom fields on it, and `eav: true`, are refused by name at generation**, for now: a create would stamp their values with the creator's tenant. This comes before today's
  advice to make the owner `tenant_scoped`, which is refused here.
- **The sync page** (`src/derived/sync/feeds.ts:115`) names `id` as the household's tenant column, as its feed's rule has it, and not "none".

- **A create can tell that another household exists** when the author made a column unique over all tenants (a `slug`): the answer is the 409. `yaml-reference.md` says so in one line.
- **A new person's first minute,** in `CONSUMER-SETUP.md` with the exact lines, and run as a test on both targets: signed in with no household, create one, become its first
  member, name it in a request, read it. The sign-in can't let somebody name a household they aren't a member of yet, so with an entity of the app's own the first
  `member` row is written by one use case of the app's, in the new household and in the create's transaction. Identity does both in `POST /workspaces`.

## 4. Tenant keys (KEY-1), as built

KEY-1's keys learn nothing of the tenant's own table: it has no tenant column, and `resolveTenancy` and `memberTenantColumn` keep answering `null` for it.

- **A reference to it is a plain key,** over the tenant column and over any other (`to_household_id`).
- **A reference from it to a tenant's row is refused** (`household.main_account_id → account`), in words of its own: it can't be told to be `tenant_scoped`. No key can hold
  its row to its own rows, so say it on the other row (`account.is_main`), or write `cross_tenant: true`, and it can name any tenant's. A field's `foreign_key:`, a `has_many`
  over a plain column of it, and a kind of it get the same words. The earlier plan, a key `(main_account_id, id) → accounts(id, household_id)`, is not built.
- **A part of it with no tenant column that names a tenant's row** is refused as any other, and told to be `tenant_scoped` itself. The tenant is never among the entities to
  make `tenant_scoped` (`tenantSayersOf`), and two parts of it share nothing through it.
- **A link with no tenant onto such a part is warned of,** as TEN-2 had it; onto a tenant's row it is KEY-1's refusal.
- **One `validateTenancy`** answers both questions over the raw set: each entity's tenant column, and which entity is the tenant. A tenant that is `tenant_scoped` too is refused
  there alone. While it can't be told which entity is the tenant, `validateReferences` isn't asked: its advice could contradict that question.
- **One `placeInTenant`** (`src/schema/tenant-entity.ts`) says whether an entity is the tenant (or a kind of it), a part of it at any depth, or neither.

**Refused at the write, not at generation.** REF-2 asks there whether the writer can read the row a key names. A write that names another household's row by
one of these is a 422, unless the reference says `cross_tenant: true`:

- a reference from a tenant's row onto a part of the tenant that has no tenant column (`room`): the database has nothing to hold it by;
- a second key onto the tenant itself (`gift.to_household_id`).

## 5. The upgrade

No migration. What breaks is code that reads every household: a sign-up check, an admin page, a nightly loop under `systemActor(undefined)`. The changelog entry:
**"The tenant's own table is no longer open.** The entity your tenant column points at is read and changed only by its own tenant; before, anybody with the permission
reached every row. Code that reads them all says so with `withAllTenants`. A reference to it may now be `null`. `entity new` stops when it can't tell which it is."

## 6. Tests

- **Over HTTP, on Nest and on Hono,** Ann against Bob's household: list, get, search, update, delete, `?include=` from another row; MCP, tRPC and a feed on Hono. Then
  create with a tenant and with none, its event's tenant, each upsert, a part, a base; identity's `listMine` for somebody in two workspaces.
- **An attacker in another household also tries:** an upsert by natural key onto this one's row, a tenant id changed in the body, and a feed opened before they were removed.
- **The gate** (`src/__tests__/emitters/relations/tenant-entity-manifest.test.ts`): in every fixture set on disk, and in identity beside two of the apps, the entity a tenant
  column points at has a scope in the printed manifest. It reads the YAML itself, not `tenantEntityOf`. Shown red, with the axis taken out of `entityScope`: it names
  `tenants` in the baseline and `workspaces` in both apps with identity.

## 7. The files, in order

1. `src/schema/tenant-entity.ts` (beside `tenancy.ts`, which `inheritance.ts` imports: a cycle otherwise); `src/parser/validate-tenancy.ts` (KEY-1's check of each tenant column is in it too),
   `validate-parts.ts`, `validate-custom-fields.ts`.
2. `src/emitters/relations/scope.ts`. `inheritanceCounterparts` (`validate-inheritance.ts:593`): rendering `task` alone renders `household` too, since `task` may name it,
   with what reads its scope and whose hop onto it can now be null.
3. `entity-locals.js:2203` takes the repository's tenant column from `ownScope` (`:2222`); the repository template changes in comments only. Then `runtime/base-classes/`: `base-repository.ts`
   (REF-2 changes the condition at `:1479` too), `versions.ts`, `base-service.ts`; and `workspace-service.ts`.
4. `identity-install.ts`: `tenant_scoped: false` is no tenant column in use, or identity's own `membership` would keep the install from setting `workspace_id`.
5. `project access`, goldens and baseline (`tenant` in `test/fixtures/entities` gets a scope), tests, `yaml-reference.md`, `ID-1.md`, `CLAUDE.md`, the changelog.

**Left open:** a household that a sync creates announces itself in the sync's tenant (`rowsHaveTenant`, `adapter-emission-generator.ts:1334`).
