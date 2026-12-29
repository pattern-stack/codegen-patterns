---
name: entities
description: >-
  Load when authoring or changing an entity definition for a project that uses
  @pattern-stack/codegen — creating `entities/<name>.yaml`, choosing an entity
  family (Synced / Activity / Metadata / Knowledge / Base), adding fields,
  behaviors, relationships, declarative `queries:`, or giving an entity custom fields
  (tags, and fields people add while the app runs). Covers what each YAML block generates and the layer rules,
  with what the generated code does today.
allowed-tools: Read, Write, Edit, Glob, Grep, Bash
user-invocable: false
---

<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Authoring entities

An entity is one `entities/<name>.yaml` file. Running `codegen entity new
entities/<name>.yaml` (or `codegen entity new --all`) turns it into a full
vertical slice: a Drizzle table, a repository (extending a family base class), a
service, use cases, a controller with Zod-validated routes, DTOs, and a NestJS
module — plus an entry in the `GENERATED_MODULES` and schema barrels.

## Mental model

- **One YAML → one module.** You describe *what* the entity is (fields,
  relationships, behaviors, queries); the templates produce the *how* (CRUD,
  validation, wiring).
- **Family = inherited capability.** Every entity picks a `pattern` (family).
  The family decides which extra repository/service methods you get for free on
  top of the standard CRUD set. See `families-and-queries.md`.
- **Declarative queries beat hand-written finders.** A `queries:` block
  generates typed repository methods, interface signatures, injectable query
  use cases, and module registration. See `families-and-queries.md`.
