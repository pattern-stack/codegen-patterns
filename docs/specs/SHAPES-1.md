# SHAPES-1 — Shapes: how an entity looks when read (ADR-048 step 3)

Status: **built** (as built notes below). Branch `dugshub/shapes`, on main after PART-1 merged. Decision: ADR-048 §3 and §4 (#993). Builds on READ-1 §2 (the read options) and PART-1 (`part_of`).

## The YAML

```yaml
# account.yaml
shapes:
  reference: [name]                 # how an account looks when something refers to it
  summary:   [name, industry, owner_id]   # a list row
```

- **`reference`** is small and flat: the id plus the listed columns. With none declared it is `{ id }`, so nothing
  leaks until the entity says so. The entity decides its own reference; the side that refers to it never picks the
  columns. It does not come from `ui_importance`.
- **`summary`** is a list row: the id plus the listed columns, and each entity it refers to as that entity's
  `reference`. With none declared it is every column, so a list reads what it reads today plus the references.
- **`detailed`** is derived and never written: every column, the parts in full (each part read as its own
  `detailed`), and each entity it refers to as its `reference`. One hop: a reference never carries references.
  *Since VERSION-1:* a version (`version_of`) and an `insert_only` part are parts their owner's `detailed` leaves out,
  because both only grow: it would carry every version ever made, or a whole log. `partsOf` (`src/schema/parts.ts`) says
  so, from `RELATIONSHIP_KINDS.readWithOwner` and the part's `insert_only`, and an include asks for them by name.

Both keys are optional, and so is `shapes:`.

### What a shape may name (single-file rules, in the schema)

| Rule | Refused | Why |
|---|---|---|
| S1 | a key other than `reference` / `summary` (`detailed: …` included) | `detailed` is derived |
| S2 | a name that is not a column the table has (fields, key columns, behavior and tenant columns) | a shape lists columns |
| S3 | a relationship, role or part name | `reference` is flat; `summary` gets references by rule, never parts |
| S4 | `id` | it is always in, so writing it is a second spelling |
| S5 | a name listed twice | |
| S6 | `shapes:` on a family child (`inherits:`) | families are a follow-up (below) |
| S7 (HTTP-1) | a column that never leaves the server (`provider`, a tenant column codegen added, a `match:` copy) | no answer could hold it; the schema leaves it out, so the app didn't start |

Each message names the entity, the shape and the name; S2's lists the table's columns. S1, S3 (a relationship or
role), S4, S5 and S6 are single-file and in the schema. S2 and S3 for a part's name need the real column list and the
whole set, so `deriveEntityShapes` refuses them at generation (`ShapesError`).

## What is emitted

### Repository read options: `<Entity>Shapes`

One leaf-and-tree pair per entity, in its module, as `{ columns, with }` literals typed by READ-1's `ReadOptions`:

```ts
// accounts/account.reference.ts — a LEAF: imports nothing
export const AccountReference = { columns: { id: true, name: true } } as const;

// opportunities/opportunity.shapes.ts
import { OpportunityReference } from './opportunity.reference';
import { AccountReference } from '../accounts/account.reference';
import { UserReference } from '../users/user.reference';
import { OpportunityLineItemShapes } from '../opportunity-line-items/opportunity-line-item.shapes';

export const OpportunityShapes = {
  reference: OpportunityReference,
  summary: { columns: { id: true, name: true, stage: true, accountId: true }, with: { account: AccountReference } },
  detailed: {
    with: {
      account: AccountReference,
      owner: UserReference,
      lineItems: OpportunityLineItemShapes.asPart,   // the part's detailed, minus its edge back to the owner
    },
  },
} as const;
```

So a read is `opportunityRepo.findById(id, OpportunityShapes.detailed)`: one statement, every hop scoped (the scope
already rides every `with`, READ-1 §3).

- **Why a leaf file.** A `reference` imports nothing, and a `detailed` imports only other entities' leaves and its
  parts' shapes. Parts have no cycle (P3), so the imports have none, and a cycle of `belongs_to` (account →
  primary contact → account) never meets a cycle of imports. It also means `entity new user` changes user's reference
  for every referrer without re-rendering them: they import it.
