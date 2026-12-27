# ADR-042 — Automatic Repository-Level Tenant Scoping (ALS-fed, opt-in, a mirror of `userTracking`)

**Status:** Accepted (2026-09-17); **implemented 2026-09-20** as TEN-1 (#585) — see the revision note below for the seven corrections and the one changed decision
**Date:** 2026-06-21
**Owner:** Doug
**Related:** ADR-001 (DDD + hexagonal — the repository/service/use-case layering this decision exploits), ADR-005 (entity-family base classes — `BaseRepository` is the choke point), ADR-022 (job orchestration domain — the `MissingTenantIdError` + per-run `tenantId` precedent this extends to entity repos), ADR-037 (runtime mode — package-mode emission constraints)

> **Revision note — 2026-09-17 (accepted; rationale corrected).** Accepted alongside ADR-044, which makes relation
> traversal the core read contract: every hop of a nested include must be tenant-scoped, which an explicit scope
> parameter cannot reasonably thread — so this ADR is now a **precondition** for traversal, and `scopeEnforcement:
> 'strict'` is the default for `tenant_scoped: true` entities. One correction to §1 below: it says "consumers
> hand-author services." They do not — the clean-lite-ps service is fully regenerated (`force: true`, `@generated`);
> ADR-001's hand-written inventory is **use-cases**. The conclusion is unchanged and stronger: the hand-written layer
> is where a scope parameter would be forgotten, and a use-case may inject a repository directly, so the repository
> remains the only layer every path must traverse. *(2026-11-29: ADR-049 corrects the middle clause: a use case
> takes services only, never a repository. The conclusion stands: the repository is still the one layer every read
> and write passes through.)*

> **Revision note — 2026-09-20 (implemented as TEN-1, #585; seven corrections).** The decision stands; these are
> facts the implementation measured that the text above gets wrong. Full detail in `docs/specs/TEN-1.md`.
>
> 1. **`count()` was never covered by the choke point.** §"Insufficient injection points" lists it as covered "via
>    `baseQuery`". It was not — it hand-assembled its own conditions. Fixed ahead of TEN-1, in SCOPE-0 (#616).
> 2. **The finders discarded every guard.** §5(c) asserts the tenant predicate is AND-ed into `findByX` "with no
>    template change", because the finder already calls `baseQuery()`. It called `baseQuery().where(leaf)`, and
>    Drizzle's `.where()` **replaces** rather than ANDs, so the guards were thrown away at 17 sites. Also fixed in
>    SCOPE-0, which is why the predicate below is safe to add at all.
> 3. **§5(c)'s composite-unique rewrite has nothing to rewrite.** *(Superseded by the 2026-10-31 revision note, #511.)*
>    `clean-lite-ps` emits no single-column uniqueness
>    at all — not for a field-level `unique: true`, not for `queries: { unique: true }`. What it does emit is
>    top-level `unique_indexes:` and the `external_id_tracking` constraint, and TEN-1 prefixes `tenant_id` onto both.
>    There is no "suppress the bare `.unique()`" step.
> 4. **§6's `claimed.userId` does not exist.** `job_run` has no `user_id` column. A `SYSTEM_ACTOR_ID` sentinel ships
>    in `tenant-context.ts` instead. Separately, `jobRuns.tenantId` is `text` while the entity column is `uuid` — a
>    non-UUID tenant identifier fails loudly at Postgres inside a job rather than leaking.
> 5. **§6's ALS entry needs `scope: 'superuser'`.** Taken literally it would newly scope every `userTracking`
>    repository inside every job to the sentinel user — i.e. reads that return everything today would silently
>    return nothing. A job is a tenant-level actor: the tenant axis scopes, the user axis does not.
> 6. **§2's `getTenantId` sketch reads unscoped under strict.** It returns `ctx.tenantId`, which is `undefined` for a
>    context that carries no tenant — and `undefined` means "no filter". That is the single most dangerous line in
>    this ADR. The shipped version throws `MissingTenantIdError` for exactly that case, so strict has two throw
>    sites: no context at all, and a context that forgot the tenant.
> 7. **The escape hatches are `withTenantScope(tenantId, fn)` / `withAllTenants(fn)`**, not the working names
>    `withTenant` / `runUnscoped` (follow-up 1 delegated naming to implementation). They match the existing
>    `withUserScope` / `withOrgScope` / `withSuperuserScope` family, and `withTenant` would have collided with the
>    repository's stamp helper. `runUnscoped` also could not be expressed by clearing `tenantId`, because under
>    strict an absent tenant throws — hence the separate `tenantScope: 'tenant' | 'all'` context field.
>
> **And one decision changed: `scopeEnforcement: 'strict'` is now the DEFAULT for a `tenant_scoped: true` entity,
> with no opt-down.** §4 keeps `'lenient'` as the default so that flipping the flag is non-breaking. Charter I3
> overrides that — *"a missing context throws; it never reads unscoped"* — and a lenient tenant-scoped entity is
> precisely "reads the union of every tenant when the boundary is missing", silently. The generated repository
> emits `scopeEnforcement = 'strict' as const`, and there is no knob to turn it down (charter I7: an opt-down is a
> backwards-compat shim for consumers that do not exist).
>
> **This reverses §7's rollout order.** The old sequence ran steps 1–2 under lenient, which no longer exists. The
> boundary now comes first:
>
> 1. **Install the boundary** that supplies `tenantId` to `withRequester(...)`. Nothing else changes yet.
> 2. **Flip `tenant_scoped: true`** and regen — an additive, nullable `ADD COLUMN tenant_id uuid`. Reads and writes
>    are scoped from this point, and a path that reaches the repository without the boundary throws.
> 3. **Backfill** existing rows to their tenant.
> 4. **`SET NOT NULL`.**
> 5. **(Optional) RLS**, unchanged — consumer-authored, codegen emits no policies.
>
> Steps 1 and 3 are non-breaking; step 2 is the flip, and it is deliberately loud. One consequence to state plainly:
> the same knob governs the user axis, so a tenant-scoped entity that also declares `user_tracking` becomes strict
> for that too. A second `tenantEnforcement` knob was considered and rejected — two knobs over one ambient context
> is a distinction without a difference, and a missing boundary is a missing boundary whichever filter it owed.

> **Revision note — 2026-10-31 (#511).** Field `unique: true` now emits a single-column `uniqueIndex`, through the same
> builder as `unique_indexes:`, so §5(c)'s tenant prefix applies to it: under `tenant_scoped` the index is
> `(tenant_id, <col>)` and no bare unique is emitted. This supersedes revision note 3 and follow-up 3 ("there is
> nothing to suppress"). `queries: { unique: true }` remains a finder hint with no DDL, unlike §5(c)'s original text
> (#821 tracks validating that a unique finder is backed by a constraint). On a `tenant_scoped` entity a field's
> `index: true` is kept beside its tenant unique, because `(tenant_id, <col>)` cannot serve a lookup on `<col>` alone.

> **Revision note — 2026-11-03 (#784): tenant-prefixed uniques are NULLS NOT DISTINCT by default.** §5(c) prefixes
> `tenant_id` onto every unique, and TEN-1 emitted the prefixed entries as `uniqueIndex(...)`. Postgres treats NULLs
> in a unique index as distinct, so rows in the null-tenant partition, which §3 makes first-class, never
> conflicted: `(NULL, 'a')` could be inserted twice (reproduced on PostgreSQL 17 in #784). From #784, every
> non-partial unique on a `tenant_scoped` entity is the table constraint
> `unique(...).on(t.tenantId, …).nullsNotDistinct()`. That covers a `unique_indexes:` entry, and a field
> `unique: true`, which #511 routes through the same builder. It is the shape the `external_id_tracking` constraint
> has had since TEN-1. An entry opts out with `nulls_not_distinct: false`. NULLS NOT DISTINCT covers every column of
> the constraint, so a nullable column in it admits one NULL per key. A partial entry (`where:`) cannot be NULLS NOT
> DISTINCT on drizzle-orm 1.0.0-rc.4, so it does not deduplicate null-tenant rows. Requires PostgreSQL 15+.

> **Revision note — 2026-12-23 (IDENT-1, #931, #829): two empty values never collide; only the tenant's does.** The
> 2026-11-03 note made every non-partial unique NULLS NOT DISTINCT, for the sake of one column, the tenant's. It covers
> every column of the constraint, so one tenant could hold one row with no value in an optional unique field, and one
> row with no `(provider, external_id)`: the second hand-made row, and the second one detached by a sync, were
> refused. The rule now, in one sentence: two empty values never collide, except that rows with no tenant count as one
> tenant; write `nulls_not_distinct: true` to make every empty value equal, or `false` to make none equal.
>
> - A rule whose own columns are all NOT NULL is still the one NULLS NOT DISTINCT constraint.
> - Any other rule is a unique index `(tenant, cols)` and, where the tenant column can be NULL, a second one,
>   `(cols) WHERE tenant IS NULL`. That holds for a partial entry too, so a `where:` rule now deduplicates the
>   null-tenant rows (it didn't, since #784).
> - An integration upsert knows its row's tenant before it writes, so it targets the index the row falls in. A natural
>   key stays one constraint: its columns are NOT NULL, or the entry says `nulls_not_distinct: true`.
>
> One owner decides it, `src/derived/constraints/uniques.ts`. Spec: `docs/specs/IDENT-1.md`.

> **Revision note — 2026-12-23 (DDL-1, #820): a unique can be global, when its entry says so.** §5(c) puts the tenant
> column in front of every unique, so two tenants never learn about each other through one. Some values are shared on
> purpose: the slug of a public link names one thing for everyone. A `unique_indexes:` entry may now say `tenant: false`,
> and then has no tenant column.
>
> - **It is a deliberate hole in this ADR's rule.** A value another tenant holds is refused, which tells the caller that it
>   exists. The generated table says so beside the constraint, and so does the author guide. The refusal no longer
>   suggests updating the row that has the value: it may be another tenant's.
> - It is written per entry and never inherited: a field's `unique: true` stays per tenant. It is refused on an entity with
>   no tenant, with the tenant column listed, and on the natural key, whose upsert could then find another tenant's row.
> - **A family child's uniques were global by accident**, because the child declares no `tenant_scoped`. They are per
>   tenant now, by the child's copy of its base's tenant column.

> **Revision note — 2026-11-11 (#791): the tenant column is configurable, and a declared one is adopted.**
> §5 hard-coded `tenant_id` / `tenantId` in the template, the emitters and four runtime sites, so `tenant_scoped`
> could not describe a host whose tables are already keyed by `organization_id`, `workspace_id` or `team_id` — the
> existing-schema case, where renaming the column to adopt the flag is a cross-cutting migration with no benefit.
> What changed:
>
> 1. **Where the name comes from.** `codegen.config.yaml` gains `tenancy: { column: <snake_name> }` (default
>    `tenant_id`), and an entity may write `tenant_scoped: { column: <snake_name> }` instead of `true`. The entity's
>    column wins over the project's. This supersedes §5's note "no per-entity override today": the project default
>    exists now, and the per-entity form is its override (for the column, not for opting in or out).
> 2. **Adopt, don't duplicate.** If the entity already declares that column — a `belongs_to` whose `foreign_key:` is
>    it, else a field of that name — `tenant_scoped` ADOPTS it: the column is emitted once, by its own declaration,
>    keeping its FK and its nullability (an adopted `required: true` field stays NOT NULL; §7's nullable default
>    applies only to a column the behavior emits). An adopted field must be `type: uuid`. This resolves #715's
>    collision: a field named `tenant_id` under `tenant_scoped` is now the supported way to declare the tenant
>    column, not a duplicate object key (TS1117). The adopted column leaves the create/update DTOs (the repository
>    stamps it, as it stamps an emitted one), stays on the output DTO, and stays out of the integration upsert's
>    write surface (`writeColumns`, the FK resolvers and the sink's copy-through) so `set` never rewrites a row's
>    owning tenant. Its own `index: true` folds into the tenant index, which has the same name.
>    (2026-12-23, LIST-1: on Postgres with `timestamps` that index also carries a list's default order, `docs/specs/LIST-1.md`.)
> 3. **Every site reads the resolved column.** The column, the `<table>_<column>_idx` index, the unique prefix
>    (whose default name becomes `<table>_<column>_<cols>_uniq`), the external-id constraint's columns, the emitted
>    integration `conflictTarget`, and the relations manifest's per-entity scope constant. The external-id
>    constraint keeps its name, `uq_<table>_tenant_provider_external_id` — "tenant" names the concept there.
> 4. **Runtime.** `BehaviorConfig` and `ScopeConfig` gain `tenantColumn` (the camelCase key), **required whenever
>    `tenantScoped: true`** — a discriminated union, so a literal that says scoped and omits the column does not
>    compile — and always emitted by the generator (the repository's `behaviors` literal and the manifest's scope
>    constants), `tenantId` included. There is no default key. (An earlier draft made it optional, "because
>    forgetting it is loud"; that was true for reads only. On `create()`, Drizzle drops an insert key the table does
>    not have, so a hand-written repository over an `organization_id` table would have stamped `tenantId`, lost it
>    silently and written the row into the null-tenant partition.) `stampTenant` and `guardTenantOnUpdate` also
>    resolve the key on the table (`column()`), so a wrong column throws on writes, naming the repository, as it does
>    on reads. `tenantPredicateFor`, the integrated conflict target and `upsertMany`'s refusal all read it. Error
>    messages render the DB column name. The ambient context keeps `tenantId` — it names the value, not a column.
> 5. **A `required: true` adopted column leaves the null-tenant partition.** §4's null partition assumes the tenant
>    column is nullable. An adopted field or `belongs_to` keeps its own nullability, so a `required: true` one is
>    NOT NULL: a requester with no tenant makes `stampTenant` write `null` into it, and Postgres raises 23502 (a 500
>    on the request). That is the right failure for a table that must always have an owner, but it means such an
>    entity cannot hold null-tenant rows. Declare the adopted column nullable if it must.
>
>    *Revision 2026-11-12 (#850):* a `belongs_to` FK is now NOT NULL unless it says `nullable: true`, so an adopted
>    `belongs_to` tenant FK leaves the null-tenant partition by default, not only when `required: true`. Write
>    `nullable: true` on the relationship (or the FK field) to keep null-tenant rows.
>
> The rule lives in one place, `resolveTenancy` (`src/schema/tenancy.ts`), read by the entity prompt, the relations
> emitter and the integration sink derivation. Still open: a `references:` key for a real FK on an emitted tenant
> column (#792), NOT NULL by default for a new project, a non-uuid tenant `type:`, and whether the events
> subsystem's `multi_tenant` `tenant_id` follows this config.

> **Revision note — 2026-12-23 (#868, KEY-1): the tenant column is NOT NULL by default.** §7 emits it nullable so that
> flipping `tenant_scoped: true` on a full table is an additive `ADD COLUMN`. That is a reason about upgrades, and it cost
> the constraint its meaning: a composite foreign key is not checked when one of its columns is NULL, so nothing could hold a
> reference to its tenant. What changed:
>
> 1. **An emitted tenant column is NOT NULL.** `tenant_scoped: { nullable: true }` is for an entity some of whose rows belong
>    to no tenant. A declared column keeps its own declaration (point 2 of the 2026-11-11 note), and a declared FIELD must
>    now say `required: true` or `nullable: true`: "neither" meant nullable, by accident.
> 2. **The null partition (§3) stays, where an entity asks for it.** Its rows are read only by a requester whose tenant is
>    `null`. Everywhere else a write that names no tenant throws `TenantRequiredError` at the repository, naming it and the
>    column. This replaces the 23502 of the 2026-11-11 note's point 5. Reads are unchanged: they match no row.
> 3. **Rollout (§7).** On a table that already has rows: write `nullable: true`, backfill, then remove it.
>
> One owner: `resolveTenancy(…).nullable` (`src/schema/tenancy.ts`). The repository is told by `tenantNullable` in its
> `behaviors`, never by looking at the column (charter I1).

> **Revision note — 2026-12-23 (#787, KEY-1): the database holds a reference to its row's tenant.** §3 scopes what a
> repository reads and stamps what it creates; nothing checked what a row *pointed at*, so a write could name another tenant's
> parent. The foreign key of every reference between two `tenant_scoped` entities now carries the tenant:
> `(author_id, tenant_id) → members(id, tenant_id)`.
>
> 1. **The database is the one judge,** for the repository, jobs, upserts and hand-written SQL alike. There is no check before the
>    write, and the answer (422) is the same for another tenant's id and for one that names no row.
> 2. **`cross_tenant: true` is the only way out**, and the only way a shared row (an entity that is not `tenant_scoped`) may point
>    into a tenant. Reads still filter, so such an include can be `null`.
> 3. **A row with no tenant can't use a held reference** (§3's null partition): a key with a NULL in it is not checked, so a CHECK
>    refuses the row. This replaces a part's own rule (PART-1's P8).
> 4. **Junctions are not covered:** a link has no tenant column (#704).
>
> One owner: `keyPairsOf` (`src/schema/parts.ts`) and `deriveEntityKeys` (`src/derived/constraints/keys.ts`). `docs/specs/KEY-1.md`.

> **Revision note — 2026-12-23 (USER-1, `docs/specs/USER-1.md`): there is no enforcement mode.** §4 reused the
> `'lenient' | 'strict'` knob, and note 6 made a tenant-scoped entity strict. A `user_tracking` entity with no tenant
> stayed lenient, so a caller with no requester read every user's rows. The knob is deleted from the repository, the
> scope config and the manifest: a table with a tenant or a user axis is read with a requester, or refused.
> `getTenantId(owner)` never returns `undefined`. The user axis gains the write half the tenant's had: a create stamps
> `user_id`, which the behavior now emits, and a write that names a user out of the requester's scope is
> `CrossUserWriteError`.

> **Revision note — 2026-12-23 (UPSERT-1, #703): an upsert on a declared unique is tenant-scoped.** The 2026-09-20 build
> refused a caller's conflict target on a tenant-scoped repository, and a tenant-scoped `eav_value_table`, because prefixing it with the tenant column was thought
> to miss the author's index. Every unique a `tenant_scoped` entity declares starts with that column (§5(c)), unless its
> entry says `tenant: false`, so the prefixed target is exactly the one that exists. So:
>
> - `MetadataEntityRepository.upsertMany` takes the columns of one unique the entity declares, without the tenant's, and
>   the repository adds it. Any others are refused by name, a global unique's (`tenant: false`) too: it could find another
>   tenant's row.
> - An `eav_value_table` may be `tenant_scoped`: each tenant has its own value for a field, and the null-tenant rows share
>   one.
> - An upsert updates only a row `update()` would: its `DO UPDATE` carries `scopeAnd()`. A refused row throws.
> - `BaseRepository.upsertMany`, one `create` per row in no transaction, is deleted. "Insufficient injection points" below
>   no longer lists the family bases' upserts: they all go through `BaseRepository.upsertRows`.
>
> One owner, `BaseRepository`'s upsert section. Spec: `docs/specs/UPSERT-1.md`.

> **Sequencing note.** This ADR settles the *mechanism* for automatic data isolation. It is opt-in and additive: nothing changes for an entity until it carries `tenant_scoped: true`, and the new ALS field is ignored by every existing `userTracking`-only repo. A host application that already carries a `tenantId` claim through its access token adopts this as a config change plus a boundary interceptor, not a hand-port across N repositories.

## Context

Codegen has had **two unrelated meanings** for "multi-tenant" that have never met:

1. **Subsystem tenant *presence* enforcement.** Each of the four stateful subsystems (events, jobs, bridge, integration) accepts `multi_tenant: true` in `codegen.config.yaml`. The barrel generator threads it as `multiTenant = Boolean(cfg?.multi_tenant)` into every `forRoot(...)` call (`src/cli/shared/subsystem-barrel-generator.ts:259` events, `:326` jobs, `:383` bridge, `:412` integration). At runtime the jobs domain throws `MissingTenantIdError` when a tenant-scoped call omits `tenantId` (`runtime/subsystems/jobs/jobs-errors.ts:93-103`). This is **fail-loud-on-missing-tenant** — it guarantees a `tenant_id` is *written*, and that background work can't silently default to "the last tenant seen."

2. **Entity-repository query *isolation*.** This **does not exist.** Generated entity repositories emit zero tenant filtering. The one ambient scope they understand is `userTracking` (`runtime/base-classes/base-repository.ts:273-292`, `scopePredicate()`), which filters by `user_id` — a *per-user* axis, not a *per-tenant* one.

The gap is the dangerous part. A consumer who flips `multi_tenant: true` on the subsystems gets presence-enforcement and reasonably assumes isolation came with it. It did not. Every generated `findById` / `list` / `count` still reads across tenants, because `BaseRepository.scopeAnd()` (`base-repository.ts:300-312`) only AND-s in the `userTracking` predicate and the soft-delete guard. There is no `WHERE tenant_id = ?` anywhere in the generated tree.

Closing that gap by hand is exactly the mechanical, every-entity, easy-to-forget work codegen exists to own. And the floor for doing it *well* is already in place:

- **A single repository choke point.** Every read flows through `baseQuery(extra)` → `scopeAnd(extra, { softDelete })` (`base-repository.ts:254-258`); every by-id write (`update`, `delete`) flows through `scopeAnd(eq(table.id, id))` (`:206`, `:222`, `:226`); `create()` is the single insert path (`:188-195`). One class, a handful of methods.
- **A proven ambient-context mechanism.** `RequesterContext` + `withRequester(ctx, fn)` + `requireRequester()` / `tryGetRequester()` (`runtime/base-classes/tenant-context.ts:64-127`) already carry `userId` / `organizationId` / `scope` through every `await` without signature pollution. The `userTracking` scope rides it today. **Tenant scope is the same shape, one field wider.**
- **A `scopeEnforcement: 'lenient' | 'strict'` knob** (`base-repository.ts:80`) that already governs "what happens when no context is active." We reuse it verbatim.
- **A per-run `tenantId` already persisted on jobs.** `jobRuns.tenantId` exists (`runtime/subsystems/jobs/job-orchestration.schema.ts:137`) and is already threaded into orchestrator calls from a run's own tenant (`job-worker.ts:749`, the parent-close cascade). The piece missing for jobs is entering the *repository* ALS scope from that value.

This ADR makes meaning #2 real, as a near-mechanical mirror of meaning the repo already implements for `userTracking`.

## Decision

Adopt **repository-level, ALS-fed, opt-in tenant scoping**, structurally identical to the existing `userTracking` scope. The unit of opt-in is the entity (`tenant_scoped: true`); the enforcement point is `BaseRepository`; the context source is the existing `RequesterContext` ALS.

### 1. Level = repository (not service, not DB-only)

The choke point is `BaseRepository`. Reads go through `scopeAnd()`; writes-by-id inherit it; `create()` stamps the column. Nothing below the repository can read or write a row without passing the same gate.

**Why not the service layer.** Under ADR-001 services are thin pass-throughs over the repository, and — load-bearing — **consumers hand-author services** (ADR-001 "Hand-written use case inventory must be maintained"; the generated clean-lite-ps service is mostly inherited base methods + `queries:` pass-throughs, `templates/entity/new/clean-lite-ps/service.ejs.t:94-99`). A service-layer filter is one a consumer can forget to add or accidentally route around by calling the repo directly. The repository is the one layer codegen *fully* owns and every path *must* traverse.

**Why not DB row-level security as the primary.** RLS is excellent defense-in-depth, but it cannot be the primary mechanism here:

- It needs a per-table `CREATE POLICY` plus `ENABLE ROW LEVEL SECURITY`, emitted per entity — strictly more migration surface than a single base-class change.
- It reads the tenant from a session GUC (`current_setting('app.tenant_id')`), which means a `SET LOCAL app.tenant_id = ...` on **every transaction** — a connection-pool-and-transaction discipline the generated runtime does not impose today.
- It is invisible to application-level reasoning and to the query-surface read path.

So RLS is proposed as an **optional second layer** (§7), authored after the application-level scope is in place, for belt-and-suspenders consumers — never as the primary.

### 2. Reuse the existing ALS — one field wider

Extend `RequesterContext` with an optional tenant id:

```diff
 export interface RequesterContext {
   readonly userId: string;
   readonly organizationId: string | null;
   readonly scope?: RequesterScope;
   readonly orgUserIds?: readonly string[];
+  /**
+   * The tenant the request acts within. Seeded at the SAME boundary that
+   * seeds userId (see tenant-context.ts "Where to set it"). Read by
+   * BaseRepository.scopePredicate() when behaviors.tenantScoped === true.
+   *   - string  → scope every read/write to this tenant.
+   *   - null    → the "null-tenant" partition (system/cross-tenant rows);
+   *               filters with IS NULL, stamps NULL on create.
+   *   - absent  → no tenant established; lenient = unscoped, strict = throw.
+   */
+  readonly tenantId?: string | null;
 }
```

The same `withRequester({ userId, organizationId, tenantId }, fn)` call site that already exists at each boundary (`tenant-context.ts:8-17`) now carries the tenant too. No new ALS, no new propagation path, no new injection plumbing.

*Revision 2026-11-11 (#853):* `userId` and `organizationId` are optional on `RequesterContext`. A boundary that establishes only a tenant (a job, a webhook) writes `withRequester({ tenantId }, fn)`. The user axis is the only reader of `userId`: a `user_tracking` repository in `'user'` scope throws `MissingUserIdError` when a context is active but carries no `userId`, under `strict` **and** `lenient`: the user-axis twin of `MissingTenantIdError`. `lenient` still relaxes only a *missing* context (no context at all reads unscoped, as before); a context that is present but lacks the user axis the entity needs is a programming error, and reading unfiltered would hand a tenant-only caller every user's rows. `'org'` / `'superuser'` scopes do not read `userId` and are unaffected. One owner: `userScopePredicateFor` (`scope-filters.ts`), which root reads, by-id writes and include hops all call.

*Revision 2026-12-23 (ACCESS-2b-1):* **a job, a webhook or a timer no longer writes `withRequester({ tenantId }, fn)`.** That names a tenant and nobody, and work the app does itself has an actor now: write `access.runAs(systemActor(tenantId), fn)` (`access` is `app.system('access')`, or `ACCESS` under Nest). Inside a requester that names nobody, a permission check answers 401 and a job's start, or a sync's, is refused unless it names the tenant itself. `withRequester({ tenantId }, fn)` stays what a request's own tenant step may set, where a stranger may read a tenant's public rows.

Add a `getTenantId()` helper next to the existing scope helpers (`tenant-context.ts:132-175`):

```ts
/** Read the ambient tenantId. Mode-aware: strict throws on absence. */
export function getTenantId(enforcement: 'lenient' | 'strict'): string | null | undefined {
  const ctx = enforcement === 'strict' ? requireRequester() : tryGetRequester();
  return ctx ? ctx.tenantId : undefined;     // `undefined` = no context (lenient)
}
```

Add `tenantScoped` to the repository's `BehaviorConfig` (`base-repository.ts:30-34`):

```diff
 export interface BehaviorConfig {
   timestamps: boolean;
   softDelete: boolean;
   userTracking: boolean;
+  tenantScoped: boolean;
 }
```

### 3. The scope predicate + the create stamp (the diff that does the work)

A new `tenantPredicate()` mirrors `scopePredicate()` (`base-repository.ts:273-292`) line-for-line, and `scopeAnd()` (`:300-312`) AND-s it in alongside the user scope and soft-delete guard. Because `scopeAnd()` is what `baseQuery()`, `update()` and `delete()` all call, **every read and every by-id write is covered by this single addition**:

```diff
 protected scopeAnd(extra?: SQL, opts?: { softDelete?: boolean }): SQL | undefined {
   const conditions: SQL[] = [];
   if (opts?.softDelete) conditions.push(isNull(this.table['deletedAt']));
   const scope = this.scopePredicate();
   if (scope) conditions.push(scope);
+  const tenant = this.tenantPredicate();
+  if (tenant) conditions.push(tenant);
   if (extra) conditions.push(extra);
   if (conditions.length === 0) return undefined;
   if (conditions.length === 1) return conditions[0];
   return and(...conditions);
 }

+protected tenantPredicate(): SQL | undefined {
+  if (!this.behaviors.tenantScoped) return undefined;
+  const tenantId = getTenantId(this.scopeEnforcement);
+  if (tenantId === undefined) return undefined;          // lenient, no context → unscoped (see §4)
+  return tenantId === null
+    ? isNull(this.table['tenantId'])
+    : eq(this.table['tenantId'], tenantId);
+}
```

`create()` (`base-repository.ts:188-195`) stamps `tenant_id` from the ambient context, exactly as `withTimestamps()` stamps `createdAt`:

```diff
 async create(input: Partial<TEntity>, tx?: DrizzleTx): Promise<TEntity> {
-  const data = this.withTimestamps(input as Record<string, unknown>, 'create');
+  const data = this.withTenant(
+    this.withTimestamps(input as Record<string, unknown>, 'create'),
+  );
   const rows = await this.runner(tx).insert(this.table).values(data as any).returning();
   return rows[0] as TEntity;
 }

+protected withTenant(input: Record<string, unknown>): Record<string, unknown> {
+  if (!this.behaviors.tenantScoped) return input;
+  // An explicitly-supplied tenant_id wins (cross-tenant tooling under
+  // runUnscoped may set it deliberately); otherwise stamp from the ALS.
+  if (input['tenantId'] !== undefined) return input;
+  const tenantId = getTenantId(this.scopeEnforcement);   // throws in strict if absent (§4)
+  return { ...input, tenantId: tenantId ?? null };
+}
```

`update()` and `delete()` need **no change**: they already route through `scopeAnd(eq(table.id, id))`, so a cross-tenant write matches zero rows and is a no-op (the same "returns null/[] — identical to truly doesn't exist" not-found semantics the ALS doc already documents, `tenant-context.ts:33-37`). No existence oracle leaks across tenants.

### 4. Fail-closed, governed by `scopeEnforcement`

A `tenant_scoped` entity with **no ambient tenant and not inside an explicit unscoped block** is the dangerous case — it is the difference between "isolate" and "leak the union of all tenants." Behavior is governed by the existing `scopeEnforcement` knob (`base-repository.ts:80`), reusing its semantics verbatim:

- **`'strict'` (recommended for tenant-scoped consumers):** `getTenantId('strict')` calls `requireRequester()`, which throws when no context is active (`tenant-context.ts:109-118`). A missing boundary is a loud failure, not a silent cross-tenant read. On the **write** path, codegen additionally throws a repository-level `MissingTenantIdError` — a direct mirror of the jobs one (`jobs-errors.ts:93-103`) — so a tenant-scoped `create()` with no resolvable tenant fails at the call site rather than persisting an orphaned-or-leaked row.
- **`'lenient'` (default, for additive adoption):** no context → `tenantPredicate()` returns `undefined` → unscoped, preserving pre-scoping behavior so flipping `tenant_scoped: true` is non-breaking until a boundary installs `withRequester(...)` (the identical additive-adoption story the `scopeEnforcement` docblock already states for `userTracking`, `base-repository.ts:71-79`).

The new repository `MissingTenantIdError` follows the jobs error's three-state contract (`jobs-errors.ts:88-102`): a resolvable tenant string passes; an **explicit** `null` tenant passes and writes the null-tenant partition (cross-tenant background work); an **absent** tenant under strict throws.

### 5. Per-entity opt-in: `tenant_scoped: true`

A single entity-YAML flag drives three emission changes. Add it to `EntityDefinitionSchema` (`src/schema/entity-definition.schema.ts:830-952`, alongside the existing top-level `eav` / `unique_indexes` flags):

```ts
// Repository-level tenant isolation (ADR-042). When true, codegen:
//   (a) emits a nullable `tenant_id` column on this entity's table,
//   (b) sets `tenantScoped: true` in the generated BehaviorConfig,
//   (c) makes `queries: { by:[x], unique:true }` emit a COMPOSITE
//       (tenant_id, x) unique index + a tenant-scoped finder.
// Defaults to false. There is NO per-entity OVERRIDE today (see §note).
tenant_scoped: z.boolean().optional().default(false),
```

The three emission sites, with line-accurate anchors:

**(a) The `tenant_id` column.** The clean-lite-ps schema is emitted by `templates/entity/new/clean-lite-ps/entity.ejs.t`. Add a `tenant_id` column in the behavior-fields region (next to the `hasTimestamps` / `hasSoftDelete` blocks at `entity.ejs.t:64-70`), nullable by default per §7:

```ejs
<%_ if (tenantScoped) { _%>
    tenantId: uuid('tenant_id'),
<%_ } _%>
```

**(b) The `BehaviorConfig` flag.** The generated repository's behavior literal is at `templates/entity/new/clean-lite-ps/repository.ejs.t:104-108`. Add one line, exactly mirroring `userTracking`:

```diff
   protected override readonly behaviors: BehaviorConfig = {
     timestamps: <%= !!hasTimestamps %>,
     softDelete: <%= !!hasSoftDelete %>,
     userTracking: <%= !!hasUserTracking %>,
+    tenantScoped: <%= !!tenantScoped %>,
   };
```

(The guard at `repository.ejs.t:101` must also fire when `tenantScoped` is set, so the literal is emitted for a tenant-scoped-but-otherwise-behaviorless entity.)

**(c) Composite unique → `(tenant_id, x)`.** This is the subtle, must-get-right part. A `tenant_scoped` entity may legitimately have two rows with the same `email` (tenant A's user and tenant B's user). A single-column `unique: true` would forbid that. So when `tenant_scoped`, every declared single-column uniqueness (`queries: { by: [x], unique: true }` per `QueryDeclarationSchema`, `entity-definition.schema.ts:571-578`; and field-level `unique: true`, `BaseFieldSchema:199`) must be rewritten as a **composite `(tenant_id, x)`** unique index, and the generated `findByX` finder gains the ambient tenant filter for free via `baseQuery()` (the finder already calls `baseQuery()` at `repository.ejs.t:115`, so once `tenantScoped` is in `BehaviorConfig` the tenant predicate is AND-ed in with no template change to the finder body).

The composite-index machinery **already exists** — it is `processUniqueIndexes()` in `templates/entity/new/clean-lite-ps/prompt-extension.js:601-609`, which emits `uniqueIndex('<name>').on(<cols>)` into the pgTable extra-config callback consumed at `entity.ejs.t:73-81` (`clpTableConstraints`). The `external_id_tracking` behavior is the existing precedent for *machine-synthesized* composite uniqueness: it injects a `uniqueIndex` over `(provider, external_id)` (`prompt-extension.js:642-646`, `:1308`). Tenant scoping reuses that path: when `tenant_scoped`, prepend `tenant_id` to each single-column unique's column list before it reaches `processUniqueIndexes()`, and suppress the bare per-field `.unique()` in favor of the composite. This is additive code in `prompt-extension.js`, not a new emission paradigm.

> **Note — superseded by the 2026-11-11 revision note (#791).** The project-wide default now exists as
> `tenancy.column`, and `tenant_scoped: { column }` overrides it per entity. Opt-in itself is still per entity.
>
> **Original note — no per-entity *override* today.** `tenant_scoped` is an opt-*in*; there is no inverse "this one entity escapes a project-wide tenant default," because there is no project-wide default. If a future `codegen.config.yaml` `tenancy.default_scoped: true` lands, the per-entity flag becomes the override; until then opt-in is the only axis.

### 6. Jobs / background context — enter the ALS from the run's `tenantId`

HTTP/tRPC requests seed the ALS at their boundary from the validated principal — the consumer wires *where the tenant comes from* (e.g. a JWT `tenantId` claim), exactly as they wire the `userId` source today (`tenant-context.ts:8-17`). Codegen does not invent the source; it consumes whatever the boundary installs.

**Jobs have no request**, so the worker must establish the scope itself. The job worker run loop is `runtime/subsystems/jobs/job-worker.ts`; the handler executes inside `processRun()` at `job-worker.ts:684` (`await handler.run(ctx)`). The claimed row already carries its tenant (`claimed.tenantId`, the same field threaded into the cascade-cancel at `job-worker.ts:749`). Wrap the handler body in `withRequester` from the run's persisted tenant:

```diff
-      const output = (await handler.run(ctx)) as Record<string, unknown> | undefined;
+      const output = (await withRequester(
+        { userId: claimed.userId ?? SYSTEM_USER, tenantId: claimed.tenantId },
+        () => handler.run(ctx) as Promise<Record<string, unknown> | undefined>,
+      ));
```

This makes every entity-repository read/write performed *inside* a job handler automatically tenant-scoped to the job's own tenant — the background-work counterpart of the HTTP boundary, and the natural completion of JOB-8's existing per-run tenancy. (The `userId` source for the audit-trail field is a consumer concern; jobs that act on behalf of a user persist it, system jobs use a sentinel.)

### 7. Rollout / migration: nullable → backfill → NOT NULL → (optional) RLS

Codegen emits schema and code; it **cannot backfill a consumer's existing rows**. So the column ships nullable and the consumer tightens it in their own migration sequence:

1. **Emit `tenant_id` NULLABLE.** Flipping `tenant_scoped: true` + regen + `db-diff` produces an additive, non-destructive `ADD COLUMN tenant_id uuid` (every existing row gets `NULL`). Under `scopeEnforcement: 'lenient'` nothing breaks yet.
2. **Backfill.** The consumer writes a one-time migration/script setting `tenant_id` to the correct tenant for existing rows (for a host that trusted a single tenant until now, that is one seed tenant).
3. **Flip NOT NULL.** Once backfilled, the consumer adds `ALTER COLUMN tenant_id SET NOT NULL` and flips the repo to `scopeEnforcement: 'strict'`. From here, a missing-tenant boundary fails loud.
4. **(Optional) Add RLS.** For defense-in-depth, the consumer authors `ENABLE ROW LEVEL SECURITY` + a `CREATE POLICY USING (tenant_id = current_setting('app.tenant_id')::uuid)` per tenant-scoped table, and a boundary that issues `SET LOCAL app.tenant_id` per transaction. This is the §1 "optional second layer" and is purely consumer-authored migration SQL; codegen does not emit it in v1.

Each step is independently shippable, and steps 1-2 are non-breaking, which is what lets a live consumer adopt incrementally.

### Insufficient injection points (the discipline this does NOT cover)

The repository choke point covers `findById` / `findByIds` / `list` / `count` / `exists` (all via `baseQuery`), `create`, `update`, `delete`, and the declarative `findByX` finders — because every one routes through `baseQuery()`/`scopeAnd()`/`create()`. It does **not** cover, and these each need manual `scopeAnd()` / `getTenantId()` discipline, documented loudly for adopters:

- **Raw `this.db.select()` outside `baseQuery()`.** Any hand-authored repository method that builds its own select bypasses the guard. The base already warns about this for the soft-delete/scope case (`base-repository.ts:243-253` — "Pass the leaf predicate as `extra` rather than chaining a second `.where(...)`"); the same rule now also protects tenant isolation. Hand-rolled selects MUST pass through `baseQuery(extra)` or AND in `this.tenantPredicate()` themselves.
- **A hand-written `INSERT ... ON CONFLICT`.** The generated upserts are covered (`BaseRepository.upsertRows`, UPSERT-1), and so is the integration sink's (`integrationUpsertOne`: the stamp and `conflictTarget()`). A hand-authored one must do both itself: stamp the tenant, and name it in the conflict target, which decides the row before any `WHERE`.
- **Future query-surface / aggregation read paths.** `@pattern-stack/query-surface` reads do not go through `BaseRepository` at all. Tenant scoping there is a separate seam (a scope fold in the query builder) and is explicitly out of scope for this ADR — flagged so no one assumes the repo fix covers analytics.
- **Multi-write transactions.** Inside a `db.transaction(...)`, only writes that go through the repository's `create()`/`scopeAnd()` honor the tenant; a raw `tx.insert(...)`/`tx.update(...)` in the same transaction does not. Compound writes must route every statement through the repo or stamp/filter by hand.

These are the irreducible remainder. The ADR's claim is "isolation-by-default for the generated path," not "isolation no hand-authored code can defeat."

## Consequences

**Positive.**

- **Isolation-by-default once opted in.** A `tenant_scoped: true` entity reads and writes its own tenant with zero hand-authored filtering on the generated path — the gap between "presence-enforced" and "isolated" closes.
- **One mechanism, one choke point.** Reads, by-id writes, and creates are all covered by a single `tenantPredicate()` + `withTenant()` addition to `BaseRepository`, because every path already funnels through `scopeAnd()`/`create()`.
- **It is a mirror, not an invention.** `tenantScoped` is structurally `userTracking` with `tenant_id` instead of `user_id`; it reuses the ALS, the `scopeEnforcement` knob, the not-found semantics, the additive-adoption story, the jobs `MissingTenantIdError` shape, and the existing composite-index emitter. Minimal new surface, maximal reuse of proven code.
- **Mechanizes a deferred host decision.** A host application's "hardened multi-tenant flip" becomes a config + boundary-interceptor change rather than an N-repository hand-port.

**Cost / negative.**

- **Escape-hatch discipline.** Cross-tenant code paths (registration's tenant-by-domain lookup, super-admin tooling, the tenant table itself) MUST use the mandatory escape hatches — `withTenant(tenantId, fn)` to override and `runUnscoped(fn)` to drop the filter entirely (thin wrappers over `withRequester`; without them you cannot even *resolve* a tenant at signup, since the tenant lookup itself can't be tenant-scoped). Forgetting `runUnscoped` in tooling yields confusing empty results; this is the cost of fail-closed.
- **Raw-query gaps** (the "insufficient injection points" list) remain a manual responsibility and need consumer documentation.
- **Composite-unique migration is a real schema change.** Flipping `tenant_scoped` on an entity with existing single-column uniques rewrites those constraints to `(tenant_id, x)`; the consumer must drop the old unique and add the composite in their migration. Atlas surfaces this as a diff to review, not a silent change.
- **Strict mode is unforgiving by design.** Once on strict + NOT NULL, any code path that reaches a tenant-scoped repo without a boundary throws. That is the point, but it raises the bar on test setup (tests must `withRequester(...)` or `runUnscoped(...)`, the same rule the ALS doc already states for `userTracking` tests, `tenant-context.ts:39-43`).

**Neutral.**

- The `tenant_id` column is `uuid` to match the generated `defaultRandom()` id shape; a host with a non-uuid tenant key adjusts the emitted type the same way they would any FK.
- RLS remains entirely optional and consumer-authored — codegen's posture is unchanged unless a future ADR opts to emit policies.
- The `null` tenant partition (system/cross-tenant rows) is a first-class value, mirroring the jobs `tenant_id = NULL` cross-tenant-work semantics (`jobs-errors.ts:96-102`), not a second-class hack.

## Alternatives considered

- **Service-layer scoping.** Filter in the generated service instead of the repository. **Rejected:** services are hand-authored under ADR-001 and routinely bypassed by direct repo reads (ADR-001 rule 2, "reads may shortcut"); a filter there is missable and route-around-able. The repository is the only fully-codegen-owned layer every path must traverse.
- **DB RLS as the primary.** **Rejected as primary, adopted as optional §7 layer:** RLS needs per-table policies, `ENABLE ROW LEVEL SECURITY` per entity, and a `SET LOCAL` per transaction (a pool/transaction discipline the runtime doesn't impose), and it is invisible to the application + query-surface read paths. Excellent second line of defense, wrong first line.
- **A query-builder wrapper.** Wrap Drizzle's `select`/`insert` in a tenant-aware shim. **Rejected:** it duplicates the `scopeAnd()`/`baseQuery()` choke point that already exists, would need every repo to adopt the wrapper, and fights Drizzle's `.where()`-overrides-not-ANDs footgun the base already solved (`base-repository.ts:248-252`).
- **Per-entity hand-authored filters.** The status quo — every consumer writes `WHERE tenant_id = ?` per repo. **Rejected:** this is precisely the mechanical, per-entity, easy-to-forget work codegen exists to eliminate (ADR-001 "manual consistency across N modules is a losing battle"). It is also exactly what one forgotten line turns into a cross-tenant leak.

**Why repository-level + ALS wins:** it is a single choke point (already the case for `userTracking`), codegen-owned end to end, and a structural mirror of a mechanism already shipped, tested, and trusted in this exact pipeline — the lowest-risk way to make isolation the default.

## Follow-ups — closed 2026-09-20 by TEN-1 (#585)

These were written as implementation-time questions. All five are answered; kept here with their answers rather
than deleted, because the answers are the decisions.

1. **The escape hatches shipped as `withTenantScope(tenantId, fn)` and `withAllTenants(fn)`** — not the working
   names `withTenant` / `runUnscoped`. They match the existing `withUserScope` / `withOrgScope` /
   `withSuperuserScope` family, and `withTenant` would have collided with the repository's stamp helper.
   `runUnscoped` also could not be a thin `withRequester` wrapper as proposed: under strict, clearing `tenantId`
   *throws* rather than unscoping, so dropping the filter needs its own context field —
   `tenantScope: 'tenant' | 'all'`.

   **And the hatches are not symmetric, which this ADR did not anticipate.** `withAllTenants` is a READ hatch:
   inserts inside it must name their owner explicitly, and by-id **updates and deletes are refused outright**. With
   the tenant filter dropped, `scopeAnd(eq(id, …))` matches whichever tenant owns that id, so the statement's blast
   radius is every tenant at once. `withTenantScope` is the way to write across the boundary deliberately.

2. **`userId` for system jobs: a sentinel.** `job_run` has no `user_id` column at all, so there was nothing to read
   and no "nullable" option. `SYSTEM_ACTOR_ID` ships in `tenant-context.ts`, paired at every use with
   `scope: 'superuser'` — without which entering the ALS would newly scope every `userTracking` repository inside
   every job to a user that does not exist.

3. **There is nothing to suppress.** `clean-lite-ps` emits **no** single-column uniqueness — not for a field-level
   `unique: true`, not for `queries: { unique: true }`. The premise of §5(c) does not hold for the pipeline in
   scope, so the question is void rather than answered. What the pipeline *does* emit — top-level
   `unique_indexes:` and the `external_id_tracking` constraint — both gained the `tenant_id` prefix, and a unit
   test asserts no bare unique appears.
   *(Superseded by the 2026-10-31 revision note: since #511 a field-level `unique: true` is emitted, tenant-prefixed.)*

4. **Done, and it is an integration fixture rather than a smoke one.** Isolation is a property of the SQL that
   reaches the database, and a smoke typecheck cannot observe it. `test/scaffold/tests/tenant-scoping.test.ts`
   runs the matrix against real Postgres; `test/smoke/fixtures/tenant_note.yaml` covers the emission's
   *compilation* in both runtime modes, which is the separate thing a smoke is good for.

5. **The adoption checklist stands, in this order:** install the boundary that seeds
   `withRequester({ userId, tenantId })` from the access token's tenant claim → flip `tenant_scoped: true` per
   entity and regen → backfill existing rows to the seed tenant → flip `NOT NULL`. The boundary comes first now
   (see the 2026-09-20 note), and `scopeEnforcement` is no longer a step, because a tenant-scoped entity is emitted
   strict.

## Open follow-ups (tracked as issues)

- ~~**#702** — cross-table integration FK resolution is unscoped.~~ *Closed 2026-12-23: a parent named by its external id
  is looked up in the caller's tenant, through the scope the relations manifest prints for its table (IDENT-1), and a
  junction's sync resolves both ends the same way (LINK-1).*
- **#703** — done (UPSERT-1, 2026-12-23) for an upsert on a unique the entity declares. A generated batch upsert on a
  natural key is #780.
- ~~**#704** — junction repositories are not tenant-scopable; the residual is bounded but real.~~ *Closed 2026-12-23
  (LINK-1, `docs/specs/LINK-1.md`): a junction row is in scope exactly when both the rows it joins are. No tenant column
  and no key to declare: the scope is derived from the two entities, and a repository's reads and writes of a link, every
  hop into it and the scoped client (SCOPE-1) apply it. A junction's sync applies the tenant alone.*
- RLS (§7 step 4) remains optional and consumer-authored. Codegen emits no policies.
