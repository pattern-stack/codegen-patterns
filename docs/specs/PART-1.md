# PART-1 — `part_of`: the owns edge

> The `relationship:` kind and its `relationship new`, named below, are gone: a link is an entity (PART-3).

**Status:** Implemented (branch `dugshub/part-of`)
**Date:** 2026-11-28
**Decision:** ADR-048 §2 (two kinds of edge), build step 1
**Project:** #578 · relation graph
**Governed by:** charter (`.ai-docs/stacks/relations-v2-and-semantic-model/PROJECT.md`) §4 · CLAUDE.md § Operating
Principles (no backwards compatibility; a choice made from a value is a table)

## Why

ADR-048 splits edges into two kinds. *Refers to* is `belongs_to`, which exists. *Owns* is new: a part declares
`part_of` on itself, naming its owner. This step adds the key, its rules, its constraints and its graph edges, and
nothing else. Shapes, link writes and the deletions are later steps.

## The YAML

```yaml
# opportunity_line_item.yaml
relationships:
  opportunity:
    type: part_of
    target: opportunity
    foreign_key: opportunity_id
    inverse: line_items        # required: the owner's name for its parts
```

| Key | On `part_of` |
|---|---|
| `target`, `foreign_key` | as on `belongs_to` |
| `inverse` | **required**. It names the owner's to-many edge. |
| `match` | allowed (a composite key onto the owner, RFC-0006), as on `belongs_to` |
| `nullable` | refused: "a part always has its owner; `part_of`'s key is required". Also refused on the key's own `fields:` entry, which would otherwise make the column nullable on its own |
| `index` (on the key's field) | optional: the key is indexed by default, since every include and cascade queries it; `index: false` on the field turns it off (2026-12-23: the rule is now every reference's, [REF-1](REF-1.md)) |
| `on_delete` | refused: "a part is deleted with its owner; `part_of` is always `cascade`" |
| `through` | refused: "`part_of` is a direct edge" |

**A part is stored as its own rows.** Always a table of its own with a foreign key to its owner, never an array or
a JSON column on the owner (Doug, 2026-11-28: second normal form). Whether it reads back as a list or as one row is a
read question (below), never a storage one.

## One table: what each relationship type is

`src/schema/relationship-kinds.ts`, one row per `type`, typed `satisfies Record<RelationshipType, RelationshipKind>`
so `tsc` refuses a type without a row, read through `rowFor`:

| type | `holdsKey` | `cardinality` | `owns` | `onDelete` (default) | `nullable` allowed | `indexedByDefault` | `joinShape` |
|---|---|---|---|---|---|---|---|
| `belongs_to` | yes | one | no | `restrict` | yes | no | `belongs_to` |
| `part_of` | yes | one | yes | `cascade` (fixed) | no | yes | `belongs_to` |
| `has_many` | no | many | no | — | — | — | `has_many` |
| `has_one` | no | one | no | — | — | — | `has_one` |

2026-12-23: the `indexedByDefault` column is gone. Every reference is indexed unless something serves it: [REF-1](REF-1.md).

`joinShape` is how a reader that knows only the three join shapes sees the edge: the semantic model (which query-surface
reads) gets a `part_of` as the `belongs_to` it stores.

- Every site that reads `type === 'belongs_to'` to mean "the foreign key is on this table" reads `holdsKey` instead.
  About 35 sites in some 20 files: the schema's FK-column sets, `load-entities`, tenancy, inheritance (`match:`, M1–M5),
  `entity-locals.js` (`processBelongsTo`), `inheritance.mjs`, REL-1's `build-graph`, the semantic model, the frontend
  store, the analyzer, the integration emitters, roles' merge, Studio's adapter. A site that means `belongs_to` and
  only that keeps its literal and says why.
- `on_delete` loses its schema `.default('restrict')`. The default is the row's, and one function, `onDeleteOf(rel)`,
  is the only reader. `onDeleteAction` keeps mapping it to the constraint fact. As built, a `has_many` / `has_one` no
  longer carries `onDelete: 'restrict'` in the parsed model or the serialized graph: it holds no key, so it has none
  (ADR-021 already said `on_delete` means nothing there).
- The emitted editor schema (`entity-definition.schema.json`) regenerates.

## Rules across files

