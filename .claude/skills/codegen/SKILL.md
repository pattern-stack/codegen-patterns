---
name: codegen
description: Load when working on the @pattern-stack/codegen CLI or its consumer contract — the `codegen` / `cdp` noun-verb commands (entity, junction, subsystem, project, events, orchestration, skills, dev), entity YAML shape, `codegen.config.yaml` keys, runtime mode (package vs vendored), what `init` / `entity new` / `project update` / `project upgrade-auth` emit into a consumer project, and the generated controller/auth behavior. Routes to the domain skills (jobs, events, bridge, integration, observability, openapi) for subsystem internals.
allowed-tools: Read, Write, Edit, Glob, Grep, Bash
user-invocable: false
---

# @pattern-stack/codegen — CLI + consumer contract

Generates a NestJS + Drizzle backend (entities, repositories, services, use cases,
DTOs, controllers, modules, schemas), an optional frontend data layer, the vendor
integration layer, and infrastructure subsystems from YAML definitions.

Binaries: `codegen` and `cdp` (same entry, `dist/src/cli/index.js`). Every noun
accepts `--json` and `--cwd <path>`; most accept `--config <path>`. A bare noun
(`codegen entity`) prints a summary plus suggested next commands.

**Ground truth:** `bun src/cli/index.ts --help` lists every command and flag.
Schemas: `src/schema/entity-definition.schema.ts`, `src/schema/codegen-config.schema.ts`.
If this file disagrees with those, they win — fix this file.

## Routing

| Topic | Load |
|---|---|
| Consumer-facing skills shipped in the package (`consumer-skills/`, vendored by `codegen skills install`) | edit `consumer-skills/<name>/` — the package source (ADR-035) |
| Job handlers, pools, worker, `definitions/jobs/*.yaml` | `jobs` skill |
| Domain events, outbox, `events/*.yaml`, typed bus, scheduler | `events` skill |
| Event → job bridge | `bridge` skill |
| `IChangeSource` / sinks / `surface:` integration codegen | `integration` skill |
| Observability facade | `observability` skill |
| `/docs`, Swagger decorators, `openapi:` config | `openapi` skill |
| ADR / spec / RFC placement | `project-documentation` skill |
| Studio — `codegen studio`, `src/studio/**`, `tools/studio/**`, the HTTP contract, the demo project | `docs/specs/STUDIO-0.md` (architecture + API contract); `.ai-docs/studio/README.md` (running it) |

## CLI reference

### Entities, junctions

```bash
codegen entity new <yaml>                 # one entity
codegen entity new --all                  # every YAML under paths.entities (default entities/)
codegen entity new --all --only <names>   # subset
codegen entity new --all --dry-run | --force | --no-continue-on-error
codegen entity list [--pattern <P>] [--format json]
codegen entity validate [--strict]        # all entity new refuses + its own analysis, writes nothing; --strict fails on warnings

codegen junction new <yaml> | --all       # junctions/ — the older M:N kind; a new link is an entity (PART-3)
codegen junction list
```

**The pre-flight is the one verdict on what can be generated** (CLI-2 §2, `preflightEntityTargets`): `entity new`, its
`--dry-run`, `junction new` and `entity validate` make the same call, so all of them refuse what it refuses, and nothing is
written. `entity validate` is stricter, and is what CI should run: its own analysis (`analyzeDomain`) also refuses a
`queries: by:` on a missing field, a `has_many` / `has_one` to a missing entity, a metric over no measure, and an app
pattern's column that is also a field, which `entity new` and `--dry-run` accept. After the rules below the pre-flight
asks the templates (`renderInputRejections`: the entity prompt, per target, in one Bun process) and then runs every row
of `WHOLE_SET_STEPS` (`src/cli/shared/whole-set-steps.ts`) with `dryRun`; a real run executes the same rows after Hygen. Both
are run-level. `entity validate` prints its own analysis's errors, then the rejections it had not already reported
(`rejectionIssues`). A refusal a step words itself is printed as it is; any other error in a step (a folder where a file
goes, a bug) keeps the file it was about (`isForeignError`, `src/utils/generated-file.ts`). `--dry-run` names what the real
run would delete too (`removed`).

