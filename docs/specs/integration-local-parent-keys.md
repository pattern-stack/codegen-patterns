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

A `belongs_to` names its parent in one of three ways, decided by the parent. One table, `PARENT_KEYS`
(`src/derived/integration/parent-keys.ts`); the first row whose predicate holds wins, as `chooseSpines` does. There is
no `if` on a pattern name: the predicates read the parent's resolved behaviors (`resolvedBehaviorNames`, declared plus
pattern-implied).

| Kind | When | What the write carries | How the upsert writes it |
|---|---|---|---|
| `external_id` | the parent's own table has `external_id_tracking` | `<relationKey>ExternalId` | resolved on the parent's `(provider, external_id)` (`fkResolvers`), as before |
| `base_external_id` | the parent is a family child (`inherits:`) whose base has it | `<relationKey>ExternalId` | resolved on the base's `(provider, external_id)`, inner-joined to the parent's own table (`via`) |
| `local_id` | neither | the FK column itself (`homeId`) | written as given (`localFks`) |

- A self-FK reads the entity's own definition, so it is always `external_id` (an Integrated entity tracks external ids).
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

1. **The derivation.** `parentKeyOf(target, child, definitionOf)` returns `{ kind, resolves, base }`. `resolves` is the
   row's: true for both external kinds. The repository and the sink both read it, so the key the sink writes is the
   key the repository reads.
2. **Repository config.**
   - `IntegrationUpsertConfig` gains `localFks: IntegrationLocalFk[]` (`{ column, strict? }`), emitted on every
     Integrated repository, empty when every parent is integrated (an explicit list, not an optional field).
   - `IntegrationFkResolver` gains `via?: PgTable`, emitted only for a `base_external_id` parent.
   - `fkResolvers` keeps only the resolved parents. The resolver per kind is the `PARENT_KEY_RESOLVERS` table in
     `entity-locals.js` (write key, lookup table, its import, `via`).
   - `integrationUpsertOne` copies a local key from `write[column]` into `values`, and into `set` only when it is
     non-null (the same no-clobber rule as a resolved FK).
   - A strict (NOT NULL) local key that is missing throws: "`<Repo>.integrationUpsertOne: 'homeId' is required — its
     parent is not integrated, so the write carries the parent's local id (fill 'homeId' in the sink's buildWrite)`".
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
- A sink with a local-key parent gains its `record.<column>` lines. No other output changed.

## Tests

- **Unit, the derivation:** `src/__tests__/derived/integration/parent-keys.test.ts`.
- **Unit, the repository template:** `integration-repository-template.test.ts` (light under a Base home; light under
  a family child; the empty list).
- **Unit, the sink:** `sink-emission-generator.test.ts` (`buildSinkInput` splits the keys; the base writes
  `homeId: record.homeId`).
- **Runtime unit:** `integrated-entity-repository.spec.ts` (local key written without a lookup, the strict refusal,
  no-clobber on null, the `via` join, another kind unresolved).
- **integration-emit golden:** the fixture's `lead` belongs_to a new Base `territory` (NOT NULL).
- **Postgres (`just test-integration`):** `test/scaffold/tests/integration-local-parent.test.ts` drives the generated
  `smart_light` → `household` config: the write is stored, and a second run updates in place; a missing key refuses;
  a wrong id is a `foreign_key_violation`. The `via` path is unit-tested only: no scaffold family has an integrated
  base.

## Docs

- `consumer-skills/integration/change-sources-and-sinks.md`: "How a write names each parent".
- RFC-0002: a dated revision note under the sink's FK seam.
- RFC-0006: the Integrated-vs-natural-key table's "Foreign keys" row.
