# An Integrated entity under a parent that is not integrated

Status: built (2026-11-28). This file is the post-build truth.

## The bug

`buildIntegrationSurface` (`templates/entity/new/backend/entity-locals.js`) gave every `belongs_to` of a
`pattern: Integrated` entity an FK resolver: the write carried `<relationKey>ExternalId`, and `integrationUpsertOne`
looked the parent up on `(provider, external_id)` in the parent's table. A parent that is not integrated
(`pattern: Base`, no `external_id_tracking`) has neither column, so the lookup was wrong for every row:
- with a NOT NULL key, the resolver was strict, and the default sink wrote `<writeKey>: null`, so every write threw;
- with a value in the write, the `SELECT` named columns the parent's table doesn't have.

Example: `area` and `light` sync from Home Assistant and `belongs_to: home`, which the app owns (`pattern: Base`).

## The decision: write the local key as given (option a)

A `belongs_to` names its parent in one of four ways, decided by the parent. One table, `PARENT_KEYS`
(`src/derived/integration/parent-keys.ts`); the first row whose predicate holds wins, as `chooseSpines` does. There is
no `if` on a pattern name: the predicates read the parent's resolved behaviors (`resolvedBehaviorNames`, declared plus
pattern-implied). Each row that resolves names its **lookup**; `local_id` names none. That field is the one owner of
"which kinds resolve": the generator's resolver rows (`PARENT_KEY_RESOLVERS`, entity-locals.js) and the runtime's
(`FK_LOOKUPS`, integrated-entity-repository.ts) are keyed by the lookup, not by the kind.

| Kind | Lookup | When | What the write carries | How the upsert writes it |
|---|---|---|---|---|
| `self` | `self` | a self-FK | `<relationKey>ExternalId` | resolved on this table |
| `external_id` | `parent` | the parent's own table has `external_id_tracking` | `<relationKey>ExternalId` | resolved on the parent's `(provider, external_id)` (`ref`) |
| `base_external_id` | `base` | the parent is a family child (`inherits:`) whose base has it | `<relationKey>ExternalId` | resolved on the base's `(provider, external_id)` (`ref`), inner-joined to the parent's own table (`via`) |
| `local_id` | — | neither | the FK column itself (`homeId`) | written as given (`localFks`) |

- The emitted resolver states its lookup: `{ column, writeKey, lookup: 'parent', ref: SCOPES.accounts }`. A self-FK
  emits no `ref`. A hand-written config missing what its lookup needs is refused naming the resolver.
- **Every lookup reads the caller's tenant only** (IDENT-1, 2026-12-23). `ref` was a bare table, `refTable`; it is now the
  relations manifest's entry for the parent, its table and scope as one value. A parent only another tenant has is
  unresolved.
- A parent with no definition in the set is refused, naming both. The CLI always passes the whole set.

Why not refuse (option b):
- The model is sound. The adapter knows which local parent it is syncing for (a connection belongs to one home), and
  the generated canonical already carries the local FK column: the find view projects `homeId`.
- Postgres still checks the key: a wrong id is a 23503 FK violation (`foreign_key_violation`).
- Refusing would force the parent to be Integrated with a made-up external id. That is the consumer's workaround,
  and it puts provider columns on a table no provider writes.

### A family child as the parent (the PM's call, 2026-11-28)

`external_id_tracking` lives on a family's base (R5), and a child's id is its base's id, so a child is integrated
through its base. Resolving on the base's `(provider, external_id)` gives the child's id, which is also the key an
adapter syncing that kind naturally holds. So the predicate is "the parent, or its base, tracks external ids". Only a
parent with neither is `local_id`.

The unsound case was checked: a base row can be of another kind, or have no child row. A plain lookup on the base
would return an id the FK (`→ <child>(id)`) refuses with a 23503 inside the upsert, a driver error that names a
constraint rather than the cause. The resolver therefore reads the id through an inner join on the child's own table
(`via`). A base row of another kind (or an orphan) is **unresolved**: a strict key fails the item with the resolver's
own message ("unresolved parent '…' (provider '…') for '<column>'"), and a nullable one stays null that run, as for
any unresolved parent.

## What was built

1. **The derivation.** `parentKeyOf(target, child, definitionOf)` returns `{ kind, lookup, base }`; `lookup` is the
   row's (`null` for `local_id`). The repository and the sink both read it, so the key the sink writes is the key the
   repository reads.