- **`asPart`** is the part's `detailed` without its `part_of` edge, which the owner already is. A part read on its own
  (`lineItemRepo.findById(id, OpportunityLineItemShapes.detailed)`) does carry its owner, as a reference.
- **What a hop is.** `belongs_to`: the target's reference. `part_of` from the owner's
  side: the part's `asPart`, as a list (PART-1's read). A `cardinality: one` role: the actor's reference, keyed by the
  role (*revision 2026-11-29*, LAYER-1's review: REL-1 emits a role's edge). Not in any shape: `has_many` / `has_one` (an ask-for read,
  ADR-048 §4), a `via:` role, junction fan-out (step 5 replaces it), `inherits:` (follow-up).
- **Types.** `<Entity>Result<(typeof OpportunityShapes.detailed)['with']>` is the exact nested row, through READ-1's
  `ResultOf`. Exported names: `<Entity>Reference`, `<Entity>Shapes`, and `<Entity>Detailed` / `<Entity>Summary` /
  `<Entity>Ref` as the result types.
- **Derived once.** `src/derived/shapes/` (`deriveEntityShapes(def, entitySet)`) returns the facts, each with its YAML
  path (ADR-046): the reference columns, the summary columns and hops, the detailed hops. The templates print them;
  `partsOf` is the one reader of an owner's parts.

### The defaults live in the use cases

A repository read with no options stays the plain row: the base classes depend on that (`base-repository.ts`, READ-1
§2.3). The defaults move one layer up:

```ts
// find-opportunity-by-id.use-case.ts
// `OpportunityReadOptions` is new: READ-1's `{ with?, columns? }` for this entity, named once beside the shapes.
async execute<R extends OpportunityReadOptions = typeof OpportunityShapes.detailed>(id: string, read?: R) {
  const row = await this.service.findById(id, read ?? OpportunityShapes.detailed);
  …
}
```

- The find-by-id use case defaults to `detailed`, the list use case to `summary` (*since HTTP-1* to `http.detailed` and
  `http.summary`: an `api: false` entity comes only to who asks for `detailed` or `summary`). A caller passing its own
  options gets exactly those. *(2026-11-29, LAYER-2: the defaults moved into the service's API reads, `get` and `page`, and the
  use cases call them in one line. ADR-049 amends ADR-048 §3's "defaults belong in the use case". See
  `docs/specs/LAYER-2.md`.)*
- The service and repository are unchanged; they already forward `{ columns, with }`.
- Other generated reads (the `queries:` finders, search, `*_with_fields`) are unchanged: plain unless asked.

### HTTP and commands

- **The default response is the shape.** `GET /:id` returns `detailed`, `GET /` a page of `summary`. A server-defined,
  closed shape, so it is the kind of thing charter I6 allows (READ-1 §2.5 named it).
- **`?include=` adds to it.** The controller (Nest) and the command (pattern-stack, H-1) resolve `?include=` against
  the route's allowlist as today, then widen the default with it (`withInclude(shape, fragment)`, one runtime helper:
  a path the shape has as a reference becomes the full row; a new path is added). *Since HTTP-1* the full row of an entity
  that keeps a column back is the columns its own answer holds: the compiled fragment names them, and widening keeps them.
