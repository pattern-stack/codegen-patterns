# Getting Started

Generate NestJS + Drizzle backend modules for TypeScript apps from YAML entity definitions.

> **Consuming codegen in your own project?** This guide walks through the generator's own repo. For wiring `@pattern-stack/codegen` into a separate NestJS app — path aliases, `DatabaseModule`, re-export shims — see [CONSUMER-SETUP.md](./CONSUMER-SETUP.md).

## Prerequisites

- [mise](https://mise.jdx.dev) — runtime version manager (installs bun + node)
- [just](https://just.systems) — command runner
- Docker — required only for integration tests (Postgres)

## Installation

```bash
git clone <repo-url> && cd codegen-patterns
mise install        # install pinned bun + node versions
just install        # install all dependencies
```

## Create Your First Entity

Create `entities/task.yaml`:

```yaml
entity:
  name: task
  plural: tasks
```

This is the minimum — a named entity mapping to a database table (`tasks`, its plural; set `table:` when the
SQL table is named differently). Now add fields:

```yaml
fields:
  title:
    type: string
    required: true
    max_length: 255
  description:
    type: string
    nullable: true
  status:
    type: enum
    choices: [todo, in_progress, done]
    required: true
  priority:
    type: integer
    nullable: true
  assignee_id:
    type: uuid
    foreign_key: users.id
    index: true
  due_date:
    type: date
    nullable: true
```

Field types: `string`, `integer`, `decimal`, `boolean`, `uuid`, `date`, `datetime`, `json`, `enum`. YAML fields use `snake_case` — the codegen derives `camelCase` TypeScript properties automatically.

Add behaviors for common columns:

```yaml
behaviors:
  - timestamps       # createdAt, updatedAt
  - soft_delete      # deletedAt + query filtering
```

Define relationships:

```yaml
relationships:
  assignee:
    type: belongs_to
    target: user
    foreign_key: assignee_id
```

Relationship types: `belongs_to`, `has_many`, `has_one`.

Add declarative queries:

```yaml
queries:
  - by: [assignee_id]
  - by: [status]
    order: due_date asc
  - by: [assignee_id, status]
```

Each entry generates a typed repository method. `by: [assignee_id]` produces `findByAssigneeId()`. Add `unique: true` for single-result queries.

## Generate Code

```bash
just gen entities/task.yaml
```

This produces a module folder under `paths.modules_dir` (default `<backend_src>/modules`):

```
modules/tasks/
  task.entity.ts          # Drizzle table + types
  task.repository.ts      # Repository (extends the pattern base class)
  task.service.ts         # Service
  task.controller.ts      # REST controller
  tasks.module.ts         # NestJS module
  dto/                    # Create, Update, Output, list-query DTOs
  use-cases/              # Create, Update, Delete, FindById, List, + declarative queries
```

Generate all entities at once with `just gen-all`.

## Wire Up the Generated Barrels

Every generation run writes barrel files that aggregate the full entity set — codegen owns these entirely and rewrites them on every run. The user wires them into the app **once**, with two lines in hand-written files:

```ts
// src/app.module.ts — you write this once
import { Module } from '@nestjs/common';
import { DatabaseModule } from './database/database.module';
import { GENERATED_MODULES } from './generated/modules';

@Module({
  imports: [DatabaseModule, ...GENERATED_MODULES],
})
export class AppModule {}
```

```ts
// src/schema.ts — you write this once
export * from './generated/schema';
```

`generated/schema.ts` holds every table the app has: the entities' and each installed subsystem's. Point drizzle-kit at it (`schema: './src/generated/schema.ts'`; `codegen project init` writes that config). If you also have tables written by hand, list their file beside it, or your next migration drops them.

The barrel location is configurable via `paths.generated` in `codegen.config.yaml` (default: `src/generated`). Deleting an entity YAML and re-running codegen removes it from the barrels — regeneration is total, so the barrels always reflect the exact current entity set.

Codegen never touches `app.module.ts` or your root `schema.ts`. If you see changes outside `<paths.generated>/` on a generation run, something is wrong — file an issue. (See [ADR-017](adrs/ADR-017-barrel-files-over-injects.md) for the rationale.)

## Add Infrastructure Subsystems

Scaffold production-ready infrastructure backed by Postgres (no Redis required):

```bash
just gen-subsystem events    # Domain event bus (transactional outbox)
just gen-subsystem jobs      # Durable jobs on @pattern-stack/jobs (Postgres)
```

Each install adds the subsystem's block to `codegen.config.yaml` and rewrites `generated/subsystems.ts`, which composes the installed modules from that config. Spread it into the app once:

```typescript
// src/app.module.ts
import { SUBSYSTEM_MODULES } from './generated/subsystems';

@Module({
  imports: [DatabaseModule, ...SUBSYSTEM_MODULES, ...GENERATED_MODULES],
})
export class AppModule {}
```

Their tables (`domain_events`, `job_runs`, …) are already in `generated/schema.ts`: run your migration (`bunx drizzle-kit generate`). If it asks for `drizzle-kit up`, an older drizzle-kit made your migrations: [what to do](./consumer/drizzle.md#moving-up-from-an-earlier-release-candidate).

`events:` takes `backend: memory` for tests — no Docker needed. Also available: `just gen-subsystem cache` and `just gen-subsystem storage`, whose modules the install tells you to register by hand.

## Configure for Your Project

Auto-detect your project's conventions:

```bash
just scan
```

This scans your codebase and generates `codegen.config.yaml`. Then customize:

```yaml
paths:
  backend_src: src
  frontend_src: apps/frontend/src
  events_dir: events             # top-level events/*.yaml source for event codegen
  generated: src/generated       # where barrel files are written (modules.ts, schema.ts, …)

generate:
  frontend: false              # Emit frontend pipeline? (default: false)
```

Key config sections:
- **paths** — where generated backend/frontend code lands
- **generate** — toggle which outputs are produced
- **locations** — override the frontend emitter's output paths and import aliases
  (`frontendGenerated`, `frontendCollectionsAuth`)
- **frontend.sync** — configure Electric SQL shape URLs and the REST base path. What the app writes for a generated
  frontend, and how the browser reaches it:
  [the codegen skill](../consumer-skills/codegen/browser.md#from-the-browser-to-the-app)

The file is validated strictly: an unknown or removed key stops every `codegen` command
with an error naming the key and the file. `naming:`, `database:` and `behaviors:` were
deleted with the `clean` pipeline (ARCH-1, #682), so a config that still sets one fails
to load — delete the block. The full reference is `docs/CONSUMER-SETUP.md`
› `codegen.config.yaml`.

## Run Tests

```bash
# Unit tests (fast, no Docker)
just test-unit

# Integration tests (needs Postgres)
just db-up              # start Docker Postgres
just db-push            # push schema
just test-family        # run family repo integration tests
just db-down            # stop Postgres when done
```

Baseline snapshot testing for template changes:

```bash
just test-baseline      # generate from fixtures + compare to baseline/
```

## Install in Your Project

This guide covers working inside the `codegen-patterns` repo. To use the generator against your own NestJS + Drizzle project — required path aliases, `DatabaseModule` scaffold, `@shared/*` shims, and the rest of the consumer contract — see [**CONSUMER-SETUP.md**](./CONSUMER-SETUP.md).

## Next Steps

- **Patterns** — assign `pattern: Integrated` (or `Activity`, `Metadata`, `Knowledge`) in your YAML to inherit the matching library base class (repository + service + query shape). Consumers can also define their own patterns — see [ADR-031](adrs/ADR-031-app-defined-patterns.md) and the "App-defined patterns" section of [CONSUMER-SETUP.md](CONSUMER-SETUP.md#app-defined-patterns).
- **Declarative queries** — the `queries:` block generates typed repository methods with compound filters and ordering. No hand-written SQL.
- **Subsystem architecture** — events, jobs, cache, and storage follow the Protocol/Backend/Factory pattern. See [ADR-008](architecture/adrs/ADR-008-subsystem-architecture.md).
- **Claude Code skill** — run `just install-skill /path/to/my-app` to teach Claude Code how to generate entities in your project.
- **Architecture decisions** — browse `docs/architecture/adrs/` for the full set of ADRs.
