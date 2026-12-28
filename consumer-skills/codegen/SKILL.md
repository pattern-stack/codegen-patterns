---
name: codegen
description: >-
  Load when working in a project that uses @pattern-stack/codegen to scaffold a
  TypeScript + Drizzle backend from YAML, on NestJS or on Hono — i.e. when the
  request is to add or change an entity / module / CRUD resource, generate code
  from `entities/*.yaml`, run the `codegen` (aka `cdp`) CLI, install or wire an
  infrastructure subsystem, write code around `compose.ts` / `createApp` or
  `app.module.ts`, stream live rows to a browser, or refresh the project after a
  package upgrade. This is the entry-point router; it points at the focused
  `modelling`, `entities`, `subsystems`, `jobs`, `events`, `bridge` and
  `integration` skills for deep work.
allowed-tools: Read, Write, Edit, Glob, Grep, Bash
user-invocable: false
---

<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Using @pattern-stack/codegen in this project

This project generates its backend (entities, repositories, services, use cases, DTOs, Drizzle schemas and the HTTP
layer) from YAML entity definitions. You write small YAML files and run the `codegen` CLI (alias `cdp`). The generator
owns a few directories and never touches the rest of your app. Every command takes `--json`, and `--cwd <path>` to point
at another project (`project upgrade-auth` and `upgrade-openapi` take `--path` instead).

## First: which target is this app?

Read `target:` in `codegen.config.yaml`, then the file for it. They differ in almost every line of app code.