- **No exposure through a neighbour.** The HTTP default omits any hop to an `api: false` entity, and everything
  under it (ADR-044's 2026-09-20 revision). *Since PEOPLE-1* a reference to a person (`seen_through`) is shown all the same, by its
  `shapes.reference`; a part of one isn't, and an include of one stays refused. Internal callers keep the full shape. The derivation marks each hop's
  `api` exposure; the HTTP default is `<Entity>Shapes.http.detailed` / `.http.summary`, printed only where a hop is
  dropped (otherwise it is the same literal). *Since HTTP-1* it also names the columns, where the entity keeps one back.
- **The allowlist and the default don't overlap.** An `api.includes` path that the route's default already reads in
  full (a part, under `find_by_id`) is a generation error naming the path and the shape. A path that widens a
  reference to the full row (`account`) is allowed.
- **Output DTOs and OpenAPI.** Per entity: `<Entity>ReferenceOutputSchema` (in the leaf), `<Entity>SummaryOutputSchema`
  and `<Entity>DetailedOutputSchema`, composed from other entities' reference schemas and the parts' detailed ones by
  import, as the shapes are. `find_by_id` documents 200 as the detailed schema, `list` as a page of the summary.
  `<Entity>ApiResult` becomes the shape's result plus the optional allowlisted relations. The smoke's dangling-`$ref`
  check covers the new components.
- **Both wiring values.** The commands call the same use cases, so the shape types flow into each command's result
  with no command-side change beyond `withInclude`. The Hono routes are views of the commands (H-1b) and inherit it.

## Decided in this spec (small, easy to change later)

1. **`summary` carries references**, every one (to-one, small, one statement). Parts never.
2. **A shape names columns only:** not a part, not a relationship (S3).
3. **A default `summary` is every column**, so no list loses a column by this change; an entity narrows it by writing
   it.
4. **The slug id** joins `reference` when #952 lands: a line in `deriveEntityShapes`, not a YAML key.
5. **No warning** when `summary` falls back to every column (Doug, 2026-11-28).

All five were agreed by Doug on 2026-11-28, with the nested `{ id }` reference every referring entity's HTTP read now
carries.

## As built

- **Files.** `src/schema/shapes.ts` (the key and S1–S6; S1 is a `z.never` in the key's own schema, so its message
  survives `.strict()`), `src/derived/shapes/` (`deriveEntityShapes`: the facts, with each hop's key, kind, target,
  `exposed`, `nullable` and YAML path), `templates/_shared/shapes.mjs` (the printed literals and imports),
  `templates/entity/new/backend/{reference,shapes}.ejs.t`. The two files' paths are `referenceFile` / `shapesFile` in
  `src/config/module-tree.ts`, the one naming rule.
- **The HTTP variants are always printed** under `<Entity>Shapes.http` (`summary`, `detailed`, `asPart`), not only
  when a hop is dropped: a part's `http.asPart` drops its own unexposed hops, and the owner nests that, so the rule
  holds at every depth without the owner knowing its parts' hops.
- **A declared `summary` carries `createdAt`** on an entity with `timestamps`: the list's cursor is
  `(created_at, id)`, so a summary without it would page with no cursor. `id` was already always in.
- **The use cases** take `read?: R` (`R extends <Entity>ReadOptions`, defaulting to the shape) and return
  `<Entity>ResultOfRead<R>`, both new names in the shapes file. The repository's generic parameters cannot be inferred
  through `R`, so the use case types the row by the read that produced it (one cast, commented).
- **`withInclude`** (`runtime/http/includes.ts`) widens a shape by a resolved include: a relation the shape reads as a
  reference becomes the full row, a part is deepened, a new relation is added. The controller and the commands call
  it; it never mutates the shared literal.
- **Result types.** `<Entity>ApiResult` is the HTTP `detailed` plus every other relation, optional; the new
  `<Entity>ApiSummary` is the same over `summary`, the list route's row. The search use case and controller return
  `Page<<Entity>Summary>`.
- **OpenAPI.** `<Entity>SummaryDto` and `<Entity>DetailedDto` are registered beside the output DTO and are the list and
  find-by-id 200 bodies. Zod's `pick` / `extend` drop `.meta({ example })`, so each composed schema builds its example
  from its parts' (`examplePick`, a new helper beside `exampleOf`).
- **One column list.** A shape names columns from `deriveTableColumns` (the table's real columns), which also gives
  each one's prop, so `updated_at`, `deleted_at`, `external_id` and an undeclared tenant column are nameable.
- **A reference's nullability is REL-1's.** `.nullable()` on a reference schema comes from `belongsToOptional` over
  the two entities' scopes (`scopeOfEntity`, `build-graph.ts`), the rule the manifest's `optional` reads: a nullable
  key, or a target the hop's scope can drop (soft delete, user tracking, a family base, another tenant).
- **Referrers are render counterparts.** A referrer's shapes print what they read of the target (its `api:` and its
  scope), so rendering an entity alone re-renders every entity that refers to it
  (`inheritanceCounterparts`, `validate-inheritance.ts`).
- **Search reads the HTTP summary.** The search use case is reached only from outside (its route, its command), so it
  passes `<Entity>Shapes.http.summary` (to the service's `search`, which itself defaults to `summary`, since LAYER-2). Search rows now carry their references, as list rows do.
- **`<Entity>ApiSummary`** adds only relation keys as optional; a column the summary leaves out stays out of the type.
  The helper type is `<Entity>ApiShape` (a `With…` name reads as a capability mixin to the capability smoke).
- **Tables, not branches.** The printer's hop kinds (`HOP_ENTRIES`) and the read routes' bodies by read surface
  (`READ_BODIES`, keyed by the derived `readSurface`: `flat` for a family child, `shaped` otherwise) are rows. The
  controller and commands print one form, `withInclude(shape, resolve(include, allow))`; with no allowlist any include
  is refused and nothing widens.
- **Families.** A child still emits both files (it may be referred to, as `{ id }`), but its use cases, controller and
  commands keep their flat reads and its read routes document its output DTO.
- **Fixtures.** Baseline: `organization` (`reference: [name, domain]`), `user` (`reference: [email]`), `opportunity`
  (`summary`). Scaffold: `work_site` (`reference: [name]`), `vendor` (`api: false`), `work_order` (timestamps) referring
  to both with `summary: [title, work_site_id]`, and its part `work_order_line` referring to `vendor` too;
  `test/scaffold/tests/shapes.test.ts` is SH-1 to SH-4, SH-4 through the generated controller.

## Out of scope, recorded as follow-ups

- **Families.** A child reads flat through `findWithBase` today; shapes over a flat read (whose `reference` may name a
  base column) are their own step. Until then `shapes:` on a child is refused (S6) and a child's use cases keep their
  `Flat` defaults.
- **The frontend's `sync: api` collections** read the list route. An entity that narrows `summary` narrows what that
  collection gets. Today's default (every column) keeps them whole; teaching the frontend the shapes is a follow-up.
- **Field-level hiding** (a column no shape may expose): not designed here.
- ~~**A to-one role as a reference.**~~ Done 2026-11-29 (LAYER-1's review): REL-1 emits a role's edge, and a to-one
  role is one more reference hop in `deriveEntityShapes`, in `summary` and `detailed`.
- **An `api: false` entity still registers its DTO schemas** with OpenAPI (e.g. `audit-entries.module.ts`), as before
  this step. Not changed here.
- **Counts and measures** never ride a shape (ADR-048 §4, query-surface).

## Tests

- **Unit:** each refusal S1–S6 and the overlap error; `deriveEntityShapes` for a plain entity, an owner with a part
  with its own reference, a part read alone, an `api: false` target dropped from the HTTP default only; `withInclude`.
- **Baseline (Nest):** `opportunity` gets `detailed` with `account`, `owner` and `lineItems`; `account` declares a
  `reference`; goldens regenerate (baseline, api-surface, project golden). The baseline typechecks the exact result
  types.
- **Postgres (`test/scaffold/`, `shapes.test.ts`):** SH-1 the find-by-id use case returns the parts and references in
  one statement (counted); SH-2 a list returns the summary mask; SH-3 another tenant's referred row is not returned
  through the reference; SH-4 the HTTP default omits an `api: false` hop.
- **Smokes:** the Nest, pattern-stack and Hono smokes compile and boot the new files (the commands and Hono routes read
  through the same use cases), and the OpenAPI gate parses each new component's example.
- **SQLite:** nothing to do. Its row is `layers: 'storage'`, so it has no repositories or use cases yet.

## Docs in the same PR

`consumer-skills/entities/yaml-reference.md` (a `shapes:` section), CLAUDE.md (a short Shapes paragraph), this spec as
built, and the modelling consumer skill's "today" table (draft PR #981), now that parts and shapes are both built.