`entity new` pre-flights each target (schema, `emits:`, `roles:`) and prints every rejection with its reasons in every
mode; `--json` carries them in `failed[].details`. Continue-on-error is the default for `emits:` / `roles:` rejections:
those entities are skipped and the run exits 1; with `--no-continue-on-error` a pre-flight rejection stops the run before
anything is generated (#627). A definition file that fails its schema — entity or junction, anywhere in those directories, not only the target — is
**run-level** (#915): the run stops, naming each file, and writes nothing. So is a leftover `relationships/*.yaml` (PART-3,
`src/cli/shared/removed-relationship-kind.ts`), one of the same checks (`definitionSetRejections`).
Providers, jobs and events directories under `paths.entities` are not entity files.
Besides that, three pre-flight rejections are **run-level** and stop the run before hygen whatever the flag says: an invalid
`<paths.jobs_dir>/*.yaml` (JOBS-2, #664 — its handler, scheduled events and bridge triggers feed registries every
entity imports), an app-pattern file the loader cannot register (a partial set would rewrite the orchestration barrel
without its module), and a `<paths.providers>/*.yaml` with a blocking issue — it does not load, names an unknown
surface, reuses a slug, or its auth / client import does not resolve (CLI-1, #666 — its module, change sources and
assemblies feed every integrated entity's wiring). A fourth is the **junction set** (JUNC-0, #678): every YAML under `junctions/` must be a valid junction — one that does
not parse, is not `pattern: Junction`, fails the schema, or whose `between:` names an entity with no YAML stops the run
— both parents render its fan-out, so a skipped junction would silently drop it. Same list, same printing, same `failed[]` entries (`stopped:
'pre-flight'`); a stale `<type>.job.generated.ts` is left on disk and named in the rejection's details. A valid job
YAML in a project without the integration subsystem is a run-level rejection too (#745,
`jobSubsystemRejections` in `emit-jobs.ts`): every arm's `read:` is a `DetectionConfig` the handler base imports from
the integration barrel, so the refusal names the job, its arm(s) and `codegen subsystem install integration`. The
installed set is `resolveInstalledSubsystems` (vendored module file / `subsystems.install`) — never a second detector. The provider
set is loaded and validated once, in the pre-flight (`loadProviderSet`), and emitted from in its whole-set step
(`emitProviderModules`); the rejection helpers are `src/cli/shared/run-rejections.ts`.

**A command that fails says so, under `--json` too** (CLI-2 §3, `src/cli/run-cli.ts`). A command reports with `printError` and
an exit code, in both modes; when it exits non-zero without a payload of its own, `runCli` prints
`{ command, status: 'error', error }` from those messages (or a bad config's, or an unknown command's), and beside a payload
they go to stderr. So never write that
envelope in a command, never print JSON past `printJson`, and never let a stop depend on the mode: uncommitted changes
stop `entity` / `junction new`, `subsystem install` / `remove` and `skills install` in both. A test that
wants the envelope runs `runCli(cli, argv)`, not `cli.run`. Studio reads every answer through `cliAnswer`
(`src/studio/server/cli-answer.ts`), where `error` becomes the 502's detail.

**Junction fan-out (JUNC-0, #678).** A junction is mirrored onto both parents — `attach<Right>` / `detach<Right>` /
`<rightPlural>List` / `<rightPlural>SetPrimary` on the left, `addTo<Left>` / `removeFrom<Left>` / `<leftPlural>List` /
`<leftPlural>SetPrimary` on the right, delegating to the junction service (`expose_on_parent.<side>: false` opts a side
out). The parent's **own** backend `service.ejs.t` / `module.ejs.t` render it from the junction YAMLs
(`templates/_shared/junction-fan-out.mjs`: `junctionNaming`, `loadJunctionDefinitions`, `junctionFanOutFor` →
`junctionFanOut`); nothing injects into a parent. `junction new` writes the junction's own files and then re-renders
both endpoints through `entity new`'s per-target path (`src/cli/shared/entity-render.ts`: `preflightEntityTargets` +
`renderEntityTargets`), then the few whole-set steps a junction changes (`JUNCTION_STEPS`). So `entity new` ↔ `junction new` in any order, any number of times, give the
same bytes; deleting a junction YAML drops its fan-out on the next `entity new`. `entity new` does **not** write
the junction's own modules — only `junction new` does — so a consumer regenerating everything runs both (the
consumer skill says so). The junctions directory is
`<cwd>/junctions` (`src/config/junctions-dir.ts`, shipped — no config key); `junction new` rejects a target outside it
(the parents would never see it). The name + plural rule is `src/config/junction-naming.ts` (shipped; schema, roles,
barrels and the template helper all read it). There are no `_inject-` templates left.

An app-pattern loader error is never a warning (CLI-1, #667). `orchestration gen` writes from the set, so it stops
before the validator and before writing, with the same rejection and payload (`patternLoadRejections`,
`reportPreflightStop`). `entity validate` and `project inspect --kind analyze|stats|doc` read against the set, so
each loader error is an error-severity `app_pattern_load_failed` issue (`patternLoadIssues`) printed and carried
with the others; their exit-1-on-error rule applies. `project inspect --json` prints one document per run.

**A partial answer says it is one** (CLI-2 §4, #671). `project graph` prints the graph of what loaded, with every error (a
definition that doesn't load, a pattern file, what the analysis finds) in `errors[]` and in text, and exits 1; Studio still
draws it, and lists above the canvas the files it lacks something of (`GraphResponse.unread`): one that didn't load, or a second one that declares the same entity. `orchestration list` does the same with `loaderErrors`. `project inspect --kind manifest` refuses instead: it
writes nothing, and says "up to date" of nothing, while a definition doesn't load. It doesn't load the app patterns:
nothing in a manifest comes from one.

**Cross-entity names come from the target's YAML** (NAME-0). A `belongs_to`, a field `foreign_key: <table>.<col>`, an
`eav_definition_table` and each junction endpoint are addressed by the target entity's own `plural:` (table export +
folder) and `context:` (folder nesting), read from `paths.entities` / `entities/` (the first that exists — the CLI's rule,
`src/config/entities-dir.ts`). A target with no YAML there is a **generation error** naming the directory searched;
for a field `foreign_key:` to a host-owned table (e.g. `tenants.id`, no entity YAML) see #636. A `has_many` onto a target with no YAML gets no manifest edge, and that is not an error. No render depends on which
entities the same run renders or on what is already on disk (LAYER-1 deleted `--renderSet`).

**SQL table name** (TABLE-0). Two names, one rule: `sqlTableName` in `src/config/table-naming.ts`
(junctions: `junctionTableName`). `table:` (verbatim) → else `<prefix><plural>`, prefix = entity `table_prefix:`
→ else `tables.prefix` in `codegen.config.yaml` (default `''`). SQL-facing names read it — `pgTable('…')`, index /
unique / constraint names, the Electric shape `table` param, the semantic model's `tableName`, a field
`foreign_key: <table>.<column>` (resolved through `entityLookup.byTable`), `ParsedEntity.table`, registry `table`.
TypeScript-facing names never do — the export, `db.query.<plural>`, relations-manifest keys, folders, classes, the REST
route. Every reader takes the prefix as a **required** argument (a missing one throws, never defaults to unprefixed).
`table:` equal to `plural` is byte-identical to omitting it; `table_name:` is not a key (it fails naming `table:`). Two entities resolving to one SQL table is a load
error until #800 designs filtered entities. A choice's CHECK is named after the table, so it takes the prefix.

**Tenant scoping column** (ADR-042, #791). `tenant_scoped: true` scopes on `tenancy.column` from `codegen.config.yaml`
(default `tenant_id`); `tenant_scoped: { column: organization_id }` overrides it per entity. A field or `belongs_to`
FK already named that column is **adopted** (one column, its own nullability/FK, removed from the create/update DTOs),
otherwise a NOT NULL `uuid` is emitted. One rule: `resolveTenancy` in `src/schema/tenancy.ts` — never re-derive the
column name, or whether it can be NULL (`.nullable`), in a template or emitter. Runtime reads `BehaviorConfig.tenantColumn` / `ScopeConfig.tenantColumn`
(camelCase; **required** when `tenantScoped: true` and always emitted, `tenantId` included — there is no default key);
never write the literal `'tenantId'` against a table. The ambient context field stays `tenantId` — it names the value,
not a column. A wrong `tenantColumn` throws on writes (`stampTenant` / `guardTenantOnUpdate` resolve it on the table)
as well as reads. **The user column** (`user_tracking`, USER-1) is `src/schema/user-column.ts`:
`fieldsWithUserColumn` puts `user_id` among the entity's fields (declared or not), so a reader starts from it and
needs no rule of its own; `userColumnOf` is for what must not write it (the request bodies, the columns a sync
copies through). `stampScope` stamps both columns; `USERS_IN_SCOPE` (`scope-filters.ts`) is the one table of whose rows each
requester scope reads and writes.
**Every row belongs to a tenant unless the entity says `tenant_scoped: { nullable: true }`** (or its
declared tenant column says `nullable: true`; a declared field that says neither is an error, #868). The repository is
told by `tenantNullable: true` in its `behaviors`; without it `stampTenant` throws `TenantRequiredError` for a write that
names no tenant, instead of a 23502.

**A `belongs_to` FK is NOT NULL unless it says `nullable: true`** (#850; Rails 5's `belongs_to`) — on the
relationship / `cardinality: one` role (outranks) or on the FK's `fields:` entry. `required:` does not decide it, and
a written `required: false` on an FK field without `nullable:` is a schema error. One rule,
`foreignKeyColumnNullable` in `src/schema/field-nullability.ts`, read by the column, the create/update DTO keys, the
integration sink's strict FK resolution, REL-1's `optional` (and the frontend graph projecting it) and the parser's
`ParsedField.nullable` (semantic model). Never re-derive it.

**Every generated FK callback is `.references((): AnyPgColumn => <table>.id)`** (NAME-1, #631) — backend
belongs_to + field `foreign_key:`, and junction endpoints. Two tables with FKs to each other (or any
longer FK cycle) therefore compile; the annotation is type-only. A generated service takes only its own
repository (LAYER-1, `docs/specs/LAYER-1.md`): a relationship adds no method, import or constructor argument to it;
related rows are read through the repository's typed `with` and the shapes. A role (CAP-2 `roles:`) is an edge of
the relations manifest keyed by the role name (`build-graph.ts`): `callRepo.findById(id, { with: { caller: true } })`,
and a `cardinality: one` role is the actor's reference in the shapes.

`entity new` also runs the whole-set steps (`WHOLE_SET_STEPS`, one list per kind of target), all from the full definition set:

- **Barrels** — `<paths.generated>/modules.ts` (`GENERATED_MODULES`) and `schema.ts`.
  Wired into `app.module.ts` once; codegen never edits that file again.
- **Event registry** — merges `events/*.yaml` (`paths.events_dir`) plus entity
  `events:` / `emits:` into `<subsystems>/events/generated/` (typed bus, schemas, registry).
- **Jobs emitter** — `definitions/jobs/*.yaml` (`paths.jobs_dir`, RFC-0005). Optional; absent dir is fine.
- **Frontend emitter** (`generate.frontend: true`, ADR-038) — `src/emitters/frontend/`.
- **Integration layer** — for entities with `entity.surface` when
  `definitions/providers/*.yaml` exist (RFC-0001/0002/0003). There is no separate
  provider/integration command. Providers with `status: planned` are catalog-only stubs.

### Subsystems

```bash
codegen subsystem                          # installed vs available
codegen subsystem install <name> [--backend <b>] [--target <dir>] [--force] [--force-config] [--yes] [--dry-run]
codegen subsystem list
codegen subsystem remove <name>
```

Names (`src/cli/shared/subsystem-detect.ts`): `events`, `jobs`, `cache`, `storage`,
`integration`, `bridge` (needs events + jobs), `observability`, `auth`,
`auth-integrations` (vendored OAuth connections starter), `openapi-config`.

Installs register into `<paths.generated>/subsystems.ts` (`SUBSYSTEM_MODULES`, wired once into AppModule) and
`subsystems-schema.ts`, which `<paths.generated>/schema.ts` exports beside `entities-schema.ts`: drizzle-kit reads
`schema.ts` alone (SCHEMA-1, #348). Which tables a subsystem declares, and which subsystem's they reference, is its row in
`SUBSYSTEM_TABLES` (`src/cli/shared/subsystem-tables.ts`). A failed template step fails the install and leaves nothing
that marks it installed. Every subsystem follows Protocol → Backend → Factory (ADR-008) with
`forRoot({ backend })`; scaffolded backends are `drizzle | memory` (`local` for storage).
Registration order: `consumer-skills/subsystems/wiring-and-order.md`.

### Project

```bash
codegen init | project init [--yes] [--dry-run] [--force] [--with-tsconfig] [--runtime package|vendored] [--skills]
codegen project scan [--write]             # detect framework/ORM/architecture → propose config (declared keys only)
codegen project config                     # resolved config (parsed, defaults applied)
codegen update | project update [--dry-run] [--force] [--skip-skills] [--skip-subsystems]
codegen project upgrade-auth [--dry-run] [--path <dir>]      # ADR-043 wiring (see Auth below)
codegen project upgrade-openapi [--dry-run] [--force] [--path <dir>]
codegen project inspect --kind analyze|stats|doc|manifest|suggestions
codegen project graph [--output graph.json]
codegen studio [projectDir] [--port N] [--vite <origin>]   # local Studio UI (default 5178) — STUDIO-0, #698
```

`init` (package mode, the default) writes: `codegen.config.yaml`,
`src/shared/database/database.module.ts`, `src/generated/{modules,schema,app-config}.ts`,
`src/app.module.ts`, `src/main.ts`, `src/schema.ts`, `entities/README.md`
(`tsconfig.json` only with `--with-tsconfig`). In `--runtime vendored` it also copies
the runtime closure into `src/shared/**`.

`update` re-syncs vendored runtime, installed subsystems, and consumer skills to the
installed package version. It overwrites divergent package-owned files (git-clean
gate; `--force` overrides) and never touches `codegen.config.yaml`, `app.module.ts`,
or barrels. Subsystem schema shapes that changed need
`subsystem install <name> --force`.

### Other nouns

```bash
codegen events consumers <eventType>       # consumers across all three tiers (bridge skill)
codegen orchestration list | validate | gen [--pattern <p>] [--all]   # ADR-032
codegen skills install [--force] | list    # vendor consumer-skills/ into .claude/skills
codegen dev up [--no-app] | status | logs [--docker] | restart | down [--volumes]
```

## Runtime mode (ADR-037)

`runtime: package | vendored` in `codegen.config.yaml`. **Default `package`.**

- **package** — generated code imports `@pattern-stack/codegen/subsystems` and
  `@pattern-stack/codegen/runtime/*`; nothing is vendored.
- **vendored** — generated code imports via the consumer's `@shared/*` alias;
  the runtime is copied into `src/shared/**`. Existing vendored projects must set
  `runtime: vendored` explicitly.

Changes to emitted imports must work in both modes. A template never hardcodes a
package-owned `@shared/*` specifier: its prompt resolves it with `runtimeImport(loadRuntimeMode(cwd), '<relpath>')`
from `src/config/runtime-mode.mjs` (the entity and junction prompts both do; #624). Consumer-local files
(`@shared/database/*`, …) stay `@shared/*` in both modes. Gates that compile
both modes: `just test-smoke-capability` (entity + junction) and `just test-smoke-junction`. The
tarball smoke (`just test-post-publish`) covers package mode from the packed artifact.

## Entity YAML

```yaml
entity:
  name: contact                 # singular snake_case; not `promise` | `array` | `date` (#813)
  plural: contacts              # Drizzle export + db.query key + module folder; the SQL table by default
  table: crm_contacts           # optional: the literal SQL table, verbatim (adopt a host table). TABLE-0
  table_prefix: crm__           # optional: overrides tables.prefix; '' opts out. Exclusive with table
  pattern: Integrated           # Integrated | Activity | Metadata | Knowledge | Base | app-defined (ADR-031)
  patterns: [Integrated, Actor] # composition (ADR-041): ONE inheritable spine + N kind:'capability' patterns.
                                #   two spines is a hard error; order is nesting order, rightmost outermost.
                                #   library capabilities: Actor (config required), Communication (ADR-041.1)
  context: crm                  # bounded context (ADR-0004); backend nests modules/<context>/<plural>/
  surface: crm                  # integration surface (ADR-0006) — drives integration codegen
  sync: api                     # api | electric | { mode: electric, load: on_demand } (SYNC-1). Absent: frontend.sync.mode, else api
  config:                       # per-pattern AND per-capability config, e.g. { Activity: { subject: account } },
                                #   { Actor: { kind: individual } } | { Actor: { kind: group, members: <has_many> } }

fields:
  email: { type: string, required: true, max_length: 255, unique: true }
  status: { type: enum, choices: [active, inactive] }

relationships:
  account: { type: belongs_to, target: account, foreign_key: account_id }   # FK NOT NULL unless `nullable: true` (#850)

roles:                          # needs `Communication` in patterns:; every target needs `Actor`.
                                #   Communication → repo findByRole(role, actorId) + participants(id), forwarded on the service
  host:      { target: contact, cardinality: one }                       # → belongs_to, FK host_contact_id, indexed, key `host`
  attendees: { target: contact, cardinality: many, via: meeting_contact } # → validated against junctions/, emits nothing

behaviors: [timestamps, soft_delete, user_tracking]

api: true                       # false → no HTTP surface (REST/Electric/tRPC); service + use cases still generated (ADR-043 §6)
generate:
  writes: true                  # false → no create/update/delete routes or use cases, and none on the service (LAYER-3b)

queries:
  - by: [email]
    unique: true                # finder hint (single row); no DDL. The constraint is field `unique: true` / `unique_indexes:`
  - by: [account_id]
    order: created_at desc
  - name: search                # → SearchXUseCase + GET /<plural>/search — the list's
    filters: [userId, accountId]  #   ListQuery + these filters, returning the list's Page<T>
    search: name                #   only columns an answer holds: a hidden one (provider, an added tenant
                                #   column, a match: copy) or a misspelt one is refused (HIDDEN-1).
                                #   search: a text column; filters: not json or a list; one search an entity

indexes: [...]                  # indexes: 1+ columns or { expression }, order, where: (partial), using: gin, tenant: false
checks: [{ name, sql }]         # CHECK constraints; one number's range is min: / max: on the field
unique_indexes: [...]           # unique constraints: 1+ fields or { expression }, where: (partial), tenant: false (global). Two empty values never collide, except that
                                #   rows with no tenant are one tenant; nulls_not_distinct: true = all equal, false = none (IDENT-1)
eav: true                       # paired *WithFields reads + transactional compound writes
eav_value_table: true           # this entity IS the value table (needs eav_definition_table); the generator declares its unique
eav_definition_table: field_definition
                                #   refused while open and holding a tenant's or a user's custom fields (EAV-1); the
                                #   definition entity, while a way in writes it, or deletes what it is part of, and it defines a
                                #   tenant's, or a user's in an app with tenants (EAV-2)
integration: { ... }            # providers / sink (exclude_fields, emit_changes)
detection: { ... }              # per-provider change detection
events: [...]                   # declared domain events
emits: ...
analytics: { ... }              # composite metrics: ratio | derived | cumulative (SEM-1)
                                # field tags: role / agg / aggs / additivity / time
```

Full field reference: `consumer-skills/entities/yaml-reference.md`.

**EAV** is removed in the next release: `custom_fields:` is what to write (`eavIsRemovedNext` says it in `entity new`). `eav: true` gives the service `findByIdWithFields` (throws not-found on a missing row) / `listWithFields`, and
create/update use cases accept a `fields` bag written through
`FieldValueService.upsertFieldsTransactional` inside one transaction, after `requireFieldsWrite()` asked for its
permissions: before the first write, because Redis and memory buses don't roll back. The service
never injects the value repository directly. `eav_value_table: true` gives the
value table `upsertCurrentValues(rows, tx)` and
`upsertFieldsTransactional` / `requireFieldsWrite` / `findMergedByEntity`.

## `codegen.config.yaml`

One schema, `CodegenConfigSchema` (`src/schema/codegen-config.schema.ts`), parsed once by
`src/config/project-config.ts` for the CLI context AND the hygen prompts (the CLI hands the prompts its resolved path
as `$CODEGEN_CONFIG_PATH`). Every block is `.strict()`: an unknown or removed key is a `CodegenConfigError` naming the
key and the file, exit 1 (CFG-0, #640). Open maps only: `jobs.pools.<name>`.

Top-level keys: `runtime`, `target`, `paths`, `generate`, `patterns`, `locations`, `frontend`, `auth`, `tenancy`,
`tables`, `behaviors`, `dev`, `subsystems`, `events`, `jobs`, `bridge`, `integration`, `observability`, `openapi`,
`cache`, `storage` (`naming:` and `database:` were deleted by ARCH-1). `target: { database, orm }` is the
generation target's data layer, a pair from the one table `TARGET_PAIRS` (`src/targets/pairs.ts`). Supported pairs:
`{ database: postgres, orm: drizzle }`, `{ database: sqlite, orm: drizzle }` (ADR-047, TGT-0, TGT-2b).

**Adding a key:** declare it in the schema with a comment naming its reader, and read it off the parsed config —
never `yaml.parse` the file. `src/__tests__/config/config-census.test.ts` greps every `paths.<key>` and top-level
read and fails on an undeclared one, and fails on any second loader — with no exceptions. Then run
`just gen-config-schema`: `src/schema/codegen-config.schema.json` (editor completion, shipped) is generated from the
schema, and `codegen-config-json-schema.test.ts` fails until the committed file matches (TGT-0b).

**The consumer's app never reads the file (CFG-1, #643).** Keys the app needs at boot — `openapi.*`,
`jobs.pools` — are validated at generation and written into `<paths.generated>/app-config.ts`
(`openapiConfig`, `jobPools`, `jobWorkerOptions` — GEN-0; `@generated`, rewritten by `project init`, every `entity new` /
`subsystem install`/`remove`, `subsystem install openapi-config`, `project upgrade-openapi`).
`main.ts`, the subsystem barrel and `worker.ts` import it; an emit-once file never holds a config value (the
standalone worker is `JobWorkerModule.forRoot(jobWorkerOptions)`, GEN-0 #652). Edit the YAML, then regenerate. A new boot-time key goes
into that module (`src/cli/shared/app-config-generator.ts`), never a runtime YAML read.

**A generated file the app imports is never optional output (JOBS-0, #655).** `modules.ts`, `schema.ts`, `entities-schema.ts`,
`subsystems.ts` (+ its registry / events stubs), `subsystems-schema.ts` and `app-config.ts` are written through
`generating(file, step)` (`src/utils/generated-file.ts` — sync or async; a nested `GeneratedFileError` passes
through, so the innermost file is named), which rethrows any failure as a `GeneratedFileError`
naming the file (`writeAppConfig` / `syncAppConfig` wrap themselves); every command that regenerates them
(`entity new`, `junction new`, `subsystem install` / `remove`, `subsystem install openapi-config`)
returns `reportRegenerationFailure(...)` — exit 1, never a warning; `project upgrade-openapi` / `upgrade-auth` exit 1
through their own catch. No rollback: a failed `entity new` post-step exits 1 with hygen's entity tree already written
and the barrels stale — fix the cause and re-run (idempotent). JOBS-1 (#660): so does every other whole-set step. Each
emitter's write helper wraps its own file; `runSteps` wraps each step in `generating(<step output>, …)` so a failure
before any write names the step's output. Only a file that can't be written gets that far: what the project got wrong
(a relation key twice, a trigger on no event, a bad grant, …) the pre-flight's dry run of the same step has refused.
Declared skips (bridge not installed, no entities, a surface with no port package) stay informational, and so is a failed
semantic model, which nothing generated imports.

```yaml
runtime: package
paths:
  backend_src: src
  entities: entities                # entity YAML directory; default entities/
  generated: src/generated        # default <backend_src>/generated
  events_dir: events              # default events
  jobs_dir: definitions/jobs      # default
generate:                         # no architecture key — backend is the only backend (ARCH-0)
  frontend: false
  semantic: false                 # emit <generated>/semantic/ — the declared AggregateModel (SEM-2);
                                  # true needs the optional peer @pattern-stack/query-surface (SEM-4)
patterns: [src/patterns/*.pattern.ts]   # default <backend_src>/patterns/*.pattern.ts
```

`access:` and `contexts:` (ADR-049 §4, ACCESS-1) declare who can do what: roles, grant sets, `default_role`, `nobody`,
`role_source`, and which contexts a grant may name. `project init` writes member / admin / owner, and `system` for the
app's own work, over a `work` context. They are read
by one derivation, `src/derived/access/` (`deriveProjectAccess`), which `codegen project access`,
`<generated>/permissions.ts`, `<generated>/ACCESS.md` and Studio's Access tab print. The built-in actions are the
`ACTIONS` table (`src/access/actions.ts`); a new generated service method kind must be placed in a row or in
`UNGATED_SERVICE_KINDS`, or `tsc` fails. A permission no role is granted stops `entity new` before it writes: a test or a
harness that generates a project calls `grantEverything(dir)` (`test/_grant-everything.ts`) first. The running app answers from the same table (`runtime/access/`, ACCESS-2a): a
requester's roles become its grants once, at the edge (`withGrants`), and `Access` / `grantedLevels` read them. Every
generated service method asks first, for what `requirementsFor` says (`src/derived/access/requirements.ts`, ACCESS-2c-2): never
write a permission's name in a template. Specs: `docs/specs/ACCESS-1.md`, `docs/specs/ACCESS-2a.md`, `docs/specs/ACCESS-2c-2.md`.

`sync:` in the entity YAML is the one key that streams an entity's rows (SYNC-1). What it resolves to, the feeds, the
tables each feed's rule reads and what a database is missing for them are derived once in `src/derived/sync/`
(`resolveSync`, `deriveProjectFeeds`, `databaseIssues`); `<generated>/sync/electric.sql` and `codegen project sync`
print them (`src/emitters/sync/`), and the frontend emitter and R8 read the resolution there. An `api: false` entity is
not in the frontend set (`FrontendEmitContext.entities`; `project` is the whole registry). Spec: `docs/specs/SYNC-1.md`.

Every `paths.*` key has ONE default, declared in `PathsConfigSchema` (PATH-0):
`backend_src: src`, `entities`, `events_dir: events`, `jobs_dir`, `providers`,
`frontend_src: apps/frontend/src`; `generated` / `modules_dir` /
`orchestration_src` derive from `backend_src`, and so does the `patterns:` default
(`<backend_src>/patterns/*.pattern.ts`, filled by `CodegenConfigSchema`'s top-level
transform). There is no `paths.subsystems` — the runtime root is
`<backend_src>/shared/subsystems` (`projectLayout(...).subsystems`). `modules_dir`
places every backend module: `entityModuleNaming(block, modulesDir)`
(`templates/_shared/entity-naming.mjs`), the junction prompt,
`barrel-generator.ts`, the integration assemblies (PATH-1). No file ⇒ `DEFAULT_CODEGEN_CONFIG`.
CLI code resolves directories through `projectLayout(cwd, config)`
(`src/cli/shared/project-layout.ts`) and emitted relative imports through
`importSpecifier(fromFile, toModule)` — never a `?? 'src'` literal (a test greps
for it). `project init` and every `subsystem install` honour a config written
before them (#566, #612).

## Entity families

All families get `findById`, `findByIds`, `list`, `count`, `exists`, `create`,
`update`, `delete`. Writes take an optional `tx`.

**Upserts (UPSERT-1, `docs/specs/UPSERT-1.md`).** One statement in `BaseRepository`, under every generated upsert
(`upsertRows`, a batch, in a savepoint of a caller's transaction; `upsertRow`, one row, under `upsertByNaturalKey`, without one): `upsertMany(rows, ['key'], tx)` (Metadata only; it looks the columns up in the printed `uniqueKeys`),
`upsertByNaturalKey` and `upsertCurrentValues`. A row whose compared values are the same is left alone (`differs`); `created` and `changed` say what happened, a batch is written in one order and cut to Postgres's 65,535 bound values, and the service publishes only for a changed row (IMPORT-1, `docs/specs/IMPORT-1.md`). `conflictSet` is what an upsert may set, `conflictTarget` where it
conflicts, and its `WHERE` is `scopeAnd()` plus the kind (`discriminator`, printed on a family base). Its rows are stamped and
their owners checked as `create` does it (`stampScope`, `assertFollowedReadable`, USER-1). Never write a second `ON CONFLICT` in a
template. `integrationUpsertOne` shares the target and the guard; what it sets is its own. A row with an empty value in its key is
`EmptyKeyError`, unless the printed key says `emptyValuesEqual`; on a base, one of a kind in the printed `childKinds` is refused.
A child's pair write is `inSavepoint` too (its `delete` is one write, `inTransaction`). **Never run two of these in parallel on one
transaction:** Drizzle names every savepoint at one depth alike, so a refused one undoes rows another reported as saved.

**The read surface (READ-1, `docs/specs/READ-1.md`).** Every generated read —
`findById`, `findByIds`, `list`, each plain `queries:` and `belongs_to` finder — takes
`{ columns?, with? }` (`with` only when the entity declares a relationship), typed by
per-call generics `<W, C>` (include first, mask second — the order `<Entity>Result` takes) emitted on the generated subclass (REL-2 §2.1's TS2536 keeps
them off the base). ONE execution path for that read surface: each of those reads runs on
RQBv2 with `where: { RAW: this.rootFilter(pred) }` — the caller's predicate AND the scope,
both rendered on the alias. NOT on it, still on the core builder via `scopeAnd`: `count`,
`via:` / `select:` finders, junction repositories, and the base /
family bases' own reads (READ-1 §3.1). `rootFilter` and `scopeAnd` share one assembly,
`scopeAndOn(table, extra, opts)`. `ListOptions<TTable>.where` / `count(where)` are a
`RowFilter<TTable>` (`(t) => SQL`); a pre-rendered `SQL` and `orderBy` do not exist
(`no-untethered-raw-callback.test.ts` bans a non-callback `RAW:`). `findByIds`: no
statement for `[]` (but the `strict` boundary check still runs), de-duplicated by the
key's SQL type (`uuid`, integer), input order, absent ids dropped, an unclaimed row
throws. A `belongs_to` finder takes `limit`, no `cursor`; it is ordered by `id`, or by the `order:` of a plain `queries:` entry on the same key and then `id`. The manifest
exports every scoped table's `<TABLE>_SCOPE`, and ALWAYS a `SCOPES` map (unscoped tables
as `tableScope(schema.<t>, UNSCOPED)`) and `inScope.<table>(table, owner)` — that scope as
`SQL`, for `db.select()` and writes. Both database scaffolds wrap the client with
`scopedClient(drizzle(…), SCOPES)` (SCOPE-1, `runtime/base-classes/scoped-client.ts`), so a
hand-written `db.query.<table>` is scoped at its root too, always; a repository's own copy of the
scope renders as `true` there (`repositoryScope`), so the SQL holds it once. Every command that
writes the manifest fails while the app's database file has no `scopedClient(…)` call
(`scopedClientRejections`, `src/cli/shared/database-file.ts`).
It ALWAYS exports `CASCADES` too (FAM-1, `src/derived/cascades/`): where a hard delete meets a family child, read by the
`cascades` line of every repository a key cascades to.
Junction tables are in both (LINK-1): a link declares no scope, so `scopeOfLink` derives it from its
two ends (`ends: [{ table, key, scope: <END>_SCOPE }]`, one `EXISTS` each), and the junction repository
reads `ends: SCOPES.<table>.ends`. Every entry is a `TableScope<T>`, so another table's scope under a
key is a compile error, and `inScope` called with another table throws. `entityScope` folds
pattern-implied behaviors via `requireImpliedBehaviors` (throws on an unregistered
pattern); `regenerateRelationsManifest` loads the app patterns itself, so every command
derives the same manifest. A caller column key goes through `hasColumn` (own keys only). Gates: `no-unscoped-db-query.test.ts` (every emitted
`db.query.*.find*` carries `rootFilter`), `no-untethered-raw-callback.test.ts` (the
alias shapes), and `just test-baseline`'s second typecheck, against the Drizzle release after the
pin (`DRIZZLE_NEXT`, the `drizzle-orm-next` alias). A generated repository's constructor calls
`requireRelationalQuery('<plural>')` and `claimGeneratedReads(<Class>)`; the generated
service's calls `claimGeneratedReads(<Class>, ['get', 'page'])` too, plus `'search'` when it has one
(`runtime/base-classes/read-surface.ts`).
The generated class defines `findById` / `findByIds` / `list` itself (a service, those API reads too), so an override of
one on a class between it and the base (a pattern base class, a capability mixin) could
never run: construction THROWS, naming the method and the class (READ-1 §3.4). A
repository's `count` is exempt (the generated one calls `super`); a service base's is
refused, because `page` counts through the repository. A subclass of the generated class is not
checked. To narrow every read, override `scopeAndOn`.
Those three forwarders stay plain (no options → the plain row, missing → `null`). The
read routes and commands go through the service's **API reads** (LAYER-2,
`docs/specs/LAYER-2.md`): `get(id, read?)` (`detailed`, throws not-found),
`page(listQuery?, { read?, where? })` (`summary`, paging, sort, count) and, with a
`queries: - name: search`, `search(input, { read? })` (`summary`). A family child's take its include tree instead.
The read use cases call them in one line; to change what `GET /:id` returns, override
`get`, not `findById`.
`withRequester` awaits its callback inside the ALS, so a lazy thenable builds in
context. `<Entity>Result<TWith, TColumns>` (both defaulted — REL-2's
`<Entity>Result<W>` keeps its meaning); `ResultOf<T, W, C?>`.

| Family | Adds |
|---|---|
| Integrated | `findByExternalId`, `findManyByExternalIds`, `integrationUpsert` — no user-ownership finders: the pattern declares no `user_id` (#746) |
| Activity | `findByDateRange`, `findByUserId`, `findBySubjectId`, `findRecentBySubjectId` |
| Metadata | `findByEntityIdAndType`, `listByEntityId`, `listHistoryByEntityId` |
| Knowledge | `semanticSearch`, `findPendingByOpportunityId`, `updateStatus`, `updateStatusBatch` (stub) |
| Base | CRUD only |

## Generated HTTP surface + auth (ADR-043, 0.30.0)

- Under Hono the same holds in `whoIsAsking` and `requesterStep` (`runtime/http/hono.ts`): a port that names nobody is a
  401 on REST, tRPC, MCP and the live feeds (`src/__tests__/cli/hono-routes-sign-in.test.ts`; the feeds in
  `src/__tests__/targets/http.test.ts`). A feed also needs a user (`signedIn`, `runtime/sync/open-feed.ts`): a role alone is a 401 there, on Nest too.
  `openFeed` then asks what the entity's service asks, from `requirementsFor` (`ofEveryRow`, `ofLink`), at the level `tenant`: 403 `not_granted`.
- The data plane is **closed by default**. Every generated controller is printed with
  `@UseGuards(SignedInGuard)` (`runtime/nest-signed-in.guard.ts`, which also owns `@Public()`): 401 unless the
  requester names somebody, with or without the auth subsystem. A new kind of generated controller prints it too;
  `src/__tests__/cli/generated-routes-sign-in.test.ts` fails otherwise. `entity new` stops on one on disk without it
  that the run wouldn't write (`src/cli/shared/open-controller-check.ts`). The app's own routes are the app's, until
  `AuthModule.forRoot` binds `AuthenticatedGuard` as `APP_GUARD` on every non-`@Public()` route.
- Both guards ask one rule, `namesNobody` (no user and no role), and send one body, `errorBody(nobodySignedIn())`. A key
  with a role and no person passes; a tenant alone doesn't. Under them, rows that depend on who
  is asking answer by themselves (`known-errors.ts`): 401 for nobody, 400
  `workspace_required`, 403 `person_required`. Background work that touches
  user-owned rows runs as `systemActor(tenantId)` through `runAs`.
- `api: false` emits no controller and registers no OpenAPI schema.
- **Every request is somebody or `NOBODY`** (ACCESS-2b-2): the generated `AccessModule` installs the boundary on the HTTP
  adapter in its constructor, so it is there before any line of `main.ts` after `NestFactory.create`. No middleware in
  `main.ts`. `REQUESTER_OF` answers for a request it never saw (a socket's handshake).
- An app that serves an entity or a live feed and has no sign-in doesn't start: `refuseToServeNobody`
  (`runtime/requester.ts`), called by `AccessModule.configure()` on Nest and by `createApp`'s first line on Hono
  (`assertSignIn`, `runtime/http/hono.ts`). The generator prints what is served (`routed`, `feeds`). There is no line for it in `main.ts` and no
  switch. A worker never gets this check. `src/__tests__/runtime/start-up.spec.ts` holds it.
- Controllers take **no** `x-user-id` / `x-tenant-id` headers. Use cases get the
  actor from `tryGetRequester()` (ALS). Don't reintroduce header-sourced identity.
- Upgrading an existing app: `codegen project upgrade-auth` (idempotent AST
  codemod), then bind an `IUserContext`.
- Controllers pipe `@Body()` through `ZodValidationPipe` (400, `validationErrorBody`), behind
  `JsonBodyGuard` (a body that isn't `application/json` is a 400, HTTP-1), and every read's `@Query()` too: a
  request holds only the keys its route takes (`requestSchema`; a body's are `inputColumns`). They return
  404 from `GET :id` for missing or soft-deleted rows, and carry Swagger decorators
  including `@ApiBearerAuth()`.
- Tenant scoping at the repository level is built (ADR-042, TEN-1): a `tenant_scoped` entity's reads and writes are scoped from the requester.

## Layer rules (ADR-049)

ADR-049 (`docs/adrs/ADR-049-*`) is the target; the generated code reaches it one step at a time (its "The steps"
table). Each line says what holds today and what changes, and when.

- **Repository** — every database statement for its entity. Given a shape or a `with`, it reads the entity whole in
  one statement; with no options it returns the plain row (READ-1 §2.3). Writes its own entity (root and parts).
  *Today* an `eav: true` entity's repository also takes `FieldValueService` (until LAYER-4).
- **Service** — its public methods are the entity's API. Calls its own repository and the ports its own operations
  need (event bus, job starter, mail, an external system); never another service or another entity's repository.
  *Today:* an
  EAV entity's service takes `FieldValueService` and an `eav_value_table` entity's service the definition's
  repository (until LAYER-4); a parent's service calls its junction's service (until ADR-048 step 5).
- **Events** — the service records its own writes' events, in the write's transaction (LAYER-3): the lifecycle events of
  every write when a bus is installed, and the declared one (`emits:`). `BaseService.writing` / `recordWrite` are the one
  path. An event that can't be written fails the write.
- **Access** — every public method of a generated service starts by asking for its permission
  (`this.access.require('<entity>.<action>')`, ACCESS-2c-2), printed from `requirementsFor`, which the catalog reads too.
  An app's own service method asks the same way; a use case and a controller ask nothing.
- **Use case / query** — only for two or more service calls; injects services only and orders their calls. *Today*
  every operation has a generated use case, and each is one line onto the service, except an EAV entity's create and
  update, which write the custom fields in the same transaction (until LAYER-4). LAYER-5 deletes the files.
- **Controller / routes / commands** — one call. *Today* that call is the operation's use case; from LAYER-5 it is
  the service method (or an app-written use case). Until LAYER-5 a new generated operation goes through a one-line
  use case, because a route or command binds only to a use case (`Route.useCase`, `EntityCommand.useCaseKey`).
- **The layer check** — none yet; LAYER-5 adds it to `class-graph.test.ts`, with the junction kinds as its only
  named exceptions.

## Emitted names (NAME-2, #695/#684)

> **The filesystem is kebab-case. The database is snake_case. TypeScript identifiers follow TypeScript
> convention.**

One rule, one module: `src/config/file-naming.ts` — `kebab(name)`, `emittedDir(name)`,
`emittedStem(...parts)`. `entityModuleNaming` (`src/config/module-tree.ts`) applies it, so module
directories and the entity / module / repository files are decided at the single choke point the hygen
prompts, the barrel generator and the assembly emitter all already read. The **frontend** and
**integration** emitters name their per-entity files from `EntityRegistryEntry.fileStem` /
`pluralFileStem` — the registry carries the emitted spelling beside `className` and `camelName`.

One kind of name deliberately stays snake: **database identifiers** (above).

| Kind | `entity: { name: deal_state, plural: deal_states }` |
|---|---|
| module folder | `src/modules/deal-states/` |
| file stems | `deal-state.entity.ts`, `deal-states.module.ts`, `find-deal-state-by-id.use-case.ts`, `list-deal-states.query.ts` |
| **SQL table + Drizzle export** | `export const deal_states = pgTable('deal_states', …)` — **snake, unchanged** |
| **columns** | snake, unchanged |

Rules when you touch emission:

- **Never build a stem by hand.** `emittedStem('find', entityName, 'by-id')`, not
  `` `find-${entityName}-by-id` ``. Typed hyphens are what #684 was: they look correct for every
  single-word entity and break on the first multi-word one.
- **`EntityModuleNaming.plural` is not a filesystem name.** It is the `pgTable` argument and the exported
  table identifier. Do not kebab it; that renames the SQL table.
- **Do not add a fifth kebab.** `file-naming.ts` is the only one. `case-converters.mjs` was deleted when it
  went to zero importers; the dead `s.replace(/_/g,'-')` copy in the junction prompt went with it.
- **Test harnesses import the rule, they do not restate it.** `test/smoke/run-smoke-junction.ts` derives its
  expected paths with `emittedDir` / `emittedStem` so the harness and the generator cannot disagree.
- **The pin is a property, not a list.** `src/__tests__/config/file-naming.test.ts` asserts that for a
  multi-word entity no path segment contains `_`, across the backend, frontend and integration stem shapes.
  Add a stem shape there, not a filename.
- **A fixture set with only single-word entities cannot test this.** `kebab(x) === x` for `contact` /
  `person` / `user`, so such a fixture passes whether the rule is applied or not. `deal_state` is the
  multi-word entity in the backend baseline and in `test/frontend-golden/entities/` — keep one wherever a
  new tree gets snapshot coverage.
- Identifier casing is a **separate, still-open axis** — see #697.

## Working on the generator

- Backend: hygen templates, one pipeline — `templates/entity/new/backend/` (the
  `clean` pipeline and `generate.architecture` were deleted, ARCH-0 #677; its leftover
  config surface — `naming:`, `locations.backend*`, `database:`, `behaviors:`, the entity
  layout keys and 69 dead `prompt.js` locals — by ARCH-1, #682, so each is now an
  unknown-key error). `prompt.js` now builds only the locals `prompt-extension.js` does
  not: the banner, runtime-import specifiers, `detection:` and the EVT-7 `emits:`
  descriptors. Frontend and integration: TS emitters in `src/emitters/`.
- Gates: `just test-unit`, `just test-baseline` (backend over the closed set in
  `test/fixtures/entities/`, typechecked; `bun test/run-test.ts generate && bun test/run-test.ts baseline`
  regenerates the snapshot when output changes intentionally), `just test-smoke`, `just test-post-publish` (tarball).
- Every smoke fails on any `tsc` diagnostic located in the project it generated.
  `test/smoke/_consumer-errors.ts` drops a diagnostic only by **location** (outside
  that project, or in `node_modules`), never by message or directory (GATE-2, #604).
- backend templates reference every local **unguarded** — no `typeof` test
  anywhere in the body or frontmatter, not even a body guard (ARCH-0 deleted the one
  `typeof outputPaths` guard `clean` needed). A missing local must throw (#638,
  grep-asserted in `src/__tests__/backend/strict-locals.test.ts`). `skip_if` stays
  only for a real condition (`apiSurface.http.enabled === false`, an optional output path).
  A new runtime import specifier goes in `runtimeImportLocals` (`src/config/runtime-mode.mjs`);
  unit tests get the prompt-owned locals from `withEntities()` (`src/__tests__/backend/_entity-lookup.ts`).
- Releases: a version bump merged to main publishes. If the version is already on
  npm, the CI publish job is a **green no-op** — always bump alongside
  consumer-visible changes, and add a `CHANGELOG.md` entry.
