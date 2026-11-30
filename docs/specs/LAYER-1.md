# LAYER-1 — a generated service takes only its own repository

**Status:** built (this file is what was built)
**Depends on:** ADR-049 (§1 the layers, §3 related data comes through the owner's repository), ADR-048 (§6 and build
step 4: "delete the two-query composition")
**Builds on:** READ-1 (the typed `with`), SHAPES-1 (`<Entity>Shapes`), PW-1 (the class graph)
**Next:** LAYER-2 (reads move into the service)

## What this step does

A generated service used to carry one method per relationship, each answered with two queries through another
entity's repository:

```ts
// ContactService, before
constructor(repository: ContactRepository, private readonly accountRepo: AccountRepository) { … }
async account(contactId: string): Promise<Account | null> { /* find the contact, then find its account */ }

// AccountService, before
async contacts(accountId: string, opts?: { limit?: number }): Promise<Contact[]> {
  return this.contactRepo.findByAccountId(accountId, opts);
}
```

Both are deleted, with everything that existed only to make them: the sibling repository in the service's
constructor, the module import that provided it, the class-graph edge that ordered it, and the render-order plumbing
that decided whether a `has_many` was "wired".

After this step, for an entity with no junction and no EAV, **the service's constructor takes its own repository and
nothing else**, whatever relationships the YAML declares. That is ADR-049's rule "a service calls only its own
repository", true from here on for plain entities. It is done first so that no later step derives a permission, a
command or a conformance check for methods that are about to go.

## What a caller uses instead

The repository already returns related rows in one statement (ADR-044, ADR-048). There is no alias and no
replacement method.

