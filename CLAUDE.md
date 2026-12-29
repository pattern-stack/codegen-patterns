# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Entity-driven code generation system for full-stack TypeScript applications (v0.2). Generates one NestJS module folder per entity (backend) from YAML entity definitions — Drizzle table, repository, service, controller, module, DTOs, use cases — plus frontend collections. Also provides infrastructure subsystem scaffolding (events, jobs, cache, storage, auth).

## Operating Principles

**No backwards compatibility until we have users.** This project has no external consumers. Architectural correctness is the only criterion. Do not preserve old tables, old commands, old config keys, old doc anchors, old import paths, or old behaviors to "avoid breaking things." Replace them cleanly. Iterative snapshots are disposable. If a decision is being made on backwards-compat grounds, the decision is wrong — re-evaluate from architectural correctness alone.

This applies to every ADR, spec, and code change. Agents that find themselves writing "deprecated" callouts, upgrade commands, parallel-old-and-new schemas, or migration shims should stop and ask whether the predecessor exists for any reason other than backwards compat. If not, delete it.

**Backend swappability via core/extension protocols.** Subsystems that allow swappable backends (events, jobs, cache, storage, etc.) must structure their protocols as a **core contract + opt-in extensions**:

- **Core contract** — every backend MUST implement. Defines the minimum capability surface guaranteed across all backends. App code written against the core is portable.
- **Extensions** — backends MAY add features beyond the core (e.g., BullMQ backend exposing Bull Board mounting; Postgres backend exposing `LISTEN/NOTIFY`). Consumers opting into extensions accept backend-specific code paths.

Avoid the "uniform interface that hides everything" trap (e.g., ORMs that pretend all databases are equivalent). The core contract guarantees portability for the 90% case; extensions let consumers leverage their chosen backend's actual strengths. Collapse abstraction layers that exist purely to preserve uniformity at the cost of feature access.

**Specs and skills are living documentation — update as you work.** ADRs, specs (`docs/specs/*`), and skills (`.claude/skills/*`) describe intent at the moment they were written. Implementation always discovers things that intent missed: a clearer name, a missing edge case, a constraint the spec assumed away, an open question that turned out to have an obvious answer. When you discover any of these while working, **update the spec or skill in the same PR as the code change**. Do not "leave it for later." Do not "ask the original author." The agent doing the work has the freshest context to fix the documentation; the agent reading it next has no recourse if it is wrong.

Concretely:
- Implementing a JOB-N spec? When you finish, the spec should reflect what was actually built — close any open questions you resolved, correct any details that turned out wrong, add any constraints discovered during implementation. The spec becomes the post-implementation truth, not just the pre-implementation plan.
- Working in a domain skill? When you find a routing table that doesn't match reality, a "do not" rule that's too vague, or a missing L1 file for a topic that came up — fix it. Skills are living documentation, not snapshots.
- Touching an ADR's territory? If a decision was made on grounds that no longer apply (e.g., backwards compat we agreed to drop, an alternative we now want to revisit), add a dated revision note. Don't silently ignore the ADR.

The cost of stale documentation compounds: every future agent reading it pays for the drift. The cost of updating it as you go is one extra paragraph per PR. Pay the small cost.

## Active project

**Relations v2 + semantic model** (tracker #578). Before planning, specifying, implementing or reviewing anything that
touches relationships, repositories/services, tenant scoping, the `analytics:` block, patterns/capabilities, the
frontend emitter's relations, or the Drizzle version: read the charter at
`.ai-docs/stacks/relations-v2-and-semantic-model/PROJECT.md`. Its §4 invariants bind every PR, and its §9 protocol says
what to update (spec, epic issue, project issue) when work lands. Remove this section when #578 closes.

## Commands

```bash
# Install
just install                      # Install all deps (root + scaffold)
mise install                      # Pin bun + node versions

# Code generation
just gen entities/opportunity.yaml   # Generate single entity
just gen-all                         # Generate all entities
just gen-subsystem events            # Scaffold a subsystem (events|jobs|cache|storage)

# Project scanning
just scan                            # Auto-detect patterns, generate config

# Domain analysis
just validate-entities               # Validate YAML files
just analyze                         # Full analysis with graph
just stats                           # Statistics only

# Testing
just test-unit                       # Unit tests (base classes + subsystems, ~200ms)
just test-family                     # Family repo integration tests (needs Docker)
just test-baseline                   # Baseline snapshot test (generate + compare)
just test-smoke                      # End-to-end smoke: scaffold + generate + typecheck fresh project (~60-120s)
just test-migrations                 # Migrations see every table: real projects + drizzle-kit generate, no Docker (~60s)
just test-smoke-frontend             # Frontend smoke: generate.frontend + real npm install + typecheck the emitted tree
just test-all                        # typecheck + unit + baseline + 8 smokes + junction + integration-emit + studio (CI)
just test-integration                # Everything that needs Docker, in the parts CI runs side by side (`just test-integration-part-scaffold`: codegen + NestJS + CRUD)
just test-project-sync               # electric.sql and `project sync --check` on a real Postgres (Docker) — CI's integration job
just test-electric                   # A real Electric: what it takes in a where, feeds = repository rows = the same person's REST list, and a generated app per target serving them (Docker, ~5 min)

# Database (scaffold testing)
just db-up                           # Start Postgres
just db-push                         # Push schema
just db-down                         # Stop Postgres

# Release — merging a version bump to main publishes automatically (CI `publish`
# job: tarball smoke gate + publish-if-version-not-on-npm, per package).
just bump patch                      # Bump version (patch | minor | major)
just test-post-publish               # Tarball smoke: pack + install + verify consumer contract
just publish-ci --dry-run            # Validate the full publish without uploading
just publish                         # Manual fallback: publish origin/main from a pristine worktree
```

## Architecture

### Core Pipeline
```
YAML Entity Definition → Parser → Analyzer → Hygen Templates / TS Emitters → Generated Code
```

The backend uses **hygen templates**; the frontend and integration layers use
**TypeScript emitters** (`src/emitters/`). Both consume the same parsed entity set.

**One verdict on a project (CLI-2, `docs/specs/CLI-2.md`).** Everything `entity new` refuses, it refuses in the pre-flight
(`preflightEntityTargets`, `src/cli/shared/entity-render.ts`), before anything is written; `entity validate`, `--dry-run`
and `junction new` make the same call. A new refusal goes in one of three places and nowhere else: a rule over the YAML
set in the pre-flight itself; a rule about one entity's output in its prompt (`templates/_shared/render-inputs.mjs` asks the
prompt, so it is not copied); a whole-set file's own refusal in its row of `WHOLE_SET_STEPS`
(`src/cli/shared/whole-set-steps.ts`), the one list of what runs after Hygen, per target. The pre-flight runs each row with
`dryRun`, so a row builds everything it would write and skips only the write, throws a message that names what is at fault,
and prints nothing. `entity-validate-verdict.test.ts` has a case per kind of fault: add yours.

### Backend Template Pipeline (hygen)