2. **Repository config.**
   - `IntegrationUpsertConfig` gains `localFks: IntegrationLocalFk[]` (`{ column, strict? }`), emitted on every
     Integrated repository, empty when every parent is integrated (an explicit list, not an optional field).
   - `IntegrationFkResolver` gains `lookup` (`self` | `parent` | `base`), `refTable` becomes optional (not emitted for
     `self`; `ref` since IDENT-1), and `via?: PgTable` is emitted only for a `base` lookup.
   - `fkResolvers` keeps only the resolved parents. The resolver per lookup is the `PARENT_KEY_RESOLVERS` table in
     `entity-locals.js` (`ref`, `via`); the runtime finds the id through `FK_LOOKUPS`, one row per
     lookup (no branch on the config).
   - The repository template imports each lookup table once: a table it already imports (its own, its base, its
     children, a `match:` source) is not imported again. An Integrated family base can resolve on its own table through
     its own child, which emitted both imports twice (TS2300).
   - A local key is the change's own statement about the parent, so it is **not** no-clobber the way a resolved FK is
     (for a resolver, null means "unresolved this run"; for a local key, null means "no parent"):
     - absent (`undefined`): left out of `values` and `set`, so the column is left alone;
     - `null` (or `''`, which is no id either): written as null in `values` and `set`, so the column is cleared;
     - an id: written to both.
     Without that, a light that left its room in the provider would keep the room locally, and the differ would see
     the difference and send the change again on every sync (review, 2026-11-28).
   - A strict (NOT NULL) local key refuses an absent, null or empty value: "`<Repo>.integrationUpsertOne: 'homeId' is
     required — its parent is not integrated, so the write carries the parent's local id (fill 'homeId' in the sink's
     buildWrite)`". An empty string used to pass and fail in Postgres as 22P02.
   - `<Entity>IntegrationWrite` gets `readonly homeId?: string | null`, and its doc comment names the local keys. No
     parent-table import is needed for one; a `via` resolver imports both tables.
3. **Sink.** `buildSinkInput` takes `definitionOf` (both callers pass the whole entity set) and splits the parents:
   external keys keep the `<writeKey>: null` seam; local keys go to `localFkWrites`, emitted as
   `homeId: record.homeId` with no seam. Both wirings share `buildSinkInput`, so Nest and pattern-stack are fixed
   together.
4. **Packaging.** `src/derived/integration/parent-keys.ts` is in the package's `files` (the templates import it).

## Output that changed

- Every Integrated repository's `integrationConfig` gains a `localFks: [...]` list (the baseline `contact` and
  `deal`, the render goldens that render one).
- A repository with a local-key parent loses that parent's resolver and import, and gains the write-type member and
  a doc line.
- Every emitted resolver states its `lookup`, and a self-FK's drops `refTable: 'self'`
  (`{ column: 'parentAccountId', writeKey: 'parentAccountExternalId', lookup: 'self' }`).
- A sink with a local-key parent gains its `record.<column>` lines. No other output changed.

## Tests

- **Unit, the derivation:** `src/__tests__/derived/integration/parent-keys.test.ts`.
- **Unit, the repository template:** `integration-repository-template.test.ts` (light under a Base home; light under
  a family child; the empty list).
- **Unit, the sink:** `sink-emission-generator.test.ts` (`buildSinkInput` splits the keys; the base writes
  `homeId: record.homeId`).
- **Runtime unit:** `integrated-entity-repository.spec.ts` (local key written without a lookup; absent leaves it,
  null and `''` clear it; the strict refusal of absent, null and `''`; the `base` lookup's join; a `base` config
  without `via` refused).
- **Unit, imports:** an Integrated family base whose parent is its own child imports each table once.
- **integration-emit golden:** the fixture's `lead` belongs_to a new Base `territory` (NOT NULL).
- **Postgres (`just test-integration`):** `test/scaffold/tests/integration-local-parent.test.ts` drives the generated
  configs on the real base class:
  - `smart_light` → `household` (NOT NULL): stored, a second run updates in place, a second run with another
    household moves it, a missing key refuses, a wrong id is a `foreign_key_violation`;
  - `smart_light` → `room` (nullable): an explicit null clears it and the next diff is `noop`; a write without the key
    leaves it;
  - `region_beacon` → `region`, both tenant-scoped: the local key is written and the row stamped with the caller's
    tenant;
  - `lamp_scene` → `lamp`, a child of `device`, whose base tracks external ids: the lamp's external id resolves through
    `devices` and `lamps`; a `plug` (another kind) is unresolved, with the resolver's message.

## What Postgres checks, and what it doesn't

"Postgres still checks the key" means **existence only**. A plain `belongs_to` has no composite tenant FK, so a local
id an adapter supplies from another tenant passes (the child row is still written in the caller's tenant). That is the
same exposure `create()` has today (#787). A parent named by its **external** id doesn't have it: since IDENT-1 every
resolver reads the caller's tenant only (#702).

## Follow-ups

- **A parent's tenant.** Pin a tenant-scoped child's local key to its parent's tenant (a composite `(fk, tenant)` FK,
  as a part's key is pinned), or check it in the write (#787).
- **Junction integration repositories.** `JunctionIntegrationRepository` resolves both endpoints on `(provider,
  external_id)` unconditionally, so a junction whose endpoint is a Base entity, or a family child, has this same bug.
  It predates this change; give the junction pipeline the same `PARENT_KEYS` reading.

## Docs

- `consumer-skills/integration/change-sources-and-sinks.md`: "How a write names each parent".
- RFC-0002: a dated revision note under the sink's FK seam.
- RFC-0006: the Integrated-vs-natural-key table's "Foreign keys" row.
