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
  include key; for a `belongs_to`, the FK finder only, and the same sentence in the inverse group.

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

One thing in ADR-049 is narrower than the code: its list of named exceptions has the junction fan-out and the
integration sinks. The class graph has two more edges from an entity's service onto another owner's class, both EAV
(above). ADR-049 does plan their removal (LAYER-4), so the check below lists them with that step.

## Gates

- **`class-graph.test.ts`, "a service takes only its own repository".** Over every fixture set a gate generates: each
  entity service has exactly one `own` edge, onto its own repository, and every other edge's reason is a row of
  `SERVICE_EDGE_EXCEPTIONS` (`junction_fan_out`, `eav_field_values`, `eav_definition`), each row naming the step that
  removes it. It asserts the sets do have services with relationships and do exercise the junction exception, so it
  is not vacuous. LAYER-5 replaces it with the full layer check.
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
- **Goldens regenerated:** `test/baseline` (10 services, 10 modules, 8 repositories: 18 methods gone),
  `test/render-golden` (8 matrices), `test/api-surface-golden` (the two kinds gone; `declaredAt` on every relation),
  the `opportunity_contact` junction snapshot (the right parent's service), Studio's four surface fixtures.

## Out of scope

- The reads' new home (`get`, `page` on the service): LAYER-2.
- Junctions and their fan-out: ADR-048 step 5. `relationship:`: ADR-048 step 2.
- The EAV edges: LAYER-4.
- The layer lines in the two skills ("a service composes repositories"): LAYER-0 rewrites them with ADR-049.