- **`templates/entity/new/backend/`** — the one backend pipeline: per entity, a module folder under `paths.modules_dir` (`<modules_dir>[/<kebab context>]/<kebab plural>/`) holding the entity (Drizzle table), repository, service, controller, module, DTOs and use-cases. `backend/entity-locals.js` builds almost every local; `prompt.js` builds only the four it does not (the `@generated` banner, the runtime-import specifiers, the `detection:` literal and the EVT-7 `emits:` descriptors) and spreads the extension's over them. Every template references its locals unguarded, so a missing local throws (#638).
- **The generation target (ADR-047, TGT-0).** `target: { database: postgres, orm: drizzle }` in `codegen.config.yaml`: the data layer as a `(database, orm)` pair, because the column text is the pair's. **One table, `TARGET_PAIRS` (`src/targets/pairs.ts`), is the only list of supported pairs**: the config schema is a union derived from it (`TargetConfigSchema`), each row is bound to its renderers in `TARGET_RENDERERS` (`src/targets/renderers.ts`, typed per pair so `tsc` refuses a row without them), and the refusal of an unsupported pair names its rows; a test holds the docs' "Supported pairs:" lines to it. `http`, `wiring` and `runtime` join `target:` when they have a second value; the driver follows from database + runtime and has no key. A field's column **facts** come from `deriveFieldFacts` (`src/derived/columns/`, no source text); its column **text** comes from the pair's renderer (`src/targets/<orm>/<database>/columns.ts`, today `drizzle/postgres`). `processFields` composes the two into the record every template prints. A table's column list is `entityTableColumns` (`src/derived/tables/entity.ts`: one entity's base, keys, `match:` pairs, fields and behaviors, from raw YAML or the parsed definition, handed to `deriveTableColumns`, TGT-2a), which the templates and the feeds (SYNC-1) both read, and `tableFacts` (columns + every constraint the table renders, recorded) is what the SQLite DDL reads. The second pair, `{ database: sqlite, orm: drizzle }` (TGT-2a/2b), renders through `src/targets/drizzle/sqlite/` (sharing Drizzle text with Postgres via `src/targets/drizzle/shared.ts`; `renderSqliteTable` owns a module's body) and the database-level SQLite DDL (`src/targets/sqlite/`). Its row says `layers: 'storage'`: a SQLite project gets `sqliteTable` modules (`entity-sqlite.ejs.t`), `<entity>.sql` (`entity-sql.ejs.t`) and the schema barrel, and the Nest layers and post-steps are skipped by name until `wiring: pattern-stack` (G7); `identifierMaxBytes` makes C5 per database. **Facts can come from rows as well as YAML** (ADR-047): plain JSON data, no template text, renderers read facts only — `facts-are-data.test.ts` (`docs/specs/TGT-2b.md`). Constraints follow the same split (TGT-1): facts in `src/derived/constraints/` (references, indexes, uniques, composite FKs, checks, ranges, tokenized SQL, `onDeleteAction`), text from the pair's `constraints.ts`; the composers keep the records' shape (`tableConstraints[].{expr,builder,comment}`). Zod rendering is shared by every target. `prompt.js` passes `target`; `buildBackendLocals` and the junction prompt throw without it, and `processFieldFeatures` without the constraint renderer. **What a declared unique becomes is `src/derived/constraints/uniques.ts`** (IDENT-1, `docs/specs/IDENT-1.md`), the one owner for a field's `unique: true`, a `unique_indexes:` entry and the `external_id_tracking` identity: two empty values never collide, except that rows with no tenant count as one tenant; `nulls_not_distinct: true` makes every empty value equal, `false` none. So it is one constraint, or an index per tenant plus one for the rows with no tenant (`UniqueFact.tenant`). A key may be an expression, which counts as one that can be NULL, and `tenant: false` makes a rule global (DDL-1, #820). Behavior columns, repositories and base classes are still Drizzle-on-Postgres text outside `src/targets/`; each moves in its own `TGT-N`.
- There is no architecture choice. The `clean` pipeline (`templates/entity/new/backend/`) and `generate.architecture` were deleted by ARCH-0 (#677, `docs/specs/ARCH-0.md`); writing the key is an unknown-key error. ARCH-1 (#682, `docs/specs/ARCH-1.md`) deleted the rest of the surface only `clean` read — `naming:`, `database:`, `behaviors.strategy` (`behaviors:` itself is live again as `{ timezone }`, #845), the 14 `locations.backend*` names (plus four dead `db*` ones), the entity layout keys (`folder_structure:`, `file_grouping:`, `behavior_strategy:`) and the 69 dead `prompt.js` locals behind them, with `src/config/naming-config.mjs`, `src/config/locations.mjs` and `src/schema/naming-config.schema.ts`. Each deleted key is now an unknown-key error naming the key and the file. `expose:` lists an entity's ways in (ADR-051).

### Indexes, checks and ranges (DDL-1, `docs/specs/DDL-1.md`)

`indexes:` (`src/derived/constraints/declared.ts`: `deriveIndexes`), `checks:` (`deriveChecks`) and a field's `min` / `max`
(`src/schema/field-range.ts`, `deriveRanges`) are facts like the rest. What an index method can do is its row in
`INDEX_METHODS` (`btree`, `gin`); what a database's indexes can say is its row's `indexes` in `TARGET_PAIRS`. An author's SQL
(`where:`, `expression:`, `sql:`) goes through `tokenizePredicate` only, which refuses a mistyped snake_case column. A range is
its own fact because SQLite must cast a decimal. **A constraint fact must never vanish:** a new kind is a row in
`recordingConstraints`' table (`src/targets/constraints.ts`) and a case before `unknownConstraint` in every switch over
`ConstraintFact`; `tsc` refuses either gap. A descending key always says where NULLs go (`.desc().nullsFirst()`): Drizzle's bare
`.desc()` is NULLS LAST, which doesn't serve `ORDER BY x DESC`. Index names are the database's, so `validateIndexNames` checks
them over the whole set, asking each name's owner for it (a test holds its lists to the printed names). `drizzle-kit push` compares an index or CHECK by little more than its name, so a test of a
definition reads it back from Postgres (`test/scaffold/tests/declared-ddl.test.ts`).

### Parts (`part_of`, ADR-048, `docs/specs/PART-1.md`)

Two kinds of edge hold a foreign key: **refers to** (`belongs_to`) and **owns** (`part_of`, declared on the part, with a
required `inverse:` naming the owner's edge). What each relationship `type:` is lives in ONE table,
`RELATIONSHIP_KINDS` (`src/schema/relationship-kinds.ts`: `holdsKey`, `owns`, `cardinality`, the `on_delete` default,
`joinShape`); every reader asks it (`holdsKey(rel)`, `ownsTarget(rel)`, `onDeleteOf(rel)`), never `type ===
'belongs_to'`. The serialized graph carries `holdsKey` / `owns` so Studio reads the facts, not a literal. Every foreign
key is indexed unless its field says `index: false` or something on its table already serves it (`docs/specs/REF-1.md`): `referencesToIndex`
(`src/derived/constraints/declared.ts`) is the one owner, and `validate-index-names` reads it too. The tenant's index,
which with `timestamps` carries a list's default order (`docs/specs/LIST-1.md`), is `tenantIndexColumns` / `tenantIndex`
in the same file, and the name check reads it too.

- A part is stored as its own rows with a foreign key to its owner, never as an array or JSON column on the owner. Its
  key is NOT NULL and `ON DELETE CASCADE`; the YAML writes neither (`nullable:`, `on_delete:`, `through:` are refused).
- The owner's edge to its parts (`r.many`, keyed by `inverse`) is read from the part's YAML: `partsOf` (`src/schema/
  parts.ts`) is the one whole-set reader, and `hasTypedInclude` counts it, so an owner has a typed `with`. Both edges
  share the part's origin, as `inherits:` does. The owner is a render counterpart of its parts.
- Cross-file rules P1–P8 (`src/parser/validate-parts.ts`, run beside inheritance's): one owner, it exists and is not
  the part, no cycle, the owner's context (an agreement check; deriving it is a follow-up), the owner's tenancy, no
  `has_many` repeating the inverse, no key collision, and no held reference that would stop an owner's delete (P8).
- **The tenant pin.** A held reference between two tenant-scoped entities, a part's key included, is composite,
  `(owner_id, tenant) → owner(id, tenant)`: `keyPairsOf(rel, { own, target })` adds the pair to the `match:` pairs unless
  the reference says `cross_tenant: true` or is the tenant column itself, so the composite FK, the target's
  `unique(id, tenant)` (`matchReferrers`) and the derived-column skip all read one list.
- A part keeps its own module, service and routes, and reads back as a list (the single-part read is a follow-up).
- **Saved with its owner** (PART-4, `docs/specs/PART-4.md`): which parts an owner's create takes is derived in
  `src/derived/api/parts-in-create.ts`, each yes and no with its YAML line. Such a part's service has
  `createWithOwner(owner, input, tx)`, which takes only the row the owner's create returned on that `tx` and asks what
  creating the owner asks (`ACTIONS.create.asOwner`).
- **A part is in scope exactly when its owner is** (PART-2, `docs/specs/PART-2.md`). A part of an owner that can drop
  a row (soft delete, user tracking, a family base, an owner of its own) carries `ownerScope` in its scope: one
  `EXISTS` on the owner row under the owner's own scope, nested for a chain. It rides `scopeFilter`, so every root read,
  count and hop gets it. Nothing is written to the parts; a restore brings them back. It is printed once, in the
  manifest's `<TABLE>_SCOPE`, and the repository's `behaviors` read it from there. A family child's `baseScope` has
  the same shape (`{ table, scope }`, the base's whole scope, its tenant axis off), so a base that is a part passes its
  owner on to its children; the runtime has one predicate for both (`followedRowPredicate`). A part's owner edge is never
  null (`belongsToOptional` reads `owns`); a reference to such a part is optional. A write that puts a part under an owner
  its caller can't read, a soft-deleted one included, is refused (`assertFollowedReadable`, a 422), as it is for a link's end.
  So is a reference onto a row that can be dropped (REF-2, `docs/specs/REF-2.md`): `checkedReferencesOf` lists the keys, the manifest prints them once as
  `<TABLE>_REFERENCES`, and the repository reads them as `behaviors.references`. A key the row already has passes and is left as it is; an upsert or a sync leaves soft deletes out.
- **A family's base row is in scope only while its child's owner is** (FAM-2, `docs/specs/FAM-2.md`). A base carries `children`
  in its scope: each child whose owner can drop a row, with that child's own `ownerScope`, as one `NOT EXISTS`. Never "its
  child is in scope": a real orphan stays visible to `findOrphans()`. An owner chain that comes back through a family is
  refused (P3). A lone render re-renders what reads the rendered entity's scope (`scopeFollowers`). Both ask `followedParts`
  (`src/parser/scope-steps.ts`), which a test holds to the derivation's steps (`scopeWalk`). Whatever walks a scope
  counts every key of it: in the generator through `followedScopes` (the feeds, `hasUserAxis`, `rowsDependOnRequester`) and
  `isUnscopedConfig`; in the runtime `isUnscoped`, `withoutLifecycle`, `scopeConfigFor`, the scoped client's `SAME_CONDITION`
  and `feedRule`'s `TESTS`, which prints it as the one `NOT IN (SELECT …)`.

### Whose row it is (`user_tracking`, USER-1, `docs/specs/USER-1.md`)

**A table with a tenant or a user axis is read with a requester, or refused.** There is no lenient mode and no knob; a
missing context throws, naming the repository or the hop. `user_tracking` means ownership: it adds `user_id` unless the
entity declares it. `created_by` / `updated_by` are ordinary fields.

- **One column rule**, `src/schema/user-column.ts`: `fieldsWithUserColumn` puts the column among the entity's fields, so the
  table, the response, a finder's type and an event's payload need no rule of their own; `userColumnOf` is for what must
  not write it (request bodies, the columns a sync copies through).
- **One scope rule**, `USERS_IN_SCOPE` (`runtime/base-classes/scope-filters.ts`): whose rows each requester scope reads **and**
  writes. An insert goes through `stampScope` (a family child's through its base's), an update through `guardScopeOnUpdate`, and
  an upsert carries `scopeAnd()` in its conflict (§ Upserts; a family child's own statement where `hasUserAxis`: its base's or its
  owner's). A write that builds its own statement does the same.
- **A job acts for nobody** (`SYSTEM_ACTOR_ID`, superuser), so it names the owner of a row it creates. A synced record
  names its owner in `userId`, or its run does; `'system'` is nobody. A conflict never moves a row to another user; it gives
  one that has none its owner.
- The app's own work outside a request (a seed, a script, a timer) runs in
  `withRequester(systemActor(tenantId), fn)`. Never add an exception to the rule.
- **A unique on such a table is per person** (UNIQUE-1, `docs/specs/UNIQUE-1.md`): the person is the last key, under the
  name the index had without it, unless the entry says `user: false`; a part's or a kind's says which
  (`uniqueReach`, `src/parser/validate-uniques.ts`). A `unique: true` finder reads two and throws `SeveralRowsError`.
- **On a `soft_delete` table a unique covers the live rows alone** (`liveOfRule`, `uniqueFactsOf`), unless it is a
  `natural_key` or says `after_delete: taken`; a part's or a kind's says how its rows go.

**The tenant's own table (TEN-2, `docs/specs/TEN-2.md`).** The entity the tenant column points at is the tenant:
`tenantEntityOf` (`src/schema/tenant-entity.ts`) is the one derivation, and nothing in the YAML names it. Its scope is
`{ tenantScoped: true, tenantColumn: 'id' }`, its kinds' too, and a part of it is read only with it. A set that can't say
which entity it is, is refused, so no table is printed unscoped because the generator couldn't tell. In an app with
tenants, an entity every tenant reads that doesn't write `tenant_scoped` is warned of (`tenant_unsaid`); `tenant_scoped: false`
is an answer, so the schema has no default. A key onto the tenant is a plain key; one from it to a tenant's row is refused.
`scope.tenantScoped` doesn't mean there is a tenant column; `ownTenantColumn` says that.

**People (PEOPLE-1, `docs/specs/PEOPLE-1.md`).** `seen_through: <membership>` on a person: read by whoever shares a tenant with
them. What a membership says is `membershipOf` (`src/schema/people.ts`); the scope carries it as `seenThrough`, which
`hasUserAxis` and `hasTenantAxis` skip. A reference to one is shown though they are `api: false` (`ShapeHop.exposed`), an
include is not. The membership's own key is not checked against it.

### Links (`pattern: Junction`, LINK-1, `docs/specs/LINK-1.md`)

**A link is in scope exactly when both its ends are.** A junction declares no scope and has no tenant column; its scope
is derived (`scopeOfLink`, `src/emitters/relations/scope.ts`) as `ends`, one `EXISTS` per end that can drop a row, under
the end's whole scope with its tenant axis on. It rides `scopeFilter` like `ownerScope`, is printed once in the manifest's
`<TABLE>_SCOPE` (link tables are in `SCOPES` / `inScope` too), and the junction repository reads `SCOPES.<table>.ends`.
The key is required on `JunctionIntegrationRepository`, so a repository that doesn't state it doesn't compile. A link's own
edges are never null. Writes check the ends they name (`assertFollowedReadable`) and answer as Postgres does for an id that
names no row (`MissingReferenceError`). A write of a link with a tenant-scoped end is refused inside `withAllTenants()`.
A sync looks its ends up by tenant alone, so it needs no user. A many-role's `via.scope` is the same constant. ADR-048
step 5 replaces the junction, and `ends` with it.

### Links (ADR-048 §5, `docs/specs/PART-3.md`)

A many-to-many link is an ordinary entity: a `part_of` the side that owns it and a `belongs_to` the other, or two
`belongs_to` where neither side does (a self-link included), with the pair as its natural key. There is no kind for it:
the `relationship:` one was deleted by PART-3, and a leftover `relationships/*.yaml` stops every command by file
(`refuseRelationshipFiles`, run in `loadContext`). `linkEndsOf` (`src/schema/links.ts`) is the one statement of which
entities are links. `consumer-skills/entities/links.md` is the author's page. `pattern: Junction` stays until ADR-048
step 5 deletes it: don't build on it.

### Versions (`version_of`, `docs/specs/VERSION-1.md`)

`version_of` is a row of `RELATIONSHIP_KINDS`: a part whose owner has one draft, one waiting, one live and any number of past
versions. The states are `VERSION_STATES` (`runtime/base-classes/version-states.ts`); the tree under a version is
`versionTreesOf`'s (`src/schema/versions.ts`), printed once as the manifest's `<TABLE>_TREE`.

- **Every write of a repository goes through `BaseRepository.changing()`.** It refuses a write to a frozen version or to anything
  under one, and a key that names a row of another version. A base class, mixin or template that issues its own INSERT /
  UPDATE / DELETE, or locks a row, wraps it in `changing`; `no-unguarded-write.test.ts` fails on one that doesn't. The guard looks for
  the row the write will match. Where there is none it holds no lock, so `changing` answers `null` and the write is not sent.
- **Lock order: the owner, then the version, then what is under it.** Every operation (`draftFrom`, `freeze`, `goLive`, `publish`, `withdraw`, `retire`)
  keeps it; a transaction that writes under a version and then touches the version or its owner calls `lockDraft` first.
- The operations are repository and service methods only; routes and commands wait for LAYER-5. Each records its events in its own
  transaction, for every version that changed (LAYER-3).
- **`insert_only: true`** (rows only ever added): `changesDisabledBy` removes update and delete from every generated way in, and
  the repository refuses them by `behaviors.insertOnly`, before it reads anything (`refuseInsertOnly`). `partsOf` leaves such a part, and a version, out of the owner's `detailed`.

### Typed custom fields (`custom_fields:`, `docs/specs/FIELDS-1.md`)

An entity with `custom_fields:` has two tables of values, `<entity>_field_values` and `_field_choices`, written to
`<module>/<entity>.custom-fields.ts`. They are **facts** (`src/derived/tables/custom-fields.ts`), never entities of the set, so
no way in, feed or manifest has them. The one entity with `defines_custom_fields:` and its options entity get columns added in
every loader of a set (`withCustomFieldColumns`). The four are rendered together. `CustomFieldStore`
(`runtime/base-classes/custom-fields.ts`) holds every statement on the two tables, called by the record's own repository in the
write's transaction (FIELDS-2, `docs/specs/FIELDS-2.md`); what each type takes and answers is a row of `CUSTOM_FIELD_VALUES`.
`CustomFieldStore.search` looks the keys of a filter and a sort up in the caller's tenant and gives the list its `where` and
its order; `fields.<key>` in a query is read by `runtime/http/query-fields.ts` alone. An entity with custom fields always has
a search. The server puts them into live rows (`runtime/sync/feed-fields.ts`). Not yet: syncs.

### Shapes (`shapes:`, ADR-048 §3, `docs/specs/SHAPES-1.md`)

`shapes: { reference, summary }` lists columns; `detailed` is derived (every column, each `belongs_to` target as its
reference, each `cardinality: one` role's actor as its reference, the parts in full as their `asPart`). The facts are `deriveEntityShapes`
(`src/derived/shapes/`); `templates/_shared/shapes.mjs` prints them into `<entity>.reference.ts` (a leaf: referrers import
it, so there is no import cycle) and `<entity>.shapes.ts` (`<Entity>Shapes`, its `http` variants without hops to `api:
false` entities, the result types and the HTTP schemas). The repository stays plain with no options; the service's API
reads default to `http.detailed` / `http.summary` (LAYER-2, HTTP-1), and the controller and commands pass `withInclude(<Entity>Shapes
.http.<shape>, include)` (`runtime/http/includes.ts`). A family child keeps its flat reads (S6). Rules S1–S6:
`src/schema/shapes.ts`.

**A generated service takes only its own repository** (LAYER-1, ADR-049 §1 / ADR-048 step 4, `docs/specs/LAYER-1.md`):
a relationship derives no service method, no sibling-repository argument, no module import and no class edge. Related
rows are read through the repository's typed `with` and the shapes above; a role (CAP-2) is a manifest edge keyed by
the role name, so `callRepo.findById(id, { with: { caller: true } })` reads the actor too. The named exceptions are the
junction fan-out (until ADR-048 step 5) and the EAV classes (until LAYER-4); `class-graph.test.ts` holds the list, and
uses every row. The service's constructor is printed from the class graph (`resolveServiceConstructorParams`), as the
use cases' are.

**The reads live in the service** (LAYER-2, ADR-049, `docs/specs/LAYER-2.md`). Beside the plain forwarders
(`findById` / `findByIds` / `list`: no options → the plain row, a missing one → null; READ-1 §2.3, which the base classes
and hand-written callers rely on), the service has the entity's API reads, derived once as service method kinds (names
in `API_READ_METHOD`): `get(id, read?)` (`http.detailed` by default; throws not-found), `page(listQuery?, { read?, where? })`
(`http.summary` by default; paging, sort, the count) and, with `queries: - name: search`, `search(input, { read? })` (`http.summary`
by default; pages through `page`; its input type lives in the service file; the search use case passes the HTTP summary). A
family child's take its include tree instead of read options and keep its flat reads (`findWithBase`, the two list roots). Each reads its own repository. `findByIdWithFields` throws
not-found too. The read use cases are one line onto them, and they are still what the controller and commands call
until LAYER-5 rebinds. A pattern's service method with one of those names is refused: declared, by the composition check
(`apiReadVocabulary`, at `entity validate` and at generation); undeclared, by the service's constructor
(`claimGeneratedReads`), which also refuses a service base's `count`, since `page` counts through the repository.

### Electric feeds (SYNC-0, `docs/specs/SYNC-0.md`)

`feedRule(SCOPES.<table>, requester, owner)` (`runtime/sync/feed-rule.ts`) prints the scope the generated manifest carries as
Electric's `table`, `where` and `params`: which rows this caller's feed holds. `openFeed` asks for it on every request (SYNC-2). The generated
repository prints its own tenant, soft-delete and user flags from the same YAML, so the two agreeing is tested, not given.
The printer has a row per key of `ScopeConfig`, so a new axis does not compile until Electric's side is printed or refused; a
scope it can't print throws (`FeedRefusedError`), never a wider rule. Refused: a user-tracked table, or one that follows a
user-tracked row; and, where the table or an end of a link is tenant-scoped, a caller across tenants or in the system
partition. **A row that follows another** (SYNC-4, `docs/specs/SYNC-4.md`: a family child's base, a part's owner, both ends of a
link) prints as `"key" IN (SELECT "id" FROM "<that table>" WHERE <its whole rule>)`, nested to any depth; a family base whose
kind has an owner (FAM-2), as `"id" NOT IN` that kind's hidden rows.
`just test-electric` holds the generated repository and its feeds on a real, pinned Electric to a list of rows
written by hand; add a case there for every new kind of scope. Electric's answers are in the spec's table: only
`IN (SELECT …)`, bare column names, enums as `::text`, and `IS NOT NULL` beside every nullable column a rule with a
subquery compares, or rows are lost without an error (the printer writes it from the column's own `notNull`).

### The scoped client (SCOPE-1, `docs/specs/SCOPE-1.md`)

The Drizzle client an app injects is `scopedClient(drizzle({ client, relations }), SCOPES)`
(`runtime/base-classes/scoped-client.ts`); both database scaffolds write it. The manifest scopes every hop; the client puts
`SCOPES.<table>` on the **root** of every `db.query.<table>` read, on itself, every transaction it hands out and a replica
set's members. It always adds its own scope and trusts no filter: while it builds a caller's top-level `RAW` it notes the
scope and its requester on that statement's table handle, and `repositoryScope` (called by `BaseRepository.scopeAndOn` only) renders each
condition the note already holds as `true`, so a repository read has the scope once. A table with no `SCOPES` entry (one
an app adds to `relations` itself; entities and links all have one) and `prepare()` are refused by name. `unscopedClient(db, reason)` is the way out. `db.select()`, `$count`, `execute` and
hand-written writes are not covered: `inScope.<table>(table, owner)` in the manifest is that scope as `SQL`. Every
command that writes the manifest fails while the app's own database file has no `scopedClient(…)` call
(`scopedClientRejections`, `src/cli/shared/database-file.ts`, one row per wiring). `test/scaffold/tests/setup.ts` builds the same client, so a test that needs a hidden row reads it through
`unscopedClient`.

### Joined-table inheritance (`inherits:`, RFC-0006, #875)

A child entity IS a kind of its base: one row in each table under one `id`. `docs/rfcs/RFC-0006-joined-table-inheritance.md`
is the design and, in its "as built" notes, the truth; `consumer-skills/entities/yaml-reference.md` is the author's view.

- **`discriminator: kind`** on the base (an enum field, literal `choices:` or `choices_of:`); **`inherits: base`** or
  `inherits: { base, as }` on the child (`as` is its kind value, default the entity name). One level. `timestamps`,
  `soft_delete`, `user_tracking`, `external_id_tracking` and `tenant_scoped` live on the base (R5); the base's tenant column is
  declared by the base and NOT NULL (R10). Rules R1–R11 / M1–M5: `src/schema/inheritance.ts` (one file) and
  `src/parser/validate-inheritance.ts` (two files).
- **DDL.** The child's `id` is the primary key and an FK to the base (no default); a composite FK `(id, kind)` plus a `kind`
  `DEFAULT` + `CHECK` make the database refuse a child under another kind, and a second composite FK `(id, tenant)` pins the
  tenant. A base or `match:` target carries the `unique(id, …)` sets its referrers point at, rendered by **its own template from
  its referrers' YAML** (`templates/_shared/inheritance.mjs`), so `entity new` in any order gives the same bytes.
- **`match: { local: target_col }`** on a `belongs_to` emits a composite FK to the target's `(id, <col>)`; the local column is
  derived from the target and filled by a scalar subquery in the insert, immutable while the FK is, unless the entity has that
  column itself: then the key holds what the row says (KEY-1). The part-kind rule
  ("a transcript part sits only under a meeting communication") is `choices_of: communication.kind` plus
  `match: { kind: kind }`, one composite FK, not a `checks:` entry (`checks:` is DDL-1's, over one table's own columns).
- **An `enum` column is text with a CHECK** (ENUM-1, `docs/specs/ENUM-1.md`), on both databases: `text(…, { enum })` and
  `<table>_<column>_in` (`src/derived/constraints/choices.ts`); there are no Postgres enum types. A key that carries a
  kind is `ON UPDATE CASCADE`, and a `checks:` entry or index `where:` that compares the column with an unknown choice is
  refused (`known-choices.ts`). The subsystem tables do the same (`runtime/choice-check.ts`), and a
  push swaps a check whose choices changed (`src/cli/shared/rule-swap.ts`, which does the same for a changed index).
- **`natural_key: true`** on one `unique_indexes` entry (every column NOT NULL, or the entry says `nulls_not_distinct: true`, R11) makes **`upsertByNaturalKey` exist on
  every entity that has one**, family or not (`{ row, created, changed }`). A child gets it through its **base's** key: the base on its key,
  then the child on `id`, in one transaction (`{ row, created, baseCreated, changed }`); a child of a keyless base has none. An unchanged row isn't written: `changed: false`, no event, no new `updated_at`. A soft-deleted match is updated and stays deleted; another kind under the key is
  `KindMismatchError`, and a row `update()` would not match is `OutOfScopeWriteError` (§ Upserts).
- **A hard delete that cascades to a child takes its base row too** (FAM-1, `docs/specs/FAM-1.md`). The child's key points at
  its base, so a cascade by a key of the child's OWN (`part_of`, `on_delete: cascade`) leaves the base row. `deriveCascades`
  (`src/derived/cascades/`) reads those keys, the manifest prints them (`CASCADES`), and `BaseRepository.delete` walks them
  (`baseRowsUnder`, `runtime/base-classes/inheritance.ts`): each row met is locked before what hangs under it is read, a base row
  before its child, never joined; then its own row and the base rows go in ONE statement, because any of them may point at
  another (`restrict`); a row that leaves only by a cascade of it can still refuse. Another tenant's child refuses the delete before anything goes (`CrossTenantDeleteError`, a 409). A new way to hard-delete an entity's
  rows goes through `delete`, never a statement of its own.
- **Reads** are the READ-1 surface (the base is a relation, `with: { communication: true }`); a child's reads are scoped by
  its own tenant column and the base's lifecycle (`EXISTS`). `findWithBase` / `listFlat` return `<Child>Flat`;
  `<Base>.findAllKinds` / `listKind` read across kinds in one statement; `findOrphans` finds a base with no child.
- **Writes** go through the child's repository / service (the pair, one transaction; `KindImmutableError` on a `kind` in an
  update). **HTTP is flat** (`<Child>` DTOs extend the base's; an unknown key such as `kind` is refused, HTTP-1); the base's `POST`
  accepts base-only kinds, and a base whose *every* kind has a child has **no create route**: `createDisabledBy`
  (`src/derived/api/entity.ts`) is the one owner, and the derived use-case / route lists carry it. The backend's templates print
  those lists and the frontend reads them too (`projectSurface` / `entityRoutes` in `emit-utils.ts` run `deriveProjectApiSurface` once per
  emit — this also covers `generate: { writes: false }`, which removes all three mutations). The frontend types a missing mutation away
  (`createEntityHooks<Base, never>`, `create: (_data: never)`, `capabilities.create: false`; no `useCreate` / `useUpdate` / `useDelete`
  re-export): typed `never`, so it cannot be called. The api client still carries a body for each such key (`EntityApi` requires it), which only rejects, with the derivation's own reason. `entityRoutes` reads the derived **HTTP routes** (`apiSurface.http.routes`); an `api: false` entity is not in the frontend at all (SYNC-1).
  `createEntityHooks` has no type parameter for delete, so `<e>Hooks.useDelete().mutate(…)` **still compiles** (frontend-patterns' own type); what goes is the
  `useDelete<Class>` re-export and `capabilities.delete`, and `<e>Api.delete` is typed `(_id: never)`, so `<e>Api.delete('a')` is a compile error. A child's REST client is typed flat (`<Child>WithBase`, `<Child>FlatInput`, in `api/<child>.ts`).
- **Frontend.** A child's hop to its base is **inner-joined and typed without `| undefined`**; every `electric` child gets
  `<Child>WithBase`, `<plural>WithBase(q)`, `use<Plural>WithBase()`, `use<Child>WithBase(id)` in `graph/<child>.ts`. Base and
  children share one sync mode (R8). Studio draws one `inherits` edge, child → base, and it is the child's spine.
- **Generator-wide changes this build made** (any entity, not only a family): every table callback's one parameter is `tCols`; a module whose class takes another module's class (a child's
  base repository, the EAV classes, a junction's service) imports that **home module** instead of providing the class locally; every constraint and index name over 63 bytes is a
  generation error; the frontend drops the `Date` parsers from a collection whose table has no date column, and names a
  `belongs_to` target that has no edge of its own.
- Fixtures: the family is copied into five harness directories (`test/fixtures/inheritance/entities/`, the baseline,
  scaffold, smoke and frontend-smoke sets) and `src/__tests__/fixtures/inheritance-fixtures-agree.test.ts` fails when a copy drifts.

### Frontend Relation Graph (`src/emitters/frontend/graph-model.ts` + `emit-graph.ts`, FE-REL)

The client half of ADR-044 §5's "both sides project from the same declared graph". It calls **REL-1's own**
`buildRelationGraph` a second time and projects its edges onto the browser's collections — there is no second
traversal of the YAML (charter I1), and `test/frontend-graph-golden/` asserts the two edge-for-edge.

Emitted into `<frontendGenerated>/graph/`: `descriptor.ts` (the `graph` const, keyed by `entity.plural` with the YAML
relationship names camelCased — the same keys `relations.ts` uses), one `<entity>.ts` per `electric` entity with
edges (`<Entity>Include`, `<Entity>Graph<I>`, `use<Entity>Graph(id, include)`), and `index.ts`. A junction gets a
**collection** (electric-only, composite `getKey`, consumer-owned row type) so a `through` hop has link rows to join.

Four rules, each with a test that names it:
- **one live query per to-many relation of the root**, never one per row; a branch that was not included returns
  `undefined` from its query function and does not run (charter I4);
- a **relation from an `electric` root to a target that isn't live is left out with a warning** naming the `sync: electric`
  line that would bring it in (`docs/specs/FE-REL.md` §4.4);
- an **`api` root is a deferral, not an error** — its edges stay in the descriptor, its accessors wait for REL-2's
  include allowlist, and the deferral is printed by the CLI *and* written into the descriptor;
- **junction rows are not traversal roots** (no store entry); they are reached as a to-many hop from either parent,
  and REL-1's junction-rooted edges are dropped with a warning.

Include depth is 2 (a to-one of a branch target joins into that branch's query). See docs/specs/FE-REL.md.

### Frontend Emitter (`src/emitters/frontend/`, ADR-038)

The frontend pipeline is a **whole-set TypeScript emitter**, not hygen templates
(`templates/entity/new/frontend/` was deleted). Gated by `generate.frontend`
(default false), it runs as the `entity new` post-step and renders the complete
frontend tree — per-entity AND cross-entity files (`store/`, barrels, `config.ts`,
`query-client.ts`) — from the full entity set in one pass, idempotently
(complete-file writes, `@generated` banner, no inject/anchor machinery). Hook /
mutation / store logic is consumed from `@pattern-stack/frontend-patterns`
(`createEntityHooks` / `createStore`); generated files are thin wiring, but for
`sync/live.ts`, emitted when a collection is live: the only code in the browser that talks to a feed, and the one owner of
what is wrong with one (`docs/specs/SYNC-3.md`). FK target
names resolve against the cross-entity registry (the target's own YAML), never
re-pluralized at emit time. Which mode an entity's
collection is written for is `resolveSync` (`src/derived/sync/`, SYNC-1), never an inline `entity.sync ?? …`.
The `frontend:` Zod block lives in
`src/schema/codegen-config.schema.ts`; the entry point is `emitFrontendSet`
(`src/emitters/frontend/index.ts`), wired via `loadFrontendEmitContext`. See
docs/specs/2026-06-04-frontend-pipeline-rebuild.md.

**Whose rows the page holds (SYNC-3 § 4).** Every generated frontend, live or not, has `session.ts` (`<Session of>`,
`setSession`) and `session-holders.ts`. Whatever holds rows lets go when the session changes, through one of them: a
collection (`eachSession` / `ofEachSession`), a query client (`emptyWithSession`), an entity's hooks, made anew for each
session (`ofSession`), the lookups and the resolver cache (`onSession`), every REST request (`inThisSession`). A page
the browser freezes lets go too, and asks for nothing until it is back. A live entity's rows are found by id through
`feedRows` (`sync/live.ts`): the feed's while it is read, those it had once it is closed. A REST collection holds its
list's first page and the rows that other lists and records on the page were answered with. `emit-session.test.ts` and
`test/smoke/fixtures-frontend/run/` hold it; `just test-electric` runs the generated page on both targets against a real
Electric.

An app with REST routes gets it (`TARGET_APPS`' `frontend`): Nest, or pattern-stack with `http: hono`, the same files; with
`http: none` there is none. With `identity:` every request names its workspace through `inWorkspace`
(`<frontend>/workspace.ts`, `emit-workspace.ts`), and the app's auth module supplies `getWorkspaceId`.

### Project Layout

```
src/                    # Generator source code
  cli/                  # Clipanion CLI (noun-verb: entity, subsystem, project)
  emitters/             # TS emitters: frontend (ADR-038), integration (RFC-0001/2/3)
  index.ts              # Package exports
  analyzer/             # Graph building, consistency checking, suggestions
  behaviors/            # Shared behaviors (timestamps, soft-delete, user-tracking)
  config/               # Config loader, paths, locations, naming
  formatters/           # Console, JSON, markdown output formatters
  parser/               # YAML loading, cross-reference resolution (+ entity registry)
  scanner/              # Project pattern detection (framework, ORM, naming)
  schema/               # Zod schemas for entity definitions + codegen config (Zod 4 via schema/zod.ts; ZOD-0)
  access/               # ACTIONS: the built-in actions a permission names (ADR-049, ACCESS-1)
  derived/              # Derived once from the YAML (ADR-046): api/ names + existence, columns/ field facts, constraints/ constraint facts, tables/ table columns, wiring/ the class graph (PW-1), access/ the permission catalog + who can do what (ACCESS-1), sync/ the feeds (SYNC-1)
  targets/              # Per-target text rendered from derived facts, keyed by `target:` (ADR-047)
  utils/                # YAML and config loaders
  __tests__/            # Unit tests (mirrors src/ structure)
runtime/                # Code shipped into user's generated project
  base-classes/         # BaseRepository, BaseService, family repos/services, WithAnalytics
  subsystems/           # Infrastructure: events, jobs, cache, storage, auth
  sync/                 # A caller's rule for an Electric feed (SYNC-0), what one person reads of it, and the gateway (SYNC-2)
  constants/            # Injection tokens
  types/                # DrizzleClient type
templates/              # Hygen EJS templates (backend pipelines)
test/                   # Cross-cutting: baseline snapshots, fixtures, scaffold integration
docs/                   # ADRs
```

### Studio (STUDIO-0, #698)

`codegen studio [projectDir]` serves a local web UI over the generator on
`127.0.0.1:5178`. Three halves: `src/studio/server/**` (this repo), the
contract in `src/studio/shared/api.ts`, and the UI in `tools/studio/**`.

Three rules the server holds to, and that any change here must preserve:

- **It never reimplements generation.** Every generator operation shells the
  real CLI with `--json` and parses the payload, through the single helper in
  `src/studio/server/cli-runner.ts`. Nothing else under `src/studio/server/**`
  spawns a process. `parseCliJson` returns `null`, never `{}`, when a non-zero
  exit printed no payload — a failed generate must not report success.
- **Every client path is checked before it touches disk.** `resolveProjectPath`
  (`src/studio/server/paths.ts`) rejects absolute paths, `..` traversals, and a
  symlink whose target leaves the project — resolving the nearest *existing*
  ancestor, so a write to a new file under a symlinked directory is checked too.
  Every directory Studio derives (`definitionDirs`) is rooted at the project's
  *real* path too: a root reached through a symlink must not relativize to a
  `../..` climb (#750, where macOS's `/var` → `/private/var` tmp did exactly that).
- **A write is validated before it lands.** `PUT /api/files/:path` runs the
  schema for the file's *location* and narrows `error.issues` to
  `{path, message, code}`. It does not go through `loadEntityFromYaml`, which
  flattens issues to strings and loses the path the editor needs.

`just studio` runs server + Vite together; `just studio-demo` builds the demo
project (`src/studio/demo/`), whose Postgres derives from
`test/scaffold/harness-env.ts` — never a second derivation.

The UI (`tools/studio/`, Vite + React 19 + `@xyflow/react` + CodeMirror
6) grew out of `tools/schema-graph-viewer/`, which stays as it is for `codegen
project graph`. It renders entities from the component library in
`packages/graph-components` rather than duplicating them, and imports every wire
shape from `@studio-shared` (the `src/studio/shared/api.ts` alias) rather than
mirroring it — the viewer's hand-copied `SerializedDomainGraph` is exactly the
drift the contract exists to stop.

The canvas counts differently from `/api/graph`, deliberately, in two ways. A `belongs_to`
with its inverse `has_many` / `has_one` is two entries in `graph.edges` but
**one line** on screen (#778): `buildEdges` pairs them on the foreign key
(holder + column + referenced entity, never the entity pair, so `billing_address` /
`shipping_address` stay two lines) and the line carries both ids, `relationId` and
`inverseRelationId`. The demo's three entities and four API edges draw as three cards and
two lines. And an `inherits:` has **no** `graph.edges` entry (a child names its base on the entity itself) but
draws **one** line, child → base, carrying `relationId` `<child>.inherits` — a real relation in the derived surface, so the edge panel
lists its methods (`findWithBase`, `listFlat`, …) with provenance. `buildEdges` says so — the difference is not drift. A link
(PART-3) is an entity, so it is a card like any other.

The canvas is a tree (STUDIO-3). Every node has at most one **spine** parent,
chosen by `chooseSpines` (`tools/studio/src/graph/spine.ts`) from the
`belongs_to`s it declares (and its `inherits:`), first match wins: an explicit
`inherits:` (#875 — a child hangs under its base; `buildEdges` draws it as its own
child → base line, never one half of a #778 pair; it replaced the old unique-FK tier, which STUDIO-3 said #875 would
delete, so `fkUnique` and its rule are gone), a `belongs_to` with
`on_delete: cascade` (`onDelete`), the first declared; ties go to the first
declared. That is the default order, **inheritance first**; the header's spine-order
toggle (STUDIO-6) also offers **ownership first** — `on_delete: cascade` >
`inherits:` > first declared — so a child that inherits a shared base hangs under
the parent that owns it. One function, `chooseSpines(candidates, order)`, reads one
table (`SPINE_ORDERS`); the choice is remembered per browser (`studio.spineOrder`,
`tools/studio/src/spine-order.ts`). A *prototype* rides on ownership first
(`graph/FloatingBase.tsx`, flag `FLOAT_INHERITANCE`): a non-spine `inherits` line is
hidden at rest and the child carries an `is a <Base>` chip that selects and reveals
the base card (STUDIO-0 § The spine order says how to delete it). Every other line is
**secondary** — drawn lighter (`TREE_ROLE_STYLES` in `graph/edge-kinds.ts`) and
never read by the layout. The reason rides on the line (`treeReason`) and is
printed by the edge panel and the line's tooltip. `layout/tree-layout.ts` places
from spine lines only — roots on the top row, each child directly under its
parent, siblings side by side, parents centred over their children — so adding
or removing a secondary line moves no card. (elk is no longer used: neither
`layered` nor `mrtree` puts a child under its one chosen parent with roots on
top.) Each disconnected tree is laid out that way as its own **block**, and the
blocks wrap into rows that fit the canvas (STUDIO-4, `packBlocks`): biggest tree
first (most cards, then root id), rows left-aligned, blocks top-aligned, 92 px
between blocks and 192 px between rows of blocks, the row width chosen so
fit-to-view shows the cards largest on the canvas container's aspect (ties to
the nearer aspect; measured by `SchemaCanvas`, passed in as `targetAspect` — the
layout reads no DOM; 16:10 until measured). Block order and packing read spine lines only, so a secondary
line still moves no card — which means a secondary parent in another block may
sit below its child — with one exception, **docking** (`dockLoneTrees`): a
one-card tree whose card is the parent end of a secondary line from a card in a
block of more than one card is not wrapped; it joins that block, x-centred under
the referencing card, a row spacing (96 px) below the block's lowest card, so its
place is the same at every canvas width. Several referencers: the first secondary
line in declaration order wins. No chains (never under a one-card tree). Two
docked under one block whose spots overlap are pushed apart by the sibling gap,
in their referencers' left-to-right order. Docking is the one place a secondary
line places a card: adding or removing such a line docks or undocks that one card;
no other card moves within its block, but the block's footprint grows, so the
packing may change. A multi-card secondary parent still wraps by its block's size
(#778). A resize that re-wraps the blocks re-fits the view.
Every fit — the first, a re-wrap's, a panel toggle's, the Controls button — goes
through `fitAvoidingCorner` (`graph/fit-corner.ts`), which keeps the legend's
corner off the cards; never call ReactFlow's plain `fitView`. The inspector and
drawer collapse through one reducer (`panels.ts`; `]` and `\`), and the inspector
is hidden, never unmounted, because it holds unsaved YAML.
Each line runs its horizontal segment on its own channel in the gap below its
upper card's row, in that card's block (`channelY`, #890), so two lines never share one bar. A
line meets each card on the sides that face each other
(`tools/studio/src/graph/edge-geometry.ts`); the card's handles are only a
fallback until ReactFlow has measured it.

The filter box takes **dbt-style selectors** (STUDIO-5, `graph/selector.ts`, pure): tokens separated by whitespace
**or commas** are a union (`a+, b+` is `a+ b+`; this diverges from dbt, where a comma is an intersection, and a stray
comma is never a text token); `name+` is the entity and what depends on it (children), `+name` what it depends on
(parents), `+name+` both (two separate walks), `N+name+M` limits the hops (a bare `+` is unlimited, a depth is ≥ 1); a
token without `+` is the text filter — `matchesGraphQuery` from `packages/graph-components`, the one predicate its
`useGraphFilter` also applies (never restate it). A line's child end depends on its parent end (the adapter's `parent` / `child`, as the layout reads
them) — a role's holder depends on the actor, an `inherits` child on its base — and hops follow every line, spine or
secondary. A link is one hop between its ends, either way (the owner's call, 2026-11-15), and is shown: the selector reads the graph's
`linkEnds` (`linkEndsOf`, `src/schema/links.ts`: an entity whose natural key holds two of its key-holding edges). An unknown name or a malformed token
selects nothing and prints a message by the box, never a silent empty canvas. Double-clicking a card sets the box to
`1+<name>+1`; Esc or clearing restores all. The subset is laid out as its own tree (hidden cards leave the layout) and
refit through `fitAvoidingCorner` (`subsetKey`). Grammar and hop rules: `docs/specs/STUDIO-0.md` § Selecting a subset.

The header names every count's unit: entities, junction **files**, and the
canvas's **lines**, split spine / secondary.

Three vocabularies are single tables, and every surface renders *from* them rather
than branching on a literal:

- `src/inspector/relationship-kinds.ts` — the `RelationshipKind` descriptors
  (label, cardinality, which `RelationshipOptions` apply, where the YAML lands).
  The form, the option panel and the preview header all read it, so changing
  what a kind writes is one edit (`many_to_many` writes a link entity since PART-3).
- `src/graph/edge-kinds.ts` — colour, dash, width, arrowhead and legend copy per
  edge kind. The legend is generated from it, so it cannot drift from what the
  canvas draws.
- `src/drawer/access-kinds.ts` — what the Access tab (the drawer's third tab, ACCESS-1) calls each kind of problem,
  and the tone of each severity, cell and coverage state. The chain text, a problem's severity and a row's coverage
  are the payload's; `access-view.test.ts` reads the access golden's own `access.json` files. `GET /api/access`
  shells `project access --json`.

Studio is themed light and dark from one switch: every colour token in
`tools/studio/src/index.css` (and in the graph library's `graph-theme.css`) is a
`light-dark(light, dark)` pair, `:root` follows the system, and `data-theme` on
`<html>` pins it either way. A table that holds colours (edge kinds, CodeMirror
syntax) stores `{ light, dark }` per row and renders it through `cssColor()`.
Never add a colour literal to a component — it will be right in one theme only.

`tools/` is outside the root workspace, so the app resolves its own deps;
`just test-studio` installs them if absent, typechecks the app (`bun run typecheck`), and runs its unit tests
(graph adapter, YAML-issue line mapping, surface, edge-panel and access view models, diff parser, run reducer).

`tools/studio/tsconfig.json` deliberately leaves `noUnusedLocals` /
`noUnusedParameters` off and sets `experimentalDecorators`: importing
`@studio-shared` pulls the analyzer's types, whose own chain reaches the
decorated NestJS runtime, so the program contains generator source and must
check it the way `tsconfig.build.json` does.

### Known errors, and constraint violations, are 4xx

A write Postgres refuses on a constraint is the caller's mistake: 23503 on insert/update → **422**
`foreign_key_violation`, 23503 on delete (23001 for a `restrict` key, from Postgres 18) → **409** `still_referenced`,
23505 → **409** `unique_violation`, 23514 (a `checks:` entry, a range) → **422** `check_violation`, except a `match:`
rule's, which is a `foreign_key_violation` (an optional reference that names no row), and one on a runtime table
(`RUNTIME_TABLES`), which stays a crash. Each body is
`{ statusCode, error, code, fields, constraint, message }` naming the request's properties (`fields` is `''` when it is
about none). One owner per layer:
`constraintViolationOf` / `constraintViolationBody` (`runtime/db-constraint-errors.ts`, framework-free, finds the
driver error by shape in the `cause` chain) and `knownErrorAnswer` (`runtime/known-errors.ts`), the one list of every
error the runtime answers (an application error, a refused include, a request that named no workspace, a constraint
violation) with its status and body. A command's `refusalOf` reads it, and so does Nest's one global `KnownErrorFilter`,
which `KnownErrorsModule` registers (`runtime/nest-error-filter.ts`) — listed first in `GENERATED_MODULES` by the barrel
generator, never wired per use case. Add an error there, never a second filter: Nest runs one per exception.
`test/scaffold/tests/constraint-violations-http.test.ts` and `runtime/nest-error-filter.spec.ts` hold it.

### After the schema (DATABASE-1, `docs/specs/DATABASE-1.md`)

What a generated app needs from Postgres and Drizzle can't print is a **step**: how to ask whether it is done (`ready`, read-only
SQL over the catalog), the one statement that does it (or `null`: only the migration can), and what to say while it isn't. Whoever
needs one is a row of `DATABASE_STEP_OWNERS` (`src/cli/shared/project-database.ts`): facts from the YAML, rendered in
`src/targets/postgres/`. Never a second file or a second check. Every composite key is a step, so the check is what says no row can
point into another tenant. `databaseGaps` (`runtime/database-steps.ts`, Nest-free) is the one place the conditions are asked: the
command, the boot line of both wirings and the tests call it. The schema barrel's writer writes `<generated>/database.sql` and
`database-steps.ts` with it. **`codegen project database --push` is the one way to push**: never print, document or shell a bare
`drizzle-kit push`, which takes away policies and sequences without asking (`src/cli/shared/drizzle-kit.ts` reads its plan and stops),
and which drops every old key before it adds the new ones (`pushDatabase` looks for rows that would refuse one first, `RowRule`). `test/scaffold/tests/project-database.test.ts` holds all of it on a real Postgres.

### Upserts (UPSERT-1, `docs/specs/UPSERT-1.md`)

`BaseRepository` holds the one upsert statement: `upsertRows(inputs, key, tx)`, a batch, under `upsertCurrentValues` and Metadata's
`upsertMany(rows, ['key'], tx)`, and `upsertRow` under `upsertByNaturalKey`. Each is called on a unique the generator printed (`ConflictKey`). `conflictSet` is the one
owner of what an upsert may set: `excluded.<column>` for each column a row names, never the key, the `id`, the tenant, the kind,
`created_at` or a `user_tracking` entity's user. Each row is stamped and its owner checked as `create` does it (USER-1). It updates only
a row `update()` would (`scopeAnd()`), of the same kind (`discriminator`, printed on a family base as `behaviors` is); a refused row throws, and so does one with
an empty value in its key (`EmptyKeyError`, unless the key says `emptyValuesEqual`) or, on a base, of a kind that has a child table (`childKinds`). A batch lands
whole, in a savepoint inside a caller's transaction whatever its size, and so does a family child's pair write (`inSavepoint`); `upsertRow` has none. Never run two
of them in parallel on one transaction (`inSavepoint`'s comment says why). An `eav_value_table` gets its unique from the generator (`EAV_VALUE_KEY`, `src/schema/eav.ts`). One left open while the custom fields it holds are a tenant's or a user's is refused, over the whole set (`src/parser/validate-custom-fields.ts`, EAV-1). Never print a second
`ON CONFLICT`. `integrationUpsertOne` shares `conflictTarget` and the guard, the kind's included; what it sets is its own (`writeColumns`, and an owner for a row that has none).

### Infrastructure Subsystems (ADR-008)

Five subsystems following Protocol → Backend → Factory pattern:

| Subsystem | Protocol | Default Backend | Test Backend |
|-----------|----------|----------------|--------------|
| Events | `IEventBus` | Drizzle (outbox) | Memory |
| Jobs | `@pattern-stack/jobs` (`defineJob`, `JobStarter`; JOBS-3) | Postgres store + in-process executor | `MemoryJobStore` (package `./testing`) |
| Cache | `ICacheService` | Drizzle (TTL) | Memory |
| Storage | `IStorageService` | Local filesystem | Memory |
| Observability | `IObservabilityService` | Drizzle (read-only facade) | Memory |

All use `DynamicModule.forRoot({ backend })` with `global: true`, except jobs: `JobsEngineModule.forRoot({ definitions, worker, limiters, inProcess })`
(`runtime/subsystems/jobs/`), the Nest host for the `packages/jobs` workspace package (spec `docs/specs/JOBS-3.md`,
app upgrade `docs/MIGRATION-jobs-engine.md`). Jobs are `defineJob` exports under `<backend_src>/jobs`, listed in the
generated `<generated>/jobs.ts`; the bridge's triggers are `jobTriggers('<key>', [...])` beside them, and the outbox
drain starts each trigger's run in the event's own transaction. Under `target.wiring: pattern-stack` (J-1,
`docs/specs/J-1.md`) the same engine is the composition's `jobs` system (`createJobsEngine`, `JobRunStarter`; the
executor runs where `JOBS_WORKER` is true), a job factory's dependencies are composition parts that the generated
`jobDeps` module provides typed, and the events system's bus drains through `BridgeOutboxDrainer`.

**A choice made from a config value is a table** (Doug's rule): a `Record` keyed by the value with one typed row per
option, read through `rowFor` (`runtime/keyed-row.ts`; `src/` imports it from `src/utils/keyed-row.ts`), which refuses a value with no row by naming the rows, as
`TARGET_PAIRS` / `TARGET_RENDERERS` are. Never an if/else, switch or ternary on the value. J-1's tables are listed in its
spec.

**The Nest-free runtime (PW-0, `docs/specs/PW-0.md`).** Pattern-stack wiring output imports only entries that load no
`@nestjs/*` package, type imports included: `runtime/logger.ts` (the logger port; runtime code logs through
`createLogger`, and the Nest modules bind Nest's `Logger` via `runtime/nest-logger.ts`), `runtime/errors.ts`
(`NotFoundError` / `BadRequestError`, whose `errorBody` is Nest's body byte for byte), the base classes, and
`runtime/subsystems/<name>/core.ts` for events, auth, integration, jobs and bridge (reached by `subsystemCoreImport`; each
`index.ts` is `export * from './core'` plus its Nest half). `src/__tests__/runtime/nest-free.test.ts` holds the list.
Never add a Nest import, even `import type`, under one of those entries.

**Auth under pattern-stack (S-2, `docs/specs/S-2.md`).** `subsystem install auth` vendors only `auth/core`'s closure
(drizzle OAuth state; memory refused) and the composition writes the `auth` system (`<generated>/auth-system.ts`: the
encryption key from `settings.auth`, the OAuth state store, `callbackUrl`). The `auth-integrations` starter's classes
are plain; `createConnectionStore(rows, key)` is their one construction, called by Nest's `ConnectionsAuthModule` and by
the `connections` system (which builds its own `ConnectionRepository`, because provider systems refresh through it and
a system can't depend on a module). With `connections` composed, each provider factory takes the store as its second
argument. A connection belongs to its user (USER-1): no route,
command or OpenAPI schema, and every call runs as somebody.

**A Hono app connects an account (AUTH-2, `docs/specs/AUTH-2.md`).** `GET /auth/:provider/connect` and `/callback` are one owner,
`openConnect` / `closeConnect` (`auth/core`), with two views: Nest's `AuthController` and `runtime/http/connect.ts`, which
`<generated>/http.ts` mounts when `connectsOf` says so (an HTTP layer with `connect`, `auth`, `connections`, and an `oauth2` provider that
doesn't say `auth.connect: false`). `IUserContext` stays Nest's; a Hono app's sign-in is its requester port.

**An OAuth connect is finished by the browser that started it (AUTH-1, `docs/specs/AUTH-1.md`).** The `state` says whose
connect a callback finishes, never who arrived with it. `runtime/subsystems/auth/runtime/oauth-connect.ts` (Nest-free, in
`auth/core`) owns the check: `startOAuthConnect` gives the browser a key in a `__Host-` cookie and keeps its hash with
the state, and `finishOAuthConnect` refuses any other browser, and a signed-in requester who is not the starter, before the
provider is called. A route calls those, never `IOAuthStateStore` itself. It calls the first inside the requester, where the
tenant is read, and saves inside `withRequester(storeAs, …)`: the starter, in the tenant the connect was started in (kept with
the state), never the callback's. The table is written twice, by the runtime and by `templates/subsystem/auth/`: change both
(`auth-oauth-state-schema.test.ts`).

**Identity under pattern-stack (ID-1, `docs/specs/ID-1.md`).** `subsystem install identity` (pattern-stack only; refused
under Nest) vendors `runtime/subsystems/identity/` and `runtime/requester.ts` (the requester port every way in calls,
WAYS-1 below: `resolve(RequestFacts) → { requester } | { refusal }`, each refusal with `instead`), the `user` / `workspace` /
`membership` YAMLs into `<entities>/identity/` (`context: identity`; workspace and membership `writes: false`), the
`identity:` block and `tenancy.column: workspace_id`, and an emit-once `<backend_src>/identity/principal-source.ts`
(lets nobody in until sign-in is bound). Every option is a registry row, never a branch on a config value:
`WORKSPACE_SOURCES` (header, path), `REQUESTER_RESOLVERS` (lookup), `REQUESTER_CACHES` (postgres, memory), each typed
`Record<Name, Factory>` over a leaf name list (`identity/names.ts`) the config schema's enums come from. The composition
writes the `requester` system (`<generated>/requester-system.ts`: `resolve` for a request, `runAs` for work that acts for a
person; it builds its own membership repository, and picks each port with `REGISTRY['<value>']`) and the `workspaces` module (`WorkspaceService`: the only writer of workspaces and
memberships; rights are the `ROLE_RIGHTS` table; the last owner stays, checked on owners locked in the write's
transaction). It also answers who is in a workspace (`membership list`: reference shapes and roles, asking the declared
`membership.list_members`, never `membership.read`, which opens every workspace's rows) and who the caller is
(`user me`). The Postgres cache invalidates with `pg_notify` on the change's own transaction (`evict` follows the
commit), stops caching while its `PgNotifyListener` is down (`onDrop`) and clears on every connect (`onConnect`, both
optional hooks on the listener) and heartbeats it (`heartbeatMs`), serves no entry past 30 s, and a fill racing an
eviction never stores (`CacheEntries`). Identity's entities set `generate: { commands: false }` (the derivation's one
switch, `commandsDisabledBy`): no generated commands, so no generic way in reaches memberships.

**Ladders (`runtime/subsystems/ladders/`, `docs/specs/LADDER-1.md`).** Ordered tiers a subject moves through; the rules
are ADR-050's. `core.ts` is the Nest-free entry; it can't be installed yet (LADDER-2). `place.ts` is the logic and reads
no table, `store.ts` has every statement, `ladders.ts` the operations and their locks. Choices are rows (`LADDER_MODES`,
`GROUP_KINDS`, `FIELD_VALUES`), and a condition kind that asks about a tier must say so in `readsTier`. Its tables take an
app's kinds from its files: `children_add_choices: true` on a base's discriminator (text, not a Postgres enum).

### Integration Codegen (RFC-0001/0002/0003)

For entities tagged with `surface:` (when `definitions/providers/*.yaml` exist), the `entity new` post-step emits the **full** integration layer per `(surface, provider, entity)`, not just the read side:

- **Read side** (RFC-0001) — provider module (auth + client), adapter scaffold whose `changeSources: Record<string, IChangeSource<unknown>>` the adapter *contributes* (keyed by entity), the surface aggregator that folds those into the `<SURFACE>_ENTITY_SOURCES` registry, and typed views. The adapter holds the contributions; the folded registry is the surface module's concern (post-E0 — the adapter no longer injects the registry).
- **Read primitive** (RFC-0003) — for interaction surfaces (mail/calendar/transcript), each `changeSources` entry is emitted as an emit-once `IncrementalReadBase<Canonical<Entity>, ResolvedFilter[]>` subclass (the enumerate/hydrate read-body scaffold). The base owns streaming, filter-before-hydrate, bounded-concurrency hydration, and per-ref cursor emission; the author fills only `enumerate` / `hydrate` / `toCanonical`. Lives in `runtime/subsystems/integration/`, exported from `@pattern-stack/codegen/subsystems`.
- **Module assembly** (RFC-0002) — the write/run side: per-entity `<entity>-integration.module.ts` binding `INTEGRATION_CHANGE_SOURCE` (= `adapter.changeSources['<entity>']`) + `INTEGRATION_SINK` + a local `ExecuteIntegrationUseCase` exported under a unique `<ENTITY>_INTEGRATION_USE_CASE__<PROVIDER>` token; a seam-split default sink (`pattern: Integrated` only): a regenerated `@generated <entity>.sink.generated.ts` base (standalone default fns + abstract Shape C seams) plus an emit-once `<entity>.sink.ts` author subclass; a surface integration aggregator; and a tokens file.

The author seam is just the vendor read methods plus any non-generic sink write logic.

**A synced row is matched by its identity, `(provider, external_id)`, in its own tenant** (IDENT-1). `integrationUpsertOne`
targets it (a row with no tenant, on the index of its own that `noTenantIndex` states) and refuses a write without one. A
parent named by its external id is found the same way: the resolver's `ref` is the relations manifest's `SCOPES.<table>`,
and the three `FK_LOOKUPS` share one predicate, the identity plus `tenantAxisPredicate`, with no lifecycle and no user axis.

Under `target.wiring: pattern-stack` (S-3, `docs/specs/S-3.md`, `src/cli/shared/pattern-stack-integrations.ts`) the same
set is wiring manifests: a system per provider (`<slug>Provider`, built by the author's emit-once
`<slug>.provider.factory.ts`), a system per surface's adapters (`<surface>Adapters`), and the runs as the composition's
`integrations` module (`crm.contact.salesforce` is an `IntegrationRunner`). The adapter scaffold, sinks and change
emitter take a `wiring` parameter instead of having twins; their Nest bytes are the integration-emit golden's.

### Settings (SET-1, `docs/specs/SET-1.md`)

Every value an app reads at startup is a **setting**, declared once and derived once (`src/derived/settings/`,
`deriveProjectSettings`): a provider YAML's `settings:` block and `client.base_url`, each installed subsystem's
(`SUBSYSTEM_SETTINGS`), and the project's database URL. `codegen project settings [--check]`, `<generated>/settings.ts`
(pattern-stack: the `settings` system, first in `SYSTEMS`), `.env.example`, the provider factory and the auth install's
`.env.config` names all print from it — never re-list an env var name. The database URL is required, never defaulted: the
Nest database module and `drizzle.config.ts` read it through `loadSettings` (`databaseUrlExpression`), which refuses,
naming it. Loading goes through `runtime/settings.ts`'s
sources (the environment, `.env`, `layered`): a new place values come from (sops, a committed config file) is a new
source, not a new kind of setting.

### Access (ADR-049 §4, `docs/specs/ACCESS-1.md`, `docs/specs/ACCESS-2a.md`)

The access half of ADR-049 (one owner per operation, access by permission); "Layers and access" below has the layers
and what has landed. Spec keys: `LAYER-N` (the layers), `ACCESS-N`
(permissions, roles, the check). **Landed: ACCESS-1 (who may do what), ACCESS-2a (the running app can answer it) and
ACCESS-2b-1 (work nobody started has an actor). No generated service checks a permission yet** (ACCESS-2c), and a Nest
request carries no grants (ACCESS-2b-2).

**An actor's grants are resolved once, at the edge, and travel on the requester** (`RequesterContext.roles`, `kind`,
`grants`). `withGrants` (`runtime/access/grant-resolver.ts`) is the only reader of a role source (`ROLE_SOURCES`, picked
by `access.role_source`): the composition's `access` system, or Nest's `ACCESS` (`AccessModule`, in the modules barrel).
`resolveRequester` calls it for every Hono request.

**A way in with no request calls `runAs(requester, fn)`** on that same step, never `withRequester` (ACCESS-2b-1,
`docs/specs/ACCESS-2b-1.md`): a job's steps, an event's handlers, a bridge trigger and an integration run act as
`systemActor(tenantId)`, so what they may do is what the role `system` grants (it grants nothing to a requester `systemActor`
didn't make: `isTheAppItself` reads a mark no sign-in can build, and `kind` is only a label), whoever published, pressed or
enqueued. The buses, the jobs engine and `IntegrationRunner`
take the step (`access`) in their constructors; `testAccess()` (`runtime/access/testing.ts`) is one for a test. A tenant
has ADR-042's three states: a tenant, `null` for the rows that belong to none, `undefined` when nobody said, which a
tenant-scoped repository refuses. A run stores its tenant as a string, so the last two have words: `SYSTEM_TENANT` and
`NO_TENANT`, which `withRequester` reads (`tenantOf`); code that stores a tenant itself reads them with it too, and a
request that says one is refused (`resolveRequester`). Starting a job or a sync without naming a tenant throws `StartedByNobodyError` with nobody signed in (a public route, a
script: it would have `system`'s rights without a word in the code; one rule, `tenantOfStart`), and a job's start throws
`MissingRunTenantError` when somebody who has none starts it in an app that has a `tenant_scoped` entity; `access.tenants` is generation's word for it. Work that acts for a person is identity's
`requester` system's `runAs({ principalId, workspaceId }, fn)`. An error that says `nonRetryable: true` of itself
(`saysNonRetryable`: a refusal) is tried once by a job, fails a bridge delivery alone, and stops an integration run with
the cursor before the record.

Below that, `grantedLevels(requester, permission)` is the one reader of grants, and `new Access<Permission>()`
(`require`, `allows`) reads the ambient requester: it holds nothing, so no service takes it as an argument. A requester
with no `grants` throws `MissingGrantsError` (a skipped step, a 500), never an answer. `roles` absent means the way in
names no role (`access.default_role`); `roles: []` means there are none (nothing). `systemActor(tenantId)` is the one
construction of the app's own actor. A grant covers rows by level; `tenant` is the only one. A reader that passes no
service takes the permission's name from `readPermissionOf(catalog, entity)`, never builds it.

A permission is `<entity>.<action>`. The built-in actions are ONE table, `ACTIONS` (`src/access/actions.ts`): what each
means, whether it writes, the generated operation kinds it gates, what a part's operation checks on its owner
(`onOwner`), which of a base's operations reach a kind's row (`onKindRows`), and the effect of a command it gates
(`COMMAND_SHAPES` has no `effect`; it reads the row). A service method kind is gated by a row or named in
`UNGATED_SERVICE_KINDS` with its reason, and `tsc` refuses a kind in neither; every ungated method (a capability's
forwarders, a pattern's inherited base-class methods) is listed in the catalog. An entity adds actions with
`permissions: [reassign]`. The catalog and the role × permission table are derived once (`src/derived/access/`,
`deriveProjectAccess`), each permission with why it exists, each operation with what it requires (`requires[]`, with
the part → owner path, and `onRowKind` for a base that does not grant its kinds automatically: its operations over a
kind's row also check that kind's permission), and each tick with every chain that granted it, its printed `label`
included (`member ← do_the_work ← context work`). Roles, grant sets, `default_role` and `nobody` are the `access:`
block of `codegen.config.yaml`; `contexts.<name>.grant_children_automatically` (default false) lets a grant name a
context, which then covers exactly the entities that say `context: <name>`; `access: { grant_children_automatically }`
on a base (default true) passes a grant on the base to its kinds; a part follows its owner. The two defaults live in
`src/schema/access-rules.ts`. `codegen project access [--check]`, `<generated>/permissions.ts`,
`<generated>/ACCESS.md` and Studio's Access tab all print that one derivation (chains by `label`, problems by
`severity`, rows by `table.coverage`): never re-list a permission, re-resolve a grant or rebuild a chain's text. The
whole-set reads go through `loadProjectSurface` (`src/cli/shared/project-surface.ts`), as `project surface` does. Each
problem's rule (`reference`, `coverage`, `unused`) has one row in `ISSUE_RULES` (`src/derived/access/issues.ts`) giving
its `severity`: a grant that names nothing is an `error` and fails `entity new`; an ungranted permission (every one,
with no `access:` block), an app whose own work lacks a `system` role or whose events don't say their tenant
(`own-work.ts`), and a `contexts:` entry no entity is in are warnings until ACCESS-2c makes coverage fatal with
the check. `project access --check` fails on all of them today. `entity new` / `junction new` carry the step's report as
`access: { files, warnings, error }` in every `--json` payload.

### Feeds (SYNC-1, `docs/specs/SYNC-1.md`)

A **feed** is one entity's rows, or one junction's, as Electric streams them. `sync:` is the one key that asks for one: `api`, `electric`,
or `{ mode: electric, load: on_demand }`; `electric` under `expose:` and `integration.electric` are errors naming it.
`src/derived/sync/` owns the rest, as plain data with no SQL text: `resolveSync` / `projectSyncMode` (an entity's own
`sync:`, else `frontend.sync.mode` in a project that emits a frontend, else `api`; the frontend emitter and R8 read
it there. **That mode defaults to `api`: no feed until the project or an entity asks**, and `entity new` names each feed), `emitsFrontend` (`generate.frontend` on a target that has one: `TARGET_APPS`' `frontend` and `TARGET_PAIRS`' `layers`), `deriveProjectFeeds` (each feed's table, columns, tenant column, load, `readsTables`, `readPermissions` and `schemaExport`, its key in `SCOPES`)
and `databaseIssues`.

- **`readsTables` is the table's read scope followed** (REL-1's `tableScopes`, through `followedScopes`: a base, an owner,
  a link's ends, a base's kinds that have an owner, to any depth), never a second answer to which rows a feed gives. Every table in it is published, with or without a feed of its own:
  Electric follows a change only in a published table, so one left out is rows that never move, with no error anywhere.
- **A permission's name comes from the catalog** (`readPermissionOf`: what the list read checks), never built. An entity's
  feed takes one; a junction has none of its own, so its feed takes both its ends'.
- **An entity that cannot have a feed is refused** in the pre-flight: `user_tracking` on it or on a row it follows
  (declared or by the project's default), `api: false` with its own `sync: electric`, a database Electric cannot follow
  (`electric` on its `TARGET_PAIRS` row). The message names **every** entity to write `sync: api` on (`changedTogether`:
  the entity and its family), so doing what it says never lands in R8;
  a test does it for each refusal.
- **An entity whose rows can't reach the browser is not in the frontend set** (`inBrowser`: `api: false`, or no REST for one
  that loads over it): nothing is emitted
  for it and an edge to it is dropped with a warning. `ctx.project` keeps the whole registry for REL-1 and the surface.
- **A junction has no `sync:` key: it has a feed exactly when both the entities it joins have one**, whatever the project's
  mode and with a frontend or without (`linkFeed`, `src/derived/sync/link.ts`, SYNC-4; the feeds, the junction's
  repository and the browser's graph all ask it). So `sync: api` on an entity keeps its links out with it. When only one of
  the two has a feed, that is a warning with the reason (`junction_rows`). An entity whose feed would have the junction's
  name is an error (`feed_name`). Its columns and composite key are `junctionTable` (`src/derived/tables/junction.ts`),
  which the semantic model reads too and a test holds the template to. A `load: on_demand` is a warning while the browser
  does not read it (SYNC-3).
- **`<generated>/sync/electric.sql`** (`src/emitters/sync/`) is what Electric needs from the database, one block per
  table, safe to run again; `entity new` / `junction new` write it, remove it when nothing syncs (only a file with
  codegen's banner), and carry the step as `sync: { feeds, files, removed, warnings, error }` in every `--json` payload.
- **`codegen project sync [--check] [--database-url]`** prints the feeds. A problem's rule has one row in `SYNC_RULES`
  (its severity and what it is about); `--check` fails on errors, warnings are printed. With no `--database-url` it says
  the database was not checked, in text and as `database: 'not_checked'`.
  `just test-project-sync` holds the file and the check to each other on a real Postgres.
- **The file takes back only the project's own tables that no feed reads** (its last statements): `unreadTables`, a printed
  list, never "everything but the feeds'". Another app in the same database shares the role and the publication, so anything
  outside the list, a deleted entity's table included, is only named by the check (`published_unread` and `role_reads_more`
  are errors) for the owner to decide.
- **Electric's login reads what the feeds read and nothing else.** `role_reads_more` asks Postgres what the role *may*
  read (`has_any_column_privilege`, for it and every role it is a member of), never which grants were written, so a right
  by any road is named; what each road says is `READ_BY` (`src/derived/sync/database.ts`). `just test-electric` starts
  Electric as that login over a database only `electric.sql` has set up, so a table the file leaves out fails there.
- **Three things apart:** the statements are data (`electricStatements`, `src/emitters/sync/statements.ts`), the file is
  `renderElectricSql` / `emitElectricSql`, and the check asks a database and never reads the statements. The author's page
  is `docs/consumer/sync.md`.

Not yet: the browser reading `load:` (SYNC-3), a `belongs_to` that follows its target (`visibility:`, SYNC-4 § Left).

### A feed is read through the app (SYNC-2, `docs/specs/SYNC-2.md`)

Read it as access control: what isn't said is refused or left out, never passed on. `/sync/shape?feed=<name>` sits where the
entities' routes do and is for whoever is signed in. **Every request, a waiting one too, works everything out again:**
`openFeed({ feeds, id, requester, now })` (`runtime/sync/open-feed.ts`) is the one place that says who may read what of a feed:
the permission, the rule by `feedRule`, the columns, the log, what a subset may name, or a refusal by a row of `FEED_REFUSALS`. `gateway.ts`
builds Electric's request from that alone, copies only the Electric client's protocol parameters, and answers Electric's
errors with bodies of its own, by the `ANSWERS` table.

- **A feed is one person's own, for four hours.** Electric keeps one log for each rule and gives all of it to whoever asks
  from the start, so people with one rule would read what was deleted before they came. `openFeed` puts a mark beside the
  rule, `'<mark>' = '<mark>'`, a digest of person, workspace, feed and window (`FEED_WINDOW_MS`). `just test-electric` holds
  that two marks are two feeds, and that a colleague reads no deleted word.
- **No event streams, and `no-store` on every answer.** The log (`full` or `changes_only`) is the feed's, by its `load`,
  and never the caller's.
- **Which pages may ask** is `foreignPage` (`runtime/http/origin.ts`, `HTTP_ORIGINS`): on Hono for every way in, on Nest
  for the feeds alone.
- **A feed's columns are the output schema's** (`outputColumns`, `src/derived/tables/columns.ts`, one row per `ColumnOrigin`): the
  output DTO's template and the feeds read the same list, so no feed sends a column the schema leaves out (REST applies no schema, and does), and a subset can't
  name it. A test holds every fixture feed to the generated Zod schema.
- **A subset is parsed and printed again** (`subset.ts`), never sent on as text: every column is one of the feed's
  `queryableColumns`, every value a parameter, `order_by` a plain list; `where_expr`, `order_by_expr` and any other key are
  a 400 naming it. The grammar is in the spec. To take more of what the client prints, add it to the grammar and to
  `Filter`; never pass text through.
- **What each target emits is its `SYNC_LAYERS` row** (`src/targets/sync.ts`: its runtime files) and its
  `SYNC_RENDERERS` row (`src/emitters/sync/routes.ts`): `<generated>/sync/feeds.ts` on both, `sync.module.ts` on Nest
  (`SyncModule`, listed in `GENERATED_MODULES`); on Hono `createApp` mounts the route behind the step every other route has, before
  the body limit. `none`
  has no way in, so nothing. `syncLayerOf(ctx)` (`src/cli/shared/sync-layer.ts`) is the one answer to "does this project
  serve feeds" for the settings, the barrel, `http.ts`, the files and the vendored runtime.
- `sync/setting-checks.ts` and `http/origin.ts` are leaves, because the settings loader reads them.
- The settings (`SYNC_SETTINGS`): `ELECTRIC_URL`, and exactly one of `ELECTRIC_SECRET` and `ELECTRIC_INSECURE=true`, as
  Electric itself has it. That rule is over a group, not a value: `electricSecretProblem` (`sync/setting-checks.ts`), read
  by `loadSettings` and `project settings --check` from `GROUP_RULES`.
- **A feed runs none of an app's use cases, controllers or guards:** whoever holds one of its `permissions` for every row of the
  workspace (`requireAnyOf` in `openFeed`; `not_granted`, 403) reads all of it. Say so wherever feeds are explained. A Hono
  app that serves feeds and can't say who is asking doesn't start (`assertSignIn`); on Nest a request outside `withRequester` is a 401, and so is a requester with no `userId` on either.
- **No secret reaches a log:** Electric's address with a user or a password is refused at start-up unquoted, a failed `fetch`
  is logged by its code and never its message, and what Electric said only when `LOG_LEVEL` asks for debug
  lines. The gateway asks that itself (`logLevelEnabled`, `runtime/logger.ts`), whichever logger is bound: Nest's own prints
  debug lines unless it is told not to.
- **An app's own `scopeAndOn`, `baseQuery` or `behaviors` is refused on an entity or a junction with a feed**, at
  construction, written as a method or as a field: the manifest can't see it. The generated repository prints
  `this.claimFeedScope()` when `asksForFeed` holds (`hasFeed`; a junction's, when `linkFeed` says it is live), and the base
  throws naming the class.
- `just test-electric` serves `test/fixtures/feeds` as a generated app on each target over a real Electric; every feed
  opened there also carries a lie about the table and the filter. It serves `test/fixtures/feeds-and-rest` too, where each
  feed must hold the rows, columns and values of the same person's REST list (`feeds-and-rest.integration.test.ts`).

### Commands (H-1, `docs/specs/H-1.md`)

Under `wiring: pattern-stack` every use case but a declarative query is also a **command**: a name (`contact create`),
an effect (`read` / `idempotent` / `side-effect`), one flat Zod input, and an `Outcome` (a result or a refusal). Derived
once (`apiSurface.commands`), printed by `commands.ejs.t` into `<entity>.commands.ts`, gathered into
`<generated>/commands.ts` (`COMMANDS`; a hand-written list is also exported with its own types, `workspaceOperations`). `Command` / `Outcome` live in `@pattern-stack/wiring/commands`. What a use case
throws for a caller's mistake becomes a refusal by one table, `runtime/commands.ts` (`refusalOf`), whose `data` is the
body the Nest target sends for it, from that error's own owner (`errorBody`, `constraintViolationBody`,
`validationErrorBody`). Every way in (HTTP, MCP, a CLI) calls `invokeCommand`; never re-translate errors in a view.
Under `http: hono` (H-1b) each entity's `<entity>.routes.ts` is a view of its commands: bind, `runRouted`,
`answer` (`runtime/http/hono.ts`: a refusal answers with the `statusCode` its owner's body names, no table of its own); `<generated>/http.ts`'s
`createApp(app, { listenOn })` mounts them, and every command in `COMMANDS` that carries its own `http` (`commandRoutes`: the workspace
commands). What an HTTP layer emits is its row in `HTTP_LAYERS` (`src/targets/http.ts`) and
`HTTP_RENDERERS` (`src/emitters/http/`); the port is the layer's setting. `just test-smoke-hono` holds it. The parity
gate (H-1c, `test/smoke/run-parity-hono.ts`, in `test-integration`) generates one YAML as both targets, sends both the
same requests over HTTP, compares every answer and `/docs-json`, and holds the differences to a named list
(`fixtures-hono-parity/known-differences.ts`, present and sole): a new difference is a fix or an entry with its reason.

**What a request may hold (HTTP-1, `docs/specs/HTTP-1.md`).** A read's query and a write's body are `requestSchema(keys)`
(`runtime/http/request.ts`; a list's is `listQuerySchema(keys, filters)`, over it): any other key is a 400 that names it and
says what the request takes. The keys of a body are `inputColumns` (`src/derived/tables/columns.ts`), which the create DTO
and the browser client's `<Entity>CreateInput` / `<Entity>UpdateInput` are both printed from. A command's input is the same schema, so every way in refuses it alike. Never read a query
through a loose or a stripping object: an ignored filter answers with every row. A create's or an update's body that isn't
sent as `application/json` is a 400 (`isJsonBody`, asked by Nest's `JsonBodyGuard` and Hono's `jsonBody`), so `{}` always
means that nothing was asked: `BaseService.updateRow` then answers the row as it is and writes nothing. A result's status is
its command's, by verb (`SUCCESS_STATUS`, `runtime/commands.ts`: a delete is 204 with no body): the routes, the Nest
controller's `@HttpCode` and the API document all print it, so none states a status of its own. **An answer holds the columns
its output schema has** (`outputColumns`, `src/derived/tables/columns.ts`, which the live feeds read too): `<Entity>Shapes.http`
and an allowlisted include ask the database for those alone, and a row that comes back whole (a write's, a family child's,
one with its custom fields) goes through `public<Entity>` (`<generated>/public.ts`, `src/emitters/relations/emit-public.ts`), printed by
`templates/_shared/output.mjs`.
Never answer a request with a repository row as it is.

**Who is asking (WAYS-1, `docs/specs/WAYS-1.md`).** Every way in calls `resolveRequester(port, access,
factsOf(request))` (`runtime/requester.ts`, framework-free) before it runs a command, and runs the rest inside `withRequester`; a refusal is
an `AppError` by one table (`requesterError`: 401, 403, 400), and a port that answers with neither throws. What a
requester may do goes on in one place, `access.withGrants`, which `resolveRequester` awaits last (Access, above). Under Hono it is
`requesterStep`, an argument of every `<entity>Routes` and of `commandRoutes`, so a route can't be mounted without it.
The port is identity's `requester` system (then `createApp` takes none), or `createApp(app, { listenOn, requester })`; with neither, `createApp` refuses to start
when the app has an entity with generated routes or a live feed (`assertSignIn`): every one of them would answer 401.
A requester that named no workspace, asking for what is in one, is 400 `workspace_required` (`knownErrorAnswer`); the same error
from the app's own mistake stays a crash. The Hono smoke's Postgres leg holds it with two workspaces over a real port; the
parity gate can't see it.

### Ways in (ADR-051, `docs/specs/TRPC-1.md`)

REST, tRPC and MCP are **views of the commands**: each binds its own syntax onto one command's input, calls
`invokeCommand`, and turns the outcome into its own answer. None checks a permission, filters a row, validates or words an
error.

- **`exposure(definition, way)`** (`src/derived/api/exposure.ts`) is the one reader of `api:`, `expose:` and
  `generate.commands`: yes, or no with the YAML line that says so. The routes, the router, the shapes, the include
  allowlist, the OpenAPI schemas, the feeds and the frontend ask it; never read one of the three keys yourself. An entity
  with its commands off has no way in on either target.
- **An entity hidden from a way in can't be read there through a neighbour** (`exposureIssues`,
  `src/derived/api/neighbours.ts`): whatever a shape or an allowed include reaches must have every way in the reader has.
  Refused in the pre-flight and again in `planComposition`.
- **`WAYS_IN`** (`src/targets/ways-in.ts`) has a row per way in: its `generate:` key, the `target:` apps that can have it,
  its file, runtime files, packages and mount path. One with an app and a file has a renderer in `WAY_IN_RENDERERS`
  (`src/emitters/ways-in/`) or `tsc` fails. Its file exports `(app, requester) => WayInHandler`, and `mountWayIn`
  (`runtime/http/hono.ts`) mounts every one the same way, under the workspace's prefix and at the root.
- **tRPC** (TRPC-1): `<generated>/trpc.ts`, a procedure per command; `runtime/trpc.ts` is the only code that knows tRPC.
  Input types come from the command's schema (`defineCommand` keeps it), so a generated DTO's coercion names what a caller
  may send (`requestMoment`: `string | Date`; `requestDay`: `string`). A `type: date` value is `2027-03-12` in the row
  already (DATE-1), so a way in sends a row as it is. `just test-smoke-hono` holds it with a real client: each call and refusal beside REST's.
- **MCP** (MCP-1): `<generated>/mcp.ts` is data; `runtime/mcp.ts` is the only code that knows MCP. Six tools take the entity as
  a parameter and each runs one command (`MCP_TOOLS`; a kind no tool runs is in `NOT_OFFERED`). A name the entity doesn't
  have is refused, never ignored. The words are a golden (`test/mcp-golden/`). `description:` on an entity or a field is
  read only through `descriptionOf` (`src/schema/description.ts`).
- **A hand-written command** says where else it is offered in its `expose: { trpc, mcp }`; one that says nothing is offered nowhere else.
- Nest has no commands yet, so `generate.trpc` and `generate.mcp` there are errors.

### Layers and access (ADR-049)

`docs/adrs/ADR-049-one-owner-per-operation-and-access-by-permission.md` (supersedes ADR-003) is the target: a
repository holds every statement and, given a shape or a `with`, reads its entity whole; a **service's public methods
are the entity's API**, and it calls its own repository and the ports its operations need (event bus, jobs, mail,
external systems), never another service; a use case exists only for two or more service calls and injects services
only; a surface makes one call. Access is by permission (`<entity>.<action>`, derived from the `ACTIONS` table and
declared `permissions:`); roles and grant sets are data in `codegen.config.yaml` (`access:`, `contexts:`), additive
only, and codegen prints the resolved role × permission table. Services name permissions, never roles. Spec keys:
`LAYER-N`, `ACCESS-N`; the ADR's "The steps" table lists them. **Landed so far: LAYER-0 (the ADR), ACCESS-1 (the
catalog), LAYER-1 (a service takes only its own repository), LAYER-2 (the reads live in the service), LAYER-3 (writes and
their events live in the service, in its transaction) and ACCESS-2a (the running app can say what an actor may do; no generated
service asks yet).** What is still true of the generated code, each until the step named:

- EAV's repository, service and write use cases take `FieldValueService`, and an `eav_value_table` entity's service
  takes the definition's repository (LAYER-4);
- every operation has a generated use case and every surface calls it, because `Route.useCase` and
  `EntityCommand.useCaseKey` bind only to a use case (LAYER-5);
- a parent's service calls its junction's service (ADR-048 step 5);
- no generated service checks a permission, and an app's own authorization stays in its use case or controller
  (ACCESS-2c; the runtime that answers is there since ACCESS-2a).

**Which writes a service has (LAYER-3b, `docs/specs/LAYER-3b.md`).** `BaseService` has no public write: it holds the
bodies as `protected` `createRow` / `updateRow` / `deleteRow` (the transaction, the events, the not-found), typed by the
service's own repository. A generated service declares `create` / `update` / `delete` over them, and the natural-key
upsert, exactly when the derivation lists them: never with `generate: { writes: false }`, no `create` or upsert on a
base whose every kind has a child, and no `update` or `delete` where rows are only ever added (`insert_only`). The
repository keeps every write. No library service base may have a public write (`api-surface-parity.test.ts` holds each
pattern's list to its class), and both name checks refuse a pattern's own `create`, `update`, `delete` or
`upsertByNaturalKey` on every entity, and on a version its operations' names, a field included. The bodies check no
permission. A hand-written method on a subclass may call them, writes on or off, and then checks its own.

Don't add a new use-case kind: a new generated operation waits for LAYER-5 or goes through a one-line use case. Each
step updates this paragraph.

**Writes and events (LAYER-3, `docs/specs/LAYER-3.md`).** A service's `create` / `update` / `delete`, the upserts and a
junction's `attach` / `detach` / `setPrimary` have one path: `writing(tx, fn, write?)` runs the body in the caller's
`tx`, else in one it opens when there is an event to record, else with none; `recordWrite` publishes on that handle, the
lifecycle events (`contact.created`, `.field_changed`) then the typed one. An event that can't be written fails the
write: never catch one inside a transaction, because Postgres has aborted it and `COMMIT` won't say so. A write matches the
rows a read returns: a missing, foreign or soft-deleted row (or a part of a deleted owner) is `null` from the repository
and `<Entity> <id> not found` from the service, with no event; `repository.restore(id)` is the only way back. `update`
compares with `findForWrite`, a locked read on the write's own connection (its lock is the one the `UPDATE` will take,
`lockFor`); never `findById`, which reads off the transaction. Every write takes `tx` last. A hand-written operation of more
than one write, or with an event of its own, opens one transaction (`this.repository.transaction`) and hands it on. Which write
publishes which declared event (`emits:`) is `surface.service.publishes`; what fills each payload field is
`src/derived/events/write-payload.ts`, and a field nothing can fill is a generation error. `generate: { lifecycle_events:
false }` is for a row that holds a credential. Whose tenant an event is in is one rule for the three buses
(`runtime/subsystems/events/event-tenant.ts`), and a service publishes in its row's (`tenantOf`). A row of an entity with
no tenant belongs to none: with nobody naming one its events are `null`'s (`aboutUntenantedRow`, the base service's and
the change emitter's; ACCESS-2b-1), while a scoped row's are refused. Reads take no `tx` yet: a use
case works from what its writes return.

**No event carries an encrypted column** (USER-1; LAYER-3's spec). What one is, is one rule, `isEncrypted(name, kind)`
(`runtime/base-classes/encrypted.ts`, a leaf the generator reads too): never a second list or pattern. A write's lifecycle and change
events ask `repository.isEncrypted(key)`, which reads the Drizzle table (a family child's base's too); a declared event that lists one is
refused by the schema; a sync's generated change emitter leaves them out (`withoutEncrypted`). The upgrade SQL in the
changelog has the same pattern, held by a test.

### Entity Families

Base classes in `runtime/base-classes/`:

| Family | Repository | Service |
|--------|-----------|---------|
| `integrated` | IntegratedEntityRepository | IntegratedEntityService |
| `activity` | ActivityEntityRepository | ActivityEntityService |
| `metadata` | MetadataEntityRepository | MetadataEntityService |
| `knowledge` | KnowledgeEntityRepository (stub) | KnowledgeEntityService (stub) |
| *(base)* | BaseRepository | BaseService |

### Declarative Queries

`queries:` block in entity YAML generates typed repository methods, interface signatures, injectable query classes, and NestJS module registration:

```yaml
queries:
  - by: [user_id]              # → findByUserId()
  - by: [email]                # → findByEmail() (unique)
    unique: true
  - by: [account_id]           # → findByAccountId() (ordered)
    order: created_at desc
  - by: [user_id, account_id]  # → findByUserIdAndAccountId()
```

## Key Patterns

### Naming Conventions
- YAML fields: `snake_case` (matches database columns)
- TypeScript properties: `camelCase` (derived from snake_case in templates)
- Entity names in YAML: singular snake_case (`opportunity`)
- **Emitted TypeScript names lib globals as `globalThis.<Name>` — types AND values, backend AND frontend**
  (`globalThis.Record<…>`, `new globalThis.Map()`, `globalThis.Object.keys(…)`, `throw new globalThis.Error(…)`,
  `.some(globalThis.Boolean)`), except `Promise`, `Array` and `Date`; validation rejects those three as entity names
  (`src/schema/reserved-entity-names.ts`). A function that reads a table export by name declares only camelCase
  locals, which no plural can match. `test/_emitted-name-hygiene.ts` enforces both rules (#813), the value-position one over the whole emitted
  backend (baseline, render goldens, integration-emit, junction snapshots, every branch-matrix render) and frontend, with no
  directory scope or opt-out.
- **Emitted files and folders: `kebab-case`** — one rule, `src/config/file-naming.ts`
  (`kebab` / `emittedDir` / `emittedStem`), applied by `entityModuleNaming`. The
  database keeps `snake_case`: the `pgTable('…')` arguments, column
  names and the Drizzle table export (`export const deal_states`) are identifiers, not
  paths, and never go through the rule. So `deal_state` emits
  `modules/deal-states/deal-state.entity.ts` declaring `export const deal_states =
  pgTable('deal_states', …)`. Never build a stem by hand — `emittedStem('find', name,
  'by-id')`, not a template literal with typed hyphens (NAME-2, #695/#684).
- **Three schema files, one of them read** (SCHEMA-1, #348; names in `src/config/schema-modules.ts`).
  `<generated>/schema.ts` is two fixed lines exporting `entities-schema.ts` (the relations manifest and the semantic model
  read that one) and `subsystems-schema.ts` (an `export *` from each installed subsystem's schema file, whatever its
  backend, and from each one its tables reference). drizzle-kit and the app read `schema.ts` alone; never tell an author to
  list a second file, and an older config that does gets a warning (`src/cli/shared/drizzle-config.ts`). A subsystem that gains a table adds it to its row in `SUBSYSTEM_TABLES`
  (`src/cli/shared/subsystem-tables.ts`); `just test-migrations` reads the SQL back.
- **The SQL table name is not the export** (TABLE-0). `pgTable('…')`, index / constraint names, Electric
  shapes, the semantic `tableName` and `foreign_key:` targets read `sqlTableName` / `junctionTableName`
  (`src/config/table-naming.ts`): the YAML's `table:` verbatim, else `<table_prefix ?? tables.prefix><plural>`.
  The export, `db.query` key, folder and classes stay on `plural`. Every reader that emits a name takes the prefix
  as a required argument (`sqlTableName` throws on a missing one) — never default it to `''` at such a call site.

### Configuration

Project config in `codegen.config.yaml`. Key sections: `runtime`, `target`, `paths`, `locations`, `generate`, `tenancy`, `tables`, `frontend`, `access`, `contexts`. See README.md for full reference.

Auto-detect: `just scan` generates a config from project conventions.

### Zod (ZOD-0, ZOD-1)

Everything is Zod 4 (`zod ^4.6.7`): codegen's own schemas, the generated DTOs and the vendored runtime. Codegen's
schemas import `z` from `src/schema/zod.ts`. Pass its `codegenMessages` where you report issues to an author (an
enum refusal names the refused value); never `z.config`, which Zod 4 shares across every copy in the process, so it
would reach a consumer's own schemas. Emitted ids are `z.guid()` (any 8-4-4-4-12 hex, as Postgres accepts), not
Zod 4's strict `uuid()`. An update DTO never applies a default (`createChainAppliesDefault` / `zodChainForUpdate`,
ZOD-1a). A pattern's `configSchema` is structural (`PatternConfigSchema`), so a consumer's pattern file works on
either Zod. The editor schemas (`entity-definition.schema.json`, `codegen-config.schema.json`) are generated
(`just gen-entity-schema`, `just gen-config-schema`) and tested for drift. OpenAPI components come from
`z.toJSONSchema` in `runtime/shared/openapi/registry.ts`; there is no OpenAPI peer. Each generated DTO carries
`.meta({ example })` — Swagger's "Try it out" prefill — derived once in `src/derived/examples/` (YAML `example:` →
a fitting `default:` → first choice → a value by type; `valueFitsField` in `src/schema/field-example.ts` is the
rule) and printed by the templates; a family child composes its base's through the runtime's `exampleOf`. Modules
register their schemas in their **constructor** (`main.ts` builds before `listen()`, so `onModuleInit` is too
late), and the smoke gate fails on a dangling `$ref` or a prefill its own DTO rejects (`test/smoke/_openapi-*.ts`). Specs: `docs/specs/ZOD-0.md`,
`docs/specs/ZOD-1.md`; app upgrade: `docs/MIGRATION-zod4.md`.

### Testing

- **Unit tests**: `just test-unit` — base classes, subsystems, scanner, schema (~200ms)
- **Integration tests**: `just test-family` / `just test-integration` — real Postgres via Docker. Its part `scaffold` generates the scaffold consumer into the **repo root** (the scaffold's `@gen/*` alias maps there) and runs the 7 scaffold test files against it; it is **not** in `test-all` (which stays Docker-free) and runs in CI jobs of its own. It requires `just install` and nothing else — the scaffold fixture declares no dependencies of its own, on purpose: two physical copies of a package break `instanceof` across the boundary (a duplicate `drizzle-orm` broke table construction; a duplicate `@nestjs/common` turned every `NotFoundException` into a 500).
- **Smoke test**: `just test-smoke` — end-to-end scaffold + generate + typecheck on a fresh tmp project (~60-120s)
- **Frontend smoke**: `just test-smoke-frontend` — the only gate that compiles the **emitted frontend tree**, and the
  only one that checks what the emitted types *are* rather than merely that they parse:
  `test/smoke/fixtures-frontend/usage/` is consumer-shaped code compiled alongside the generated tree, in which every
  property the graph accessors promise is a real assignment and every error they promise is a real
  `@ts-expect-error`. `tsc` reports an unused `@ts-expect-error` (TS2578), so that gate cannot rot into a no-op
  (FE-REL, #589). The fixture set runs `entity new --all` **and** `junction new --all` so the junction collection and
  the `through` hop are real generator output, not a hand-written YAML.
  (`test/frontend-golden` compares bytes and cannot resolve `@pattern-stack/frontend-patterns`). Scaffolds with `generate.frontend: true`, installs the version-pairing contract
  from live npm via the CLI's own `mergeFrontendDeps`, asserts exactly **one** `@tanstack/db` is installed, then runs
  `tsc` over the emitted tree. ~12s. The four `@tanstack/*` packages pin `@tanstack/db` exactly and release in
  lockstep, so `src/emitters/frontend/deps.ts` pins them exactly and ships an `overrides` entry — caret ranges there
  split the tree into four type identities and the emitted collections stop compiling (FE-0, #620,
  `docs/specs/FE-0.md`). The one consumer-owned module, the auth function (`@/lib/collections/auth`), comes from
  `test/smoke/fixtures-frontend/consumer/`; no template writes there, so it is a fixture, not a stub. No generated file
  imports from `@repo/db`, and the smoke checks it. `test-smoke-hono` also compiles the generated frontend and runs it
  against `createApp` on PGlite.
- **The actor gates (ACCESS-2b-1)**: `test/smoke/_actor-tripwire.ts` is preloaded into each process of the pattern-stack
  smoke's Postgres leg (`test-integration`) and fails when a statement on an entity's table runs with nobody behind it, or,
  in a worker's process, as anyone but `system`; it takes the jobs' `runAs` out once per run to prove it can.
  `who-starts-work.test.ts` is the census: a new timer, listener, decorator or boot hook in shipped code needs a row that
  names the call that sets its actor, or why it touches no entity.
- **Smoke tsc scoping**: every smoke (`test-smoke`, `-subsystems`, `-junction`, `-frontend`, `test-smoke-integration`) fails on **any** `tsc` diagnostic located in the project it generated. The shared `test/smoke/_consumer-errors.ts` drops a diagnostic only by **location** — outside the generated project, or in `node_modules` — never by message and never by directory. It is unit-tested (`src/__tests__/smoke/consumer-errors.test.ts`); do not add a predicate to it (charter I9). Judge a `tsc` run with `tscGateErrors({ code: status, output })`, never the diagnostics alone, and never write `status ?? 0`: a tool that never ran is no pass (#298). A unit test runs the repo's own `tsc` / `hygen` with `runPinned` (`src/__tests__/_pinned-tools.ts`), never `bunx`, which fetches the newest (#885). `gates-can-fail.test.ts` holds all of this.
- **Tarball smoke**: `just test-post-publish` — pack all publishable packages, install into a fresh tmp project via npm, verify the consumer contract (files manifest, exports, bins, peer ranges), then re-run the smoke harness with the CLI/templates/runtime coming from the installed tarball (`SMOKE_TARBALL` mode). Gates every CI publish via `just publish-ci`. Catches the works-from-checkout-broken-from-tarball class (#190)
- **Baseline tests**: `just test-baseline` — generate the closed entity set in `test/fixtures/entities/` (config `test/fixtures/codegen.config.yaml`) into repo-root `packages/api/src/` — the clean-lite-ps module tree plus the two cross-entity post-steps the CLI runs (the ADR-017 `modules.ts` / `schema.ts` barrels and REL-1's `relations.ts` manifest) — typecheck it against the in-repo runtime (`test/tsconfig.baseline.json`, which maps `@shared/*` onto `runtime/` and `@gen/*` onto the generated backend root so the scaffold's `database.module.ts` resolves its manifest import), and compare to `test/baseline/` snapshots. One pass, as `entity new --all` runs it (`entityNewArgs`): a render reads the whole set from the YAML, never from what an earlier render left on disk. Start from pristine state — the runner wipes the generated directories on each run, none of which holds a tracked file (#920: the runtime outputs go to `test/tmp/baseline/`; `compare` also holds the tracked `runtime/subsystems/events/generated/` to the snapshot, and only `just baseline` writes it). It stops on a `junctions/` or `relationships/` an interrupted scaffold run left at the root (#932).
- **CI** (`.github/workflows/ci.yml`), on every PR to `main` and every push to `main`:
  - six jobs side by side, one per part of `just test-all` (`test-part-…` in the `justfile`, which is the one list): four shards of `test-unit`, then `checks` and
    `smokes`. Job `test-all` needs them all and is red when any is red, cancelled or skipped: `main` asks for that name. `ci-parts.test.ts` holds it
  - four more, one per part of `just test-integration` (`test-integration-part-…`: `scaffold`, `apps`, `packages`, `electric`; everything that needs
    Docker). Job `test-integration` needs them all, by the same rule, and `main` asks for that name too
  - `publish` requires both.
- **Adding a gate:** put it in a part of `just test-all` (`test-part-checks` or `test-part-smokes`, the shorter one) or, when it needs Docker, of `just test-integration`. A gate that runs nowhere in CI rots — all three gates in #599 were red on `main` for exactly that reason.
- **A gate must be able to fail on its own subject.** Running in CI is not enough — all of #726's variants *were* in CI and *were* running. Three shapes to check when you write or review one: (a) the harness file must **parse** — `test/smoke/run-smoke-junction.ts` did not, so the gate had never executed on eleven PRs and every one of those reds was read as inherited; (b) assertions must resolve through the **same configuration as the code under test** — the junction smoke looked for the relations manifest at the default `src/generated/` even on its `--layout custom` legs, so it could not have caught the hardcoded import it existed to guard; (c) an **absent input must not default to permissive** — ARCH-1 dropped `ownedTableNames` from an explicit key list and `processFieldFeatures` reads an absent set as *every target is owned*, silently reverting #636 and surfacing as an unrelated error. A gate that cannot fail on its own subject buys false confidence, which is worse than no gate.
- **Narrowing a spread to an explicit key list is a silent-drop hazard.** `{...locals, …}` → `{ a, b, c }` reads as a cleanup at both ends: the producer still computes and returns the dropped key, every local reader still looks correct, and nothing appears deleted in the diff. The failure surfaces one layer away at the consumer, and only if the consumer fails loudly on the missing value — which (c) above is exactly the case where it does not. When you narrow a spread, enumerate the consumers, not the keys.
- **Claude's reviews** (`.github/review/`, `docs/REVIEWS.md`): this repository is public, so nothing a stranger wrote may reach Claude, and its own tools may not read where a token is (`test_claude.py` tries that; not the GitHub tools the action adds to `@claude`).
- **Parallel worktrees:** harness state is per-checkout by derivation — the scaffold's Compose project, its Postgres port and the Hygen `bunx` cache all come from `test/scaffold/harness-env.ts` / `hygenCacheDir()` and need no env var. Run `just db-env` to see this checkout's values. Overrides are scaffold-specific — `SCAFFOLD_COMPOSE_PROJECT`, `SCAFFOLD_PG_PORT`, `SCAFFOLD_DATABASE_URL` — and an ambient `COMPOSE_PROJECT_NAME` / `DATABASE_URL` is deliberately ignored, so another stack's exports can never aim the harness's `down -v` or `TRUNCATE` at that stack. The `db-*` recipes fail closed: an invalid override stops the recipe before any `docker` call. Never name harness state with a fixed global string: sibling agents run gates concurrently, and a shared name means one run's `docker compose down -v` destroys another's database. A fresh worktree needs `mise trust` before `just install` will run.
- **241+ total tests**, all passing

#### Known-red gates

Gates that are red on `main` today, on purpose recorded here rather than hidden, filtered or quietly dropped
(charter I9). Do not add one to CI, and do not "fix" it by loosening its assertions.

None today. ARCH-0 (#677) deleted the last one, `just test-smoke-junction-clean`, together with the `clean`
pipeline it exercised (#602 closed as obsolete).

**Named expectations inside green gates** — each one exact file, exact error code, issue number, asserted present
*and* sole, so it fails the moment the defect is fixed and must then be deleted:

| Gate | File | Codes | Issue |
|---|---|---|---|
| `just test-baseline` (typecheck step, `ISSUE_680_EXPECTATION` in `test/run-test.ts`) | `packages/api/src/modules/contacts/contact.repository.ts` | TS7053 ×2, TS2322 ×1 — the `via:` / `select:` declarative queries on `contact-v2.yaml` | **#680** |

No gate anywhere filters an error class or carves out a directory: every smoke scopes its
`tsc` output through `test/smoke/_consumer-errors.ts`, by the diagnostic's **location** only (GATE-2, #604). If a
future error genuinely cannot be fixed in the PR that surfaces it, give it a **named single-purpose expectation** —
exact file, exact error code, the issue number in a comment, asserted present *and* sole — never a predicate in that
helper and never a directory carve-out.

### Template System

Templates use Hygen. Every template writes a complete file (`force: true`, or emit-once); there are no inject
templates. A file two generators contribute to is rendered by its owner from both inputs — e.g. a junction's fan-out
onto its parents is rendered by the parents' own service + module templates from the junction YAMLs
(`templates/_shared/junction-fan-out.mjs`, JUNC-0 #678), and `junction new` re-renders the parents through
`entity new`'s per-target path (`src/cli/shared/entity-render.ts`).

Entry point: `templates/entity/new/prompt.js`. The backend locals come from `templates/entity/new/backend/entity-locals.js` (`buildBackendLocals`).

Cross-entity names in the hygen prompts (a `belongs_to` / `has_many` / field `foreign_key:` target, an EAV
definition entity, a junction endpoint, a group Actor's members) come from `templates/_shared/entity-naming.mjs`:
`projectEntityLookup(cwd)` reads the target's own YAML (the entities-dir rule is the CLI's, `src/config/entities-dir.ts`), `entityModuleNaming` turns it into the
table export + module folder (`plural:`, `context:`), `relativeModuleDir` into the import path. Never
`pluralize(target)` or a hand-built `'../<plural>/'` (NAME-0, `docs/specs/NAME-0.md`).

### Templates print (ADR-046)

A fact about the generated API surface — a method name, a class name, a route, or whether something is
emitted at all — is derived once, in `src/derived/api/`, and carries the YAML path that caused it. A template
loops over `apiSurface` and branches on its flags. It never builds a name, never changes a name's case, and
never decides existence. A new generated method starts as an entry there; the parity gate
(`api-surface-parity.test.ts`) fails a template that emits one it does not list, and the golden
(`test/api-surface-golden/`) pins its provenance. Studio and `codegen project surface` read the same
derivation. The entity backend (`templates/entity/new/backend/**`, `prompt.js`) derives no method name, route or
existence decision inline. Two things are still decided outside the derivation, each held to it: the generated
**class** names (repository, service, controller, module, use cases), still built by `entity-locals.js` and held
equal by the parity gate until #894 moves them; and the `// Inherited from <Base>:` comments, which print the
pattern's lines (named expectation `inherited-comment-expectation.test.ts`, #893). **What each generated class's constructor takes** is the class graph (`src/derived/wiring/`, PW-1,
`docs/specs/PW-1.md`), built from the surface: `module.ejs.t` prints its module imports, providers and controllers from
it, and `entity new` refuses a class cycle by name (pattern-stack wiring constructs classes in dependency order). The derivations left elsewhere
(the junction pipeline under #679, the broadcast bridge listener under #884) are each named,
counted, in `no-name-derivation.allowlist.ts`, and that list only shrinks.
