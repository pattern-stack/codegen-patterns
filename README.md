# codegen-patterns

Define entities in YAML. Generate the whole backend in one command: Drizzle tables, repositories, services, DTOs, use cases and routes, for **NestJS** or for **Hono**. The browser's code too, if you ask for it.

```bash
codegen entity new entities/contact.yaml
```

## Start an app

| Your app | Make it with | Its guide |
|---|---|---|
| **NestJS**: a module folder per entity | `codegen project init --yes --with-tsconfig` | [Start a project](docs/CONSUMER-SETUP.md#start-a-project), then [codegen on NestJS](consumer-skills/codegen/on-nest.md) |
| **Hono**: plain classes, no decorators and no container | `codegen project init --yes --with-tsconfig --wiring pattern-stack --http hono` | [codegen on Hono](consumer-skills/codegen/on-hono.md) |

The YAML is the same for both. Events, jobs, sign-in to outside accounts and syncs install on both; cache, storage and observability on NestJS only, users and workspaces (`identity`) on Hono only. Both can have [the browser's code](consumer-skills/codegen/browser.md) generated.

To work on codegen itself:

```bash
bun install                       # install deps
mise install                      # pin bun + node versions (optional, recommended)
```

## Define an Entity

```yaml
# entities/contact.yaml
entity:
  name: contact
  plural: contacts                  # the Drizzle export, db.query key, module folder — and the SQL table by default
  # table: crm_contacts            # optional: the literal SQL table name, used verbatim
  # table_prefix: crm__             # optional: overrides tables.prefix for this table ('' opts out)
  pattern: Integrated               # Integrated | Activity | Metadata | Knowledge | Base (or app-defined)

fields:
  email:
    type: string
    required: true
    max_length: 255
    index: true
  first_name:
    type: string
    required: true
  status:
    type: enum
    choices: [active, inactive]

behaviors:
  - timestamps                      # createdAt, updatedAt
  - soft_delete                     # deletedAt + automatic query filtering

relationships:
  account:
    type: belongs_to                # the FK is NOT NULL unless it says `nullable: true`
    target: account
    foreign_key: account_id

queries:
  - by: [email]
    unique: true
  - by: [account_id]
    order: created_at desc
```

## Generate

```bash
codegen entity new entities/contact.yaml     # one entity
codegen entity new --all                     # all entities
codegen entity validate                      # would `entity new` take this project? writes nothing
codegen entity list                          # see what's defined
```

Every run regenerates barrel files (`src/generated/modules.ts` and `src/generated/schema.ts`) so your `app.module.ts` never needs editing after the initial one-line wire-up.

## CLI

The CLI uses a noun-verb pattern. Running any noun alone shows its current state and suggests next steps:

```bash
codegen                          # project overview
codegen entity                   # entity summary + hints
codegen subsystem                # installed vs available
codegen project                  # config + framework detection
```

### Entity Commands

```bash
codegen entity new <yaml>        # generate from YAML
codegen entity new --all         # regenerate all entities
codegen entity new --dry-run     # preview without writing
codegen entity list              # tabular entity list
codegen entity validate          # everything `entity new` would refuse, and the cross-references
```

### Subsystem Commands

```bash
codegen subsystem install events     # domain event bus (transactional outbox)
codegen subsystem install jobs       # background job queue (pg-boss pattern)
codegen subsystem install cache      # key-value cache with TTL
codegen subsystem install storage    # file storage (local filesystem)
codegen subsystem install integration # external-system integration engine (IChangeSource + orchestrator + audit log)
codegen subsystem install bridge     # event-to-job bridge (durable async fanout via @JobHandler.triggers)
codegen subsystem install openapi-config  # OpenAPI/Swagger — Zod DTOs as /docs-json + Swagger UI. See docs/CONSUMER-SETUP.md §OpenAPI
codegen subsystem install auth       # OAuth integration auth (AuthModule + ports + state store + AuthController)
codegen subsystem install auth-integrations  # vendored integrations entity + adapters (consumes auth subsystem)
codegen subsystem list               # show installed + available

codegen events consumers <type>      # list all Tier 1/2/3 consumers of an event type
```

Each subsystem generates a protocol (interface), Drizzle backend (Postgres), memory backend (tests), and a NestJS module with `forRoot({ backend })` factory. The `openapi-config` subsystem is config-only — the runtime helpers ship with `codegen project init`.

### Project Commands

```bash
codegen project init             # scaffold a new consumer project (alias: codegen init) — then docs/CONSUMER-SETUP.md › Start a project
codegen project scan             # detect conventions → propose config
codegen project config           # view resolved config
codegen project access           # who can do what: every permission, every role, where each grant comes from
codegen project access --check   # exit 1 on a grant that names nothing, or a permission no role is granted
codegen project sync             # what streams to the browser: each feed, the tables it reads, the permission that reads it
codegen project sync --check --database-url "$DATABASE_URL"   # exit 1 when that Postgres is missing something a feed needs
```

### Studio

```bash
codegen studio                   # serve the project in the current directory
codegen studio ../demo-app       # serve a specific project
codegen studio --port 5200       # pick a port (default 5178)
```

Studio is a local web UI over the generator: the entity graph, a YAML editor
that validates before it writes, a relationship form, and Generate with live
output and a diff of what changed. It binds **127.0.0.1 by default** and has no
auth, so the bind address is doing the work — widen it deliberately, or not at
all.

State-changing requests are additionally checked against an origin allowlist:
a request whose `Origin` is present and not this server's (or a `--allow-origin`
value, or the dev Vite origin) is refused 403. That is not the same protection
as the bind — it stops a page in a browser on this machine from driving Studio,
which the bind cannot.

#### Reaching Studio from another machine

**Preferred — an SSH tunnel.** Studio stays on loopback and nothing is exposed:

```bash
ssh -L 5178:127.0.0.1:5178 <host>     # on your laptop
codegen studio                        # on the host, unchanged
# then browse http://127.0.0.1:5178 on the laptop
```

**If you must bind a reachable address** (tailnet, LAN):

```bash
codegen studio --host 10.0.0.5 --port 5178
```

It prints a warning, and it means it: the API is unauthenticated, so anyone who
can reach that address can read and write this project's YAML and run generate,
dbPush and restart in it. Only do this on a network where that set of people is
one you trust — a tailnet, not a café.

Same-origin browsing works with no further flags: the allowlist is rebuilt from
the address you bound. If the browser reaches it by **name** rather than by that
address, the `Origin` carries the name, so allow it explicitly:

```bash
codegen studio --host 10.0.0.5 --allow-origin http://box.tailnet.ts.net:5178
```

`--allow-origin` repeats, and takes exact origins only — no wildcards, no
patterns, no `*`.

The server never reimplements generation. Every operation shells the real CLI
with `--json` and parses its payload, so what Studio shows is what the CLI
does. Every client-supplied path is resolved inside the project directory:
absolute paths, `..` traversals and symlinks pointing outside are all rejected.

From a checkout, `just studio` runs the server and the UI's Vite dev server
together, and `just studio-demo` builds a real generated demo project (3
entities, a git baseline so the diff pane has something to diff against) for it
to operate on.

## What Gets Generated

**Backend** — one layout, backend, under `paths.modules_dir` (default
`<backend_src>/modules`; an entity's `context:` adds a folder):
```
modules/[{context}/]{plural}/
  {entity}.entity.ts               Drizzle table + types
  {entity}.repository.ts           Extends pattern base class
  {entity}.service.ts              Extends pattern base service
  {entity}.controller.ts           REST endpoints
  {plural}.module.ts               NestJS module
  dto/                             Create, Update, Output DTOs
  use-cases/                       FindById, List, declarative queries
```

**Frontend** (`generate.frontend: true`) — see [Frontend generation](#frontend-generation) below.

## Frontend generation

Gated entirely by `generate.frontend` (default `false`; the scanner sets it
`true` when it finds an `apps/frontend/` directory). When on, the `entity new`
post-step (and therefore `gen-all`) renders the **complete frontend tree from the
full entity set in one pass** — a TypeScript emitter (`src/emitters/frontend/`),
not hygen templates. Re-running is idempotent: every file is a complete-file
write with a `@generated` banner, no inject/anchor machinery, no overwrite
prompts (ADR-038). A Nest app gets it, and a pattern-stack app on Hono, the same files; with `http: none` there is
none. To reach your app from the browser:
[the codegen skill](consumer-skills/codegen/browser.md#from-the-browser-to-the-app).

Output lands under `locations.frontendGenerated` (default
`apps/frontend/src/generated/`):

```
generated/
  index.ts                 whole-set barrel (+ version-pairing comment)
  config.ts                per-entity sync modes
  rows/<entity>.ts         row types, printed from the YAML (types only)
  query-client.ts          shared TanStack QueryClient
  api/<entity>.ts          REST client → the entity's REST routes
  workspace.ts             names the workspace on a request — only with identity:
  collections/<entity>.ts  createCollection, branched on the entity's sync mode
  entities/<entity>.ts     createEntityHooks({ collection, api }) wiring
  store/index.ts           createStore over the full set (+ resolvers, lookups)
  fields/<entity>.ts       field metadata (FieldMeta, <entity>Fields, <entity>Metadata with context/surface)
  providers.ts             providers catalog — only when definitions/providers/ exists
```

The row types are generated too (`rows/`), and dates arrive as `Date`s; the app writes no type and no schema for the
browser. Which type each hook and call hands out, and how dates are read, is in the
[codegen skill](consumer-skills/codegen/browser.md#rows-and-dates). The one module the app supplies is the auth module
(`locations.frontendCollectionsAuth`).

The hook/mutation/store/provider logic is consumed from
`@pattern-stack/frontend-patterns` (`createEntityHooks`, `createStore`) — the
generated files are thin wiring. **The consumer's frontend installs that package
plus the paired TanStack libraries.** `project init` adds them to
`apps/frontend/package.json` when `generate.frontend: true`; when no frontend
package.json exists it prints the list to install. `@pattern-stack/codegen`
itself gains no runtime dependency.

The versions are in one table, [`src/emitters/frontend/deps.ts`](src/emitters/frontend/deps.ts),
and in the comment at the top of the generated `index.ts`. The `@tanstack/*db*`
packages are pinned exactly and move together, and the `overrides` entry beside
them is needed. `project init` rewrites those to the table; any other dependency
you already have is left as it is.

### `frontend:` config block

All knobs are inert unless `generate.frontend: true`. Defaults shown; the block
is optional (fully defaulted when absent):

```yaml
frontend:
  auth:
    function: getAuthorizationHeader   # auth-header fn; null DISABLES the header
  sync:
    mode: api                # what an entity with no `sync:` of its own does (api | electric)
    apiBaseUrlImport: null   # when set, import API_BASE_URL from it as baseURL
    apiUrl: /api             # where the app answers, when no apiBaseUrlImport: REST and feeds alike
  fields:
    textareaThreshold: 500  # string→textarea cutoff (strict >); null DISABLES
```

`null`-disables convention: an **absent** `auth.function` defaults to
`getAuthorizationHeader`; an **explicit `null`** disables it entirely (no header
lines emitted). Likewise `fields.textareaThreshold: null` disables the string→textarea
heuristic entirely (bounded strings always render as `text` unless the author sets
`ui_type: textarea`).

### How an entity's rows reach the browser (`entity.sync`)

One key says it, inside the `entity:` block (sibling to `surface:`/`context:`):

```yaml
entity:
  name: task
  plural: tasks
  sync: electric                              # a feed: Electric streams the rows, and every one is loaded
  # sync: { mode: electric, load: on_demand } # a feed whose rows are loaded as screens ask for them
  # sync: api                                 # requested over HTTP, as usual
```

`api` wires `queryCollectionOptions` (REST via TanStack Query); `electric` wires a live collection that asks your
app for its feed by name ([Live feeds through your app](docs/consumer/sync-gateway.md)), once the page has said who is
signed in (`<Session of={…}>` or `setSession`). An entity with no `sync:` takes `frontend.sync.mode` in a project that emits a
frontend, and is `api` in one that does not. **That mode is `api` until you write `electric`:** nothing is a live feed until
the project, or an entity, says so, and `entity new` names each one that is. An entity with `load: on_demand`, and its whole family,
is read over REST in the browser for now, and `entity new` says so. `offline` (Electric + Dexie) is deferred — the schema rejects it.

An entity that says `sync: electric`, or takes it from the default, and cannot be a feed stops `entity new` before it
writes anything:

- its rows belong to one person (`user_tracking`), or it follows such a row: a part of it, or a kind of a base that has it;
- it says `api: false`. (With no `sync:` of its own it just has no feed);
- the project's database is not Postgres.

The message lists every entity to write `sync: api` on. It is often more than the one refused: a base and its kinds sync
the same way, and in the browser an entity that syncs may only refer to ones that do.

An `api: false` entity is not in the frontend at all, in either mode: no collection, no hooks, and an edge to it is
dropped with a warning.

A junction has no `sync:` key. Its links are a feed exactly when both the entities it joins are, whatever
`frontend.sync.mode` says: each person gets the links whose two ends they may both read. `sync: api` on an entity keeps its
links out with it.

### What Electric needs from the database (`sync/electric.sql`)

When an entity syncs, `entity new` writes `<generated>/sync/electric.sql`; when none does, it removes it. Apply it after
your migrations, each time they run. It can be run again safely:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/generated/sync/electric.sql
```

It makes the login Electric connects as (`electric_user`), and gives every table a feed reads a full replica identity, a
`SELECT` grant and a place in Electric's publication. **A person sets the login's password**, once, and gives the login
to Electric alone: it can follow the changes of every table. `codegen project sync` prints the feeds, and
`--check --database-url` fails on what a database is missing for them, and on a table that is published, or that login may
read, and no feed does. The file ends by taking back this project's own tables that no feed reads any more, so apply it again
when an entity stops being a feed.

**Read [Streaming rows to the browser](docs/consumer/sync.md)** for the login, running Electric, and what the check tells.

Cross-entity FK names (file, plural, class, collection var) are resolved against
the **target entity's own YAML** via the registry — never re-pluralized from a
string at emit time (so an explicit `plural:` like `person`→`persons` is honored
by every consumer).

### Providers catalog (`providers.ts`)

Providers are gen-time knowledge (`definitions/providers/<slug>.yaml`,
RFC-0001) — the provider set changes only when code deploys — so the frontend
catalog is **emitted, not queried**. When the project has provider definitions,
the emitter renders `generated/providers.ts`:

- `PROVIDERS` — every provider, flat (active + planned), slug-sorted:
  `{ provider, name, planned, surfaces, blurb?, hint? }`. Join live rows on
  `provider` (the canonical slug, e.g. `Connection.provider`).
- `PROVIDER_CATALOG` — grouped into `frontend.catalog.categories` (config
  order) via each provider's `display.category`. Uncategorized providers
  appear only in `PROVIDERS`.

Two provider-YAML additions feed it:

```yaml
# definitions/providers/google.yaml (active — full definition)
slug: google
display_name: Google Workspace
display:
  category: google-workspace     # joins frontend.catalog.categories[].id
  hint: connect                  # optional sub-line on an unconnected tile
surfaces: [calendar, mail, transcript]
auth: { ... }                    # required for active providers
client: { ... }

# definitions/providers/github.yaml (planned — roadmap stub)
slug: github
display_name: GitHub
status: planned                  # catalog tile only; NO backend emission,
display:                         # no auth/client required, surface + import
  category: source-control       # cross-checks skipped
surfaces: [source_control]
```

```yaml
# codegen.config.yaml — the ordered display groups
frontend:
  catalog:
    categories:
      - id: source-control
        name: Source Control & Issues
        blurb: Repositories, pull requests, issues, and project planning
```

When the integration for a `planned` provider lands, flip it to `status:
active` (or drop the key) and add `auth`/`client` — the definitions tree is
the integration roadmap.

## Integration Codegen (provider/adapter + assembly + read primitive)

When an entity carries a `surface:` tag and `definitions/providers/*.yaml` exist,
re-running `codegen entity new` emits the **full** integration layer for each
`(surface, provider, entity)` — not just the read side. The author fills only the
irreducible vendor seam: the `enumerate` / `hydrate` / `toCanonical` read methods
and any non-generic sink write logic.

With `runtime: vendored`, run `codegen subsystem install integration` first: the adapters import its files, and
`entity new` refuses a provider that serves a surface without them.

**Read side** (provider/adapter — RFC-0001):
```
integrations/providers/<provider>/      Auth strategy + client (provider module)
integrations/<surface>/adapters/<provider>/  Adapter scaffold: changeSources container
integrations/<surface>/<surface>-adapters.module.ts  Aggregator → <SURFACE>_ENTITY_SOURCES registry
integrations/<surface>/types.generated.ts            Typed views
```

The adapter *contributes* `changeSources` (per-entity, keyed by entity name); the
aggregator folds every provider's contributions into the entity-keyed
`<SURFACE>_ENTITY_SOURCES` registry consumers read at runtime.

**Read primitive** (RFC-0003): for interaction surfaces (mail / calendar /
transcript) each `changeSources` entry is emitted as an emit-once
`IncrementalReadBase<Canonical<Entity>, ResolvedFilter[]>` subclass — the
enumerate/hydrate read capability (`@pattern-stack/codegen/subsystems`). The base
owns streaming, **filter-before-hydrate**, bounded-concurrency hydration, and
per-ref cursor emission, so the buffer-all/serial/run-final-cursor regression is
structurally unwritable; the author fills only `enumerate` / `hydrate` /
`toCanonical`.

**Write/run side** (assembly — RFC-0002):
```
integrations/<surface>/modules/<provider>/<entity>-integration.module.ts  @generated per-entity assembly
integrations/<surface>/sinks/<entity>.sink.ts            emit-once default sink scaffold
integrations/<surface>/<surface>-integration.module.ts   @generated aggregator
integrations/<surface>/<surface>-integration.tokens.ts   @generated use-case tokens
```

Each per-entity module binds `INTEGRATION_CHANGE_SOURCE`
(= `adapter.changeSources['<entity>']`) + `INTEGRATION_SINK`, provides a local
`ExecuteIntegrationUseCase`, and exports a uniquely-tokened handle
(`<ENTITY>_INTEGRATION_USE_CASE__<PROVIDER>`) a trigger grabs to run a sync. The
default sink scaffolds over the entity's generated `Integrated` repository
(`pattern: Integrated` only); the author overrides any non-generic write logic.

## Entity Families

Families provide pre-built base classes with domain-specific query patterns:

| Family | When to Use | Key Methods |
|--------|-------------|-------------|
| `integrated` | externally-integrated entities (contacts, accounts) | `findByExternalId`, `findManyByExternalIds`, `integrationUpsert` |
| `activity` | Time-based events (emails, calls, meetings) | `findByDateRange`, `findRecentByOpportunityId` |
| `metadata` | Key-value data (tags, custom fields) | `findByEntityIdAndType`, `upsertMany` |
| `knowledge` | Vector-searchable content | Stub (needs pgvector) |
| *(none)* | Generic CRUD | Base repository + service only |

## Pattern Composition — spine + capabilities (ADR-041)

An entity composes **one inheritable spine** (a domain pattern: `Base`, `Integrated`,
`Activity`, … or an app-defined one) plus any number of **capabilities**
(`kind: 'capability'` patterns), because TypeScript allows exactly one base class:

```yaml
entity:
  patterns: [Actor, Integrated]                  # spine found by contribution, not position
  config:
    Actor: { kind: group, members: contacts }    # per-capability config
```

- The spine is whichever declared domain pattern contributes a repository/service class —
  **wherever it appears in the list**. Reordering `patterns:` never changes the emitted base.
  Declaring **two** inheritable bases (e.g. `[Integrated, Activity]`) is a hard error: express one
  of them as a capability.
- Capabilities layer as TypeScript mixins on the **repository**. Declaration order is nesting
  order, rightmost outermost. Two or more stack into a generated
  `<entity>.composed-base.ts`; exactly one is wrapped inline.
- A capability's `forwarderMethods` (`[{ name: 'findByRole', action: 'read' }]`) are emitted as typed pass-throughs on
  the **service**, each gated by the built-in action it names (`meeting.read`), and
  are checked for name collisions against each other, the `queries:` methods and the
  FK-traversal finders **at generation time**.
- A capability's `config:` block lands on the generated repository as a property its mixin
  declares (`<camelName>Config` by default), emitted `override readonly`.
- A pattern name is unique across library and app patterns: an app pattern that reuses a library
  name (`Actor`, `Integrated`, …) is refused at load, never a silent override.

Write a capability mixin against `@pattern-stack/codegen/runtime/base-classes/capability-mixin`
(`@shared/base-classes/capability-mixin` in vendored mode) — it ships the constructor constraint
and the `EntityOf` / `TableOf` helpers that keep a capability method's signature concrete through
the chain. A mixin compiled with declarations annotates its return type as
`TBase & CapabilityCtor<Surface>` (an interface of its public members): TypeScript cannot emit the
anonymous class type of a mixin over a repository's `protected` members.

## Roles — named edges to actor entities (`roles:`)

A communication-style entity (meeting, email, message) declares who participates, in what capacity, as a
top-level `roles:` block — a sibling of `relationships:`:

```yaml
entity:
  name: meeting
  patterns: [Activity, Communication]          # roles: requires the Communication capability
roles:
  host:      { target: contact, cardinality: one,  column: host_contact_id }   # column optional
  attendees: { target: contact, cardinality: many, via: meeting_contact }      # via: required for many
  about:     { target: account, cardinality: one }                              # FK: about_account_id
```

- **`cardinality: one`** is a `belongs_to` with a name: it emits an FK column (`column:`, else
  `<role>_<target>_id`), NOT NULL unless the role says `nullable: true`, its `.references(..., { onDelete })`
  (`on_delete:`, default `restrict`) and an index by default. Declare the FK column in `fields:` as well to control
  `nullable` / `index` explicitly. The relation key —
  and the generated service method — is the **role name** (`host()`, `about()`), so two roles may point at the
  same entity.
- **`cardinality: many`** names the junction that owns the edge (`via:` must be `<entity>_<target>` or
  `<target>_<entity>`, and exist in `junctions/`). It emits nothing itself.
- Every `target` must declare the **`Actor`** capability in its `patterns:`; an entity with `roles:` must declare
  **`Communication`**, and vice versa. Both are library capabilities (ADR-041.1).

### `Communication` and `Actor`

`Communication` has no `config:` — its configuration is the `roles:` block, which codegen resolves (FK columns,
the junction's scope) into `communicationConfig` on the repository. It adds, on the repository and forwarded on
the service:

- `findByRole(role, actorId)` — `role` typed to the declared role names; the rows in which `actorId` occupies `role` (`findByRole('attendees', contactId)` →
  the meetings that contact attended). One statement; a many-role is an `EXISTS` over the junction.
- `participants(id)` — `{ role, target, id }[]` for every role of one row, ids only (hydrate through relations),
  one `UNION ALL`.

`Actor` says what kind of actor an entity is:

```yaml
entity:
  name: account
  patterns: [Actor]
  config:
    Actor: { kind: group, members: contacts }    # or { kind: individual }; config is required
relationships:
  contacts: { type: has_many, target: contact, foreign_key: account_id }   # what members: names
```

Its repository gains `memberPredicate(actorId)` — "this row is, or contains, `actorId`" as a row filter over its
own table, `(table) => SQL` (identity for an individual; for a group, an `EXISTS` over the member table, correlated on
the handle it is given): e.g. `accounts.list({ where: accounts.memberPredicate(contactId) })`. It is not forwarded to
the service. (Revised 2026-11-11, READ-1: it returned a pre-rendered `SQL` before; on the relational path that names a
table the builder aliased away.)

Every one of these reads runs through the repository's scoped read path — tenant scope and soft-delete apply
exactly as they do to `findById`; none takes a scope parameter.

Role errors fail `entity new` for the offending entity (a role's target lives in another file, so the CLI checks
them before generating) and are reported by `entity validate`.

## Declarative Queries

The `queries:` block generates typed repository methods, use case classes, and module registration:

```yaml
queries:
  - by: [email]              # → FindContactByEmailUseCase (unique)
    unique: true
  - by: [account_id]         # → FindContactByAccountIdUseCase (ordered)
    order: created_at desc
  - by: [user_id, status]    # → FindContactByUserIdAndStatusUseCase (compound)
```

## Integration Detection (`detection:` block)

Entities that participate in the integration subsystem may declare a `detection:` block describing how upstream changes are detected. The block is parsed by the canonical `DetectionConfigSchema` shipped from `runtime/subsystems/integration` — primitives (`PollChangeSource<T>`, `WebhookChangeSource<T>`) and the per-entity factory module emitted by codegen consume the same parsed shape, so YAML and runtime stay in lockstep (ADR-033, epic #226).

```yaml
detection:
  mode: poll                       # poll | webhook
  poll:
    cursor:
      kind: systemModstamp         # systemModstamp | replayId | timestamp | eventId
      field: SystemModstamp
    provenance: poll               # 'poll' (default) or 'cdc' for Stripe-style event endpoints
  mapping:
    - source: Name
      target: name
    - source: Amount
      target: amount
      transform: decimal-string    # opt-in tag adapters interpret
  filters:                         # flat AND of resolved triples
    - field: IsDeleted
      op: eq                       # eq | neq | in | nin | gt | gte | lt | lte
      value: false
```

`webhook` mode requires a `webhook.eventIdField` naming the column on the consumer-owned inbound staging row that populates `Change<T>.dedupKey`. The block is optional and additive — entities without a `detection:` block are unaffected. Codegen emission of the per-entity factory module lands in #226-7; this PR validates the schema only.

## Configuration

`codegen.config.yaml` in your project root:

Editors complete and check it from the shipped JSON Schema: put
`# yaml-language-server: $schema=./node_modules/@pattern-stack/codegen/src/schema/codegen-config.schema.json` on its
first line (`docs/CONSUMER-SETUP.md` › Editor completion).

Definition directories (`entities`, `events_dir`) are discovered
recursively — a flat `entities/contact.yaml` and a domain-foldered
`entities/crm/contact.yaml` are both picked up. Group definitions into
per-domain subfolders freely; codegen walks the whole tree.

```yaml
paths:
  backend_src: src
  entities: entities               # the one key for the entity YAML directory (default entities/)
  events_dir: events
  generated: src/generated

generate:
  frontend: false                # default false; scanner detects apps/frontend/
  semantic: false                # default false; emit src/generated/semantic/ (declared AggregateModel) —
                                 # true needs the optional peer @pattern-stack/query-surface installed
  trpc: false                    # default false; a tRPC router over the commands, mounted at /trpc. Needs
                                 # target { wiring: pattern-stack, http: hono } and @trpc/server
  mcp: false                     # default false; an MCP server over the commands, mounted at /mcp. Needs the same
                                 # target and @modelcontextprotocol/server (docs/consumer/mcp.md)

tenancy:
  column: tenant_id              # default; the column `tenant_scoped` entities scope on. An entity's own
                                 # `tenant_scoped: { column: organization_id }` overrides it; a column the entity
                                 # already declares (field or belongs_to FK) is adopted, not emitted twice

tables:
  prefix: ''                     # default; prepended to every entity / junction SQL table without its own
                                 # `table:` (verbatim) or `table_prefix:`. Only the SQL name changes —
                                 # the Drizzle export, db.query key and module folder stay on `plural`

target:                          # the data layer, as a (database, orm) pair. Supported pairs: `{ database: postgres, orm: drizzle }`, `{ database: sqlite, orm: drizzle }` (storage layer only)
  database: postgres             # default
  orm: drizzle                   # default. An unsupported pair is an error naming the supported ones (ADR-047)

behaviors:
  timezone: true                 # default; `false` emits the timestamps / soft_delete columns as
                                 # `timestamp without time zone` (a host's naive UTC columns). A behavior's
                                 # own `options: { timezone }` in an entity's `behaviors:` overrides it

access:                          # who can do what (ADR-049). Without it no role is declared and nothing is granted
  default_role: member           # the role of an actor whose way in names none; absent, such an actor holds nothing
  role_source: config            # default; where the running app reads roles from: this block. The only one today
  grant_sets:
    do_the_work:
      about: Read and change everything in the work context.
      grants:
        - { context: work, actions: [read, create, update, delete] }
  roles:
    member:
      about: Does the work.
      grants: [do_the_work]      # a grant set's name, or a line: { entity | context, actions }
    admin:
      about: Runs the app.
      includes: [member]         # the one inheritance; only roles have it
      grants: [{ entity: invoice, actions: [delete] }]
  nobody: [image.delete]         # permissions granted to no role, on purpose (no role may remove an image)

contexts:
  work:
    grant_children_automatically: true   # default false. true: a grant may name the context, and it covers
                                         # every entity that says `context: work`, including ones added later

# frontend:                      # inert unless generate.frontend: true
#   ...                          # see "Frontend generation" above for the full block
```

### Access (`access:`, `contexts:`)

A permission is `<entity>.<action>`. The actions are `read`, `create`, `update`, `delete` for the operations an entity
generates, plus any the entity declares (`permissions: [reassign]` gives `task.reassign`). A `generate: { writes:
false }` entity has no write use cases, and its service has no write, so it has only `read` unless a generated write
still checks it: the writes of a part it owns check its `update`; a junction's attach, detach and set-primary on it
check its `update`; a writable base that does not grant its kinds checks a kind's `update` and `delete`; the service of
a custom-field value table (`eav_value_table: true`) keeps the one write that checks its `create` and `update`. A part has no
permission of its own: reading it checks its owner's `read`, writing it its owner's `update`. (It may take `create`,
`update` or `delete` back by naming it. `read` too, when it is a version or a log (`insert_only`): any other part is
read with its owner's permission.) A role is granted permissions in
`access:`; grants only add, and a grant that names something that does not exist is an error. A grant on a context
covers exactly the entities that say `context: <name>`; a grant on a base covers its kinds unless the base says
`access: { grant_children_automatically: false }`. Where a role can hold the base's permission and not the kind's (that flag, a kind in another
context, a kind or a base that is a part), each of the base's operations that reaches a kind's row
(a delete, an update, `findKindById`, `listKind`, …) also checks that kind's permission on a row of that kind. Every
permission is granted to a role or listed under `nobody`. **Otherwise `entity new` stops before it writes a file, and
prints the lines to paste, with where they go**; an app with no `access:` block gets a whole one. (Upgrading an app:
[what it has to change](docs/CONSUMER-SETUP.md#to-the-release-where-every-permission-is-somebodys-access-2c-1). One change shows
only when it runs: a sync that writes to a base now fails on a record whose kind has a table of its own.) `codegen project access`
prints the resolved table, where each grant comes from, and what a read also shows: the check is on the entity that is
asked for, so whoever may read invoices sees the account an invoice refers to, and what `api.includes` allows; `entity new` writes it to `<generated>/ACCESS.md` and the catalog to `<generated>/permissions.ts`
(`Permission`, `Role`, `ROLE_GRANTS`). `docs/specs/ACCESS-1.md` has every rule.

**Every public method of a generated service starts by asking for its permission**: a 401 with nobody signed in, a 403 that
names the permission when their roles don't grant it. Your own methods ask when you write it (`docs/specs/ACCESS-2c-2.md`):

```ts
const access = new Access<Permission>();   // runtime/access; Permission from <generated>/permissions.ts
access.require('task.reassign');           // 401 when nobody is signed in, 403 when their roles don't grant it
if (access.allows('task.delete')) { … }
```

What an actor may do is resolved once, where the request finds out who is asking, and travels with the request. That happens
for you, before any route: on Hono the requester port says who and with which `roles`, on Nest your `IUserContext` does, and the
app's access step turns the roles into grants. With nobody signed in every generated way in answers 401, and an app that binds
neither [doesn't start](docs/CONSUMER-SETUP.md#an-app-nobody-can-sign-in-to). A route of your own still runs, as nobody, who holds nothing. `roles: []` on a user is somebody with no
role, who holds nothing; leaving `roles` out says the way in names none, and gives `default_role`. A job, an event handler and an integration run act as the
app itself, with what the role `system` grants. In your own script or test harness, call `app.system('access').runAs(…)`, or
inject `ACCESS` under Nest ([who runs what](docs/CONSUMER-SETUP.md#who-your-code-runs-as)).

The `frontend:` block (auth, sync, catalog, fields) is documented under
[Frontend generation](#frontend-generation). Auto-detect your project's
conventions with `codegen project scan`.

The file is validated strictly on every command: an unknown or removed key
(`paths.entitis`, the deleted `paths.entities_dir` or `generate.architecture`) is an error naming the key,
never a silently applied default. Every `paths.*` key has one default, declared
in the schema (`backend_src: src`; `generated`, `modules_dir` and
`orchestration_src` derive from `backend_src`, as does the `patterns:` glob), and
`project init` / `subsystem install` / every emitter honour a config written
before them. There is no `paths.subsystems`: the subsystem runtime lives at
`<backend_src>/shared/subsystems`. The full block list and the
defaults table are in [docs/CONSUMER-SETUP.md](docs/CONSUMER-SETUP.md#codegenconfigyaml).

## Using in Your Project

See [docs/CONSUMER-SETUP.md](docs/CONSUMER-SETUP.md) for the full consumer contract: tsconfig path aliases, `DatabaseModule` scaffold, runtime shims, and the one-time `app.module.ts` wire-up.

See [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md) for a walkthrough of entity YAML authoring.

## Project Layout

```
src/                        Generator source code
  cli/                      Clipanion CLI (noun-verb architecture)
  emitters/                 TypeScript emitters (integration, frontend — ADR-038)
  analyzer/                 Graph building, consistency checking
  parser/                   YAML loading, cross-reference resolution
  scanner/                  Project pattern detection
  schema/                   Zod validation schemas
  behaviors/                Shared behaviors (timestamps, soft-delete)
  config/                   Config loader, paths, naming
  formatters/               Console, JSON, markdown output
  __tests__/                Unit tests (mirrors src/ structure)
runtime/                    Code shipped into consumer projects
  base-classes/             BaseRepository, BaseService, pattern bases
  subsystems/               Events, Jobs, Cache, Storage
templates/                  Hygen EJS templates (backend pipelines)
test/                       Baseline snapshots, scaffold integration, smoke test
docs/                       ADRs, consumer setup, getting started
```

## License

MIT