| `target:` | The app | Read |
|---|---|---|
| no `wiring`, or `wiring: nest` | NestJS | `on-nest.md` |
| `wiring: pattern-stack`, `http: hono` | plain classes, Hono | `on-hono.md` |
| `wiring: pattern-stack`, `http: none` | plain classes, no server | `on-hono.md`, without its HTTP parts |
| `database: sqlite` | tables and their DDL only | [CONSUMER-SETUP.md, A SQLite project](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#a-sqlite-project-target--database-sqlite-orm-drizzle-) |

Quick check: a Nest app has `src/app.module.ts`, the other has `src/compose.ts`. Don't change an app's target, and don't
carry a pattern from one target into the other.

## What is the same

- **YAML in, code out.** `entities/*.yaml`, `events/*.yaml`, `codegen.config.yaml` and your own code are yours. Codegen
  owns `<paths.generated>` (`src/generated/`) and the per-entity folders under `src/modules/`. Never edit them.
- A generated file that cannot be written makes the command exit 1 and name it. Fix that and re-run.
- **Where the runtime comes from** is `runtime:` in `codegen.config.yaml`: `package` (the default) imports
  `@pattern-stack/codegen/runtime/*` and vendors nothing; `vendored` copies it into `src/shared/**`, imported as `@shared/*`,
  and `codegen update` refreshes the copies. Check which before writing an import, and don't flip it.
- `codegen.config.yaml` is read at generation time. The app gets the values it needs in `<generated>/app-config.ts`, so
  regenerate after editing `openapi:` or `jobs:`.
- `<paths.generated>/schema.ts` holds every table, the subsystems' too. drizzle-kit reads that one file.

## The words that differ

| | Nest | Hono |
|---|---|---|
| App file | `app.module.ts` | `src/compose.ts` |
| Database | `database.module.ts`, the `DRIZZLE` token | `src/database.ts`, no token |
| HTTP entry | controllers, `main.ts` | `main.ts` serving `createApp(app, …)` |
| Sign-in | an `IUserContext` under `AUTH_USER_CONTEXT` | a `RequesterPort` passed to `createApp`, or identity |
| Reach a service | constructor injection | `app.module('<context>').<entity>.service` |
| Subscribe to an event | `TypedEventBus.subscribe` in `onModuleInit` | `app.system('events').typed.subscribe` in `composeApp` |
| Start a job | inject `JobStarter` | `app.system('jobs').starter.start(…)` |
| Your own route | a controller | a Hono route behind `requesterStep` |
| Change a generated service | subclass it in your own module | your own service in your own module, holding it |
| Worker | `jobs.worker_mode`, `worker.ts` | `JOBS_WORKER` |
| Test | `Test.createTestingModule` | `createApp(…).request(…)` |

## Access, on both

- **Closed by default.** Every generated way in is refused with a 401 for nobody. An app with routes or a live feed and no
  sign-in does not start. For an app that is meant for everybody (only when the user says so), see
  [An app nobody can sign in to](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#an-app-nobody-can-sign-in-to).
- A service asks for a permission (`task.read`), never a role. Roles and what they are granted are the `access:` block of
  `codegen.config.yaml`. **Every permission must be granted to a role (or listed under `nobody`)**, or `entity new` stops
  and prints the lines to paste.
- Never take identity from headers of your own making (`x-user-id`, `x-tenant-id`). Ask who is asking
  (`tryGetRequester()`).
- `api: false` (or `api: { enabled: false }`) on an entity keeps it off REST, tRPC, MCP and Electric, service and use
  cases kept. To leave out one way in only, `expose:` (below).

## Routing — load the focused skill for deep work

| Task | Read |
|---|---|
| Anything about app code, sign-in, setup on a NestJS app | `on-nest.md` |
| The same on a Hono app (or one with no server): setup, your own code, settings, tRPC, MCP, tests | `on-hono.md` |
| The browser's code (`generate: { frontend: true }`): hooks, row types, sign-in, the dev proxy | `browser.md` |
| Rows that update in the browser (`sync: electric`), Postgres and Electric | `live-rows.md` |
| Model a new app, feature or concept before any YAML: entities, parts, references, contexts | the `modelling` skill |
| Author / change an entity YAML (fields, families, queries, EAV, relationships, links) | the `entities` skill |
| Install or wire an infrastructure subsystem; get the `forRoot` registration order right | the `subsystems` skill |
| Write a background job (`defineJob` / `jobFactory`), configure pools, ordering | the `jobs` skill |
| Author a domain event, publish via the outbox, use the typed event bus | the `events` skill |
| React to an event with a durable async job (the event-to-job bridge) | the `bridge` skill |
| Pull/push data from an external system (`IChangeSource` / `IIntegrationSink`) | the `integration` skill |

The `subsystems`, `jobs`, `events`, `bridge` and `integration` skills are written for NestJS first. On a Hono app read
`on-hono.md`'s Subsystems first: no `forRoot`, no modules, no decorators.

## Ways in: REST, tRPC, MCP (`expose:`)

An entity has every way in its project generates. `expose: [rest]` under `entity:` narrows that. REST comes with the
HTTP layer; `generate: { trpc: true }` in `codegen.config.yaml` adds a tRPC router, and `generate: { mcp: true }` an MCP
server. Both need `target: { wiring: pattern-stack, http: hono }` (Nest has no commands to view yet, and says so).
Turning them on: `on-hono.md`.

- **An entity hidden from a way in can't be read there through a neighbour.** If `contact` refers to an `account` that
  says `expose: [rest]` and is itself in tRPC, `entity new` stops, naming both. Expose the account too, or hide it
  everywhere with `api: false`, which every read leaves out.
- **Custom fields (`eav: true`) belong to their owner.** `expose:` that hides `field_value` or `field_definition` from a way in
  the owner has is an error. `api: false` on either takes away their own routes only: custom fields are still read
  through the entity they belong to. To keep them out of a way in, leave that way out of the owner's `expose:`. No generated body
  takes `fields`, so writing one over the network is a route of the app's own (the `entities` skill, "EAV").
- **Hiding a kind doesn't hide its rows from its base.** `expose:` that hides a kind where its base is exposed is an error:
  expose the kind too, or hide the base. `api: false` on a kind is allowed, and its rows can still be listed, changed and
  deleted through the base.
- `expose:` beside `api: false` or `generate: { commands: false }`, `expose: []`, and a way in the project does not
  generate are errors.

## Live rows (`sync: electric`)

An entity with `sync: electric` is streamed to the browser by Electric, through `GET /sync/shape?feed=<plural>`, for whoever
may read it. On Hono write it on each entity; `frontend.sync.mode` counts only with a generated frontend. Before you
turn it on, read `live-rows.md`: it needs setup in Postgres, and a feed does not run your services.

## CLI quick reference

```bash
# Project lifecycle
codegen init                       # a NestJS app: shared layer + config + skills
codegen project init --yes --with-tsconfig --wiring pattern-stack --http hono   # a Hono app
codegen project settings --check   # every variable the app reads, and what is missing
codegen project scan               # detect framework/ORM/architecture → propose config
codegen project config             # print the resolved codegen.config.yaml
codegen project access             # who can do what: permissions, roles, where each grant comes from
codegen project access --check     # exit 1 on any problem, a warning included. A permission no role is granted also stops `entity new`, which prints the lines to paste
codegen project sync               # what streams to the browser: feeds, the tables each reads, the permission that opens it
codegen project sync --check --database-url "$DATABASE_URL"  # exit 1 when that Postgres is missing something a feed needs
codegen update                     # re-sync vendored runtime + subsystems + skills after a package bump (when a release moves Drizzle, that comes first: see below)
codegen project upgrade-auth       # Nest only: wire the ADR-043 auth guard (idempotent)

# Entities
codegen entity new entities/<file>.yaml   # generate one entity
codegen entity new --all                  # regenerate every entity in entities/
codegen entity new --all --dry-run        # preview
codegen entity list                       # tabular list
codegen entity validate --strict          # the check for CI: all `entity new` refuses, and more; writes nothing (warnings fail)
codegen junction new --all                # junctions/*.yaml — the old way to write a link; see the `entities` skill's links.md

# Subsystems (Hono installs eight of them: on-hono.md)
codegen subsystem install <name>   # add a subsystem's runtime and config block
codegen subsystem remove <name>
# what is installed: `subsystems.install` in codegen.config.yaml

# Skills
codegen skills install             # (re)vendor these consumer skills into .claude/skills
codegen skills list
```

**Junctions need their own command.** `entity new --all` renders each parent's junction fan-out
(`attach…` / `…List` on the parent service), but it does **not** write the junction modules
themselves (entity, repository, service, module; `between: [deal, contact]` lands in
`<modules_dir>/deal-contacts/`). Run `codegen junction new --all` as well, in either order. It
writes the junction modules, re-renders both parents and regenerates the barrels and relations
manifest, so the two commands together are idempotent:

```bash
codegen entity new --all && codegen junction new --all
```

In a git repository each stops on uncommitted changes where it writes, except files codegen wrote itself and nobody has
touched since. It names them: commit them. `--force` writes over generated files that were edited, never over an
uncommitted file codegen didn't make.

## Non-obvious rules

- **`codegen.config.yaml` is validated strictly.** An unknown or removed key (a
  typo, or `paths.entities_dir` — use `paths.entities`) stops every `codegen`
  command with an error naming the key and the keys expected there. Fix the
  key; there is no flag to skip validation. Block reference: [CONSUMER-SETUP.md, `codegen.config.yaml`](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#codegenconfigyaml).
- **Keys deleted with the `clean` pipeline fail that way too.** `generate.architecture`
  and its four toggles (ARCH-0), then `naming:`, `database:`, `behaviors.strategy`, the 14
  `locations.backend*` names and `locations.dbSchemaServer` / `dbSchemaClient` /
  `dbMigrations` / `dbContextEngine` (ARCH-1). In **entity YAML**: `folder_structure:`,
  `file_grouping:`, `behavior_strategy:`. Delete the lines — backend emits one
  module folder per entity with fixed file names, so none of them had a meaning left.
  (`behaviors:` itself is a live key: `behaviors: { timezone: false }`.)
  `expose:` lists ways in (`rest`, `trpc`, `mcp`); `repository` and `electric` are errors that say what to write.
- **`entity new` refuses to generate from a broken shared input.** A job
  YAML (`definitions/jobs/`), an app-pattern file your `patterns:` globs match
  or a provider YAML (`definitions/providers/`) that does not load or validate
  stops the whole run before anything is written — exit 1, the file and reason
  printed (`--json`: `failed[]`, `stopped: 'pre-flight'`) — whatever
  `--continue-on-error` says: every entity's output depends on them. So does
  a provider that serves a surface in a `runtime: vendored` project without
  `codegen subsystem install integration` (its adapter imports that subsystem's files), and
  everything else generation can't do: an index name Postgres would cut, a
  trigger on an event nobody declares, a role granted a permission that does
  not exist, a live feed of rows it can't keep to their owner. Only an `emits:`
  or `roles:` error skips its own entity and goes on (exit 1 at the end). Fix
  the file and re-run. **Run `codegen entity validate` in CI.** It writes
  nothing, refuses everything `entity new` refuses, and is the stricter of the
  two: `entity new` and its `--dry-run` accept a `queries:` entry on a field
  that isn't there, a `has_many` / `has_one` to an entity that isn't there, a
  metric over no measure, and a field an app pattern already adds as a column.
  A valid job YAML stops the run the same way when the integration
  subsystem is not installed — every arm's `read:` block types against it —
  naming the job, the arm and `codegen subsystem install integration`.
  `orchestration gen` stops the same way on a pattern file it cannot
  load; `entity validate` and `project inspect --kind analyze` report it as
  an error and exit 1.
- **YAML is `snake_case`; generated TS properties are `camelCase`.** The
  templates derive `accountId` from `account_id`. Entity names are singular
  `snake_case` (`opportunity`).
- **One backend layout.** Every entity is a module folder under
  `paths.modules_dir` (`src/modules/[<context>/]<plural>/`). There is no
  `generate.architecture` key; a config that sets it is rejected.
- **`drizzle.config.ts` names `./src/generated/schema.ts`** (`project init`
  writes it) **and any file with tables the app wrote by hand.** A hand-written
  file left out means the next migration drops its tables, and drizzle-kit
  doesn't ask. Don't add `subsystems-schema.ts` or a subsystem's schema
  file beside it: a table read twice is "duplicate column name". An older
  config that does gets a warning from `entity new`, `junction new` and
  `subsystem install` with the line to write. Run `entity new --all` before you change it, or the
  next migration drops the subsystems' tables.
- **Push with `codegen project database --push`, never a bare `drizzle-kit push`.** A push is for a development database whose
  rows don't matter; one that fails halfway isn't undone.
- **Where the rows matter, migrate:** `drizzle-kit generate`, read the SQL, commit it, `drizzle-kit migrate`. Put
  `<generated>/database.sql` in a `generate --custom` migration (or run `codegen project database --apply`). End the deploy with
  `--check`, which looks at the tables of the entities and of the installed subsystems, and at the keys that hold a row to its tenant; that the migrations ran is what
  `migrate`'s exit code says. See
  [Migrations](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#migrations).
- **`[database] not as generated: …` in the app's log** names a table or a key a migration or a push never brought, or
  `database.sql` not applied. The line says which command fixes it.
- **When a release moves Drizzle, do that first and alone,** with the codegen you have (from 0.37.1; from an older one, take both in one step).
  1. With the old kit, `bunx drizzle-kit generate`: it must find nothing, or commit and apply what it writes.
  2. Exact `drizzle-orm` and `drizzle-kit`, no `^`, then `bunx drizzle-kit up` and `bunx drizzle-kit generate`, which must find nothing. Read the app's own queries against the
     guide's list. Commit.
  3. The new codegen, `codegen entity new --all`, and `codegen junction new --all` if there are junctions: the app doesn't start without them. Commit, and deploy both commits at once.

  The guide, with what to do when `up` refuses:
  https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/drizzle.md#moving-up-from-an-earlier-release-candidate
- **Upgrades need a re-sync.** After `bun add @pattern-stack/codegen@latest`, run
  `codegen update`. Without it, the installed subsystems and skills (and in
  vendored mode, `src/shared/**`) are stale against the new package. On Nest, crossing
  0.30.0 also needs `codegen project upgrade-auth` (`on-nest.md`).
- **A field's `unique: true` means unique when present**, per tenant under `tenant_scoped` (#511): any number of rows
  may have no value. On a `user_tracking` entity it is also per person; a token or other value that must be one for
  everybody is a `unique_indexes:` entry with `user: false`. A `queries:` entry's `unique: true` is a finder hint (single row) and emits no DDL (#484, #821).
- **Two empty values never collide, except that rows with no tenant count as one tenant**; write
  `nulls_not_distinct: true` on a `unique_indexes:` entry to make every empty value equal, or `false` to make none equal
  (PostgreSQL 15+). So a composite rule is freed by any one empty column. Entries also take `where:` (partial); see the
  entity YAML reference.

## Do not

- **Do not hand-edit anything under `src/generated/`** or the vendored `src/shared/**` runtime files: the next `entity new`
  / `codegen update` overwrites them. Need different behaviour? See your target's file.
- **Do not add tables to `src/generated/schema.ts`.** Hand-written tables go in your own file, which `drizzle.config.ts`
  also names.