- **Naming**: YAML is `snake_case` (matches DB columns); generated TS
  properties are `camelCase`; entity `name` is singular `snake_case`. The names
  `promise`, `array` and `date` are reserved (they would shadow the TS globals);
  validation rejects them. Other names do not shadow a TS global (#813); `page`, `post`, `patch`, `query`, `body`
  and `param` still collide with a template import (#833).

## People who share rows

A household, team, company or club whose people share rows is identity's workspace. Don't write an entity for it, nor for its
members. Install identity first (`codegen subsystem install identity`), then write `tenant_scoped: true`.

## Routing

| For | Read |
|---|---|
| The full YAML block reference — fields, types, behaviors, relationships, EAV flags (and when a value table has to be closed or have a tenant), `generate:`, `api:` (HTTP surface, include allowlist) | `yaml-reference.md` |
| Choosing a family, the methods each family adds, and the `queries:` block shapes | `families-and-queries.md` |
| Which rows a reference may point at: held to the tenant, `cross_tenant:`, `match:` on another column, what `on_delete:` does | `yaml-reference.md` → "A reference stays inside its tenant" |
| Tags, and any field people add while the app runs (`custom_fields:`): setting it up, the values, what is refused | `custom-fields.md` |
| Two entities many to many, or an entity linked to itself; moving a `relationship:` file | `links.md` |
| One entity that IS a kind of another (`inherits:` / `discriminator:`), `choices_of:`, `match:`, `natural_key:` | `yaml-reference.md` → "`inherits:` + `discriminator:`" |
| How rows reach the browser (`sync:`), what cannot be streamed, `electric.sql` | `yaml-reference.md` → "`sync:`" |
| Permissions (`permissions:`), who is granted them (`access:` / `contexts:` in `codegen.config.yaml`), `codegen project access` | `yaml-reference.md` → "`permissions:` and `access:`" |

## Minimum viable entity

```yaml
entity:
  name: account            # singular snake_case
  pattern: Synced          # Base | Synced | Activity | Metadata | Knowledge (or app-defined)
  # sync: electric         # stream its rows to the browser; api requests them over HTTP. Absent:
  #                        # frontend.sync.mode (api unless written) with a generated frontend, else api

fields:
  name:
    type: string
    required: true
  email:
    type: string
    index: true
  status:
    type: enum
    choices: [active, inactive]

behaviors:
  - timestamps             # createdAt, updatedAt
  - soft_delete            # deletedAt + automatic query filtering

queries:
  - by: [email]
    unique: true           # → FindAccountByEmail use case (unique)
```

```bash
codegen entity new entities/account.yaml
# barrels auto-update — no manual wiring for the new module
```

## Inheritance in one example

```yaml
# entities/communication.yaml — the base (it owns timestamps, soft_delete, tenant_scoped)
discriminator: kind
fields:
  kind: { type: enum, choices: [meeting, email, message], required: true }
```

```yaml
# entities/meeting.yaml — the child (one level)
inherits: communication
fields:
  title: { type: string, required: true }
```

The child's `id` IS the base's `id`; the database refuses a `meeting` row under an `email` base row. Reads and writes treat the
pair as one thing, HTTP is flat, and a base whose every kind has a child has no create route. Use it when X **is** a kind of
one thing and you list across kinds; use a `belongs_to` when X merely **has** a part. Rules and the other keys
(`choices_of:`, `match:`, `natural_key:`) are in `yaml-reference.md`.

## Layer rules: the target, and what the generated code does today

codegen's ADR-049 sets one owner per operation. The generated code is moving onto
it over the coming releases; each line below says what holds today. Write new
hand-written code to the rules, except where a line says it can't be done yet.

- **Repository** — every database statement for its entity. Given
  `<Entity>Shapes.detailed` or a `with`, it returns the entity whole in one
  statement (parts in full, referred entities as their `reference`); with no
  options it returns the plain row. Writes only its own entity (root and parts).
  Takes a `tx`. *Today* an `eav: true` entity's repository also takes
  `FieldValueService`.
- **Service** — its public methods are the entity's API; private methods are
  helpers. It calls its own repository and the ports its own operations need
  (the event bus, `JobStarter`, mail, an external system's client). Never
  another service or another entity's repository. *Today* the generated service
  still takes `FieldValueService` on an EAV entity, the field
  definition's repository on an `eav_value_table` entity, and a junction's
  service on a junction's parent; a coming release removes each. Its writes
  record their own events in their own transaction, or in the `tx` you pass
  last. An operation of your own that writes twice, or publishes an event of
  its own, opens one with `this.repository.transaction(...)` (the `events`
  skill has the pattern).
- **Use case / query** — only for two or more service calls (or a write plus a
  follow-up after its commit). Injects services only, and orders their calls:
  starting a job, sending mail or publishing an event is a service method the
  use case calls. Never wraps a single service call.
- **Access** — every public method of a generated service starts by asking for
  its permission (roles and grants are in `codegen.config.yaml`; `access:` in
  [yaml-reference.md](yaml-reference.md)). Start yours the same way:
  `this.access.require('task.reassign')`, or `this.requireRead()` for a read.
  Codegen can't see whether it does; `assertEveryMethodAsks` finds the one that
  doesn't. A use case and a controller ask nothing: the service does.
- **Controller / routes** — thin adapter: one call, a service method or a use
  case. `@Body()` is run through `ZodValidationPipe` (400 on failure, with an
  `issues` list; a key the body doesn't take is refused by name, a misspelt
  one, an `id` or any column the server sets), behind `JsonBodyGuard` (a body that isn't sent as
  `application/json` is a 400). A `PATCH` that names no field answers the row as
  it is and writes nothing. `GET :id` throws 404 when the row is missing or
  soft-deleted, and so do `PATCH` and `DELETE`. *Today* the generator emits a one-call use case per operation and
  the controller calls it. A coming release stops generating them; don't copy
  the one-call pattern into hand-written code. The create of an owner whose
  body takes parts is no one-call use case: it saves the owner and each part
  through their own services in one transaction (`part_of` in `yaml-reference.md`).

## Non-obvious rules

- **`generate.writes: true` (default) emits POST/PATCH/DELETE**, the create/update/
  delete use cases and the service's three methods. `false` takes all of them off;
  your own write then goes on a subclass, over `createRow` (yaml-reference.md, `generate:`).
- **Cross-entity references must resolve.** If `account.yaml` references
  `contact`, the analyzer needs `contact.yaml` present; `codegen entity new
  --all` is the safe way to regenerate a set with cross-refs.
- **Regenerating is safe and idempotent.** Re-run after any YAML edit; the
  module tree + barrels are codegen-owned.
- **Validate before generating** when unsure: `codegen entity validate --strict`.

A write another write was in the way of is **409** `try_again`: send it again. In your own transaction it is a
`GivenUpError`, which you don't catch inside (`docs/CONSUMER-SETUP.md`, "Two writes in each other's way").

## Taking an entity out

1. Delete its YAML, and the YAML of every junction that names it.
2. Take out what else names it: a `belongs_to` or field `foreign_key:` in another entity, its `has_many` / `has_one`, and
   the grants in `access:`.
3. Run `codegen entity new --all`. It deletes nothing. It names the folders of generated files that no definition writes
   any more, with your own files in them.
4. Look at each. Move your files out, then run the command it prints.
5. Type check.
6. Make the migration that drops the table.

For a changed `plural:` or `context:` do the same: the run names the old folder. If a junction names the entity, run
`codegen junction new --all` next, since the junction's files import the old folder.

With the generated frontend, the entity's files there stay and are not named: delete them yourself. `entity new --all`
stops with "No entity YAML files found" when you deleted the last entity, so delete its module folder, its files under
`generated/` and the frontend yourself.

## Do not

- **Do not hand-edit generated module files.** Override by composing in your own
  module / subclassing the generated service.
- **Do not put business logic in a repository**, and do not have a service
  write, or call, another entity's repository or service: work across two
  entities is a use case over their services (the layer rules above).
- **Do not declare `timestamps`, `soft_delete`, `user_tracking` or `tenant_scoped` on a child** of `inherits:` — the base owns
  them — and **do not put a `kind` in a request body**, which is refused: the kind is the route (`POST /meetings`), and a kind cannot change.
- **Do not invent field types.** Use the documented set (`yaml-reference.md`);
  unknown types fail validation.
