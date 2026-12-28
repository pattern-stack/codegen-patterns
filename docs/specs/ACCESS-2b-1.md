# ACCESS-2b-1 — work nobody started runs as `system`, in the right tenant

**Status:** built, 23 December 2026. What is below is what was built.
**Depends on:** ADR-049 §4 and §5, ACCESS-2a (`withGrants`, `grantedLevels`, `systemActor`), CURSOR-1
(`nonRetryable`), ADR-042 (a tenant's three states)
**Builds on:** JOBS-3 and J-1 (the run scope), S-1 and S-3 (the events and integration systems), ID-1 (the requester system)
**Next:** ACCESS-2b-2 (a request is somebody or nobody), ACCESS-2c (every service checks, and coverage becomes an error)

## What this step does

ACCESS-2a gave a requester its grants in one place, on Hono requests only. This step gives them to work that no request
started: a job, an event handler, an integration run, and an agent or a script acting for a person. Each runs as an
actor whose grants are resolved, in the tenant of the work.

**It changes who is asking, not who may.** In this step no generated code checks a permission (ACCESS-2c-2 has it do so), and no HTTP answer changes. HTTP is
ACCESS-2b-2.

## Before this step

| Way in | What happened | Where |
|---|---|---|
| A job's code, a start's `admit`, a signal's `accept` | The `system` actor in the run's tenant, with no grants | `jobs/tenant-run-scope.ts` |
| An event handler, and a bridge trigger's `when` / `map` | No requester on the Drizzle and Redis buses. **On the memory bus, whoever published the event** | the three buses' `dispatch`; `processBatch` |
| An integration run | No requester of its own: none from a script, the caller's inside a request or a job | `integration/integration-runner.ts`: `execute` |
| `requesterFor` (identity: a job or an agent acting for a person) | A requester with roles and no grants, for the caller to finish | `identity/requester-resolver.ts` |
| Identity's own membership lookup | No requester | the requester system's `lookup` |
| A CLI, `main.ts`'s `run(app)`, a cron | Nothing. The docs say to build a requester and call `withRequester` | `runtime/requester.ts`'s header |

Tried on the code before it:

- A job started by someone who named no workspace, by nobody, or by an event with no tenant ran in tenant `null`: the
  rows that belong to no tenant. Its reads came back empty and its writes belonged to nobody, and nothing said so.
- A step that threw `ForbiddenError` ran three times.

## One function: `runAs`

`GrantResolver` (the `access` system; `ACCESS` under Nest) gains the call:

```ts
export interface GrantResolver {
  withGrants(requester: RequesterContext): Promise<RequesterContext>;
  /** Run `fn` as this requester, with what its roles grant. */
  runAs<T>(requester: RequesterContext, fn: () => PromiseLike<T> | T): Promise<T>;
  /** Whether any entity's rows belong to a tenant. Generation knows. */
  readonly tenants: boolean;
}
```

`runAs` is `withRequester(await withGrants(requester), fn)`, written once.

| The code is | It runs as | The author writes |
|---|---|---|
| A job step, an event handler, an integration run | `system`, in the tenant of the work | nothing |
| A cron, a script, a one-off, a webhook once it is verified | Nobody has said | `access.runAs(systemActor(tenantId), fn)` |
| A CLI, an MCP host over stdio, an agent, a job step acting for a person; with identity | That person, if they belong to the workspace | `app.system('requester').runAs({ principalId, workspaceId }, fn)` |
| The same, without identity | Who the author says | `access.runAs({ userId, tenantId, roles }, fn)` |

`access` is `app.system('access')`, or `@Inject(ACCESS)` under Nest. This table is in `CONSUMER-SETUP.md` ("Who your code
runs as"), and the README points at it; ACCESS-2b-2 adds the rows for requests.

**Only the app's own work holds `system`.** Otherwise a sign-in that passes a token's role names through hands `system`'s
grants to anyone whose token says it, and one that passes its `kind` through does the same. `withGrants` grants that role
only to an actor `systemActor` made: it carries a mark, a symbol nothing outside that file can name, which a copy in code
keeps and a requester built from a token, or sent and read back, doesn't have (`isTheAppItself`). `kind` is a label. For
anybody else the role grants nothing, and is logged once:

```
[access] the role 'system' is the app's own work's, so it grants nothing to anybody who signs in. Take it out of the
requester's roles; the app's own work runs as systemActor(tenantId).
```

An `access:` block whose `default_role` is `system` is a `reference` error, which stops `entity new`.

**A job does what `system` may do, whoever started it.** So whoever may start it is decided by the service method that
starts it, before the start. The jobs skill says so.

## A tenant has three states, and a run keeps all three

ADR-042: a string is that tenant; `null` is the partition of rows that belong to no tenant; **absent** means nobody said,
and a tenant-scoped repository throws, naming itself. `systemActor` takes all three, and `undefined` leaves the key out.

A run's tenant is a required string (`@pattern-stack/jobs`), so the two that aren't a tenant need a word each. The engine
has one, `SYSTEM_TENANT` (`'__system__'`), and `tenantRunScope` alone knew it meant `null`. A step hands its `tenantId`
on, as the integration skill's own poll job does, and there the word was read as a tenant's id.

- `tenant-context.ts` holds the two words: `'__system__'` is `null`, and a new one, `NO_TENANT` (`'__no_tenant__'`), is
  absent. One function reads them, `tenantOf`, and **`withRequester` applies it, the one door into the context**. So a step
  may hand its own `tenantId` to `runAs`, `withTenantScope` or identity's `runAs`, and no repository sees a word where a
  tenant's id belongs. Code that stores a tenant itself calls it too: the integration run's log, the bridge's ledger, and
  an event's tenant (`eventTenant`), where a step that hands on a run with none is refused as a publish with none is. The
  engine is not touched: to it, both are strings. **A request can't say either**: `resolveRequester` answers it with
  `bad-workspace`, because a port that copies a header unchecked would otherwise put whoever sends one among the rows that
  belong to nobody. A test holds the first word equal to the package's.
- **One rule for a start**, `runTenant` (`jobs/run-tenant.ts`), in place of the two copies of `tenantOf`:

| The caller's `tenantId` | The run's tenant |
|---|---|
| A tenant, or `null` | That. `null` is a value a caller can say |
| Left out, inside a requester that has one (a tenant, or `null`) | The requester's, as today |
| Left out, with **nobody signed in** (no requester, or one that names nobody) | **Refused, in every app**, naming the job |
| Left out, by somebody who has none; the app has **no** tenant-scoped entity | `SYSTEM_TENANT`, as today: there is nothing to say |
| Left out, by somebody who has none; the app **has** one | **Refused, naming the job** |

```
job 'invoice.follow_up' was started with no tenant, and whoever is asking names none here. This app's rows belong to
tenants, so say whose work it is: start(…, { tenantId }), or { tenantId: null } for rows that belong to none
(only an entity with 'tenant_scoped: { nullable: true }' has any).
```

**A job started by nobody is refused unless the start names the tenant** (ruled by the project's lead, 23 December). A run
does what `system` may do, whoever started it. So a public route that started one handed a stranger the app's own rights,
and nothing in the code said so. Naming the tenant is the code saying it:

```
job 'invoice.follow_up' was started with nobody signed in. It runs as the app itself, with what the role 'system' may do,
so a start that nobody signed in for has to say that it means to, by naming the tenant it works in: start(…, { tenantId }),
or start(…, { tenantId: null }) for rows that belong to none (only an entity with 'tenant_scoped: { nullable: true }' has any).
```

- "Nobody" is `namesNobody`, the rule `require` answers 401 by: no requester, or one with no user and no role. An API key
  with a role and no person is somebody, on both targets since ACCESS-2b-2. **A tenant that nobody carries doesn't count**: a step in front of a public route
  took it from the request (its host, say), and nobody who wrote the start said it.
- Both starters, and `publishAndStart` through them: the refusal rolls back the event it was starting beside.
- **What nobody asked for goes on.** A schedule is an event, and an event's trigger is started by the bridge, which always
  names a tenant: the event's, or `NO_TENANT`. That holds for an event an anonymous request's write published, too. A step,
  a handler and a sync start jobs as the app's own actor, who is somebody.
- It is the app's mistake, so a request that ends in it is a 500 and is logged, and never the visitor's 400.
- One function, `tenantOfStart` (`tenant-context.ts`), and one error, `StartedByNobodyError`: a sync's start has the same rule
  ("Integration runs", below).

`access.tenants` is that fact, for somebody who names no tenant. Generation prints it beside the grants: in `modules.ts`
(`AccessModule.forRoot({ …, tenants: true })`) and in `access-system.ts`. It is `isTenantScoped` over the entity set, the
rule everything else uses. An app without a tenant-scoped entity goes on handling events without a word, and starting jobs
for whoever is signed in.

`publishAndStart` turned a missing `tenantId` into `null`. It passes on what it was given, so the same rule holds, and the
bridge's ledger names the run's own tenant, the one the start resolved.

**What moving to the second word costs, once.** In an app with tenants, a run started by a schedule, or by an event that
names no tenant, was filed under `'__system__'` and now is under `'__no_tenant__'`. The engine keeps a run's dedupe key, its
window and its cached results per tenant, so on the first deploy such a job can start a second time beside an open run,
and cached results miss. The upgrade notes say it.

## Jobs

`tenantRunScope` stops being a constant:

```ts
export const tenantRunScope = (access: GrantResolver): RunScope => (target, fn) => access.runAs(systemActor(target.tenantId), fn);
```

| Target | How the grants step reaches it |
|---|---|
| Nest | `JobsEngineModule` provides `JOBS_RUN_SCOPE` with `useFactory: tenantRunScope`, `inject: [ACCESS]`; `JobStarter` injects `ACCESS` |
| Pattern-stack | `createJobsEngine({ access, … })`, required; the `jobs` system `uses` `access` |

The scope is entered for each advance and each chunk, so a changed role takes effect at the next one.

### A refusal is not retried, and doesn't multiply

CURSOR-1 has an error say it of itself: `nonRetryable: true`, on `UnauthorizedError`, `ForbiddenError`,
`MissingGrantsError` and `MissingTenantIdError`. So does the event bus's own missing
tenant (LAYER-3). All of them are about who is asking, which is the same on every attempt and
for every item. (A missing user isn't: a record that names no owner is that record's fault.)

- A plain step fails on its first attempt.
- **In a batch it fails the chunk at once, as `JobDefinitionError` does.** So no batch is asked twice. The engine splits a
  batch on a `NonRetryableError`, to find the item at fault. No item is at fault here: 64 items in batches of 32, all
  refused, were asked 384 times in the review's probe, and a model call before the refused write is paid for each time.
- When one item in fifty is refused for its own reason (it acts for somebody who has left), the step catches that and
  returns the item in `BatchResult.failed`, which keeps the others and the spend. The jobs skill shows it.

It is set on every `ForbiddenError`, so an adapter must not turn a provider's rate limit into one. The skill says that too.

**Codegen imports nothing new from the jobs package.** The marker and its reader, `saysNonRetryable`, are in codegen's
`runtime/errors.ts`; the engine reads the same property on its own side. No package version changes in this branch: the
next release publishes `@pattern-stack/jobs` together with codegen. Until an app has both:

| Codegen | Jobs package | A step refused | A bridge trigger whose job's `admit` is refused |
|---|---|---|---|
| New | New | Fails on its first attempt | Marked `failed`; the event is processed |
| New | 0.3.0, as published | Three attempts, then fails, as today | Marked `failed`; the event is processed |
| Old | New | Three attempts: the errors don't say it | The event rolls back and is retried at every drain, as today |
| Old | 0.3.0 | As today | As today |

Every pairing compiles and starts. The tarball gate can't show that, because it packs this checkout's own jobs package, so
a unit test holds the list of names codegen's runtime imports from it to what 0.3.0 exports.

## Events, the outbox drain and the bridge

**A bus runs an event's handlers as `systemActor(event.metadata.tenantId)`**, through `runAs`. Each of the three takes
`access` as a required constructor argument.

- **Drizzle** wraps the whole of one event: the bridge's part, in the event's transaction, then the handlers. A trigger's
  `when` and `map` are covered with no code in the bridge.
- **Memory** wraps its dispatch. A handler no longer runs as whoever published, so a test on this bus shows what Postgres
  will do. The handler still runs inside the publisher's call, and its error still fails that call.
- **Redis** wraps its dispatch. `EventsModule` loads that class through a hand-written type, so a missing argument would
  compile and then fail every message in silence. The loader's type comes from the class.

**An event that names no tenant has none, for its handler and for its job alike.** The handler runs with no tenant, so it
throws when it reads a tenant-scoped entity and otherwise works. The bridge starts the job with `NO_TENANT`, so the job
does the same. Today the handler throws and the job quietly reads the wrong rows. (In an app with no tenant-scoped entity
the run's word stays `SYSTEM_TENANT`, as today.)

Two kinds of event name none:

- **A scheduled tick.** It is nobody's. Its handler or job reads across tenants with `withAllTenants`, then acts in each
  with `withTenantScope(tenantId, fn)`; a job it starts names the tenant. The events skill shows it.
- **Any event while `events.multi_tenant` is off.** See the next section.

**A row of an entity with no tenant belongs to none, and so do its events.** Work with no tenant is new here, and with
`events.multi_tenant` on the typed bus refuses an event nobody named a tenant for. So a nightly job that creates a `rate`,
an entity that isn't tenant-scoped, would have its write rolled back, and a scheduled sync of one would keep its rows and
publish nothing. When the requester names no tenant and `repository.tenantOf(row)` is `undefined`, the event is recorded for
`null`, the null partition.

- **This changes a LAYER-3 rule**, which refused it (`docs/specs/LAYER-3.md`, "An event is in its row's tenant"). It is built
  here, because LAYER-3 alone has no work without a tenant: there such a job ran in `null` already.
- **An event about a tenant-scoped row, with no tenant named, is still refused.** For that to hold, `tenantOf` answers
  `undefined` only for an entity that has no tenant. A scoped row read without its tenant column now throws.
- A requester who has a tenant keeps it, as before. A person in no workspace, and a script with nobody asking, name none.
- One function, `aboutUntenantedRow` (`tenant-context.ts`), called by the base service and by the change emitter of an entity
  with no tenant: generation knows, and a family child has its base's. It wraps the publish alone, so who wrote the row stays
  who they are, and with the option off nothing is stamped.
- What reacts to such an event runs in `null`, among the rows that belong to no tenant. A tick's handler has no tenant.

**A trigger refused for want of a permission fails alone.** `BridgeOutboxDrainer.isTriggerFault` asks `saysNonRetryable`.
Otherwise a refused `admit` rolls the event back, and it is tried again at every drain, for good.

Nest passes `ACCESS` in `EventsModule`'s factories (`forRoot`, `forRootAsync`); the `events` system `uses` `access`.

## Integration runs

`IntegrationRunnerParts` gains `access`, and `execute` does all its work inside `runAs`: the source's reads, the sink's
writes and the change emitter. The tenant is `input.tenantId`; left out, the tenant of whoever started the run. It is
worked out once, by `systemActor`, and the run's log, its cursor and its events take that answer: a job's step hands on its
own run's `tenantId`, and neither of the two words may reach a table as if it were a tenant. A tenant that is named is used
by the run recorder and the cursor store whatever the option says, and an app with a `tenant_scoped` entity is refused with
it off (revised 27 Dec 2026). With `integration.multi_tenant`
on, a run that ends up with no tenant is refused before it is opened, as before.
`input.userId` still goes to the sink as the row's owner. A "sync now" button therefore runs as the app, not as the
person who pressed it: the run is the app's work, and its result must not depend on who asked.

**A run started with nobody signed in is refused unless `execute` is given the tenant**, or `null`: the rule a job's start
has, for the same reason, and by the same function. A webhook is a run's usual caller, and it is a public route: the sync
reads and writes as the app itself. The refusal comes before the run is opened, so it leaves no row in the log. Somebody
signed in, a key with a role, a job's step and an event's handler go on without naming one. No generated or starter code
calls `execute`; the arms an author writes do.

**A refusal stops the run, with the cursor before that record.** That is CURSOR-1 (`docs/specs/CURSOR-1.md`), which this
branch stands on, with the marker it reads.

Pattern-stack: `access` is part of the substrate the `integration` system holds, so the generated runs don't change. Nest:
`ExecuteIntegrationUseCase` injects `ACCESS`.

## Identity: `requesterFor` becomes `runAs`

Every caller of `requesterFor` has to unwrap a refusal, add the grants and enter the requester. The resolver now does it:

```ts
runAs<T>(who: { principalId: string; workspaceId?: string | null }, fn: () => PromiseLike<T> | T): Promise<T>;
```

The membership decides, as it does for a request. A refusal is thrown as `requesterError`, so a CLI prints it. In a job's
step, a stranger to the workspace, or an id that is no user, is a refusal and is not retried; an id that is no workspace is
bad input, and is retried as any other error is. `RequesterResolverDeps` gains `access`, and the `requester` system `uses` it. `resolve`, the
port HTTP calls, answers as it did.

The membership lookup itself runs as `systemActor(undefined)`, inside the resolver: finding out who somebody is is the app's
work, and has no tenant yet. ACCESS-2b-2 makes that the rule for every sign-in.

## What generation says

Two problems, warnings when this was built and errors since ACCESS-2c-1, which prints the lines that settle both (`ACCESS-2c-1.md`). `project access --check`
fails on them, and Studio shows them with no change. A project with no `access:` block gets the one message it already gets.

**An app whose own work has no role.** `project init` writes the `system` role since ACCESS-2a. An app that wrote its block
before that has jobs that hold nothing.

```
access.roles: jobs, event handlers and integration runs run as the role 'system', which is not declared, so they hold no
permission. Add it under access.roles:
    system:
      about: What jobs, integration runs and event handlers run as. No person has it.
      grants: [do_the_work]
```

One table, `RUNS_AS_SYSTEM`, read against the installed subsystems: `jobs` is "jobs", `events` is "event handlers",
`integration` is "integration runs". What the bridge starts is a job, so it has no row. `grants:` names `do_the_work` when
the project has that set; else it is `[]`, and the sentence says to grant it what they do. `systemRoleYaml` prints the
block, here and in what `project init` writes. (Since ACCESS-2c-1 it is `systemRole`, and the lines come as an edit.)

**Events that don't say whose they are.** Events are installed, an entity is tenant-scoped, and `events.multi_tenant` is
off:

```
events.multi_tenant: deal and task belong to a tenant, and this app's events don't say whose they are, so a handler or a
triggered job that reads one fails, and its event is not handled again. Set `events: { multi_tenant: true }` and re-run
`codegen subsystem install events --force`; on the Drizzle backend, migrate too: domain_events gains tenant_id.
```

Both are in `src/derived/access/own-work.ts`. `deriveProjectAccess` takes what is installed and whether events carry their
tenant as a required argument, so a reader that leaves it out does not compile.

With the option on, a generated write names its event's tenant (LAYER-3, which this branch sits on).

## Decisions

| # | Decision | Alternative | To flip |
|---|---|---|---|
| 1 | A run can say it has no tenant (`NO_TENANT`), and a scoped read in it throws | Refuse to start it. Every job a schedule triggers would then be refused in an app with tenants | One word and its row |
| 2 | A start with no tenant is refused, in an app that has tenants | Start it with none, as the bridge does. The caller is right there, so it is asked instead | One line in `runTenant` |
| 3 | "Has tenants" travels on `access` | An option on the jobs host, printed by a second generator that doesn't read the entities today | Two printed lines |
| 4 | `requesterFor` becomes `runAs`, and a refusal is thrown | Keep it returning an outcome, with grants; every caller unwraps it | One method on the resolver |
| 5 | An integration run is `system` even when a person started it | Keep the ambient requester when there is one. A sync's result then depends on who pressed the button | One condition in `execute` |
| 6 | An error says `nonRetryable: true` of itself | A list of error names in the engine's options, which a step's own `retry` replaces | One line in the engine |
| 7 | `system` grants nothing to anybody but an actor `systemActor` made | Trust a sign-in's role names, or its `kind` | One condition in `withGrants` |
| 8 | An event about a row of an entity with no tenant is recorded for `null` when nobody names one (the lead's decision) | Refuse it, as LAYER-3 did, and have every such job say `withTenantScope(null, fn)` | One line in the base service, one import in the emitter |
| 9 | A start with nobody signed in, a job's or a sync's, is refused unless it names the tenant, also in an app without tenants, and also when a boundary set a tenant without a person (ruled) | Let the tenant a boundary set count as named | One condition in `tenantOfStart` |

## Where the code disagrees with the plan

1. **"Integration runs, bridge handlers: no requester of their own."** On the memory bus a handler has one, the
   publisher's. And the bridge has no handlers since JOBS-3: its work is a job.
2. **"MCP / CLI: unchanged; the doc says the caller must supply roles."** The caller supplied more than roles: the
   membership check, the refusal and the grants. That is now a function.
3. **"In the tenant of the work"** had no way to say that the work has none.

## Gates

Each names how it fails on its own subject. During the build each new one is broken once and seen to name the thing.

**Two look for a boundary nobody thought of.**

**The tripwire**, `test/smoke/_actor-tripwire.ts`, is preloaded (`bun --preload`) into the pattern-stack smoke's processes
that run on Postgres.

- It wraps the **app's own** `pg`, at the client, so a statement in a transaction is seen too. (Wrapping the pool, or the
  copy of `pg` the harness itself loads, sees nothing of a transaction: tried.) It also makes `pool.query` await its
  client, because a pool with none free runs a waiting query from the callback of whoever releases one, so as somebody
  else.
- Every statement that names an entity's table, read from the generated `schema.ts`, must run with a requester whose
  grants were resolved. In the bridge's and the job's processes the requester must be `system`. So the person who creates
  the invoice does it in a process of its own, `publish`, and nobody is asking in the one that reacts.
- It writes to a file the harness reads after each process, because a process that is killed, or that ends with
  `process.exit(0)`, loses its exit code. A process that saw no entity statement fails too.
- Its self-test, in the same run, takes the `runAs` out of the vendored `tenant-run-scope.ts`, and it must name the read of
  `invoices` and the write of `people` in its transaction. There are no exceptions to it.

**The census**, `src/__tests__/runtime/who-starts-work.test.ts`, reads the source of `runtime/`, `examples/*/runtime/`,
`templates/`, `src/emitters/`, `src/cli/shared/` (the generators that print Nest's jobs, syncs and modules) and
`packages/jobs/src/`. Each timer; socket, notification or signal listener; `@OnEvent` and its kind; and boot hook is in one
table: either the call that sets the actor, or why it touches no entity. For Nest's generated code it is the only net. It
doesn't see a bare loop, a listener named by a constant (`.on(CHANNEL, …)`) or `@OnWorkerEvent`. It fails when one is added without a row, or to a file that has
a row for fewer; when a row's file no longer sets its actor; and when a row matches nothing. A row is satisfied by a call
anywhere in its file, so that a bus wraps both of its halves is the bus specs' to hold. Controllers, middleware and socket
handlers that act join it in ACCESS-2b-2.

| Gate | What it holds | It fails when |
|---|---|---|
| `runtime/access/grant-resolver.spec.ts`, `tenant-context.spec.ts` | `runAs`; the three tenant states; each word, through every call a step can hand its `tenantId` to; `system` named by anybody the app didn't make grants nothing, `kind: 'system'` and a copy of the actor sent as JSON included, and is logged | A word reaches a repository, or a token's `kind` is believed |
| `job-starter.spec.ts`, on both starters | Every row of the start table, with and without tenants; the refusal names the job. With nobody signed in, in three ways, a start that names no tenant is refused and one that names it goes on; a schedule's tick and an event's trigger go on, through the real bridge | A start with no tenant reads the null partition, or a stranger's start runs as `system` |
| `jobs-engine.spec.ts`, `tenant-scoping.test.ts` | In a step, a map step's source, hydrate and batch, and an `admit`: `kind: 'system'`, its roles, its grants, the run's tenant. The Nest host's scope is built over the app's `ACCESS`, and an app without it doesn't boot | The scope is built without `access` |
| `packages/jobs` tests | An error with `nonRetryable: true`: a plain step runs once, under its own `retry` too; a map step of 64 items in batches of 32 makes no more calls than it has batches, and every item is failed | A refusal retries, or splits its batch |
| `jobs-package-imports.test.ts` (new) | Every name codegen's runtime imports from `@pattern-stack/jobs` is one 0.3.0 exports | Codegen needs a release of the jobs package that isn't out |
| `event-actor.spec.ts` (new), `events-module.spec.ts` | On each of the three buses: a handler sees `system` in the event's tenant, published by a person in another; no tenant named, no tenant key. `EventsModule` boots with Redis selected and delivers a message | A bus dispatches outside `runAs`, or takes the publisher's tenant |
| `event-tenant.spec.ts` (LAYER-3's, two rows added) | On each bus, with `events.multi_tenant` on: a step's word for the null partition is stored as null; its word for none is refused, and never stored | A word is stored as an event's tenant |
| `base-service-writes.spec.ts` (LAYER-3's, extended), `change-emitter-emission-generator.test.ts` | With `events.multi_tenant` on and nobody naming a tenant: a row of an entity with none is recorded for `null`, by a job, a person in no workspace, a script and an admin over every tenant; a row that has a tenant is refused and rolled back. The generated emitter, run on the real memory bus, the same | An untenanted row's event is refused, or a scoped row's goes to nobody |
| `requester.spec.ts` | A request whose tenant is one of a run's two words is a 400 `bad-workspace` | A header copied unchecked puts its sender among the rows that belong to nobody |
| `bridge-outbox-drain-hook.spec.ts`, `event-flow.service.spec.ts` | A trigger's `map` sees the same actor as a handler; an event with no tenant starts its job with none; an `admit` refused by a permission marks the delivery `failed`, and the event is processed; the ledger names the run's own tenant | One event gives two answers, or is retried for good |
| `execute-integration.use-case.spec.ts` (the runner's spec) | The source, the sink and the change emitter see `system` in `input.tenantId`; left out, the caller's; started by a person, still `system`. A job's two words, handed on, are read, and the run's log says the same tenant. With nobody signed in, in two ways, on `IntegrationRunner` and on `ExecuteIntegrationUseCase` as Nest builds it: refused with no run opened, unless the input names a tenant or `null` | A word is read as a tenant's id, or a stranger's webhook syncs as `system` |
| `identity.test.ts` | `runAs`: grants, each refusal as its error, nothing run after one; the lookup runs as the app | A stranger's work runs, or the lookup runs as nobody |
| `derived/access/own-work.test.ts` (new), `access-config.test.ts`, `project-access.test.ts` | Both problems, each subsystem alone; no subsystem, no tenant-scoped entity, or the option on: no problem; the printed block is the one init writes; the CLI reads what is installed | |
| `barrel-generator`, `emit-composition` tests | `tenants`, printed from the entity set, on both targets | |
| `test-smoke-pattern-stack` on Postgres, with a tenant-scoped entity added | A step, a handler and a run each ask for a permission and get an answer, the step and the run in the tenant they name. A step whose event named no tenant can't read that entity; a job started with none is refused; a killed job resumes in its tenant and sees no other's rows | |

**Run on the finished code:** the unit suite, `test-jobs`, the goldens, `test-smoke-integration`, `test-integration` (with the
pattern-stack and Hono smokes on Postgres; the Hono one runs identity's `runAs`, through a check this branch adds) and the
two events tests in `test/integration`, `test-obs-integration` and `test-listen-notify-leak-integration`. All green but one
case of the first, red since long before and since put right ([OBS-LIST-1](OBS-LIST-1.md)). **Left to CI:**
`test-smoke`, `test-smoke-subsystems` (it boots the Nest hosts), `-junction`, `-frontend` and the other smokes,
`test-junction`, `test-baseline`'s typecheck, `test-integration-emit` and `test-studio`.

**What no gate runs:** Nest's jobs, events and integration hosts on Postgres. Their wiring is held by booting each module
with its memory backend, and by the census.

`access/testing.ts` gains `testAccess(options?)`, a resolver for tests, and is vendored: the repo builds a bus by hand
about sixty times, and apps' tests do too.

## Docs changed in this branch

The README and `CONSUMER-SETUP.md` (the table above; the upgrade notes: pass `access` where the app builds a bus, a runner
or an engine by hand; name the tenant of a job's start; on the memory bus a handler no longer runs as the publisher). A
dated note in ADR-049. `ACCESS-1.md`, `ACCESS-2a.md`, `ID-1.md`, `ID-1b.md`, `WAYS-1.md`, `J-1.md`, `JOBS-3.md`, `S-1.md`,
`S-3.md`, `MIGRATION-jobs-engine.md`. `CLAUDE.md`'s Access, Identity and Testing sections. The consumer skills for jobs,
events, bridge, integration, subsystems and entities.

## Left

- **For ACCESS-2b-2:** whose mistake a missing tenant is. On the memory bus a handler that throws for want of a tenant fails
  the publisher's request, and ACCESS-2a may answer that request 400, as if the person had forgotten something.
- `kind: 'agent'` on identity's `runAs`: nothing reads it. It comes with its first reader.
