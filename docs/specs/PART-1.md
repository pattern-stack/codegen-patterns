# PART-1 — `part_of`: the owns edge

**Status:** Draft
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
| `nullable` | refused: "a part always has its owner; `part_of`'s key is required" |
| `on_delete` | refused: "a part is deleted with its owner; `part_of` is always `cascade`" |
| `through` | refused: "`part_of` is a direct edge" |

## One table: what each relationship type is

`src/schema/relationship-kinds.ts`, one row per `type`, typed `satisfies Record<RelationshipType, RelationshipKind>`
so `tsc` refuses a type without a row, read through `rowFor`:

| type | `holdsKey` | `cardinality` | `owns` | `onDelete` (default) | `nullable` allowed |
|---|---|---|---|---|---|
| `belongs_to` | yes | one | no | `restrict` | yes |
| `part_of` | yes | one | yes | `cascade` (fixed) | no |
| `has_many` | no | many | no | — | — |
| `has_one` | no | one | no | — | — |

- Every site that reads `type === 'belongs_to'` to mean "the foreign key is on this table" reads `holdsKey` instead.
  About 35 sites in some 20 files: the schema's FK-column sets, `load-entities`, tenancy, inheritance (`match:`, M1–M5),
  `entity-locals.js` (`processBelongsTo`), `inheritance.mjs`, REL-1's `build-graph`, the semantic model, the frontend
  store, the analyzer, the integration emitters, roles' merge, Studio's adapter. A site that means `belongs_to` and
  only that keeps its literal and says why.
- `on_delete` loses its schema `.default('restrict')`. The default is the row's, and one function, `onDeleteOf(rel)`,
  is the only reader. `onDeleteAction` keeps mapping it to the constraint fact.
- The emitted editor schema (`entity-definition.schema.json`) regenerates.

## Rules across files

In `src/parser/validate-parts.ts`, beside `validate-inheritance.ts`, run wherever that runs (`entity new`, `entity
validate`, Studio's write check). Each error names the part, the owner and the key.

| # | Rule |
|---|---|
| P1 | At most one `part_of` per entity. |
| P2 | The owner exists in the set and is not the part itself. |
| P3 | No cycle through `part_of` (a part of a part of … itself). Chains are fine. |
| P4 | A part's `context:` equals its owner's: both absent, or the same value. |
| P5 | A part is `tenant_scoped` exactly when its owner is, on the same column. A family member's scope is read through the existing scope function, so a part of a child entity works. |
| P6 | The owner declares no `has_many` / `has_one` onto the part over the same key. `inverse` already is that edge, so two would be two names for one edge. |
| P7 | `inverse` collides with no relation key on the owner (declared, roles, inheritance edges, another part's `inverse`). `push` throws on a collision today; P7 says it earlier, in words. |

P4 is an agreement check, not a derivation. Deriving a part's context from its owner would need the owner's YAML at
every naming site (`entityModuleNaming`, wiring, the barrels). The check gives the same result with one owner of the
rule. If Doug wants the part to omit `context:`, that is a follow-up that moves the rule into the naming lookup.

## The graph (REL-1)

`build-graph.ts` emits two edges per `part_of`:

- part → owner: `one`, keyed by the relationship name, **not optional** (the key is required), scoped by the owner's
  scope.
- owner → parts: `many`, keyed by `camelCase(inverse)`, scoped by the part's scope, origin
  `<part>.relationships.<name>.inverse`.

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
- **Repository, service, routes.** The part gets what a `belongs_to` gives today (its key finder, its parent fetch).
  The owner gets the include, and no new method: the two-query `relation_many` methods are deleted in ADR-048 step 4,
  so none is added here.
- **Wiring.** No new constructor edge: `nest` and `pattern-stack` emit the same class graph they would for a
  `belongs_to`. The part keeps its own module, service and routes (ADR-048 step 5 decides more).
- **Frontend (FE-REL).** The owner's to-many edge comes through the manifest; nothing is re-derived. The store reads
  `holdsKey`.
- **Semantic model.** `holdsKey` for the foreign keys. The part is an ordinary entity there.
- **Studio.** A `part_of` row in `edge-kinds.ts` (its own line style and legend copy) and in `relationship-kinds.ts`
  (the form). `part_of` is a spine tier: first in "ownership first", after `inherits:` in "inheritance first". The
  adapter pairs a `part_of` with its inverse as one line (#778).

## Fixtures and gates

- **Baseline (Nest, Postgres):** `opportunity_line_item` (`part_of: opportunity`, `inverse: line_items`) in
  `test/fixtures/entities/`. The baseline, relations golden, api-surface golden and frontend graph golden regenerate;
  the diff is the new module plus the owner's `lineItems` edge and include.
- **Pattern-stack smoke:** `invoice_line` (`part_of: invoice`) in `fixtures-pattern-stack/`, so `tsc` and the boot
  run under `wiring: pattern-stack`. The Hono smoke shares the fixture set if it uses one.
- **SQLite:** `ddl-parity` covers a `part_of` table (`ON DELETE CASCADE`, NOT NULL).
- **Integration (`test/scaffold/`, Postgres):** a part fixture and `parts.test.ts`: the owner's `findById` with
  `{ with: { lineItems: true } }` is one statement and returns the parts; a hard delete of the owner removes them; a
  part under another tenant does not come back through the owner (scope on the hop).
- **Unit:** each refusal in the YAML table and P1–P7, with its message; the kinds table (every type has a row); the two
  graph edges; the include gate; the constraint fact on both pairs; Studio's spine tier and line pairing.
- Gates after the last edit, under the shared lock: `just test-all`, `just test-integration`.

## Docs in the same PR

`consumer-skills/entities/yaml-reference.md` (the key, its rules); CLAUDE.md (a short `part_of` paragraph and the
kinds table); this spec, as built.

## Out of scope

Shapes (step 3). Link writes on the owner, the `Link` capability, moving a part's module (step 5). Deleting
`relationship:` (step 2), `pattern: Junction` (step 5) and the composition methods (step 4). Where a part's YAML file
sits.

## Open, for Doug

1. **Context:** agreement check (this spec) or derived from the owner (the part omits `context:`)?
2. **Tenant:** agreement check (this spec), or should `part_of` also pin the part's tenant to its owner's with a
   composite key, as inheritance does (`match:` on the tenant column)? The pin makes a cross-tenant part impossible in
   the database; the check only makes it impossible in YAML.
3. **One part per owner:** this spec reads every part back as a list. A part with a unique key (one per owner) could
   read back as `one`. Left out until a case needs it.