| Before | After |
|---|---|
| `contactService.account(contactId)` | `contactRepo.findById(contactId, ContactShapes.detailed)` (the account as its reference), or `contactRepo.findById(contactId, { with: { account: true } })` (the account's row) |
| `accountService.contacts(accountId, { limit })` | `accountRepo.findById(accountId, { with: { contacts: true } })`, or the key holder's own finder `contactRepo.findByAccountId(accountId, { limit })` |
| `callService.caller(callId)` (a `cardinality: one` role) | `callRepo.findById(callId, { with: { caller: true } })` (the actor's row), or `CallShapes.detailed` (the actor as its reference) |
| a `cardinality: many` role (`attendees`, `via:` a junction; it had no method) | `meetingRepo.findById(meetingId, { with: { attendees: true } })` |

A role reads like a relationship because REL-1 emits an edge for it, keyed by the role name (`build-graph.ts`, the
former CAP-2 seam): a `cardinality: one` role is the `belongs_to` edge `deriveRoleRelationships` describes (its key
column, its `optional` by `belongsToOptional`), and a `cardinality: many` role is its junction's hop, beside the
junction's own `<target plural>` edge. Each carries the actor's scope, as every hop does. The role edge was not in the
first cut of this step: the review (`PR-1004-adherence.md`, blocker 1) found that deleting the role methods left no
one-statement read of the actor, and the edge was added in the same PR. See "After the review".

The service's `findById` / `findByIds` / `list` forward the same read options, so a caller that holds the service
passes the same `with` or shape to it.

A hand-written class that called one of these methods, or constructed a generated service with a second argument,
stops compiling after regeneration. Both fixes are the table above.

## What was deleted

**The derivation (`src/derived/`)**

- `ServiceMethod.kind` loses `relation_one` and `relation_many`; `deriveEntityApiSurface` no longer pushes them.
- `EntityApiInput.wiredTargets` (which `has_many` targets "will exist once the run finishes") is deleted. It had one
  reader: whether to emit a `relation_many`.
- The link pass's second rule ("a to-many relation method must reach an FK finder, not a `queries:` finder of the
  same name") is deleted with its subject. The first rule (every `delegatesTo` resolves on its target) stays.
- The class graph loses the `composes` edge reason, the `composes` module-import reason, and
  `composedRepositoryOwners`. `CONSTRUCTOR_DELEGATES` lists only the four junction kinds; a constructor delegate onto
  anything that is not a junction is now a generation error naming the method.
- `relationMethodName` is renamed `relationKeyName` and loses its to-many branch (see "Where the code disagreed with
  the plan").

**The templates (`templates/entity/new/`)**

- `service.ejs.t`: the "Relationship composition methods" section, the composed-repository imports and constructor
  parameters.
- `wiring.ejs.t`: the composed repositories in `<Entity>ServiceDeps`, their imports and constructor arguments.
- `repository.ejs.t`: the FK finders' banner no longer says they are "called by service-layer composition methods".
- `entity-locals.js`: `repositoryDeps`, `relationTypes`, `collectRepositoryDeps`, `processHasMany` and its locals
  (`hasMany`, `hasManyRelations`, `existingHasMany`), the `'a relationship forwarder'` vocabulary of the capability
  collision check, and the check that the class graph and the template agree on composed repositories.
- `module.ejs.t` needed no edit: it prints its imports from the class graph.

**The CLI**

- `--renderSet` (#815) is deleted: `entityNewArgs(yamlPath)` is `['--yaml', path]`. The flag told a render which
  entities the same run would emit, so that a `has_many` onto a later one was wired. With nothing to wire, no render
  depends on the run's order or on what an earlier run left on disk. A single-file `entity new <parent>.yaml` and
  `entity new --all` now give the parent's service the same bytes.

**The composition (`src/emitters/composition/`)**

- A service's composed repositories are no longer passed. The one repository of another entity a generated entity
  service still takes is an EAV value table's definition repository, read by `eavDefinitionOwner`.

**Studio**

- `SERVICE_KINDS` loses the two kinds.

**The access catalog (ACCESS-1)**

- `ACTIONS`' `read` row (`src/access/actions.ts`) no longer gates the two kinds, so the `read` permissions gate fewer
  operations (`contact.read` 19 → 17, `opportunity.read` 14 → 10 in the baseline's `ACCESS.md`).

## What stays, and why

- **The repository's FK finder** (`fk_finder`, `contactRepo.findByAccountId`) and its `{ limit }` option. It is a read
  of the entity's own table.
- **Junction fan-out.** A parent's service still takes its junction's service, and the junction's service both ends'
  repositories. ADR-049 names it a temporary exception; ADR-048 step 5 deletes it.
- **The EAV classes.** An `eav: true` entity's service still takes `FieldValueService`, and an `eav_value_table`
  entity's service its definition entity's repository. LAYER-4 removes both. An EAV definition entity that a
  `belongs_to` also reaches used to share that relationship's constructor parameter (`criterionRepo`); it is now always
  the EAV block's own (`definitionRepo`).
- **`relationship:`** definitions are untouched (ADR-048 step 2 is separate work).

## What follows from it

- **A relationship is no module dependency.** Under Nest, a module no longer imports its `belongs_to` / `has_many`
  targets' home modules (`forwardRef(() => AccountsModule)` goes; `forwardRef` itself leaves the import line of a
  module with no other cross-module class). Under `wiring: pattern-stack`, a relationship across two contexts makes
  neither context's module depend on the other: `dependsOn` lists only modules a class is taken from (a family base,
  the EAV classes, a junction). Two contexts whose entities referred to each other were refused as a module cycle;
  they now compose.
- **The class-cycle refusal fires less.** An EAV entity whose `field_value` entity `belongs_to` it was a real class
  cycle (`FieldValueService → ThingRepository → FieldValueService`). It is not one now.
- **A relation carries its own declaration.** `RelationApiSurface.declaredAt` is the YAML key that declares a relation
  (`relationships.<name>`, `roles.<name>`, `inherits`; absent for a junction). Studio's edge panel used to read that
  off a method the relation generates on its declaring entity; a `has_many` now generates none, so the derivation
  says it directly. `codegen project surface --json` gains the field.
- **Studio's edge panel** shows, for a `has_many`, no method on the declaring entity and says to read it through its
  include key; for a `belongs_to`, the FK finder only, and the same sentence in the inverse group. When the relation
  has no include key either (a `has_many … through:`, or a target with no YAML: REL-1 skips both), it says that
  instead (`EDGE_NO_METHOD_NO_INCLUDE`).

## Where the code disagreed with the plan

The plan (`PLAN-layers-and-access`, step 1) was written from a read of the code. Six things were different.

1. **`relationMethodName` could not be deleted.** The same rule names the Integrated write key
   (`<relationKey>ExternalId`, `buildIntegrationSurface`), which is live. It is kept as `relationKeyName`, without
   its to-many branch, and documented as the write key's name.
2. **"What feeds only `repositoryDeps`" was larger than two locals.** It was the whole `has_many` path through the
   backend locals, `EntityApiInput.wiredTargets`, the on-disk `targetExists` check and the `--renderSet` flag. All of
   it had one purpose, so all of it went.
3. **The link pass had a rule about these methods** (`checkDelegate`'s second rule, with its own test file). Deleted;
   `has-many-delegate.test.ts` is now `delegate-rules.test.ts`.
4. **Studio needed more than its kind table.** The edge panel found a relation's YAML line through a generated
   method; see `declaredAt` above.
5. **No scaffold test called the methods.** The plan expected `relations.test.ts` and `junction-service.test.ts` to.
   The only harness code that depended on them was `ScaffoldContactsModule`, which provided `AccountRepository` so
   Nest could build `ContactService`. That provider is removed, which makes `just test-integration` the check that
   the injection is gone.
6. **More goldens moved than the three named.** Eight render matrices change (every one with a relationship), not
   `matrix-self-fk`, `matrix-role` and `matrix-precedence` only.

The class graph's named exceptions match ADR-049 §1's (the junction fan-out until ADR-048 step 5, the EAV classes
until LAYER-4); the integration sinks are no service edge.

## Gates

- **`class-graph.test.ts`, "a service takes only its own repository".** Over the ten fixture sets in its `SETS` (the
  baseline, inheritance, scaffold, relations, semantic and frontend goldens, the junction, cross-domain junction and
  frontend smokes, and the pattern-stack smoke, which has both EAV blocks): each entity service has exactly one `own`
  edge, onto its own repository, and every other edge's reason is a row of `SERVICE_EDGE_EXCEPTIONS`
  (`junction_fan_out`, `eav_field_values`, `eav_definition`; keyed by `ClassEdgeReason`), each row naming the step that
  removes it. It asserts the sets have services with relationships or roles and that **every row is used**, computed
  inside the test, so a stale row fails it. LAYER-5 replaces it with the full layer check.
- **`class-graph-agreement.test.ts`.** The class graph and the backend locals agree or generation stops, naming both:
  a non-junction constructor delegate (`entityClassGraph`), an EAV definition owner or a junction the locals do not
  print, an edge reason with no constructor row (`resolveServiceConstructorParams`), an owner whose module folder is
  unknown (`resolveModuleImport`). The graph and the locals come from one YAML, so each is driven with a graph that
  disagrees.
- **Role edges.** `build-graph.test.ts` (roles: the edge, its key column, its `optional`, the actor's scope, the
  many-role's junction hop, the skip warning, a collision with the junction's edge, and the manifest text);
  `shapes.test.ts` (a to-one role is a reference hop, merged or declared; a many-role is none); `build-includes.test.ts`
  (a role path compiles); the capability smoke (the three edges in `relations.ts`, the shape, and
  `checks/roles.check.ts`, which type-checks `findById(id, { with: { host, about, attendees } })` and the shape's
  reference, with `@ts-expect-error`s that fail if the edge goes); `test/scaffold/tests/role-reads.test.ts` (two roles
  onto one actor read in one statement through the generated repository, a soft-deleted actor out of scope, the
  detailed shape's reference), over the scaffold's new `call` / `agent` fixtures.
- **`delegate-rules.test.ts`.** Neither side of a `belongs_to` / `has_many` pair gets a service method; the key holder
  keeps its FK finder; no service method delegates to another entity.
- **`target-naming.test.ts`.** The rendered service's constructor has one `readonly` parameter; the target's
  generated file on disk changes nothing; an EAV definition repository is still taken once.
- **`class-graph-check.test.ts`.** The old cycle is not a cycle; a `field_value` that is itself `eav: true` still is.
- **`module-cycles.test.ts`.** A relationship across two modules gives both `dependsOn: []`; a junction across two
  modules is still refused, by name; a cycle through the EAV classes is refused without blaming a junction.
- **Smokes.** `run-smoke.ts` asserts the two methods and the sibling repository are absent (the old presence checks,
  inverted) and that the typed include, their replacement, is emitted. `run-smoke-capability.ts` asserts `person`,
  which both `belongs_to` and `has_many` `crew`, takes no `CrewRepository`. `run-smoke-pattern-stack.ts` asserts
  `billing` (whose invoice `belongs_to` crm's account) depends on no module, and that `crm` still depends on
  `customFields` for the EAV service it does take.
- **`test-integration`.** The scaffold's `ScaffoldContactsModule` provides no `AccountRepository`.
- **Goldens regenerated:** `test/baseline` (10 services, 10 modules, 8 repositories: 18 methods gone; its
  `ACCESS.md`), `test/render-golden` (8 matrices; then the three role matrices' shapes, for the role edge),
  `test/api-surface-golden` (the two kinds gone; `declaredAt` on every relation; then the role relations'
  `includeKeys`), `test/access-golden` (`baseline/access.json`, `fixture/access.json`, `fixture/ACCESS.md`), the
  `opportunity_contact` junction snapshot (the right parent's service), and six Studio fixtures: the four surface
  fixtures and the two access fixtures.

## After the review

The PR's reviews (`PR-1004-adherence.md`, `PR-1004-quality.md`, the access/layer review's L1 and L2) changed it:

- **Role edges** (adherence blocker 1): above, under "What a caller uses instead". `hasTypedInclude` counts a
  many-role (its junction hop is an edge of the entity's own table); `includeKeys` of a role relation is its edge;
  Studio's sentence follows `includeKeys`.
- **The service's constructor is printed from the class graph** (L1, quality N1): `resolveServiceConstructorParams`
  (`entity-locals.js`) maps each edge `constructorParts` lists to its parameter, as the use cases' already were.
  `service.ejs.t` prints the parameters, `<entity>.wiring.ts` the arguments, and the composition passes the same
  edges' owners; an EAV definition owner the EAV block does not print is a generation error naming both (the EAV half
  of the agreement check deleted above, now structural). A junction's service is a constructor parameter under
  pattern-stack wiring and a Nest property otherwise (`JUNCTION_SERVICE_INJECTION`, read with `rowFor`).
- **One write-key rule** (quality N3): the sink's `fkWriteKey` is deleted; `buildSinkInput` names a write key with
  `relationKeyName`, and detects a self-FK as the template does (`target === entity`).
- The cheap nits: the unused `fs` import and `resolveTargetNaming`'s dead `required: false` branch, the junction
  smoke's duplicate `assertNotContains`, the composition's nullable spread, the pattern-stack smoke's lost `billing`
  check, the stale `processHasMany` comment, and dated revision notes in ADR-044 §2, ADR-046, RFC-0006, SHAPES-1 and
  REL-1.

### Left, with the reason

- **Commits that do not typecheck alone** (adherence nit 3): `73367eac`, `88068104` and `9b9008d7` fail `tsc` until
  `bbab7ab1`. The branch is pushed and the lead rebases it; fold `bbab7ab1` into `73367eac` if the stack merges by
  rebase rather than squash.
- **`declaredAt` typed by kind** (quality nit 6): a type split of `RelationApiSurface` by kind touches every reader;
  it is its own change. The relation path is still built in `relPath` and in `project.ts`.
- **A Studio fixture freshness gate** (quality nit 7, known since #912): not in this step.

## Out of scope

- The reads' new home (`get`, `page` on the service): LAYER-2.
- Junctions and their fan-out: ADR-048 step 5. `relationship:`: ADR-048 step 2.
- The EAV edges: LAYER-4.
- The layer lines in the two skills ("a service composes repositories"): LAYER-0 rewrites them with ADR-049.
