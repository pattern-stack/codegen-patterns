# ADR-048 — Entities, parts and links: a repository reads its entity whole

**Status:** Draft
**Date:** 2026-11-27
**Owner:** Doug
**Amends:** ADR-044 (cross-entity access contract): §2 (service relationship methods), "Naming and junctions"
**Related:** ADR-021 (on-delete semantics), ADR-031 (app-defined patterns), ADR-041 (capability composition), ADR-041.1
(roles), ADR-042 (repository tenant scoping), ADR-043 (closed data plane), ADR-046 (derived once, templates print),
ADR-047 (generation target), RFC-0006 (joined-table inheritance), `docs/relationship-pattern-audit.md` (its junction
sections are superseded here), `docs/specs/{REL-1,REL-2,READ-1,JUNC-0}.md`, #679 (converge the two link kinds), #588
(REL-3)

## Context

ADR-044 made the YAML relation graph the contract for reads across entities. REL-1, REL-2 and READ-1 built it: one
manifest, a typed `with` on every repository read, a column mask on every hop, and tenant, soft-delete and user rules
on every hop. Three things were left over.

1. **There is one kind of edge, and it says nothing about ownership.** `belongs_to` is used both for "this line item
   is part of that opportunity" and for "this opportunity is owned by that user". The generator cannot tell the two
   apart, so it cannot say what an entity is made of, or what should come back when you read it.