In `src/parser/validate-parts.ts`, beside `validate-inheritance.ts`, run wherever that runs (`entity new`, `entity
validate`, Studio's write check). Each error names the part, the owner and the key.

| # | Rule |
|---|---|
| P1 | At most one `part_of` per entity. |
| P2 | The owner exists in the set and is not the part itself. |
| P3 | No cycle through `part_of` (a part of a part of … itself). Chains are fine. *Since FAM-2, nor one that comes back through a family (`inherits:`).* |
| P4 | A part's `context:` equals its owner's: both absent, or the same value. |
| P5 | A part is `tenant_scoped` exactly when its owner is, on the same column. A family member's tenancy is its base's (R5), so a part of a child entity works. |
| P6 | The owner declares no `has_many` / `has_one` onto the part over the same key. `inverse` already is that edge, so two would be two names for one edge. |
| P7 | `inverse` collides with no relation key on the owner (declared, roles, inheritance edges, another part's `inverse`), nor with a column of the owner's table or its base's, under the name the code reads it by (`createdAt`, `tenantId`; `entityTableColumns` lists them). `push` throws on a collision between relations, and Drizzle refuses a relation named like a column when the app starts; P7 says both at generation. |
| P8 | *(Gone, 2026-12-23, KEY-1.)* It asked for a NOT NULL tenant column on both sides. A part's key is an ordinary held reference now, and `validateReferences` refuses a part whose own rows may belong to no tenant. The owner's may: such an owner has no parts. |

P4 is an agreement check, not a derivation (Doug, 2026-11-28). Deriving a part's context from its owner would need
the owner's YAML at every naming site (`entityModuleNaming`, wiring, the barrels). ADR-048 says `part_of` implies the
owner's context, so deriving it is a **follow-up**: the part omits `context:` and the naming lookup resolves it.

## The tenant pin (Doug, 2026-11-28)

A tenant-scoped part's foreign key is composite: `(owner_id, tenant_id) → owner(id, tenant_id) ON DELETE CASCADE`, in
place of the single-column `.references()`. The owner offers `unique(id, tenant_id)` for it. So Postgres itself
refuses a part under another tenant's owner (`test/scaffold/tests/parts.test.ts` P-3, SQLSTATE 23503), and the YAML
agreement check (P5) says it before generation.

> **Revision 2026-12-23 (KEY-1).** This is no longer a part's own rule: every reference between two tenant-scoped entities is
> held the same way, `keyPairsOf(rel, { own, target })` says so once, and `deriveEntityKeys` (`src/derived/constraints/keys.ts`) is
> what the constraints block, the owner's `unique(id, tenant)` and the validator read. The key is named `<table>_<relationship>_fk`, with its columns when it has a `match:` too, or a `foreign_key:` other than `<relationship>_id`.

The parsed model's `match` stays the YAML's. M1–M5 check what an author wrote; the implied pair is checked by P5 and
`validateReferences`. The part's tenant column is filled from the requester as on any tenant-scoped insert. There is no subquery fill.

## The graph (REL-1)

`build-graph.ts` emits two edges per `part_of`:

- part → owner: `one`, keyed by the relationship name, **not optional** (the key is required), scoped by the owner's
  scope.
- owner → parts: `many`, keyed by `camelCase(inverse)`, scoped by the part's scope. Both edges carry the part's
  origin, `<part>.relationships.<name>`, as an `inherits:` does: one relation, two edges, so the derived surface lists
  both include keys under it.

The owner's YAML does not mention the part. Its edge is read from the whole set, as a base's edges to its children
are (RFC-0006 §3.1). Scope rides on both edges' `where`, as on every edge (REL-2 §1).

## The typed include

`hasTypedInclude` gains a third whole-set input beside `inheritanceChildren`: the `part_of` edges pointing at this
entity (`partsOf(name, definitions)`, one function, beside `inheritanceChildrenOf`). An owner with parts gets
`columns+with` on every read. This closes REL-2's "an entity with no own relationship has no typed include" gap for
owners. The include allowlist (`api.includes`) can name the inverse path.

## What each layer emits

- **Table (both database pairs).** The part's key column is NOT NULL with `REFERENCES … ON DELETE CASCADE`, from
  `holdsKey` and the row's `onDelete`. SQLite's DDL reads the same constraint fact.
- **Repository, service, routes.** The part gets what a `belongs_to` gives (its key finder; the two-query parent
  fetch it also got when this was written is deleted, LAYER-1). The owner gets the include, and no new method.
- **Wiring.** No new constructor edge: `nest` and `pattern-stack` emit the same class graph they would for a
  `belongs_to`. The part keeps its own module, service and routes (ADR-048 step 5 decides more).
- **Frontend (FE-REL).** The owner's to-many edge comes through the manifest; nothing is re-derived. The store reads
  `holdsKey`.
- **Semantic model.** `holdsKey` for the foreign keys. The part is an ordinary entity there.
- **A kind of a part** (`inherits:` a base that is a part) is under the same owner: its row is the base's. It has no permission of its own either
  (ACCESS-2c-2), as PART-2 already gives it the owner's scope.
- **Studio.** A `part_of` row in `edge-kinds.ts` (its own line style and legend copy) and in `relationship-kinds.ts`
  (the form). The server writes a `part_of` and refuses one with no `inverse`. `part_of` is a spine tier: first in
  "ownership first", after `inherits:` in "inheritance first". Studio never imports generator values, so the
  serialized relationship carries the table's facts (`holdsKey`, `owns`) and the adapter reads those, not a literal.
  The owner declares no inverse, so a `part_of` is one line on its own.
- **Render counterparts.** A part's owner is a counterpart of the part (`inheritanceCounterparts`): a single-file
  `entity new` of the part re-renders the owner, whose include, edge and `unique(id, tenant)` come from the part.
- **Soft delete.** The cascade is the database's, so it fires on a hard delete only (ADR-021). *Since PART-2*
  (`docs/specs/PART-2.md`), a soft-deleted owner hides its parts on every read (`ownerScope`), and the soft-delete
  warning no longer names a part's key.

## Fixtures and gates (as built)

- **Baseline (Nest, Postgres):** `opportunity_line_item` (`part_of: opportunity`, `inverse: line_items`) in
  `test/fixtures/entities/`. The baseline, the api-surface goldens and the SQLite DDL golden regenerated: the new
  module, the barrels, `relations.ts` (`opportunities.lineItems`, a required `opportunity_line_items.opportunity`),
  one `part_of` relation in the surface, and `ON DELETE CASCADE` NOT NULL in the DDL.
- **Pattern-stack wiring:** `invoice_line` (`part_of: invoice`, context `billing`) in `fixtures-pattern-stack/`.
  `tsc` and the boot pass, and on Postgres (the integration job) `crud-check.ts` creates a line, reads the invoice
  `with: { lines: true }` through the context's repository bundle, deletes the invoice, and finds the line gone.
- **Integration (`test/scaffold/`, Postgres):** `work_order` (tenant-scoped owner) and `work_order_line` (its part),
  and `parts.test.ts`: P-1 the owner reads its lines through the generated repository; P-2 another tenant's owner
  does not come back; P-3 the database refuses a part under another tenant's owner (23503, the pin); P-4 it refuses a
  part with no owner (23502); P-5 a hard delete of the owner deletes its parts.
- **Unit:** `src/__tests__/parser/validate-parts.test.ts` (the kinds table, each schema refusal, P1–P7, `partsOf`,
  `keyPairsOf`); `build-graph.test.ts` (both edges, the shared origin, a colliding inverse refused); `family-reads.
  test.ts` (the include gate counts parts); Studio's `spine-order.test.ts` (the `part_of` tier in both orders).
- Gates, after the last edit, under the shared lock: listed in the PR body.

## Docs in the same PR

`consumer-skills/entities/yaml-reference.md` (the key, its rules); CLAUDE.md (a short `part_of` paragraph and the
kinds table); this spec, as built.

## Out of scope

Shapes (step 3). Link writes on the owner, the `Link` capability, moving a part's module (step 5). Deleting
`relationship:` (step 2), `pattern: Junction` (step 5) and the composition methods (step 4). Where a part's YAML file
sits.

## Decided (Doug, 2026-11-28)

1. **Context:** the agreement check now. Deriving it from the owner is a follow-up.
2. **Tenant:** pinned in the database by the composite key above, plus the YAML check.
3. **One part per owner:** a list for now. Doug's concern was storage, and a part's storage is fixed (its own rows).

## Follow-ups

- ~~**Parts follow a soft-deleted owner.**~~ Built in PART-2: every read of a part filters on its owner's scope (an
  `EXISTS`), nothing is written to the parts.
- *(Done: the create in USER-1, a move there by an update in LAYER-3.)* **Refuse a part's create under a soft-deleted owner** (from PART-2). The key accepts it today, the create returns the
  row, and the part reads as missing until the owner is restored. Refusing it means the insert checks the owner under
  its scope (an `INSERT … SELECT … WHERE EXISTS`, as `match:` columns are filled by a subquery).
- ~~**A change event for a write to a part of a soft-deleted owner** (from PART-2's review).~~ Settled in LAYER-3: such a
  part is not found by an update or a delete, as by a read.
- **`upsertByNaturalKey`'s conflict guard** checks only the user axis, not `baseScope` / `ownerScope`, so a natural-key
  upsert can update a row whose base or owner is out of scope. This predates PART-2.
- **Derive a part's context from its owner.** The part omits `context:`; the naming lookup reads the owner's.
- **The single-part read.** A part whose foreign key sits alone in a unique index reads back as `T | null` (the owner
  edge is `one`), otherwise `T[]`. There is no YAML key for it. The cardinality has one home, the owner edge in
  `build-graph.ts` (today always `many`), so this is one uniqueness check there and in the include types.