2. **There are two YAML kinds for one table shape, and both are off the main path.** A link table with columns of its
   own can be written as `pattern: Junction` (`junctions/*.yaml`) or as `relationship:` (`relationships/*.yaml`). They
   were built separately and drifted (#679). The junction has no `id`, no `context:`, no scope, and its parents' list
   method is two unscoped queries (#862). The relationship kind has no graph edges at all, so under ADR-044 it cannot
   be read through a repository. Consumers who need a link today write an ordinary entity with two `belongs_to`
   instead, and get no link semantics.
3. **Generated services still stitch rows.** The `relation_one` / `relation_many` methods (CGP-358b) run two queries
   and zip them, and the junction fan-out does the same for many-to-many. ADR-044 §2 planned to re-body them in REL-3
   (#588, open).

The owner settled the model on 2026-11-27, first as a rule for repository reads, then as picks on the link-tables
decision page for #679. This ADR records both.

## Decision

### 1. The words

Where a thing lives:

| Word | Means | In YAML |
|---|---|---|
| **Context** | One model with one vocabulary. Others point into it by id. | `context:` (exists). One folder, one service, later one Postgres schema. |
| **Entity** | One whole thing: a root and its parts. Loaded, saved and deleted as one. | The root is an `entity:` file. The whole is derived; no file lists an entity's parts. |
| **Part** | Belongs to one entity and has no life outside it. A **child** has its own id. A **value** has none. | A child declares `part_of` (new, §2). A value is a value object. |

"Domain" is retired as a level word. It has meant one entity's module (ADR-002, ADR-004), a context, and a sub-area.
New docs say context, entity or part. "Aggregate" means measures only (query-surface); what DDD calls an aggregate is
an entity here.

What kind of thing an entity is cuts across where it lives, and is a separate question: a **subject** exists and
things are about it; an **actor** is a subject that takes a role in a communication; a **fact** happened about
subjects, at a point in time or over a lifecycle; a **communication** is a fact with actors in roles. Codegen already
has these as patterns and capabilities (`Actor`, `Communication`, `Activity`). The kind never decides the context.

### 2. Two kinds of edge: owns and refers to

| Edge | YAML | Declared on | Stored as | Reads back |
|---|---|---|---|---|
| **Owns** | `type: part_of` | the part | the part's foreign key to its owner | the part, in full |
| **Refers to** | `type: belongs_to` | the side holding the id | a foreign key | the target's `reference` shape (§3): one hop, to-one only |

```yaml
# opportunity_line_item.yaml
relationships:
  opportunity: { type: part_of, target: opportunity, foreign_key: opportunity_id, inverse: line_items }
```

`part_of` implies, and the validator enforces:

- **A required foreign key.** `nullable: true` on a `part_of` is an error.
- **Delete with the owner.** The foreign key is `ON DELETE CASCADE` (ADR-021). Writing another `on_delete` is an
  error.
- **The owner's context.** A part's `context:` is its owner's. Declaring a different one is an error.
- **Exactly one owner.** Two `part_of` on one entity is an error. A thing that seems to have two owners is its own
  entity, or a link (§5).
- **Parts can have parts.** A chain of `part_of` is allowed; a cycle is an error.

`part_of` is not derived from `on_delete: cascade`. A task can cascade from its opportunity without being part of it.

The owner's side of the edge is named by `inverse`. The owner gets that relation in the graph even though its own
YAML does not mention the part. The owner's templates read it from the run's whole YAML set, the way a base entity
renders the unique sets its referrers need (RFC-0006).

`has_many` and `has_one` stay. They are the reverse of a `belongs_to`, declared on the side that is referred to, and
they are reads someone asks for, not part of the entity.

### 3. Shapes: how an entity looks when read

```yaml
# user.yaml
shapes:
  reference: [name, avatar_url]   # id is always included
  summary:   [name, email]        # a list row
```

- **`reference`** is how the entity appears when something refers to it. It is small and flat: the id plus the listed
  fields. With none declared it is `{ id }`, so nothing leaks until the entity says so. The entity decides its own
  reference; the side that refers to it never picks the columns. It does not come from `ui_importance`, which stays a
  screen hint.
- **`summary`** is a list row.
- **`detailed`** is derived and never written: every field, the parts in full (each part read as its own `detailed`),
  and each referred entity as its `reference`.

The shapes are emitted once per entity as read options (`OpportunityShapes.detailed`), so a read is
`opportunityRepo.findById(id, OpportunityShapes.detailed)`: one statement.

A repository read with no options still returns the plain row; the base classes depend on that
(`runtime/base-classes/base-repository.ts`, READ-1 §2.3). Defaults belong in the use case: the generated find-by-id use
case passes `detailed` and the list use case passes `summary`. The repository never guesses.

The shapes' finer details (whether `summary` carries references, adding the slug id to `reference` once #952 lands)
are for the shapes spec. They are easy to change later.

### 4. The read rule

> A repository returns its entity whole, in one statement. Parts come back in full. Each entity it refers to comes
> back as that entity's `reference`. Anything further, the reader asks for. Every hop carries the target's declared
> read rules.

- **`with` reaches every declared edge,** across contexts too. This is ADR-044's rule, kept. The "start strict" rule
  (a `with` stays inside one entity) is not codegen's default.
- **Every hop carries the target's rules.** One function builds an entity's read condition from its YAML and runs at
  the root and at every hop (`scopeFilter`, `runtime/base-classes/scope-filters.ts`; REL-2 §1). A referred entity
  shows only its `reference`. HTTP includes stay an allowlist (ADR-044 §7, REL-2 §5).
- **Reads may cross; writes stay home.** A change to two entities is a use case, never one entity writing another.
- **Counts and measures never ride `with`.** They belong to query-surface (ADR-044 §4).

### 5. A link is a part of its owner

There is no link kind. A link is an ordinary entity with one `part_of` (the owner) and one `belongs_to` (the other
side):

```yaml
# opportunity_contact.yaml — managed from the opportunity
entity:
  name: opportunity_contact
  patterns: [Link]
  config:
    Link: { primary: true, temporal: true }
fields:
  role: { type: enum, choices: [champion, decision_maker, influencer, blocker, end_user] }
relationships:
  opportunity: { type: part_of,    target: opportunity, foreign_key: opportunity_id, inverse: contacts }
  contact:     { type: belongs_to, target: contact,     foreign_key: contact_id }
unique_indexes:
  - { fields: [opportunity_id, contact_id], natural_key: true }
```

- **Writes and module sit with the owner,** as any part's do. The owner's service carries the link's writes (attach,
  detach, and set-primary where the link has a primary flag). The other side gets none, so there is no cross-module
  injection and no `forwardRef` cycle between the two sides.
- **Reads come from the graph.** The owner reads its links in full, and each link's other side as its `reference`:
  `opportunityRepo.findById(id, OpportunityShapes.detailed)` returns `contacts: [{ id, role, isPrimary, contact: { id,
  name } }]`. Neither side gets a link read method. Reading from the other side (a contact's opportunities) is an
  ask-for read, through a `has_many` the other side declares, as for any `belongs_to`.
- **A link row always has an `id`,** plus a unique index on the pair. The index is the link's natural key, so the
  existing `upsertByNaturalKey` covers idempotent writes and integration upserts. A link whose pair recurs over time (a
  stint) adds the start column to the index.
- **A relationship type is a column, not an edge.** "Reports to" and "mentors" on one person-to-person link are values
  of one enum column, filtered by the reader. There is one graph edge, so the per-hop scope filter keeps its slot
  (REL-2's clash with per-type `where` filters does not arise).
- **One table per pairing, sharing a base.** No generic any-to-any table. The shared base is a library capability,
  `Link` (ADR-041), that contributes the optional link columns and the set-primary write. Its columns are the
  junction's today (`is_primary`; `started_at` / `ended_at` / `matched_at`; `sourced_from` / `confidence`), switched
  on per link, with a date grain as an option for the time columns. A narrow "attach to anything" pattern may come
  later; it is not designed here.
- **Who owns a symmetric link.** Whichever side you would manage it from. Where neither side is that (person knows
  person), the link is its own entity that refers to both: two `belongs_to`, no `part_of`. It then has its own
  context, module and writes, like any entity.
- **No `.through()` shortcut.** The many-to-many edge that skips the link row (REL-1) is not emitted. The read goes
  through the link row, which is the only way to get the link's own columns, and query-surface refuses `.through()`
  anyway. A shortcut can be added later if a reader needs one.

### 6. What is deleted, and what replaces it

| Deleted | About | Replaced by |
|---|---|---|
| **`pattern: Junction`**: `junctions/*.yaml`, `junction new`, `templates/junction/new/`, the parent fan-out (`templates/_shared/junction-fan-out.mjs`), the composite primary key, `JunctionIntegrationRepository`, the junction schema, loader and naming helpers, the junction smokes | ~2,600 lines of generator source | A link entity (§5). Its table is the entity pipeline's. Its base columns come from the `Link` capability. Its writes are on the owner's service. Its integration upsert is the natural-key upsert. Roles' `via:` (ADR-041.1) and queries' `via:` name the link entity. The frontend reads it as an ordinary collection. |
| **`relationship:`**: `relationships/*.yaml`, `relationship new`, `templates/relationship/new/`, its schema, the per-type direction metadata (`inverse` / `bidirectional` / `directed`, validated but never used), Studio's relationship kind | ~2,700 lines of generator source | A link entity (§5), or, where neither side owns it, an entity with two `belongs_to`. `types:` becomes an enum column. `temporal` / `sourced` come from `Link`. `unique_on` is `unique_indexes`. `on_delete_from` / `on_delete_to` are the `part_of` cascade and the `belongs_to` `on_delete`. The existing consumer files are rewritten by hand. No alias, no converter. |
| **Two-query composition in services**: `relation_one` / `relation_many` (CGP-358b) and the sibling-repository injection behind them | | The repository read: a shape, or a `with` the caller passes. ADR-044 §2 said these methods keep their names with new bodies; instead they are deleted. A service no longer offers a second way to ask for a read the repository already gives in one statement. The REL-3 navigator stays a possible later convenience over the same include tree; nothing here depends on it. |
| **Parent link read methods**: `<others>List`, the junction service's `listAssoc` and its two finders | | The owner's read through the graph (§5). The `{ entity, link }` shape goes; the nested include shape replaces it. |

`docs/relationship-pattern-audit.md`'s junction sections (§1's junction example, the shape contract's junction rows,
the mirroring heuristic) are superseded by this ADR. ADR-044 had already superseded the rest of §1 and §4.

### 7. The known gap: declared access rules

Codegen applies three declared read rules on every hop: tenant, soft delete, and owner (`user_tracking`). Any other
authorization is the app's, written in a use case (ADR-043), and a rule written there does **not** cover rows reached
through an edge. Following every edge makes that gap wider, not new. The fix is a declared access rule that feeds the
same per-hop function. It is its own design and is not sequenced here. Until it lands, the consumer docs (the entity
YAML reference and the modelling skill) must say so plainly.

## Build sequence

Each step is one PR (or one small stack), with its own spec under the `PART` key. Each must work under both
`target.wiring` values and both `target` database pairs where the step touches them.

1. **`part_of`.** The schema key and its rules (§2): required key, cascade, the owner's context, one owner, no cycles,
   and a part of a tenant-scoped entity is tenant-scoped. Constraint facts for the foreign key (both database pairs).
   Graph edges both ways, with the owner's side named by `inverse` and read from the YAML set. The owner's typed `with`
   exists when it has parts, closing REL-2's "a junction-only entity gets no typed include" gap for parts. Studio
   draws `part_of` as the spine. Nothing else changes: a part keeps its own module, service and routes for now.
2. **Delete `relationship:`.** Rewrite its fixtures as entities (links with `part_of` where a side owns, two
   `belongs_to` where neither does, `types:` as an enum column), delete the kind, its command, templates, smoke and
   Studio form. Needs only step 1.
3. **Shapes.** `shapes: { reference, summary }`, the derived `detailed`, the emitted `<Entity>Shapes`, and the use-case
   defaults (find-by-id passes `detailed`, list passes `summary`). The output DTOs and OpenAPI describe the nested
   shape. A hop to an `api: false` entity follows ADR-044's revision (no exposure through a neighbour).
4. **Delete the two-query composition.** Remove `relation_one` / `relation_many` and the sibling-repository injection
   from generated services. Independent of step 3; either can go first.
5. **Links as parts, and delete `pattern: Junction`.** The `Link` capability, the owner-side writes, the unique pair as
   natural key, `via:` pointing at link entities, the frontend and semantic model reading links as entities, the
   fixtures rewritten, then the junction kind and its fan-out deleted. One stack, merged together, so trunk never has
   both ways to write a link.

After step 3, the modelling consumer skill's "today" table is updated and it ships. Not sequenced here: declared access
rules (§7), porting lifecycle facts from backend-patterns' `EventPattern`, and where a part's YAML file sits (codegen
already reads subfolders and gives them no meaning; the lean is the owner's folder, as a reading aid).

## Consequences

- One way to write a link, and it is an entity: it gets `context:`, scope, includes, HTTP and query-surface
  registration like any other. The context, scope and include gaps the two kinds had close together.
- About 5,000 generator lines go (both kinds and the fan-out); `part_of`, shapes and `Link` add far fewer.
- A link row's reads are tenant-scoped at every hop, which fixes the unscoped junction list (#862) by deletion.
- Parent services lose their cross-module injections, which removes the cycles plain wiring had to resolve for
  junctions.
- The read a reader gets by default grows from the plain row to `detailed` at the use case. That costs a wider
  statement per read; the depth is bounded (parts in full, one to-one hop for references).
- Open pull requests that port junctions to plain wiring, or fix junction writes, are superseded once step 5 lands.
  They are not reworked first.
- Open: whether a part gets its own service and routes, or only its owner's. Step 1 keeps them; step 5 moves link
  writes to the owner; the general rule waits for a second consumer case.
- No backwards compatibility (CLAUDE.md): fixtures, baselines and snapshots regenerate, and consumer YAML is rewritten.

## Alternatives considered

From the link-tables decision page for #679:

- **Keep the junction and add types and self-reference.** The smallest change. Keeps the composite key, the missing
  context and scope, and the parent fan-out; a parent with only a junction still has no typed include.
- **The junction, plus an opt-in HTTP switch.** As above, with two code paths inside one kind.
- **The link as an entity with a `link:` block.** Close to this decision. Rejected because the words already carry it:
  a link is a part of one side and refers to the other, so no new block is needed.
- **One generic any-to-any link table** (backend-patterns' `RelationalPattern`). Loses foreign keys and typed edges.
- **A `with` that stays inside one entity ("start strict").** Outlaws the most common read, a row plus the names of
  what it points to, and sends it back to several statements and a stitch.
