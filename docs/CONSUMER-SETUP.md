# Consumer Setup

The contract a consumer project must satisfy for generated code to compile and run. If you just want to generate a first entity in this repo, read [GETTING-STARTED.md](./GETTING-STARTED.md) instead — this doc is for the second step: wiring `@pattern-stack/codegen` into a separate NestJS + Drizzle project you own.

A complete working example lives at [`codegen-pattern-demo-app/`](https://github.com/pattern-stack/codegen-pattern-demo-app) — every file referenced below has a real counterpart there.

## Who this is for

You are running `@pattern-stack/codegen` (installed as a dependency, or as the `npx @pattern-stack/codegen` binary — see [ADR-015](./adrs/ADR-015-cli-command-architecture.md)) against your own NestJS application. This doc tells you what `codegen project init` writes, what you install, and what the generated code expects of the rest of the app.

## Prerequisites

- **Bun** 1.0+ or **Node** 20+
- **NestJS** 10, on Express (`@nestjs/platform-express`)
- **Drizzle ORM** on the 1.0 line — `drizzle-orm@1.0.0-rc.5`, exactly: a peer you install (see [Drizzle in a generated project](./consumer/drizzle.md))
- **Zod 4** — `zod@^4.6.7`. The generated DTOs, the validation pipe and the OpenAPI registry are Zod 4 (ZOD-1;
  upgrading an app generated before 0.35.0: [MIGRATION-zod4.md](./MIGRATION-zod4.md))
- **TypeScript** 5+ with `"strict": true` and decorator metadata enabled
- A running Postgres you can point at with a `DATABASE_URL`

## Start a project

```bash
bun init -y                                   # or your own package.json + tsconfig.json
bun add @pattern-stack/codegen
bunx codegen project init --yes --with-tsconfig
bun add @nestjs/common@10 @nestjs/core@10 @nestjs/platform-express@10 @nestjs/swagger@7 drizzle-orm@1.0.0-rc.5 pg@8 reflect-metadata@0.2 rxjs@7 zod@4
bun add -D drizzle-kit@1.0.0-rc.5 typescript@5 @types/pg@8
# write entities/<name>.yaml, then:
bunx codegen entity new --all
bunx tsc --noEmit
DATABASE_URL=postgres://… bunx codegen project database --push   # development; rows you keep: "Migrations", below
DATABASE_URL=postgres://… bun src/main.ts
```

The two `bun add` lines are the whole install (npm / pnpm: the same packages, with `--save-exact` for the two Drizzle ones: a caret takes another build). `@nestjs/platform-express` is not a
peer of the package, but the `main.ts` init writes boots on it. `codegen project init` prints the same two lines when
it finishes. (`codegen init` is an alias of `codegen project init`.)

Every generated route answers 401 unless somebody is signed in ([Who may call a generated route](#who-may-call-a-generated-route)),
so the app doesn't start while nobody could be ([An app nobody can sign in to](#an-app-nobody-can-sign-in-to)): bind an
`IUserContext` under `AUTH_USER_CONTEXT` ([a development one is four lines](#a-sign-in-for-development)). To serve
`/docs` + `/docs-json`, set `openapi: { enabled: true }` the same way ([OpenAPI](./consumer/openapi.md)).

## Project structure expected

What `codegen project init` writes (the default `runtime: package`, `paths.backend_src: src`) and where generated
code lands:

```
<project-root>/
├── codegen.config.yaml            # generator config — starts with the editor-schema line and `target:`
├── drizzle.config.ts              # drizzle-kit config (push / generate / export), pointed at the schema barrel
├── tsconfig.json                  # merged: @shared/*, @modules/*, @generated/* aliases + decorator flags
├── entities/                      # your YAML entity definitions (input)
│   └── account.yaml
└── src/
    ├── app.module.ts              # wires DatabaseModule + OpenApiModule + GENERATED_MODULES (yours after init)
    ├── main.ts                    # Nest bootstrap + Swagger (yours after init)
    ├── schema.ts                  # one-line re-export of the generated schema barrel
    ├── shared/
    │   └── database/database.module.ts   # provides DRIZZLE (yours after init)
    ├── modules/                   # backend output: one folder per entity
    │   └── accounts/
    └── generated/                 # codegen owns this tree — don't edit
        ├── modules.ts             # GENERATED_MODULES barrel
        ├── permissions.ts         # the app's permissions and roles, and what each role is granted
        ├── schema.ts              # every table the app has: the next two, re-exported
        ├── entities-schema.ts     # the entities' and junctions' tables
        ├── subsystems-schema.ts   # the installed subsystems' tables
        ├── relations.ts           # Drizzle 1.0 relations manifest
        └── app-config.ts          # boot values from codegen.config.yaml (openapi, auth, jobs)
```

Codegen owns `<paths.generated>/*` (default `src/generated/`) and the per-entity `src/modules/<plural>/` trees.
Init writes the other files once and never overwrites them without `--force`; after that they are yours.

In `runtime: package` the generated code and these files import the runtime from the package
(`@pattern-stack/codegen/runtime/...`, `@pattern-stack/codegen/subsystems`), so nothing is copied into your tree.
`runtime: vendored` (`project init --runtime vendored`) instead copies the runtime into `src/shared/` and imports it
through `@shared/*` — see [`src/shared/` vendored runtime files](#srcshared-vendored-runtime-files-runtime-vendored).

## tsconfig path aliases

Generated code imports its own trees through `@modules/*` and `@generated/*` (and, in `runtime: vendored`,
`@shared/*`). `project init` merges these into an existing `tsconfig.json` (or writes one with `--with-tsconfig`):

```jsonc
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "strict": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "paths": {
      "@shared/*": ["./src/shared/*"],
      "@modules/*": ["./src/modules/*"],
      "@generated/*": ["./src/generated/*"]
    }
  },
  "include": ["src/**/*", "drizzle.config.ts"]
}
```

A merge into a `bun init` tsconfig also sets `verbatimModuleSyntax: false`, which decorator metadata needs.

## A project without NestJS (`--wiring pattern-stack`)

```bash
bun init -y
bun add @pattern-stack/codegen
bunx codegen project init --yes --with-tsconfig --wiring pattern-stack
bun add @pattern-stack/wiring drizzle-orm@1.0.0-rc.5 pg@8 zod@4
bun add -D drizzle-kit@1.0.0-rc.5 typescript@5 @types/pg@8
# write entities/<name>.yaml, then:
bunx codegen entity new --all
bunx tsc --noEmit
DATABASE_URL=postgres://… bunx codegen project database --push
DATABASE_URL=postgres://… bun src/main.ts
```

`--wiring pattern-stack` writes `target: { wiring: pattern-stack, http: none }`, and no Nest scaffold: no
`DatabaseModule`, `app.module.ts`, Nest `main.ts` or modules barrel, no vendored file that imports `@nestjs/*`, and no
decorator flags in `tsconfig.json`. In their place:

| File | What it is | Owner |
|---|---|---|
| `src/database.ts` | `databaseSystem(url)`: the `database` system (`{ db }`), a Drizzle client over a `pg` pool that ends on stop | you |
| `src/compose.ts` | `composeApp()`: the systems and every generated module (`MODULES`), composed with `@pattern-stack/wiring` | you |
| `src/main.ts` | compose, `start()`, `run(app)`, `stop()`; SIGINT / SIGTERM stop the app first. Replace `run` with the app's work | you |
| `src/generated/{wiring,composition,openapi}.ts` | the composition, empty until the first entity; `entity new` rewrites it | codegen |

Read a module with `app.module('<context>')` (one module per entity `context:`) and call its use cases.

**An HTTP server** comes with `--http hono`: see [An HTTP server on Hono](#an-http-server-on-hono).

**Events.** `bunx codegen subsystem install events` (drizzle or memory backend) vendors the Nest-free events runtime.
The next `entity new` writes the typed bus and an `events` system, `<generated>/events-system.ts`. That system is
listed in `SYSTEMS` (`<generated>/composition.ts`), which `compose.ts` composes after the database. A use case of an
entity with `emits:` publishes in its write's transaction. The drain loop starts on `app.start()`; subscribe with
`app.system('events').typed.subscribe('<event>', handler)` before then. Do it in `composeApp` (`compose.ts`), so that
every entry has the subscribers, and not in a module's own `start`, which runs after the events system's. Pattern-stack wiring installs `events`,
`openapi-config`, `auth`, `auth-integrations`, `integration`, `jobs`, `bridge` and `identity`; `cache`, `storage` and
`observability` are refused.

## An HTTP server on Hono

From entities to an app that answers over HTTP, without NestJS (`--wiring pattern-stack --http hono`).

### Make it and serve it

```bash
bun init -y
bun add @pattern-stack/codegen
bunx codegen project init --yes --with-tsconfig --wiring pattern-stack --http hono
bun add @pattern-stack/wiring drizzle-orm@1.0.0-rc.5 pg@8 zod@4 'hono@^4.13.0' @hono/node-server@1
bun add -D drizzle-kit@1.0.0-rc.5 typescript@5 @types/pg@8
# write entities/<name>.yaml, then:
bunx codegen entity new --all
bunx tsc --noEmit
DATABASE_URL=postgres://… bunx codegen project database --push   # development; rows you keep: "Migrations", below
# say who is asking (below), then:
DATABASE_URL=postgres://… bun src/main.ts
```

**An app with an entity doesn't start until you say [who is asking](#who-is-asking)** ([An app nobody can sign in to](#an-app-nobody-can-sign-in-to)).
`entity new` stops until every entity is granted to a role, and prints the lines to paste ([`codegen.config.yaml`](#codegenconfigyaml)).

- `src/generated/http.ts` has `createApp(app, { listenOn })`: every entity's REST routes, and the [API document](#the-api-document-and-its-page)
  once it is on. `entity new` rewrites it.
- `src/main.ts` serves it. It is yours after init.
- `createApp` mounts the other ways in too: tRPC and MCP with `generate: { trpc: true, mcp: true }` in `codegen.config.yaml`
  ([mcp.md](consumer/mcp.md)), and a live feed for each entity whose YAML says `sync: electric` ([sync.md](consumer/sync.md)).
- `generate: { frontend: true }` adds the browser's code. What the app writes for it, and the dev server's proxy:
  [the codegen skill](../consumer-skills/codegen/browser.md#from-the-browser-to-the-app).

A project that has a `codegen.config.yaml` already sets `target.http: hono` there; init then writes only what is missing, so a
`src/main.ts` from before stays as it is (see [below](#a-maints-from-before)).

### What `main.ts` does

It composes the app, starts it, serves `createApp`, and stops on a signal. Cut to its bones:

```ts
import { serve } from '@hono/node-server';
import { composeApp } from './compose';
import { createApp } from './generated/http';

const app = composeApp();
await app.start();
const { listenOn, port } = app.system('settings').http;
const stopping = new AbortController();
// `createApp` is told the address `serve` is told: it decides which names the app answers by it. Your `requester` goes beside it, if you pass one.
const server = serve({ fetch: createApp(app, { listenOn, stopping: stopping.signal }).fetch, hostname: listenOn, port: Number(port) });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopping.abort(); // first: a live feed's held request is answered now, so close() doesn't wait for it
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(() => void app.stop().then(() => process.exit(0)));
  });
}
```

The scaffolded file also covers a signal during the start, a port that is taken and a stop that fails, so keep it and change it. A stop lets
ordinary requests finish, for up to ten seconds.

### Settings

The app reads them from the environment and from `.env`. `.env.example` lists them.

```bash
# .env
DATABASE_URL=postgres://…
PORT=3000
HTTP_LISTEN_ON=127.0.0.1
# HTTP_HOSTS=app.example.com
# HTTP_ORIGINS=https://app.example.com,http://localhost:5173
```

- **It listens for this machine alone** (`HTTP_LISTEN_ON`, `127.0.0.1`), and says so when it starts. **In a container, or for other
  machines, set `HTTP_LISTEN_ON=0.0.0.0`** (every IPv4 address; `::` is every address where the system allows it, for a private network on IPv6).
  If a `main.ts` of your own takes the address from somewhere else, nothing reads `HTTP_LISTEN_ON` any more.
- **`HTTP_HOSTS` holds the names requests arrive with:** what people type (`app.example.com`), or what a proxy in front puts in `Host` (`api`; nginx puts the
  upstream's name there unless told not to), and what other services call the app by. A request sent to any other name is a 403 on `127.0.0.1`, and on any address once `HTTP_HOSTS` is set.
  `localhost` and an address in digits always pass, as a health check asks. One that sends no `Host` at all is refused where names are checked.
- **Behind a proxy on the same machine, set `HTTP_HOSTS` before anything else:** the app is on `127.0.0.1` there, and a proxy that keeps `Host` (Caddy does) sends it the name people type.
- **Another site's page gets a 403** until `HTTP_ORIGINS` names it: `https://app.example.com`, a front end on another port of your machine too (`http://localhost:5173`), and the page in an app
  shell, as its browser sends it (`capacitor://localhost`, `chrome-extension://<id>`). A server or a command line sends no page, and passes. A sign-in that answers with a form post from its own site (SAML, `form_post`) is such a page: name its origin.
- **Name the app's own page in `HTTP_ORIGINS` too** when a proxy changes `Host` and the app is served over plain http, or to browsers that don't say whether a page is the app's own (Safari before 16.4).
- Each 403 says which setting to change, and the server's log has the first of each kind.

### A page on another origin

`HTTP_ORIGINS` lets the page in, and CORS lets its browser ask and read. `createApp` answers no CORS itself, so put an app of yours in front,
in `main.ts`:

```ts
import { Hono } from 'hono';
import { cors } from 'hono/cors';

const api = createApp(app, { listenOn, stopping: stopping.signal }); // and your `requester`, if you pass one
const outer = new Hono();
outer.use('*', cors({ origin: ['https://app.example.com'], credentials: true })); // the pages HTTP_ORIGINS names
outer.all('*', (c) => api.fetch(c.req.raw, c.env));
// and give `serve` `outer.fetch` where it had `createApp(…).fetch`
```

Hand on `c.env` as above. It holds the caller's connection, and on Bun a live feed learns only from it that its reader has gone. Without it nothing
complains, and each page that is closed leaves its request to Electric waiting for up to 30 seconds.

`cors()` on what `createApp` returns comes too late: it has to be in front. **Routes you add to `outer` are not behind the address check;** those you add
to `api` are. Live feeds need some headers exposed too: [sync-gateway.md](consumer/sync-gateway.md#in-production).

### Who is asking

REST, tRPC, MCP and the live feeds ask one `RequesterPort` who is asking. A request it refuses is a 401, and so is one it names nobody for (a tenant
alone, or a blank user id or role). An app without a port [doesn't start](#an-app-nobody-can-sign-in-to) once it has any of them, and the error names what would be closed. The API document, an unknown path and the routes you mount yourself on what `createApp` returns need nobody:
such a route runs as whoever signed in, or as nobody ([Who a request runs as](#who-a-request-runs-as)).

A role with no `userId` is somebody, an API key say, everywhere but on a live feed: a feed is one person's own, so there it is a 401.

Say it in one of two ways: a port of your own, or identity. Both examples here are **for development**: one secret from the environment stands
for your sign-in. Put your sign-in in its place before anybody else reaches the app.

**A port of your own:**

```ts
// src/requester.ts
import type { RequesterPort } from '@pattern-stack/codegen/runtime/requester'; // runtime: vendored: '@shared/requester'

/** Whoever sends the key in DEV_KEY is signed in, as an owner. With no DEV_KEY set, nobody is. */
export const requester: RequesterPort = {
  resolve: async (request) => {
    const key = process.env.DEV_KEY;
    if (!key || request.header('x-dev-key') !== key) {
      return { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'send the key in x-dev-key' } };
    }
    return { requester: { userId: '00000000-0000-4000-8000-000000000001', roles: ['owner'] } };
  },
};
```

An entity with `tenant_scoped` also needs a `tenantId` here, beside `userId`: without one it answers 400, `workspace_required`.

In `src/main.ts`, import it and pass it: `createApp(app, { listenOn, requester })`. Then:

```bash
DEV_KEY=something-long bun src/main.ts
curl -i http://localhost:3000/<plural>                                  # 401
curl -i -H 'x-dev-key: something-long' http://localhost:3000/<plural>   # 200
```

**With identity.** `bunx codegen subsystem install identity` gives the app a port over a users table, with workspaces and memberships. Run
`codegen entity new --all` and `codegen project database --push` again. `createApp(app, { listenOn })` then uses it, and has no `requester` option. You say who is signed in, in
`<backend_src>/identity/principal-source.ts`. As written it answers nobody, so everybody gets a 401:

```ts
// src/identity/principal-source.ts
import type { PrincipalSource } from '@pattern-stack/codegen/runtime/subsystems/identity/core';

/** For development: whoever sends the key in DEV_KEY is the user DEV_USER_ID. With either unset, nobody is. */
export const principalSource: PrincipalSource = {
  principalOf: async (request) => {
    const key = process.env.DEV_KEY;
    const userId = process.env.DEV_USER_ID;
    if (!key || !userId || request.header('x-dev-key') !== key) return null;
    return userId; // the id of a row in your users table
  },
};
```

Put your own row in `users`. From there, see [a new person's first minute](#with-identity-hono). In your own code, change who is in a workspace
through the `workspaces` module's service only: the generated `MembershipRepository` checks no right and reaches every workspace.

`POST /workspaces` takes `{ "name": "…", "slug": "…" }`. A second person joins like this: Bob signs in, reads his id at `GET /users/me` and
tells Ann, and Ann sends `POST /memberships` with `{ "userId": "…", "role": "member" }`. **That does not ask Bob:** whoever knows a user's id
can add them to a workspace and see their name. Invitations come later. Your sign-in should fill in `display_name`, because nothing else does,
and the member list never shows the email in its place. Every identity route: [identity.md](consumer/identity.md).

### A check of your own on every request

Narrow who may do what with `access:` ([`codegen.config.yaml`](#codegenconfigyaml)). For anything else, a header your gateway sends say,
put the check on an app in front of the one `createApp` returns, on `'*'`:

```ts
import { Hono } from 'hono';

const api = createApp(app, { listenOn, stopping: stopping.signal }); // and your `requester`, if you pass one
const outer = new Hono();
outer.use('*', async (c, next) => {
  const key = process.env.GATEWAY_KEY;
  if (!key || c.req.header('x-gateway-key') !== key) return c.json({ message: 'not allowed' }, 403);
  await next();
});
outer.all('*', (c) => api.fetch(c.req.raw, c.env));
// and give `serve` `outer.fetch` where it had `createApp(…).fetch`
```

`use` on what `createApp` returns never runs for a generated route, because the route was added first and answers first. It does run for a path nothing
answers, so an unknown path is no test of it. A path such as `'/accounts/*'` in front leaves `/trpc`, `/mcp` and `/sync/shape` open. With CORS, put
`cors()` before your check, or the check refuses the browser's preflight. The check runs before anybody is looked up, so it can't ask who is asking.

### What a route of your own gives out

Only the public columns. A service's `get` and `page` give them already: every column the generated routes give, and neither `provider` nor
`provider_metadata` of an `external_id_tracking` entity, a tenant column codegen added or a `match:` copy. Every other read, and every write, gives
the whole row, so put it through `public<Entity>` from `src/generated/public.ts`.

| What you have | Give out |
|---|---|
| a row from `get` or `page` | as it is. Asked for another read (`service.get(id, XShapes.detailed)`), what you asked for: then `publicX(row)` |
| a row from `create`, `update`, `list`, `findById`, `findByIds`, a `queries:` method | `publicX(row)`, or `publicX(rows)` for a list |
| any read of a kind (`inherits:`), whose `get` and `page` take an include tree instead | `publicX(row)`, and `publicPage(page, publicX)` for a page |
| a read with a `with:` of your own | `publicX(row)`. It goes into every related row, each with its own entity's columns, and drops a relation to an `api: false` entity. A person's (`seen_through`) stays, as their reference: never their email |

Codegen keeps back the columns it knows: those above. A column of yours named `secret`, `api_key` or `token` is given out like any other, so name the
columns you give.

```ts
// src/account.routes.ts (vendored runtime: '@shared/commands', '@shared/http/hono')
import { Hono } from 'hono';
import { attempt, invalidInput } from '@pattern-stack/codegen/runtime/commands';
import { answer, badId, queryOf, requesterStep } from '@pattern-stack/codegen/runtime/http/hono';
import type { RequesterPort } from '@pattern-stack/codegen/runtime/requester';
import type { App } from './generated/commands';
import { publicAccount, publicContact } from './generated/public';
import { ListAccountsQuerySchema } from './modules/work/accounts/dto/list-accounts.query';

export function ownRoutes(app: App, requester: RequesterPort): Hono {
  const { account, contact } = app.module('work');
  const step = requesterStep(requester, app.system('access'));
  return new Hono()
    .get('/own/accounts', step, async (c) => {
      // Parse the query first: `page` ignores a page size that is still a string.
      const query = ListAccountsQuerySchema.safeParse(queryOf(c));
      if (!query.success) return answer(c, { ok: false, refusal: invalidInput(query.error.issues) }, 200);
      return answer(c, await attempt(() => account.service.page(query.data)), 200);
    })
    .post('/own/accounts/:id/close', step, async (c) => {
      const id = c.req.param('id');
      // A write gives back the whole row.
      return badId(c, id) ?? answer(c, await attempt(async () => publicAccount(await account.service.update(id, { name: 'Closed' }))), 200);
    })
    // A contact with its account, by a read of your own: each row keeps its own public columns.
    .get('/own/contacts/:id', step, async (c) => {
      const id = c.req.param('id');
      return badId(c, id) ?? answer(c, await attempt(async () => publicContact(await contact.service.get(id, { with: { account: true } }))), 200);
    });
}
```

Mount it with `http.route('/', ownRoutes(app, requester))`, where `http` is what `createApp` returned. `page` refuses a `sort_by` on a column it keeps back.

**With `workspace_from: path`, put `requesterStep` before every route of your own under `/w/:workspaceId/`:** without it the route runs for somebody
who is no member of the workspace too. With it they get a 403, somebody not signed in a 401, and the route doesn't run. A member whose role doesn't
grant what a service asks for gets that service's 403. A query of your own asks for no permission, and `db.select()` isn't scoped to the workspace, so
check first (`new Access<Permission>().require(…)`) and filter.

### Connecting an outside account

With `auth`, the connections starter and a provider YAML, `createApp` has `GET /auth/<provider>/connect` and its callback:
a person clicks a link, approves at the provider, and your code gets a token. [Connect Google for mail and
calendar](consumer/auth.md#connect-google-for-mail-and-calendar) is that, start to end.

### The API document and its page

```yaml
# codegen.config.yaml
openapi:
  enabled: true
```

```bash
bun add swagger-ui-dist@5.18.2   # or 5.17.14
bunx codegen entity new --all
```

The document is at `/docs-json` and its page at `/docs` (`openapi.path`). Without the package the page says which one to add. The page draws a
heading for each group of routes, one group per entity `context:`. A token pasted into the page stays in the browser's `localStorage`, readable
by any script on that address, until somebody logs out in the page's dialog. The other `openapi:` keys are in [openapi.md](consumer/openapi.md).

### A `main.ts` from before

`project init` never replaces one. Change yours to match [the example above](#what-maints-does): **`createApp` needs `listenOn`** and the app
doesn't start without it; `serve` needs `hostname: listenOn`; `createApp` takes `stopping`, aborted before `server.close()`; and an app with no
identity passes its `requester`. In a container, set `HTTP_LISTEN_ON=0.0.0.0`. With a vendored runtime, run `codegen project update` before
`entity new`. [CHANGELOG.md](../CHANGELOG.md) has the whole upgrade.

## A SQLite project (`target: { database: sqlite, orm: drizzle }`)

TGT-2b. A SQLite target emits the **storage layer**: per entity, a Drizzle `sqliteTable` module
(`<module>/<entity>.entity.ts`) and its SQLite DDL (`<module>/<entity>.sql`), plus the schema barrel
(`<generated>/schema.ts`). It has no NestJS layer (repository, service, controller, module, DTOs, use cases) and no
Nest post-steps: `entity new` says what it skipped. Those come with `wiring: pattern-stack`.

```yaml
# codegen.config.yaml
target:
  database: sqlite
  orm: drizzle
```

- **Apply the DDL** at start-up: run every `<entity>.sql` (`CREATE … IF NOT EXISTS`, so it can run again), **one
  statement at a time**. On Bun, `exec` or `run` with several statements reports no error when one of them fails (checked
  on 1.3.13 and 1.3.14), so a unique index that existing rows break would be missing without a word. Each statement ends with a `;` at the end of a line: `for (const s of sql.split(/;\s*\n/)) if (s.trim()) db.run(s)`.
  SQLite checks foreign keys on write, so file order doesn't matter. Turn `PRAGMA foreign_keys = ON` on per connection.
- **Query through Drizzle** with the generated tables. On Bun, `drizzle-orm/sqlite-proxy` over your connection works
  well. Give it three functions and Bun's codecs. The rows are **positional arrays** (`Statement.values()`), not objects:

  ```ts
  import { bunSQLiteCodecs } from 'drizzle-orm/bun-sqlite';
  import { drizzle } from 'drizzle-orm/sqlite-proxy';

  const values = async (q: string, params: any[]) => sqlite.query(q).values(...params);
  const db = drizzle(
    {
      run: async (q, params) => sqlite.query(q).run(...params),
      all: values,
      get: async (q: string, params: any[]) => (await values(q, params))[0],
    },
    { codecs: bunSQLiteCodecs },
  );
  ```

  **Without `codecs`, a boolean comes back as 0 or 1, and JSON as text**, with no error. The three functions cover every builder. `db.all(sql…)` and `db.get(sql…)` ask for objects (a third argument, `'object'`): answer
  those with `Statement.all()` and `Statement.get()` if you use them.
- **Storage:**
  - instants are ISO 8601 TEXT, and decimals are TEXT (exact strings; ordering by one is lexical);
  - booleans are INTEGER 0/1, and JSON and arrays are TEXT;
  - enums are TEXT with a `CHECK`, except an enum array, which has none on SQLite;
  - `max_length` is a `CHECK`;
  - ids are app-made uuids (TEXT);
  - a NULLS NOT DISTINCT unique (a tenant-scoped rule over required columns, or an entry that says
    `nulls_not_distinct: true`) is a unique index over `ifnull(col, X'00')`.
- **An existing database keeps an index it already has.** `IF NOT EXISTS` skips an index whose rule changed but whose
  name didn't. Since a tenant-scoped rule over an optional column stopped being NULLS NOT DISTINCT, a database made
  before that still refuses a second row with no value. Drop its `ifnull(…)` unique indexes once, then apply the files
  again; the rules that still are NULLS NOT DISTINCT come back. A `where:` entry now covers the rows with no tenant too,
  so remove duplicates among those first, or its new index fails:

  ```sql
  SELECT 'DROP INDEX "' || name || '";' FROM sqlite_master
  WHERE type = 'index' AND sql LIKE 'CREATE UNIQUE INDEX%ifnull(%';
  ```

## `DatabaseModule` contract

Every generated repository expects the `DRIZZLE` injection token to resolve to a Drizzle client. `project init` writes
this `@Global()` module (`runtime: package`):

```ts
// src/shared/database/database.module.ts
import { Module, Global } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { DRIZZLE } from '@pattern-stack/codegen/runtime/constants/tokens';
import { scopedClient } from '@pattern-stack/codegen/runtime/base-classes/scoped-client';
import { loadSettings } from '@pattern-stack/codegen/runtime/settings';
import { relations, SCOPES } from '../../generated/relations';

export { DRIZZLE };
export type DrizzleDB = NodePgDatabase<typeof relations>;

@Global()
@Module({
  providers: [
    {
      provide: DRIZZLE,
      useFactory: () => {
        const pool = new Pool({
          connectionString: loadSettings({ database: { url: { env: 'DATABASE_URL', secret: true, format: 'string' } } }).database.url,
        });
        return scopedClient(drizzle({ client: pool, relations }), SCOPES);
      },
    },
  ],
  exports: [DRIZZLE],
})
export class DatabaseModule {}
```

Requirements the generator relies on:

1. **`@Global()`** — generated repositories don't import `DatabaseModule` themselves; they inject `DRIZZLE` directly. Only a global provider satisfies that.
2. **Provides `DRIZZLE`** — the exact token from the runtime (`@pattern-stack/codegen/runtime/constants/tokens`; `@shared/constants/tokens` in `runtime: vendored`).
3. **Exports `DRIZZLE`** — so other modules can consume it.
4. **Client constructed with the 1.0 config object and the relations manifest** — `drizzle({ client: pool, relations })`. Drizzle 1.0 **removed** `schema` from the pg config; its generic slot is the `defineRelations()` manifest, which codegen emits to `<paths.generated>/relations.ts` on every `entity new` (REL-1). It is what types `db.query.<table>.findMany({ with: … })` and the generated include reads. See [Drizzle in a generated project](./consumer/drizzle.md).
5. **The client is wrapped with `scopedClient(…, SCOPES)`** — it puts each table's scope (tenant, user, soft delete) on the root of every `db.query.<table>` read, as a generated repository does. The file is yours after `project init`, so `entity new` and `junction new` check it and stop while nothing in it calls `scopedClient(…)`. See `docs/specs/SCOPE-1.md`.
6. **`DATABASE_URL` is set** — in the environment, `.env` or `.env.config`. There is no default: unset, the app and drizzle-kit refuse, naming it, rather than connect to whatever database is there.

## `DRIZZLE` injection token

Generated repositories do this:

```ts
constructor(@Inject(DRIZZLE) db: DrizzleClient) { super(db); }
```

`DRIZZLE` is the runtime's token — the string literal `'DRIZZLE'`, imported from
`@pattern-stack/codegen/runtime/constants/tokens` (or the vendored `@shared/constants/tokens`). Do not declare a fresh
token in your project: it must be the same identity as the runtime's, or `useFactory` will bind to one symbol and
`@Inject()` will look for another.

## `src/shared/` vendored runtime files (`runtime: vendored`)

**Only in `runtime: vendored`.** In the default `runtime: package` nothing below is written: generated code imports
these files from the package.

In `runtime: vendored`, generated code imports from stable `@shared/*` paths. Those paths have to resolve to something — the "something" is a **vendored copy** of the relevant runtime files in your `src/shared/` tree. `codegen project init --runtime vendored` writes these files for you on first run.

**Why vendor instead of re-export.** The naive approach is a one-line re-export from `codegen-patterns/runtime/...`. TypeScript treats identical types coming from different `node_modules` trees as distinct — two `PgTable<...>` values fail to unify even at identical `drizzle-orm` versions (the private `shouldInlineParams` field is the giveaway). A re-export shim compiles the consumer's generated code against two separate drizzle type graphs (its own and the runtime's), producing 20+ "Types have separate declarations of a private property 'shouldInlineParams'" errors. Vendoring bakes the runtime files into the consumer's own module graph, so only one drizzle-orm identity exists. See [ADR-017](./adrs/ADR-017-barrel-files-over-injects.md) for the broader "stable surface over inject" philosophy these vendored files extend.

`codegen project init --runtime vendored` writes the following files. You do not need to hand-author them — this list exists so you know what's generated and can spot-check the output.

### Base classes + transitive deps

```
src/shared/base-classes/base-repository.ts
src/shared/base-classes/base-service.ts
src/shared/base-classes/integrated-entity-repository.ts
src/shared/base-classes/integrated-entity-service.ts
src/shared/base-classes/activity-entity-repository.ts
src/shared/base-classes/activity-entity-service.ts
src/shared/base-classes/metadata-entity-repository.ts
src/shared/base-classes/metadata-entity-service.ts
src/shared/base-classes/knowledge-entity-repository.ts
src/shared/base-classes/knowledge-entity-service.ts
src/shared/base-classes/with-analytics.ts
src/shared/base-classes/lifecycle-events.ts       # transitive dep of base-service
src/shared/base-classes/base-read-use-cases.ts
```

### Types + constants

```
src/shared/types/drizzle.ts
src/shared/constants/tokens.ts
```

### Event bus protocol

```
src/shared/subsystems/events/event-bus.protocol.ts  # transitive dep of base-service + lifecycle-events
```

### Runtime validation pipe

```
src/shared/pipes/zod-validation.pipe.ts             # @Body() validation for generated write routes
src/shared/nest-signed-in.guard.ts                  # on every generated controller: 401 unless somebody is signed in; and @Public()
```

Generated controllers wrap their `@Body()` params with `new ZodValidationPipe(CreateXSchema)` — the pipe runs the DTO's Zod schema at request time, throws `BadRequestException` on failure, returns parsed data on success. No consumer wiring required.

### EAV helpers

```
src/shared/eav-helpers.ts                           # toEavRows + mergeEavRows for eav_value_table services
```

Pure helpers used by services generated for entities declaring `eav_value_table: true`. Caller supplies the field-definition id/key maps; helpers are sync + allocation-light.

**Keeping vendored files in sync with the runtime.** After you upgrade
`@pattern-stack/codegen`, run `codegen update` (see [Updating](#updating-pattern-stackcodegen))
to re-sync these files to the new package version. Treat the vendored files as
generated output — don't hand-edit them; if you need to override behavior,
subclass them in your own module instead.

## Updating `@pattern-stack/codegen`

**When the release moves Drizzle, do that first and alone,** whatever your `runtime`: both Drizzle packages, `bunx drizzle-kit up`, and a commit, before the new codegen. Then the new
codegen with `codegen entity new --all`, a second commit, and one deploy for both.
[Moving up from an earlier release candidate](./consumer/drizzle.md#moving-up-from-an-earlier-release-candidate) has the steps.

In the default `runtime: package` the runtime comes from the package: `codegen update` writes, changes and deletes
nothing under `src/shared/`, and only refreshes the skills. If your app has copies of the runtime there, from an earlier
`update` or from `runtime: vendored`, it names them (all of them under `--json`) and says what to do, in order:

1. **Before you delete anything,** `codegen subsystem install <name>` for each subsystem it names. A vendored install
   never wrote `subsystems.install`, and without it `entity new` leaves their modules and tables out.
2. Delete the copies once nothing imports them, and `subsystems/*/generated` with them; `tsc --noEmit` shows what does.
3. Point those imports at `@pattern-stack/codegen/runtime/<the same file>` (`runtime/http/pagination` for `http/page`);
   a subsystem's folder is `…/runtime/subsystems/<name>/index` (`<name>/core` under pattern-stack), with `jobTriggers` in
   `bridge`'s and `TypedEventBus` in `<generated>/events/bus`. `codegen project upgrade-openapi` does it for `openapi/`
   in `main.ts` and `app.module.ts`.
4. With the connections starter, `codegen subsystem install auth-integrations --force` (over your edits; commit first).
5. Commit, then `codegen entity new --all`. With events, expect `drizzle-kit generate` to add a unique index to
   `domain_events` that the vendored table never had, and with `events.multi_tenant` off a `tenant_id` column too (the
   setting keeps working, the column stays empty). The index can't be created over two events of the same schedule slot;
   the CHANGELOG has the query that finds them. If `generate` asks for `drizzle-kit up`, see
   [Moving up](./consumer/drizzle.md#moving-up-from-an-earlier-release-candidate).

The rest of this section is for `runtime: vendored`, where the package vendors three kinds of file into your project: the shared runtime
(`src/shared/**` base classes, types, the `DRIZZLE` token, the Zod pipe, the
OpenAPI registry), the runtime of any subsystem you installed
(`<subsystems-root>/<name>/`), and the agent skills (`.claude/skills/`, see
below). After a version bump they're all stale. Re-sync them in one step:

```bash
bun add @pattern-stack/codegen@latest
codegen update                 # re-sync runtime + installed subsystems + skills
codegen update --dry-run       # preview what would change first
```

`codegen update`:

- **Refuses a definition the new version does not accept.** It checks every entity and junction YAML
  first; for one that fails it names the file, the key and the reason, exits 1 and writes nothing. So when upgrading,
  fix the **YAML first, then `codegen update`**.
- **Overwrites divergent package-owned files** with the new version (the
  cross-version delta is a content diff). It is gated on git-cleanliness — if a
  target has uncommitted changes it refuses unless you pass `--force`, so an
  update never mixes with your work-in-progress. Review the result via `git
  diff`.
- **Never touches files you own** — `codegen.config.yaml`, `app.module.ts`,
  `main.ts`, `database.module.ts`, entity YAML, or the generated barrels.
- **Writes the files your wiring uses.** In a subsystem's folder it writes what
  `subsystem install` writes for your `target.wiring`. Under `pattern-stack`, a
  file the package ships that your wiring leaves out, such as `events.module.ts`
  written there by an earlier update, is named and not deleted (`unused` under
  `--json`). It is found by its name, so look first if you wrote or edited one.
  Delete them once nothing imports them: `tsc --noEmit` after deleting shows
  what still does. In an app moved from Nest:
  - delete `<generated>/subsystems.ts`, the Nest barrel this wiring no longer
    writes;
  - with the `auth-integrations` starter, `codegen subsystem install
    auth-integrations --force` writes this wiring's, **over your edits** to its
    files and `connection.yaml` (commit first); then delete
    `connections-auth.module.ts`;
  - then commit, and `codegen entity new --all`.
- **Refreshes only what's installed** — it re-syncs files already present for a
  subsystem; it does not install a subsystem you never added (that's `subsystem
  install`).

Flags: `--dry-run`, `--force`, `--skip-skills`, `--skip-subsystems`, `--json`,
`--cwd <path>`.

**Known limitation — schema shape changes.** `codegen update` re-syncs runtime
*source*, but the tenancy-gated Drizzle schema files (`domain-events.schema.ts`,
`integration-audit.schema.ts`, etc.) are generated by templates, not copied, so they
are **not** refreshed. If a subsystem's schema *shape* changed across versions,
re-run that subsystem's install to re-emit the schema, then write a
[migration](#migrations):

```bash
codegen subsystem install <name> --force
```

`--force` writes over that subsystem's runtime files, the shared runtime they import and its schema file, which it
writes from your config; commit first. It keeps your block in `codegen.config.yaml`. `--force-config` replaces the block
with the default one: it names the settings that would go and stops, unless you add `--yes`.

### To the release where events of one moment keep their order (EVENT-ORDER-1)

**A job that needs the last state reads the row.** The new order is for the events one transaction published, in one
process; jobs that two events start still run side by side.

`domain_events` gains `seq bigint generated always as identity`. In this order:

1. With `runtime: vendored`: commit, run `codegen project update`, then `codegen subsystem install events --force`, which
   writes your copy of `domain_events` again (`update` alone leaves it, and the app doesn't compile). With the packaged
   runtime there is nothing to write.
2. **Make the events table small, or stop what uses it.** Postgres rewrites the table to number the rows that are there,
   and holds it locked meanwhile: every write that publishes an event waits, and so do the workers. Either stop them, or
   first clear the events that are done with. This keeps the ones whose subscribers failed (`error`) and the ticks of
   scheduled events, without which a tick could be published again. It deletes history. Leave out the first statement
   where there is no bridge:

   ```sql
   BEGIN;
   DELETE FROM bridge_delivery WHERE event_id IN (
     SELECT id FROM domain_events WHERE status = 'processed' AND error IS NULL AND metadata ->> 'scheduleSlot' IS NULL);
   DELETE FROM domain_events WHERE status = 'processed' AND error IS NULL AND metadata ->> 'scheduleSlot' IS NULL;
   COMMIT;
   ```
3. Migrate before the new code starts (`codegen project database --push`, or generate a [migration](#migrations) and run
   it). The old code goes on working on the new column.

The rows that are there are numbered in the order Postgres finds them, not the order they were published: events still
pending from before keep no order among those of one time.

`seq` is a `bigint`. Code of yours that selects `domainEvents` whole and makes JSON of a row now throws, because
`JSON.stringify` refuses one: name the columns you want, or write `String(row.seq)`.

### To the release where the app's own work has an actor (ACCESS-2b-1)

#### First: a job or a sync started with nobody signed in is refused

Such a start used to go ahead without a word, with what the app itself may do. It now throws `StartedByNobodyError`, in an
app without tenants too, unless the code says whose work it is. **Find and change these before you deploy.** The lines to
write, on Nest:

```ts
import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { GrantResolver } from '@pattern-stack/codegen/runtime/access/index'; // vendored: '@shared/access/index', and so on
import { systemActor } from '@pattern-stack/codegen/runtime/base-classes/tenant-context';
import { ACCESS } from '@pattern-stack/codegen/runtime/constants/tokens';
import { JobStarter } from '@pattern-stack/codegen/runtime/subsystems/jobs/index';

@Injectable()
export class OwnWork implements OnApplicationBootstrap {
  constructor(
    @Inject(ACCESS) private readonly access: GrantResolver,
    private readonly jobs: JobStarter,
  ) {}

  // a timer
  @Cron('0 3 * * *')
  async nightly() {
    await this.access.runAs(systemActor(null), () => this.jobs.start('clean_up', {}));
  }

  // a boot hook
  async onApplicationBootstrap() {
    await this.access.runAs(systemActor(null), () => this.jobs.start('warm_up', {}));
  }
}
```

An app without a sign-in, and any public route: name the tenant in the start itself.

```ts
await this.jobs.start('send_welcome', { userId }, { tenantId: null });
await this.sync.execute({ ...what, tenantId: null });
```

`null` is for an app without tenants, and for rows that belong to none, which only an entity with
`tenant_scoped: { nullable: true }` has. Otherwise write the tenant's id, in the same place;
a timer that works for every tenant does this once for each. With `wiring: pattern-stack` the lines are the same:
`access` is `app.system('access')`, and `jobs` is `app.system('jobs').starter`.

The starts are `JobStarter.start`, `publishAndStart`, and the `execute` of `ExecuteIntegrationUseCase` and
`IntegrationRunner`. An app that changes nothing meets the refusal here:

| Where | What happens | Write |
|---|---|---|
| A public route: a sign-up, a webhook | It answers 500. What the route saved before the start stays saved, unless both are in one transaction. A webhook's sender gets the 500 too: many retry for a while, then switch the webhook off | Check what came in, then name the tenant: `start(key, input, { tenantId })` or `execute({ …, tenantId })`; `tenantId: null` for rows that belong to none |
| **Every** route that starts a job or a sync, in an app with no sign-in | It answers 500: nobody is ever signed in | The same |
| Your own timer (`@Cron`, `@Interval`, `@Timeout`, `setInterval`) | It logs an error at each tick, and its job or sync never runs. A `setInterval` whose error nothing catches can end the process | `access.runAs(systemActor(tenantId), fn)` around the work (`systemActor(null)` for no tenant). The start then needs nothing |
| Your own queue consumer | The message fails, and your queue does what it does with a failed message: usually it tries again, then sets it aside | The same `runAs` |
| A boot hook (`onModuleInit`, `onApplicationBootstrap`) | The app doesn't start | The same `runAs` |
| A worker inside `withRequester({ tenantId }, fn)`, which ADR-042 used to recommend | It throws: that says a tenant, and nobody | The same `runAs`, instead of `withRequester` |
| A middleware that sets only a tenant on a request with no sign-in (from the host, say) | It answers 500: the tenant came with the request | Name the tenant in the start |

An event's `schedule:` and a job's triggers go on as they are. An API key that names a role and no person
is somebody, on Nest and on Hono; one that names neither is nobody.

A refused poll loses nothing: the next run reads from the same cursor. A webhook that carries its records in the body
loses them, unless the sender tries again.

`src` below is your app's own backend folder. The two `-g` leave out the runtime and the generated files.

```bash
# who starts jobs, and who starts syncs: read each start in these files
rg -n "Job(Run)?Starter|\.starter\b|publishAndStart\(" src -g '!**/shared/**' -g '!**/generated/**'
rg -n "ExecuteIntegrationUseCase|IntegrationRunner|INTEGRATION_USE_CASE__|\bintegrations\b" src -g '!**/shared/**' -g '!**/generated/**'
# where nobody is signed in (on Hono, also every route you mount yourself)
rg -n "@Public\(|@Cron|@Interval|@Timeout|@Processor|setInterval\(|onModuleInit|onApplicationBootstrap|withRequester\(\{ ?tenantId" src -g '!**/shared/**' -g '!**/generated/**'
```

#### Then the rest

Jobs, event handlers and integration runs now run as the role `system`
([who your code runs as](#who-your-code-runs-as)). Upgrade `@pattern-stack/codegen` and `@pattern-stack/jobs` together:
with the older jobs package a refused step is still tried three times.

- **Run `codegen project access`.** It says when the `system` role is missing, and prints the block to add; and when your
  events don't say which tenant they belong to, in an app whose entities have one.
- **Name a job's tenant when you start it**, in an app with a `tenant_scoped` entity: `start(key, input, { tenantId })`,
  or `{ tenantId: null }` for rows that belong to none. Inside a request, or another job's step, it is that one's already,
  but not inside `withUserScope`, `withOrgScope` or `withSuperuserScope`, which leave the tenant out.
  A start that names none, with nobody asking, used to run in the partition of rows that belong to no tenant and see
  almost nothing. It is now refused.
- **An event that names no tenant gives none to the job it triggers**, so that job can't read a `tenant_scoped` entity
  until it picks a tenant (`withAllTenants` to read, `withTenantScope` to act). It used to read the same empty partition.
- **With `events.multi_tenant` on, work that has no tenant can record events only about rows that have none.** A nightly job
  that creates a `rate`, an entity that isn't `tenant_scoped`, works, and its events are recorded for `null`. An event you
  publish by hand there is refused until it names a tenant, or says there is none: `withTenantScope(null, fn)` around the
  publish.
- **Those runs are filed under another tenant, and that costs something once.** In an app with a `tenant_scoped` entity, a
  run started by a schedule, or by an event that names no tenant, was stored with the tenant `'__system__'`
  (`SYSTEM_TENANT`, from `@pattern-stack/jobs`). It is now `'__no_tenant__'` (`NO_TENANT`, from
  `base-classes/tenant-context`). A run's dedupe key, its dedupe window and its cached step results all belong to its
  tenant, so on the first deploy:
  - a job with an open run, or still inside its dedupe window, can start a second time beside it. Let the open ones finish
    first, or pause the schedules, if doing the work twice matters;
  - cached step results are not found, so paid model calls are made again;
  - a page or script of yours that calls `listRuns({ tenantId: SYSTEM_TENANT })` no longer shows the new runs. List
    `NO_TENANT` too.
- **On the memory event bus a handler no longer runs as whoever published.** It runs as `system`, as on the other two.
- **Where your code builds one of these by hand, usually a test, pass the access step**: `new DrizzleEventBus(db, access)`,
  `new MemoryEventBus(access)`, `new RedisEventBus(url, access, options)`, `createJobsEngine({ access, … })`,
  `new IntegrationRunner({ access, … })`, and `new ExecuteIntegrationUseCase(…)` after its recorder. In a test it is
  `testAccess()`, from `access/testing`. Under Nest, a testing module that holds `EventsModule`, `JobsEngineModule` or
  `ExecuteIntegrationUseCase` needs `AccessModule.forRoot(…)`; the app has it, in `GENERATED_MODULES`.
- **`requesterFor` is gone** (identity). Call `app.system('requester').runAs({ principalId, workspaceId }, fn)`.

### To the release where every permission is somebody's (ACCESS-2c-1)

`entity new`, `junction new` and `entity validate` stop, before a file is written, when a permission is granted to no role and
isn't under `access.nobody`, and when an app that has tenants has events that don't say whose they are. In this order:

1. **Give each of your own capabilities' forwarders its action**: `forwarderMethods: ['findByRole']` becomes
   `[{ name: 'findByRole', action: 'read' }]`. The action is `read`, `create`, `update` or `delete`. The pattern file is
   refused until every one has it. On a base with kinds (`discriminator:`), a method that adds rows by `super.create` or
   `this.upsertRow`, and not by `this.create`, can write a kind's row on the base's permission alone: asking for the kind's is then yours to do.
2. **Run `codegen entity new --all`, and paste what it prints.** A `relationships/*.yaml` left over stops it before that: rewrite it as an
   entity first. An app with no `access:` block gets a whole one, which
   lets everybody who is signed in do what they could do before, but for what `identity` and `auth-integrations` brought:
   that goes under `nobody`. Otherwise it is the missing lines, and the line of the file they go after. Check the roles the
   message names: they get the permissions. (With an older copy of the OAuth starter it stops earlier, and prints the lines
   that close `connection`: a column of ciphertext never leaves the app.)
3. **In an app with a `tenant_scoped` entity and events, turn `events.multi_tenant` on**, if the message says so. It prints
   the line. With `runtime: vendored`, then run `codegen subsystem install events --force`, which writes your copy of
   `domain_events` again. **That adds a column, `domain_events.tenant_id`, so generate a migration and run it before the new
   code starts**: the bus writes the column on every event. (The packaged table always had it, so there it is in your database
   already.) From then on, publishing an event that names no tenant, with nobody asking, throws `MissingTenantIdError`. An event
   that was waiting in the outbox names none, so a handler that reads a tenant's rows still fails on it: let them drain first.
   **With integration in such an app, turn `integration.multi_tenant` on too.** No column is added. A run reads only its own
   tenant's cursor, so first set `tenant_id` on the `integration_subscriptions` rows you have.

It can also stop on one of these. The message names the entity and what to change:

| Refused | Do this |
|---|---|
| `read` in the `permissions:` of a part (`part_of`, not `insert_only`) | Take it out. A part is read with its owner's permission, and only a log (`insert_only`) or a version can have a `read` of its own. If the rows need a permission of their own, make them an entity of their own |
| An `api.includes` path that goes from a base to one of its kinds, when the base says `access: { grant_children_automatically: false }` | Drop the path, and read the kind through its own routes |
| A `default:` on a base's kind column that names a kind with a table of its own | Leave it out, or name a kind that has none. A row created without a kind got no row in the kind's own table |
| An action in `permissions:` with the name of an operation codegen generates (`publish` on a version, `search`) | Rename it, or take it out: the operation asks for the permission the message names |
| An entity file outside the entities folder (`entity new drafts/secret.yaml`) | Move it there. It used to generate, and was then in no schema, no relations and no access table |

**A sync that writes to a base now fails on a record whose kind has a table of its own**, and nothing tells you before it
runs. It used to write the base's row alone, with nothing in the kind's table. The run goes on, and that record's item is
`failed`, with `asset: kind 'image' has a child table. Create it through …`. So before you deploy, look at each sync whose
entity has kinds (`discriminator:`). A kind can't have a sync of its own yet, so leave such records out, or write them in
your sink through the kind's service: its `upsertByNaturalKey` or `create` writes both rows. A record that comes back as
another kind fails too (`KindMismatchError`): a row doesn't change kind.

### And, in the same release, every service asks (ACCESS-2c-2)

Every public method of a generated service now starts by asking for its permission. The first `entity new --all` stops once if
your config has no `access:` block, writes nothing, and prints the block to paste.

**Vendored apps: installing the package alone changes nothing.** Your app runs its own copy of the runtime, so the check comes
with these steps, in this order:

1. `codegen entity new --all`. It stops and prints the block. Paste it, and take away what people shouldn't have.
2. `codegen project update`, then `codegen entity new --all`, together. With only one of the two run the app doesn't start.

**Package mode:** an app that takes the package and doesn't generate again doesn't start, and says:

```
ContactService: this app's generated code is from an older codegen, and this version can't run it. Run `codegen entity new --all`, then `codegen junction new --all` if it has junctions, and start it again. Install and generate are one step: never deploy between the two. (A service written by hand: give it `requireRead()`, which asks for the permission its reads need.)
```

Then:

- **Your own methods** on a generated service, or on a pattern's service base, ask for nothing until you write it: start each with
  `this.access.require('task.reassign')`, or `this.requireRead()` for a read. `assertEveryMethodAsks` (`access/testing`) finds those
  that don't, and a subclass that overrides a generated method without calling `super`.
- **A class that extends a base service by hand** has to have `requireRead()`. A base of yours that has its own `exists` or
  `findByExternalId` is refused at start: give yours another name. Keep `protected` on `createRow`, `updateRow`, `deleteRow` and
  `writing` when you override one; without it the service over that base doesn't compile.
- **Kinds.** An operation of a base asks for the kind's permission too where a role can have the base's without the kind's: the kind
  is in another context, or one of the two is a part. An include that reads such a kind is refused. A kind whose base is a part has no
  permission of its own: the message says what to grant instead.
- **Custom fields.** Reading or saving a record with them also asks for `field_value.read`, or `field_value.create` and
  `field_value.update`. A save asks before its first write, so refused on either, nothing is saved and no event goes out. When a sync brings some, the role `system` needs the two that write.
- **The OAuth starter:** copy the two checks in `ConnectionsService`, and `permissions: [disconnect]` in `connection.yaml`; then grant
  `connection.read` and `connection.disconnect` to whoever uses that page.

### To the release where a write is tried again (RETRY-1)

A custom-fields save that deadlocks is **409** `try_again`, no longer `custom_field_changed`
([two writes in each other's way](#two-writes-in-each-others-way)).

## Agent skills

`codegen project init` (and `codegen update`) vendor a set of consumer-facing
Claude Code skills into `.claude/skills/`. They teach a coding agent how to use
this package in your project — authoring entities, wiring subsystems in the
right `forRoot` order, writing `@JobHandler` classes, the event-to-job bridge,
and external integration. They're auto-discovered by Claude Code from `.claude/skills/`.

```bash
codegen skills install         # (re)vendor the skills into .claude/skills
codegen skills install --dry-run
codegen skills list            # available vs installed
codegen project init --no-skills   # scaffold without vendoring skills
```

Treat them as generated output — don't hand-edit; each file carries a
`managed by @pattern-stack/codegen` header and `codegen update` overwrites
divergent copies. Commit them so your team's agents pick them up.

## `schema.ts` wiring

`project init` writes `<backend_src>/schema.ts`, a one-line re-export of the generated barrel — the schema root for
code that wants every table:

```ts
// src/schema.ts
export * from './generated/schema';
```

The generator writes `src/generated/schema.ts` on every run — do not edit it, do not include additional tables there.
It holds **every table the app has**: the entities' (`entities-schema.ts`) and each installed subsystem's
(`subsystems-schema.ts`: `domain_events`, `job_runs`, …). `codegen subsystem install` and `remove` keep it current too,
so after either one the next migration has the change. The `drizzle.config.ts` init writes points drizzle-kit at that
barrel (`schema: './src/generated/schema.ts'`), and that one path is enough under every wiring. Don't list
`subsystems-schema.ts` or a subsystem's own schema file beside it: drizzle-kit reads the table twice and stops with
"duplicate column name".

If you have hand-authored tables outside the codegen set, re-export both from `src/schema.ts` and point
`drizzle.config.ts`'s `schema:` at it instead:

```ts
export * from './generated/schema';
export * from './shared/database/auth-tables'; // hand-authored
```

## Migrations

An app keeps the rows of a database with **drizzle-kit migrations**: `drizzle-kit generate` writes the SQL, you read and
commit it, `drizzle-kit migrate` runs it. For a development database whose rows don't matter, skip them and push:
`bunx codegen project database --push` ([Push](./consumer/drizzle.md#push)). It needs `drizzle-kit` (the exact version,
[Drizzle in a generated project](./consumer/drizzle.md)), the `drizzle.config.ts` that `project init` writes, and
`DATABASE_URL`.

The first migration and every later one go the same way. Start from a committed tree, change the YAML, then:

```bash
bunx codegen entity new --all
bunx drizzle-kit generate           # writes drizzle/<timestamp>_<name>/migration.sql. Read it: it can cut stored values
# Only when src/generated/database.sql is new or has changed: an empty migration of its own, and paste the file into it
bunx drizzle-kit generate --custom --name database_steps
git add -A                          # the YAML, the generated code and the migrations together
git commit -m "my change"
bunx drizzle-kit migrate
```

`database.sql` is [what the schema can't say](./consumer/drizzle.md#what-the-schema-cant-say). What to look for in the SQL:
[In review and in CI](./consumer/drizzle.md#in-review-and-in-ci).

A deploy runs these, in this order, with `DATABASE_URL` set in the shell:

```bash
set -e
bunx drizzle-kit migrate
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/generated/sync/electric.sql   # only when an entity syncs
bunx codegen project database --check
```

- **Then start the new code, and build the pages again.** In that order: the new code asks for columns the migration makes. An added column goes well both ways, since the old code doesn't ask for it. A dropped or renamed one breaks the
  old code from the migration until the new code runs: add the new column first, and drop the old one a deploy later.
- **Open pages of a live entity keep their rows** when a column is added. For up to a minute after the start nothing new reaches them, because Electric looks at its tables about once a minute. A deploy that waits a minute between the migration and the new code has no such gap. They have the new column once they are
  loaded again.
- **`migrate` exits 1 when a statement is refused, and nothing of what was pending stays.** Stop the deploy there.
- **`electric.sql` is applied after the migrations, every time:** a migration that makes a table does not publish it
  ([Streaming rows to the browser](./consumer/sync.md#set-up-the-database)).
- **`--check` asks about each entity's and installed subsystem's table, each tenant column's NOT NULL, and foreign keys of
  more than one column,** not about the rest of the schema. It exits 1 naming each that isn't as generated.

A renamed column, a new required field, a renamed choice, a database that has only ever been pushed to, and what CI runs:
[drizzle-kit](./consumer/drizzle.md#drizzle-kit).

## Subsystems

Each infrastructure subsystem has its own focused reference — install it with `codegen subsystem install <name>`. Events, jobs, bridge, integration and observability are composed for you: the regenerated `<paths.generated>/subsystems.ts` exports `SUBSYSTEM_MODULES` (spread once into `AppModule.imports`, after `DatabaseModule`), in the right order, configured by each subsystem's `codegen.config.yaml` block — do not register them again in `app.module.ts`. Cache, storage and auth are registered by hand (`CacheModule.forRoot(...)`, `StorageModule.forRoot(...)`, `AuthModule.forRoot(...)`); the install prints the call. Where a page shows `@shared/subsystems/<name>`, that is the vendored import: in `runtime: package` (the default) nothing is copied, and it is `@pattern-stack/codegen/runtime/subsystems/<name>/index`; a longer path (`…/<name>/core`) keeps its ending. Open the one you need; in-project coding agents get the same material, progressively disclosed, from the vendored `.claude/skills/` (see [Agent skills](#agent-skills)).

### Events subsystem

Transactional-outbox event bus: the `IEventBus` protocol, Drizzle + Memory backends, the generated `TypedEventBus` facade, authoring events as YAML, and entity `emits:` integration.

**Read [`consumer/events.md`](consumer/events.md)** when authoring a domain event, publishing inside a DB transaction, or registering `EventsModule`.

### Bridge subsystem

The durable, typed event-to-job bridge: the three reaction tiers, the reserved `events_*` pools (`BRIDGE_RESERVED_POOLS`), authoring `@JobHandler.triggers`, ordering, and the `codegen events consumers` fanout report.

**Read [`consumer/bridge.md`](consumer/bridge.md)** when running a job in reaction to an event, wiring the reserved pools, or choosing between an in-process subscriber / `publishAndStart` / a bridge trigger.

### Integration subsystem

The external-system integration engine: the `IChangeSource<T>` port (poll / CDC / webhook), `IIntegrationSink<T>`, `ExecuteIntegrationUseCase`, per-entity feature modules, the `detection:` config block, and the structured `changed_fields` audit log.

**Read [`consumer/integration.md`](consumer/integration.md)** when pulling or pushing data between your database and an external system (CRM, etc.).

### Auth subsystem

OAuth integration auth: the `OAuth2RefreshStrategy` template-method base, token-at-rest encryption, the OAuth state-store port, `withAuthRetry`, and the integration-store ports your app supplies.

**Read [`consumer/auth.md`](consumer/auth.md)** when wiring `AuthModule`, implementing a provider OAuth strategy, or refreshing tokens.

### OpenAPI subsystem

Swagger / OpenAPI surfacing: the `/docs` + `/docs-json` routes, the `openapi:` config block, BearerAuth, registering custom schemas on the `OPENAPI_REGISTRY`, and the Zod→OpenAPI mapping gotchas.

**Read [`consumer/openapi.md`](consumer/openapi.md)** when exposing API docs, customizing the OpenAPI document, or registering a non-entity schema.

## Streaming rows to the browser

`sync: electric` on an entity, the generated `sync/electric.sql`, the login Electric connects as, and
`codegen project sync --check`.

**Read [`consumer/sync.md`](consumer/sync.md)** when an entity's rows should reach the browser as they change, or when setting up Electric and its database.

## `app.module.ts` wiring

`AppModule` imports the `DatabaseModule` first, then the `@Global()`
`OpenApiModule` that provides the registry, then spreads the generated
module barrel:

```ts
// src/app.module.ts
import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from './shared/database/database.module';
import { GENERATED_MODULES } from './generated/modules';
import { OPENAPI_REGISTRY, OpenApiRegistry } from '@pattern-stack/codegen/runtime/shared/openapi'; // vendored: './shared/openapi'

@Global()
@Module({
  providers: [{ provide: OPENAPI_REGISTRY, useValue: new OpenApiRegistry() }],
  exports: [OPENAPI_REGISTRY],
})
class OpenApiModule {}

@Module({
  imports: [DatabaseModule, OpenApiModule, ...GENERATED_MODULES],
})
export class AppModule {}
```

`DatabaseModule` must come before `GENERATED_MODULES` so the `DRIZZLE`
provider exists when generated modules instantiate.

`GENERATED_MODULES` starts with `KnownErrorsModule` (`runtime/nest-error-filter.ts`): one global exception filter that
answers every error the runtime knows with its own status instead of a 500.

- A write the database refused on a constraint: a foreign key that names no row is **422** `foreign_key_violation`,
  values that break a `checks:` entry or a field's range **422** `check_violation` (`constraint` names the rule), a
  taken unique value **409** `unique_violation`, a delete of a row another still references **409** `still_referenced`.
  The body is `{ statusCode, error, code, fields, constraint, message }`, where `fields` names the request's properties
  (`projectId`). It is empty for a `check_violation`, where Postgres names no column, and for a `still_referenced`, where
  Postgres lists the whole key and never says which part moved.
- An application error your code throws (`NotFoundError`, `ForbiddenError`, … from `runtime/errors.ts`): its status.
- Work in a workspace, for somebody who named none: **400** `workspace_required`.
- Rows that depend on who is asking (a workspace's, a person's), for a request nobody signed: **401** `unauthenticated`. For an API
  key with a role and no person, where the rows are a person's: **403** `person_required`.

  The last three are the caller's to fix, so they are answered only where the request itself lacks it. In work your code starts
  as somebody else (`runAs`, `withOrgScope`, `withAllTenants`) the same error is your code's mistake: a 500, in the log.
- An include outside a route's allowlist: **400** `include_not_allowed`.
- Another write was in the way (a deadlock, or a serialization failure): **409** `try_again`. Send the same request again,
  as it is. See [Two writes in each other's way](#two-writes-in-each-others-way).

#### Two writes in each other's way

Postgres ends one of two transactions that wait for each other (`40P01`), and under repeatable read or serializable one that
lost a race (`40001`). A write of a generated service is run a second time before anybody sees that, so the 409 means it was
tried twice.

In your own transaction (`db.transaction`, `writing`, `inTransaction` or `inSavepoint`, the `eav` create and update use cases) it is tried
once, and you get a `GivenUpError`. Let it go up. Don't catch it inside: the transaction is gone, and Postgres answers its
`COMMIT` with a rollback and no error, so you would be told it saved. To try yours again, wrap it, and keep mails and calls
to others out of it:

```ts
import { onceMore } from '@shared/given-up';

await onceMore(null, () => db.transaction(async (tx) => { /* statements only */ }));
```

An override in a repository may run twice, so it only reads and writes; so may a row of `typedWriteEvents`, so it only publishes. A service base that overrides `writing`,
`recordWrite` or `emitUpserted` is not retried: its writes answer the 409 after one try. If one operation of yours commits
two transactions, the first stays saved. An error you throw then says so with `saved = true` on its class: it is answered as
the error it is, never with "send it again".

On the Redis and the memory bus an event is sent before the commit, so a write that is tried again after its commit failed
sends it twice.

Every other error keeps Nest's own handling. The list is framework-free (`runtime/known-errors.ts`), and the Hono layer
answers from it too, so both send the same body. Nest runs one filter per exception, the last registered first: a
catch-all filter of your own takes these over.

Next is `AccessModule`. It asks your `IUserContext` who each request is from, before anything else runs, and enters the request as
them, or as nobody (see [Who a request runs as](#who-a-request-runs-as)). It also gives any module `ACCESS`, the step that turns a
requester's roles into what they may do, and `REQUESTER_OF`. `OpenApiModule` is
`@Global()` so every generated module's `@Inject(OPENAPI_REGISTRY)`
resolves without the feature module having to import anything extra —
NestJS's DI doesn't propagate providers from a parent into imported
feature modules by default, so a plain AppModule-level provider wouldn't
reach `AccountsModule` / `ContactsModule` / etc. The registry is the
singleton consumed by every generated entity module (OPENAPI-2) and read
by `main.ts` at boot to build the Swagger document (OPENAPI-4) — never
instantiate `new OpenApiRegistry()` anywhere else. Any non-codegen modules you author (`AuthModule`,
`HealthModule`) go in the same `imports:` array — the barrel is
additive, not exclusive. See
[ADR-017](./adrs/ADR-017-barrel-files-over-injects.md) for why codegen
writes a barrel instead of mutating this file.

`codegen project init` also drops a default `src/main.ts` that imports
`openapiConfig` from the generated `src/generated/app-config.ts`, awaits
`registry.build(...)`, and calls `SwaggerModule.setup(openapiConfig.path, app, document)`
when `openapiConfig.enabled` is true. The app never parses `codegen.config.yaml`:
the generator validates the `openapi:` block and writes it into that module
(see `codegen.config.yaml` below). If your project already owns `main.ts` (custom
logging, Helmet, CORS, etc.), run `codegen project upgrade-openapi`, or copy this
block into your own bootstrap:

```ts
// src/main.ts (excerpt — paste into your existing bootstrap)
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { OPENAPI_REGISTRY, OpenApiRegistry, withTagGroups } from '@pattern-stack/codegen/runtime/shared/openapi'; // vendored: './shared/openapi'
import { openapiConfig } from './generated/app-config';
import { OPENAPI_GROUPS } from './generated/openapi-groups';
import { NEST_SWAGGER_PLUGINS } from '@pattern-stack/codegen/runtime/http/tag-group-headings'; // vendored: './shared/http/tag-group-headings'

// inside async function bootstrap(), after `await NestFactory.create(AppModule)`:
if (openapiConfig.enabled) {
  const registry = app.get<OpenApiRegistry>(OPENAPI_REGISTRY);
  const registryDocument = await registry.build({
    title: openapiConfig.title,
    version: openapiConfig.version,
    description: openapiConfig.description,
  });
  const docBuilder = new DocumentBuilder()
    .setTitle(openapiConfig.title)
    .setVersion(openapiConfig.version);
  if (openapiConfig.description) docBuilder.setDescription(openapiConfig.description);
  if (openapiConfig.auth === 'bearer') docBuilder.addBearerAuth();
  const document = SwaggerModule.createDocument(app, docBuilder.build());
  document.components = {
    ...document.components,
    schemas: { ...(document.components?.schemas ?? {}), ...registryDocument.components.schemas },
  };
  SwaggerModule.setup(openapiConfig.path, app, withTagGroups(document, OPENAPI_GROUPS), {
    swaggerOptions: { persistAuthorization: true, plugins: NEST_SWAGGER_PLUGINS },
  });
}
```

`withTagGroups` lists the document's tags and groups them (`x-tagGroups`), one group per `context:` of your entities.
A route you wrote yourself lands in the `Other` group. `NEST_SWAGGER_PLUGINS` draws a heading above each group on
Swagger's page, and keeps Swagger's own download plugin, which a `plugins` list of yours would replace.
A token pasted into the page stays in the browser's `localStorage`, readable by any script on that address, until somebody logs out in the page's dialog; leave `persistAuthorization` out to forget it at a reload.

## Application logger

`@pattern-stack/codegen/runtime/shared/logging` ships a compact console logger
plus a `LOG_LEVEL` threshold knob. It replaces Nest's default
`ConsoleLogger`, whose preamble — `[Nest] <pid>  - <full locale date>   LEVEL
[Context]` (~55 chars) — wraps 2–3× in split-pane dev TUIs (process-compose,
tmux), and gives consumers a log-level dial they otherwise lack (the generated
entrypoints pass no `logger:`, so every subsystem `debug` line — e.g.
EventScheduler's per-slot `materialised …` — always prints).

`CompactConsoleLogger` drops the `[Nest] <pid>  - ` prefix (a supervisor pane
header already names the process) and shortens the timestamp to `HH:mm:ss`:

```
12:48:42   LOG [EventScheduler] materialised 2 slot(s)
```

Hand it to `NestFactory` in your entrypoint:

```ts
// src/main.ts
import { createAppLogger } from '@pattern-stack/codegen/runtime/shared/logging';

const app = await NestFactory.create(AppModule, { logger: createAppLogger() });
```

```ts
// src/worker.ts (standalone worker)
const app = await NestFactory.createApplicationContext(WorkerAppModule, {
  logger: createAppLogger(),
});
```

### `LOG_LEVEL` threshold

A single severity threshold enables that level and everything above it
(`verbose < debug < log < warn < error < fatal`); the default is `log`.

| `LOG_LEVEL` | Enabled levels |
|---|---|
| _(unset)_ / `log` | `log`, `warn`, `error`, `fatal` |
| `debug` | `debug` and above |
| `verbose` | everything |
| `warn` | `warn`, `error`, `fatal` |

Unknown values warn once and fall back to `log`. `createAppLogger(threshold?)`
takes an explicit override that wins over the env var — CLI tools pass `'warn'`
to stay quiet regardless of the ambient `LOG_LEVEL`:

```ts
const logger = createAppLogger('warn'); // ignores LOG_LEVEL
```

> The generated entrypoints don't yet wire this automatically — pass
> `createAppLogger()` yourself in `main.ts` / `worker.ts` (a future codegen
> release will scaffold it into the worker template).

## Who may call a generated route

Every generated route needs somebody signed in, on Nest and on Hono, whichever sign-in the app uses. A request from nobody is a 401, and nothing
reaches the database. No option turns this off, and [an app nobody can sign in to](#an-app-nobody-can-sign-in-to) doesn't start. [On Hono](#who-is-asking) it is the requester port that says who is asking. On Nest:

- **Who is signed in** is what your `IUserContext` answers. Bind it under `AUTH_USER_CONTEXT`; nothing goes in `main.ts`
  ([Who a request runs as](#who-a-request-runs-as)). A sign-in of your own that is only a guard, one that sets
  `req.user` say, needs one too (the lines are below): who is asking is looked up before any guard runs.
- **Your own routes and guards are yours.** This guard is on the generated controllers and the live feeds' route alone, and runs after your global guards. `AuthModule` puts
  its guard on every route of the app: then a route of your own needs somebody signed in too, unless it says `@Public()`.
- **In a microservice, `AuthModule`'s guard is also before each `@MessagePattern` handler** that shares the app's global guards, and nobody has a requester
  there yet. Mark such a handler `@Public()`, and have it say who it runs as: `access.runAs(systemActor(tenantId), fn)`. The generated routes' own guard never
  reaches one.
- **`@Public()`**, from the auth subsystem or `runtime/nest-signed-in.guard`, takes either guard off a route, so a route of your own answers
  anybody. A generated route answers nobody with a 401 all the same: its service asks for a permission, and nobody holds one. Your guard's own public
  mark is not read here.
- **A requester with a role is somebody,** as an API key is. So don't give a request nobody signed a role in a step of your own: it gets past every guard. An app
  that means to serve strangers has a role for them, `public`, which your sign-in answers with: [An app for everybody](#an-app-for-everybody).
- **To check an app,** ask a list route of an entity that has no tenant, without signing in: `curl -i https://<your app>/<global prefix, if any>/<plural>` answers 401.
  (In an app for everybody it answers what the role `public` may read, and a 403 for the rest.)

**Your own sign-in, for the generated routes:**

```ts
import { AUTH_USER_CONTEXT } from '@pattern-stack/codegen/runtime/constants/tokens'; // vendored: ./shared/constants/tokens
import type { IUserContext } from '@pattern-stack/codegen/runtime/user-context'; // vendored: ./shared/user-context

// app.module.ts, in AppModule's providers. It reads what your sign-in reads, and checks the credential itself: it can't read the
// `req.user` a guard sets.
{ provide: AUTH_USER_CONTEXT, useValue: {
  getCurrentUserId: async (req) => (await userOf(req))?.id ?? '',   // '' when nobody is signed in
} satisfies IUserContext }
```

Neither the auth subsystem nor `AuthModule` is needed for it.

### On Hono: the requester port

The port, its rules and an example for development are in [Who is asking](#who-is-asking).

## An app nobody can sign in to

An app that gives something only to somebody signed in, and has no sign-in, doesn't start. Every request would be a 401. The error names what would be
closed, and the ways out:

```
nobody can sign in to this app, so every route of account, contact and invoice would answer 401. Bind an IUserContext under AUTH_USER_CONTEXT in AppModule's providers. …
```

| | It stops when | Where |
|---|---|---|
| Nest | an entity has REST routes, or something is a live feed, and no `IUserContext` is bound under `AUTH_USER_CONTEXT`; or, whatever is served, the one that is bound isn't [an ordinary singleton](#who-a-request-runs-as) | in `app.listen()` (or `app.init()`), before any `onModuleInit` |
| Hono | an entity has a way in (REST, tRPC or MCP), or something is a live feed, and `createApp` got no `requester` | in `createApp`, its first line. With identity installed it never does: identity is the port |

**It starts without a sign-in** when it has none of these: no entity yet, or `api: false` on every one. Routes you wrote
yourself don't count. A worker or a script starts too: on Nest one made with `NestFactory.createApplicationContext`, on Hono one that never calls `createApp`.

Three ways out: the sign-in you have, one for development, or a role for strangers.

### The sign-in you have

A middleware or a guard of your own is not one the app can ask. Leave it, and read the same session or token here:

```ts
// Nest: src/app.module.ts, in AppModule's providers
{ provide: AUTH_USER_CONTEXT, useValue: {
  getCurrentUserId: async (req) => (await userOf(req))?.id ?? '',
  resolveRequester: async (req) => {
    const user = await userOf(req);               // yours: null when nobody is signed in
    return user ? { userId: user.id, tenantId: user.workspaceId, roles: [user.role] } : {};
  },
} satisfies IUserContext }

// Hono: src/main.ts
createApp(app, { listenOn, requester: { resolve: async (request) => {
  const user = await userOf(request.header('authorization'));
  return { requester: user ? { userId: user.id, tenantId: user.workspaceId, roles: [user.role] } : {} };
} } })
```

Leave `tenantId` out in an app with no `tenant_scoped` entity. `roles` are names from `access.roles` in `codegen.config.yaml`; left out, somebody signed in
has `default_role`. Where the imports come from is [above](#who-may-call-a-generated-route); what a sign-in may read, and a session on Nest, is in
[Who a request runs as](#who-a-request-runs-as).

### For development

A few lines that sign in one fixed user, or whoever sends a key: [A sign-in for development](#a-sign-in-for-development).

### An app for everybody

Say so with a role, so that what a stranger may do is written down with the rest, and printed in `ACCESS.md`:

```yaml
# codegen.config.yaml
access:
  roles:
    public:
      about: Anybody who reaches the app, signed in or not.
      grants:
        - { entity: article, actions: [read] }
```

```ts
// Nest: src/app.module.ts, in AppModule's providers
{ provide: AUTH_USER_CONTEXT, useValue: {
  getCurrentUserId: async () => '',
  resolveRequester: async () => ({ roles: ['public'] }),
} satisfies IUserContext }

// Hono: src/main.ts
createApp(app, { listenOn, requester: { resolve: async () => ({ requester: { roles: ['public'] } }) } })
```

Run `codegen entity new --all` after changing the roles. A stranger may then read articles, and gets a 403 `not_granted` for anything else.

- **A stranger is somebody from then on.** They get past the generated guard, `AuthModule`'s and `requesterStep`, so also into a route of your own behind one.
  Ask for a permission there (`new Access<Permission>().require(…)`).
- **If people sign in too,** answer `public` only where you would have answered nobody, and write `includes: [public]` on the roles they get. Otherwise they may
  do less than a stranger.
- **`public` is no person and names no workspace.** The rows of a `tenant_scoped` entity are a 400 `workspace_required` unless your sign-in gives a `tenantId`
  beside the role, those of a `user_tracking` one a 403 `person_required`, and a live feed is a 401.

### In your app's own HTTP tests

A test that starts the app needs a sign-in too. This one takes whoever the test names, so a request without the header is still nobody's:

```ts
// Nest, with @nestjs/testing
const testSignIn: IUserContext = {
  getCurrentUserId: async (req) => (req as { headers: Record<string, string | undefined> }).headers['x-test-user'] ?? '',
};
const testing = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(AUTH_USER_CONTEXT).useValue(testSignIn)
  .compile();
const app = testing.createNestApplication();
await app.init();
await request(app.getHttpServer()).get('/accounts').set('x-test-user', USER_ID).expect(200);   // supertest

// Hono: `app` is your composed app, started. The app answers only its own names, so the request says one: `host`
const { listenOn } = app.system('settings').http;
const http = createApp(app, { listenOn, requester: { resolve: async (request) => ({ requester: { userId: request.header('x-test-user') } }) } });
const answer = await http.request('/accounts', { headers: { host: 'localhost', 'x-test-user': USER_ID } });   // 200
```

- They hold what `default_role` grants. To test as another role, answer `roles` too (on Nest in `resolveRequester`), and `tenantId` for a `tenant_scoped` entity.
- **`overrideProvider` replaces what `AppModule` binds, and does nothing when it binds none.** Then give the testing module the provider itself:
  `createTestingModule({ imports: [AppModule], providers: [{ provide: AUTH_USER_CONTEXT, useValue: testSignIn }] })`.
- With identity on Hono, `createApp` takes no `requester`: send what your `principal-source.ts` reads.

## A new person's first minute

Somebody signs in and is in no household. They make one and become its first member. Their next request names it, and reads it.

The household is the [tenant](../consumer-skills/entities/yaml-reference.md#the-tenants-own-table): each person reads and changes only the
one their request names. You can model households yourself, or have identity do it with workspaces.

### Your own `household` and `member`

The two entities:

`entities/household.yaml`:

```yaml
# What a member's own table points at is the tenant (TEN-2): a person reads and changes the one household their request names.
entity:
  name: household
  plural: households
  context: home

fields:
  name: { type: string, required: true, max_length: 255 }
  slug: { type: string, required: true, max_length: 63 }

unique_indexes:
  - fields: [slug] # over every household: a taken one is a 409
    natural_key: true

behaviors:
  - timestamps
  - soft_delete

queries:
  - name: search
    filters: [slug]
    search: name
```

`entities/member.yaml`:

```yaml
# Who is in a household (TEN-2). `user_id` is the id your sign-in answers with.
entity:
  name: member
  plural: members
  context: home

tenant_scoped: true

fields:
  user_id: { type: uuid, required: true }
  role: { type: enum, choices: [owner, member], required: true }

relationships:
  household:
    type: belongs_to
    target: household
    foreign_key: household_id

unique_indexes:
  - fields: [user_id] # once in a household

queries:
  - by: [user_id]
```

`member` points at the household and says `tenant_scoped: true`: each household sees its own members. An entity whose rows are
meant to be everybody's says `tenant_scoped: false`, or `entity new` warns of it.

In `codegen.config.yaml`, name the column, and add these two roles to the ones you have:

`codegen.config.yaml`:

```yaml
tenancy:
  column: household_id
access:
  roles:
    newcomer:
      about: Is signed in, and their request names no household of theirs.
      grants:
        - { entity: household, actions: [read] }
        - { entity: member, actions: [read] }
    founder:
      about: Is making a household, for as long as that takes. No sign-in answers with it.
      grants:
        - { entity: household, actions: [create] }
        - { entity: member, actions: [create] }
```

- **`member.role` is a role's name.** Give your `owner` and `member` roles what their people may do with these two entities: at least `read` of
  each. Give `create`, `update` and `delete` of `member` to `owner` alone. Whoever holds them can make somebody an owner.
- **Give `household.create` to nobody else.** The generated `POST /households` makes a household with no member, and then nobody can name it.
- **A taken `slug` is a 409.** The slug is unique over all households, so the answer tells that another household has it.

Then your code. It goes in `src/households/`, beside a `src/session.ts` of yours: `userOf(header)` returns the id of whoever signed in, or
`null`. The imports are for `runtime: vendored`. With `runtime: package`, write `@pattern-stack/codegen/runtime/…` for `../shared/…`.

**The sign-in checks that the person is a member of the household the request names.** The library can't check it: anybody can send any id.

`src/households/my-households.ts`:

```ts
import type { CreateHouseholdDto } from '../modules/home/households/dto/create-household.dto';
import type { Household } from '../modules/home/households/household.entity';
import type { HouseholdService } from '../modules/home/households/household.service';
import type { MemberService } from '../modules/home/members/member.service';
import { userOf } from '../session'; // yours: the id of whoever signed in, or null
import type { GrantResolver } from '../shared/access/index';
import { namesUser, NOBODY, requireRequester, withAllTenants, type RequesterContext } from '../shared/base-classes/tenant-context';
import { personRequired } from '../shared/requester';
import type { DrizzleClient } from '../shared/types/drizzle';

export class MyHouseholds {
  constructor(
    private readonly db: DrizzleClient,
    private readonly access: GrantResolver,
    private readonly households: HouseholdService,
    private readonly members: MemberService,
  ) {}

  /** Your sign-in's answer: who sent this request, and in which household. */
  async asking(header: (name: string) => string | undefined): Promise<RequesterContext> {
    const userId = await userOf(header);
    if (userId === null) return NOBODY;
    // Anybody can write any id in the header. Only a member of that household gets it as their tenant.
    const member = (await this.membershipsOf(userId)).find((m) => m.householdId === header('x-household'));
    if (member === undefined) return { userId, roles: ['newcomer'] };
    return { userId, tenantId: member.householdId, roles: [member.role] };
  }

  /** Makes a household, with whoever asks as its first member. Both rows are saved, or neither is. */
  async start(input: CreateHouseholdDto): Promise<Household> {
    const userId = whoAsks();
    const founder = { userId, roles: ['founder'] };
    return this.db.transaction(async (tx) => {
      const household = await this.access.runAs(founder, () => this.households.create(input, tx));
      const inside = { ...founder, tenantId: household.id };
      await this.access.runAs(inside, () => this.members.create({ userId, role: 'owner' }, tx));
      return household;
    });
  }

  /** Every household whoever asks is a member of. */
  async mine(): Promise<Household[]> {
    const ids = (await this.membershipsOf(whoAsks())).map((m) => m.householdId);
    return withAllTenants(() => this.households.findByIds(ids));
  }

  /** Read over all households: which ones they are in is the question. */
  private membershipsOf(userId: string) {
    return withAllTenants(() => this.members.findByUserId(userId));
  }
}

function whoAsks(): string {
  const requester = requireRequester();
  if (!namesUser(requester)) throw personRequired();
  return requester.userId;
}
```

On Nest, add this file, then put `MyHouseholdsModule` in `AppModule`'s imports and `{ provide: AUTH_USER_CONTEXT, useClass: SignIn }` in its
providers:

`src/households/nest.ts`:

```ts
import { Body, Controller, Get, Inject, Injectable, Module, Post, UseGuards } from '@nestjs/common';
import { CreateHouseholdSchema, type CreateHouseholdDto } from '../modules/home/households/dto/create-household.dto';
import { HouseholdService } from '../modules/home/households/household.service';
import { HouseholdsModule } from '../modules/home/households/households.module';
import { MemberService } from '../modules/home/members/member.service';
import { MembersModule } from '../modules/home/members/members.module';
import { ACCESS, DRIZZLE } from '../shared/constants/tokens';
import { SignedInGuard } from '../shared/nest-signed-in.guard';
import { ZodValidationPipe } from '../shared/pipes/zod-validation.pipe';
import type { IUserContext } from '../shared/user-context';
import { MyHouseholds } from './my-households';

/** Who is asking. Bind it in AppModule's providers. */
@Injectable()
export class SignIn implements IUserContext {
  constructor(@Inject(MyHouseholds) private readonly my: MyHouseholds) {}

  resolveRequester(req: unknown) {
    const { headers } = req as { headers: Record<string, string | undefined> };
    return this.my.asking((name) => headers[name]);
  }

  async getCurrentUserId(req: unknown) {
    return (await this.resolveRequester(req)).userId ?? '';
  }
}

@UseGuards(SignedInGuard)
@Controller('my/households')
export class MyHouseholdsController {
  constructor(@Inject(MyHouseholds) private readonly my: MyHouseholds) {}

  @Post()
  start(@Body(new ZodValidationPipe(CreateHouseholdSchema)) input: CreateHouseholdDto) {
    return this.my.start(input);
  }

  @Get()
  mine() {
    return this.my.mine();
  }
}

@Module({
  imports: [HouseholdsModule, MembersModule],
  controllers: [MyHouseholdsController],
  providers: [
    {
      provide: MyHouseholds,
      inject: [DRIZZLE, ACCESS, HouseholdService, MemberService],
      useFactory: (...deps: ConstructorParameters<typeof MyHouseholds>) => new MyHouseholds(...deps),
    },
  ],
  exports: [MyHouseholds],
})
export class MyHouseholdsModule {}
```

On [Hono](#an-http-server-on-hono), add this file, and call `appWithHouseholds` in `main.ts` where it calls `createApp`:

`src/households/hono.ts`:

```ts
import type { Hono } from 'hono';
import { defineCommand } from '@pattern-stack/wiring/commands';
import type { App } from '../generated/commands';
import { createApp, type CreateAppOptions } from '../generated/http';
import { CreateHouseholdSchema } from '../modules/home/households/dto/create-household.dto';
import { attempt } from '../shared/commands';
import { jsonBody, nestJson, requesterStep, runRouted } from '../shared/http/hono';
import type { RequesterPort } from '../shared/requester';
import { MyHouseholds } from './my-households';

const START = defineCommand({
  name: 'my household start',
  summary: 'Make a household, with yourself as its first member',
  effect: 'side-effect',
  input: CreateHouseholdSchema,
  run: (my: MyHouseholds, input) => attempt(() => my.start(input)),
});

/** `createApp`, with your sign-in and the two routes. Serve it in `main.ts`, in the place of `createApp`. */
export function appWithHouseholds(app: App, options: Omit<CreateAppOptions, 'requester'>): Hono {
  const { household, member } = app.module('home');
  const access = app.system('access');
  const my = new MyHouseholds(app.system('database').db, access, household.service, member.service);
  const requester: RequesterPort = {
    resolve: async (request) => ({ requester: await my.asking((name) => request.header(name)) }),
  };
  const http = createApp(app, { ...options, requester });
  const signedIn = requesterStep(requester, access);
  http.get('/my/households', signedIn, async (c) => nestJson(c, await my.mine(), 200));
  http.post('/my/households', signedIn, async (c) => {
    const read = await jsonBody(c);
    return read.ok ? runRouted(c, START, my, { sent: read.body }, 201) : read.response;
  });
  return http;
}
```

What a client then sends, in order:

`first-minute.ts`:

```ts
/** What the page sends in somebody's first minute. `signIn` is the header your sign-in reads. */
export async function firstMinute(api: string, signIn: Record<string, string>) {
  const send = async (path: string, headers = {}, init: RequestInit = {}) => {
    const answer = await fetch(api + path, { ...init, headers: { ...signIn, ...headers } });
    if (!answer.ok) throw new Error(`${path}: ${answer.status} ${await answer.text()}`);
    return answer.json();
  };

  const none = await send('/my/households'); // []
  const made = await send(
    '/my/households',
    { 'content-type': 'application/json' },
    { method: 'POST', body: JSON.stringify({ name: 'The Smiths', slug: 'smiths' }) },
  );
  const inside = { 'x-household': made.id }; // every request from now on
  const household = await send(`/households/${made.id}`, inside);
  const members = await send('/members', inside); // you, the owner
  const mine = await send('/my/households'); // the one you made
  return { none, made, household, members, mine };
}
```

### With identity (Hono)

[Identity](#who-is-asking) has the workspaces and memberships, and checks on every request that the person is a member of the workspace
it names. You write none of the above.

1. `GET /workspaces/mine` answers `[]`.
2. `POST /workspaces` with `{ "name": "The Smiths", "slug": "smiths" }` makes one, with the person as its owner. A slug another workspace has is
   a 409 here too.
3. Every request from then on names it in the `X-Workspace` header. With `identity.workspace_from: path`, the path starts `/w/<id>` instead:
   `/w/<id>/projects`. `/workspaces` and `/workspaces/mine` stay as they are.
4. `GET /workspaces/mine` lists it, with their role. A person in two workspaces sees both there, and each request reads the one it names.

The membership there decides their role.

## `codegen.config.yaml`

What `project init` writes (backend only), plus the `semantic` switch:

```yaml
# yaml-language-server: $schema=./node_modules/@pattern-stack/codegen/src/schema/codegen-config.schema.json
runtime: package                    # import the runtime from the package (ADR-037); `vendored` copies it into src/shared/

target:                             # the data layer generated code is written for (ADR-047)
  database: postgres
  orm: drizzle

paths:
  backend_src: src                  # backend writes to <backend_src>/modules/<plural>/
  entities: entities
  events_dir: events                # top-level events/*.yaml source for event codegen
  generated: src/generated          # ADR-017 barrels land here

generate:
  frontend: false                   # emit Electric-SQL frontend pipeline?
  semantic: false                   # emit the semantic model? (needs @pattern-stack/query-surface, below)
  trpc: false                       # a tRPC router over the commands? (wiring: pattern-stack with http: hono)
  mcp: false                        # an MCP server over the commands? (the same target; docs/consumer/mcp.md)

access:                             # who can do what (ADR-049): the roles, one grant set over the `work` context
  default_role: member
  grant_sets:
    do_the_work:
      about: Read and change everything in the work context.
      grants:
        - { context: work, actions: [read, create, update, delete] }
  roles:
    member: { about: Does the work., grants: [do_the_work] }
    admin: { about: Runs the app. Has what a member has until you grant it more., includes: [member] }
    owner: { about: Owns the app. Has what an admin has until you grant it more., includes: [admin] }
    system: { about: "What jobs, integration runs and event handlers run as. No person has it.", grants: [do_the_work] }

contexts:
  work:
    grant_children_automatically: true   # an entity that says `context: work` is covered, now and later
```

The example entity in `<entities>/README.md` says `context: work`, so a project that starts from it generates. **An
entity in no context, or in one of your own, stops `entity new` until you say who may use it.** Nothing is written, and the
message has the lines to paste and the line of the file they go after:

```
access: no role is granted these, so nobody could use them:

  task.read, task.create, task.update, task.delete

Grant them.
In codegen.config.yaml, after line 24, in access.grant_sets.do_the_work.grants:

        - { entity: task, actions: [read, create, update, delete] }

The roles member, admin, owner and system then have them. member is the default role, so everybody who signs in does.

Or say that no role has them.
In codegen.config.yaml, after line 38, in access.nobody:

  nobody:
    - task.read
    …
```

The lines go to a list somebody already works with, and the message says who then has them, so check the roles it names. An app with no `access:` block
is given a whole one, which lets everybody who is signed in do what they could do before; take away what they shouldn't
have. `subsystem install identity` and `auth-integrations` list their own entities' permissions under `nobody` and say
which to grant to whom.

The `work` entry is reported as reaching nothing until an entity is in it: a warning. `codegen project access` prints the
table and what a read also shows; `--check` fails on a warning too.

**Asking for a permission in your own code.** Every public method of a generated service starts by asking for its own. On a
subclass of one, yours asks through `this.access`; anywhere else, through `new Access<Permission>()` (`runtime/access/index`,
with `Permission` from `<generated>/permissions.ts`). `require('task.reassign')` throws a 401
when nobody is signed in and a 403 when their roles don't grant it; `allows(…)` answers yes or no. It reads what the
requester carries, so there is nothing to inject. The generated HTTP layer puts it there for every request, on both targets. Say what
the roles are: `[]` is somebody with none, who holds nothing, and leaving `roles` out gives them `default_role`.

#### Who your code runs as

Work nobody started runs as the app itself, in the role `system`: a job's steps, an event's handlers, an integration run.
It holds what `access.roles.system` grants, and nothing else, so grant it what that code asks for. Everything else says who
it is, through one call, on `app.system('access')` (pattern-stack) or `@Inject(ACCESS)` (Nest):

| Your code | Call |
|---|---|
| A job's step, an event's handler, a sync's source and sink | Nothing. It runs as `system`, in the tenant the run or the event names. |
| The same, acting for one person (with identity) | `app.system('requester').runAs({ principalId, workspaceId }, fn)`: their membership decides, and a stranger is refused. |
| The same, without identity | `access.runAs({ userId, tenantId, roles: ['member'] }, fn)` |
| A script or a maintenance command | `access.runAs(systemActor(tenantId), fn)`; `systemActor(null)` for the rows that belong to no tenant |
| Work that spans tenants | `withAllTenants(fn)` to read them, then `withTenantScope(tenantId, fn)` around each one's work |
| Behind a route, on either target; or a handler you mount in Nest's `main.ts` after `NestFactory.create`, or on what Hono's `createApp` returns | Nothing. It runs as whoever signed in, or as nobody. |
| The generated broadcast gateway's `mayJoin` | Nothing. It runs as whoever the socket's handshake is from, with their grants. Nobody never gets there. |
| A Nest gateway or message handler of your own. Nest runs neither middleware nor the global guard there, so nobody has said who it is | `access.runAs(await requesterOf(client.request), fn)`, with `@Inject(REQUESTER_OF)` (`RequesterOf`) and `@Inject(ACCESS)` |
| Something on Hono that answers in its own words | A route: `requesterStep(requester, access)` before it, which answers the refusal. Anything else: `const who = await resolveRequester(requester, access, factsOf(request))`, which throws your sign-in's refusal, then `if (namesNobody(who)) throw nobodySignedIn()`: a requester who names nobody is not refused for you |

`withRequester`, `withUserScope`, `withOrgScope` and `withSuperuserScope` carry no grants, so a permission asked for inside
one throws `MissingGrantsError`.

**Never call `app.listen()` inside any of these**, `runAs` with them: put it around the seed or the start-up job alone. Every
request still starts clean, but whatever your app does before the generated modules are up would run as that actor.

#### Who a request runs as

Every request is somebody or nobody. Your sign-in says which, before any route: `IUserContext` on Nest, the requester port on
Hono (identity's, or the one you pass to `createApp`). With nobody signed in `tryGetRequester()` gives a requester that names
nobody (`namesNobody(requester)`), never `undefined`, so don't ask whether there is one.

**A public route** runs as whoever signed in, or as nobody:

| | A public route is | A route that needs somebody is |
|---|---|---|
| Nest | one of your own; once `AuthModule` is imported, one marked `@Public()` | every generated one; every other one too, once `AuthModule` is imported |
| Hono | a route you mount on the app `createApp` returns | every command's; your own takes `requesterStep(requester, access)` |

- For nobody, every method of a generated service is a 401 there: it asks for a permission, and nobody holds one. A repository asks for none: it
  reads what belongs to nobody, and rows that are a workspace's or a person's are a 401. To do the app's own work in
  it, call `runAs(systemActor(tenantId), fn)`, which may do what the role `system` is granted.
- On Nest, an `@Sse()` stream or any other subscription runs as whoever publishes to it, not as whoever opened it. Take the requester when the stream
  opens (`requireRequester()`), and run each read inside `access.runAs(requester, fn)`.
- On Hono, a `ReadableStream` that pulls after the handler has returned has lost the requester: read first, or use Hono's `stream`.

**What your sign-in runs as.** Finding out who is asking is the app's own work, so it runs as the app itself, in no tenant: it may look
an API key up in an entity whose rows are one person's. A `tenant_scoped` one throws, because nobody has said the tenant yet. Read it
inside `withTenantScope(tenantId, fn)`, or, when the key is what says the tenant, inside `withAllTenants(fn)`, and build the answer after it:

```ts
const key = await withAllTenants(() => keys.findByToken(token));
return key ? { userId: key.userId, tenantId: key.tenantId, roles: [key.role] } : …;   // not inside withAllTenants
```

**Looking somebody up through a generated service asks for its permission,** so grant the role `system` that read (`api_key.read`, say). Without it
everybody who signs in that way is refused: a 401 on Nest, with the reason in the log, and on Hono a 403 that names the permission. A repository asks for nothing.

Return who signed in, never a copy of the requester it runs as. Only what a sign-in may say comes through: never every tenant's rows, and
never the role `system`.

- **If an admin can act as one of your users, say who is really there:** `{ userId: 'ben', roles: […], actedBy: 'the-admin' }`, from `resolveRequester` or your requester
  port. It is no right: every row and permission stays Ben's. An OAuth connect needs it, because the account it saves is the one the browser is signed in to, the
  admin's: with `actedBy` it answers 403 `acting_as_another`, and without it nothing can tell, and the admin's account takes the place of Ben's. With
  identity, which is told a user's id alone, enter it in a step before your connect and callback routes, after `requesterStep(…)` where there is one:
  `enterRequest({ ...requireRequester(), actedBy }, next)`. Said once, it holds for the rest of the request, in whatever a step or a scope enters after it.
- **Don't share a batching loader, a cache's pending call or a queue between your sign-in and your routes.** What one starts, the other may
  finish, and a route's read would run inside a look-up: as the app, over every user's rows.
- **Every route waits for your sign-in**, one that needs nobody too. If it hangs, so does a health check. Put that where the sign-in isn't
  asked: on Hono an app of yours in front (`outer.get('/health', …)` on the `outer` of [A page on another origin](#a-page-on-another-origin); it isn't behind the address check either); on Nest the adapter,
  before the app is made (`const server = new ExpressAdapter(); server.get('/health', …); NestFactory.create(AppModule, server)`).
- **On a public route, a sign-in that is down makes signed-in people nobody**, so what needs somebody answers 401 there. It is logged. Don't
  let a client sign its user out on a 401 from such a route alone.
- **On Nest, bind your `IUserContext` as an ordinary singleton.** One that is request-scoped or transient, or that injects something request-scoped
  (Nest's `REQUEST`, a database made for each request), can't be asked: the app doesn't start, whatever it serves, and says so. Read what you need from the
  request it is handed.
- **On Nest, mount a handler in `main.ts`, not in a module's constructor.** That constructor may run before anybody is looked up, and then the handler
  has no requester at all: a read of a workspace's or a person's rows throws.

On Nest, one that throws means nobody is signed in; it is logged unless it is a 401. On Hono it is a 500 where a command runs, and
nobody on a route of your own.

**A session or parsed cookies on Nest.** Your `IUserContext` may read `req.session` or `req.cookies`: add the middleware with `app.use(session(…))` in `main.ts`, or
in `AppModule`'s own `configure()`. A request nobody was found for is asked about a second time, after those and before the guards.

- **From another module it comes too late,** and everybody is signed out: a session package that brings a module of its own, say. Nest runs that module's
  middleware after the second time. Set the session up in one of the two places above.
- **The first answer that names somebody is final.** A sign-in that names somebody from a header and reads the rest (whom they act as, who is really there (`actedBy`), a workspace, a read-only mark) from
  a session or a cookie must throw while that isn't there yet, `if (req.session === undefined) throw new Error('no session yet')`: it is then asked again. Or put
  the session on the server before the app is made, as below.
- **Two rarer paths aren't asked about a second time either,** so a session is nobody there: with URI versioning, a route your global prefix excludes; and on Fastify, a
  prefix sent with an escape in it (`/%61pi/…`).
- **A step of your own can't make a session's request nobody's,** because the sign-in is asked again after it. To refuse a request there, answer it, or take the session off it.
- **So a request nobody signed costs two look-ups.** A sign-in that counts failed attempts counts each one twice.
- **What answers before that second time has nobody in it:** a handler you mount with `app.use` in `main.ts` (a tRPC router, a webhook). `REQUESTER_OF`, which reads a
  socket's handshake, has no middleware at all and finds nobody for a session. A bearer token or a key is found in both. For a mounted handler, put the session on
  the server before the app is made:

```ts
const server = new ExpressAdapter();
server.use(session({ … }));
const app = await NestFactory.create(AppModule, server);
```

- **On Fastify** a middleware on `app.use` works the same, but a plugin (`@fastify/session`) keeps its session on Fastify's own request. Register it before the app is made, and
  hand the session to the request your `IUserContext` gets (run with Nest 10.4.22 and Fastify 4.28.1, with a plugin of our own in the place of `@fastify/session`):

```ts
const server = new FastifyAdapter();
await server.register(fastifyCookie);
await server.register(fastifySession, { … });
server.getInstance().addHook('onRequest', async (request) => { Object.assign(request.raw, { session: request.session }); });
const app = await NestFactory.create(AppModule, server);
```

**A tenant from the host.** Somebody signed in has their own tenant. To give one to requests nobody signed, a step of your own goes
after `NestFactory.create`, and enters it only where nobody was found, or a member of one tenant could read another's through its host:

```ts
import { enterRequest, namesNobody, requireRequester } from '@pattern-stack/codegen/runtime/base-classes/tenant-context'; // vendored: ./shared/base-classes/tenant-context

app.use((req: unknown, _res: unknown, next: () => void) => {
  const requester = requireRequester();
  if (namesNobody(requester)) void enterRequest({ ...requester, tenantId: tenantOf(req) }, next);
  else next();
});
```

On Hono your requester port does it: `{ requester: { tenantId, roles: [] } }` for a request nobody signed. The routes that run a
command still answer it with 401, as Nest's guard does.

#### A sign-in for development

There is no switch that serves everybody everything. A development sign-in is a few lines of your own code, where you see its condition:

```ts
// Nest, in AppModule's providers
{ provide: AUTH_USER_CONTEXT, useValue: {
  getCurrentUserId: async () => DEV_USER,
  resolveRequester: async () => ({ userId: DEV_USER, roles: ['owner'] }),
} satisfies IUserContext }

// Hono, in main.ts
createApp(app, { listenOn, requester: { resolve: async () => ({ requester: { userId: DEV_USER, roles: ['owner'] } }) } })
```

`AUTH_USER_CONTEXT` is in `runtime/constants/tokens`, `IUserContext` in `runtime/user-context`. With identity installed, the scaffolded
`src/identity/principal-source.ts` shows one that takes a header. Don't key it on `NODE_ENV` alone: `bun build` writes that in as
`development` unless you tell it otherwise.

### `generate.semantic: true` — install `@pattern-stack/query-surface`

The emitted `<paths.generated>/semantic/` imports from `@pattern-stack/query-surface`, the semantic-query package that
runs it. It is an **optional peer** of `@pattern-stack/codegen` (`^0.3.1`): install it yourself when you turn
`generate.semantic` on, or the generated tree fails to compile with `Cannot find module
'@pattern-stack/query-surface'`.

```bash
bun add @pattern-stack/query-surface@^0.3.1
# npm: the flag is required next to codegen's Nest 10 peers (see below)
npm install --legacy-peer-deps @pattern-stack/query-surface@^0.3.1
```

- **npm needs `--legacy-peer-deps`.** The package declares optional peers on `@nestjs/common` / `@nestjs/swagger`
  `^11` for its `./nest` adapter; codegen's are `^10`. npm treats an installed optional peer outside its range as a
  conflict and stops with `ERESOLVE`. The generated model imports only the package root, which loads neither Nest nor
  any other optional peer, so the mismatch does not reach it. It does stop a Nest 10 app from mounting the package's
  `./nest` adapter.
- **Licence:** FSL-1.1-MIT (converts to MIT two years after each release). Check it fits your use before you ship.

**The file is validated strictly.** Every `codegen` command (and every generator it runs) parses
`codegen.config.yaml` through one schema, `CodegenConfigSchema` (`src/schema/codegen-config.schema.ts`). An unknown
or removed key — a typo such as `paths.entitis`, or `paths.entities_dir`, which was replaced by `paths.entities` — is
an error that names the key, lists the keys expected there, and exits 1. There is no warning mode. The top-level
blocks are:

| Block | What it configures |
|---|---|
| `runtime` | `package` (default) \| `vendored` — where generated code imports the runtime from (ADR-037) |
| `target` | `{ database, orm }` — the data layer the generated tables, columns and repositories are written for. Supported pairs: `{ database: postgres, orm: drizzle }` (the default), `{ database: sqlite, orm: drizzle }` (TGT-2b: the storage layer — `sqliteTable` modules and `<entity>.sql`; the Nest layers come with `wiring: pattern-stack`). An unsupported pair is an error naming the supported ones; when written, both keys are required. `wiring` and `http` take the supported apps: `{ wiring: nest, http: nest }` (the default) and `{ wiring: pattern-stack, http: none }` (no NestJS: see A project without NestJS). `runtime` joins when it has a second value, so any other key under `target:` is an error. The driver follows from the database (and, later, the runtime) and has no key (ADR-047) |
| `paths` | `backend_src`, `frontend_src`, `entities`, `events_dir`, `jobs_dir`, `providers`, `modules_dir`, `orchestration_src`, `generated` |
| `generate` | `frontend`, `semantic` |
| `tables` | `prefix` — prepended to the SQL table name of every entity and junction that does not set `table:` (the literal name, used verbatim) or its own `table_prefix:` (`''` opts out); default `''`. Only SQL-facing names follow it — `pgTable('…')`, index / constraint names, Electric shapes, the semantic model's `tableName`, `foreign_key:` targets. The Drizzle export, `db.query` key, module folder and classes stay on `plural` (`src/config/table-naming.ts`) |
| `tenancy` | `column` — the column `tenant_scoped` entities scope on; snake_case, default `tenant_id`. An entity's `tenant_scoped: { column }` overrides it, and a column the entity already declares (a field, or a `belongs_to` foreign key) is adopted rather than emitted twice (`src/schema/tenancy.ts`) |
| `patterns` | glob list for app-defined patterns (below); default `<backend_src>/patterns/*.pattern.ts` |
| `locations` | `path` / `import` overrides for the frontend emitter's two named locations (`frontendGenerated`, `frontendCollectionsAuth`) |
| `frontend` | the frontend emitter (README › Frontend generation). `frontend.sync.mode` is what an entity with no `sync:` of its own does, in a project that emits a frontend; it is `api` unless written |
| `dev` | `port` for `codegen dev` |
| `auth` | `redirect_uri_base` (auth subsystem) |
| `access` | who can do what (ADR-049): `roles` (each `about`, `includes`, `grants`), `grant_sets` (each `about`, `grants`), `default_role`, `role_source` (`config`, the only one), `nobody`. A grant is a grant set's name or a line, `{ entity, actions }` or `{ context, actions }`. `project init` writes member / admin / owner / system and one grant set over the `work` context. Read by `codegen project access`, `<generated>/permissions.ts` and `ACCESS.md`, and through `permissions.ts` by the running app, whose generated services ask for them (`docs/specs/ACCESS-1.md`, `docs/specs/ACCESS-2c-2.md`) |
| `contexts` | keyed by an entity `context:` name: `grant_children_automatically` (default `false`). `true` lets a grant name the context and makes it cover every entity that says `context: <name>`, including ones added later. An entry no entity is in is reported |
| `subsystems` | `install:` — the installed-subsystem list in package mode |
| `events`, `jobs`, `bridge`, `integration`, `observability`, `openapi`, `cache`, `storage` | written by `codegen subsystem install <name>`; see each subsystem's section |

**Editor completion.** The package ships the same schema as JSON Schema,
`src/schema/codegen-config.schema.json`, generated from `CodegenConfigObjectSchema` (the file as written, before
the defaults that depend on another block are filled), so it cannot drift from the parse. Point the
YAML language server (VS Code's Red Hat YAML extension, JetBrains, Zed, Neovim's `yamlls`) at it, and the editor
completes every block and key, shows its description, offers only the supported `target:` pairs and underlines
anything else. `project init` writes this first line into `codegen.config.yaml`; add it to a config you wrote yourself:

```yaml
# yaml-language-server: $schema=./node_modules/@pattern-stack/codegen/src/schema/codegen-config.schema.json
```

or map it once in `.vscode/settings.json`:

```json
{
  "yaml.schemas": {
    "./node_modules/@pattern-stack/codegen/src/schema/codegen-config.schema.json": "codegen.config.yaml"
  }
}
```

The schema checks each key on its own. Rules that span keys (the jobs pool rules, `jobs.backend: memory` with a
standalone worker) are checked by `codegen` when it parses the file, so the generator stays the gate.

One map is open by design: `jobs.pools` (keyed by pool name; each pool's keys are still checked, and so are the
pool rules — a framework pool may set only `concurrency` / `description`; your own pool needs `queue` +
`concurrency`).

**Your app never reads this file.** The values it needs at boot — `openapi.*`,
`jobs.pools`, and the standalone worker's `jobs.backend` / `jobs.extensions.*` — are written by the generator into
`<paths.generated>/app-config.ts` (`openapiConfig`, `jobPools`, `jobWorkerOptions`), which `main.ts`,
`<generated>/subsystems.ts` and `worker.ts` import. `worker.ts` is emit-once and holds no config value:
`JobWorkerModule.forRoot(jobWorkerOptions)`. A `worker.ts` emitted before 0.31.0 bakes its options inline — replace
them once with that call and `import { jobWorkerOptions } from './generated/app-config'` (`subsystem install jobs`
prints the edit). Like every other generated file it
is rewritten on regeneration (`codegen entity new --all`, any `codegen subsystem install`, `project upgrade-openapi`); editing `codegen.config.yaml` changes nothing until you regenerate, and a bad value fails the
regeneration with the key named — never a silently-defaulted boot. `codegen subsystem install` regenerates from the
config block it has just written, so a fresh install's `subsystems.ts` / `app-config.ts` already reflect it. A
generated file the app imports that cannot be written — the barrels and `app-config.ts`, and everything else
`entity new` emits after the entity modules (the `ScopeEntityType` union, the event modules, the bridge registry,
orchestration modules, the frontend tree, provider / adapter / integration-assembly / job-handler files) — fails the
command with exit 1 and the file named (or the step's output directory, when it failed before writing: an invalid
`events/*.yaml`, a duplicate `@JobHandler` trigger) — never a warning over a stale module. Three inputs every entity's
output depends on stop `entity new` before it generates anything, whatever `--continue-on-error` says: an invalid
`<paths.jobs_dir>/*.yaml` (its handler, scheduled events and bridge triggers feed registries every module imports), an
app-pattern file the `patterns:` globs match but that cannot be loaded (the orchestration barrel would be rewritten
without its module), and a `<paths.providers>/*.yaml` that does not load or fails the provider cross-check — unknown
surface, duplicate slug, an auth strategy / client import that does not resolve (its module and assemblies feed every
integrated entity's wiring). Each is listed like a rejected entity YAML — file, reason, details; in `--json`, under `failed[]`
with `stopped: 'pre-flight'` — and the command exits 1. A `<type>.job.generated.ts` emitted from a job YAML that no
longer loads is left on disk and named as stale in the rejection. A job YAML that loads but whose project has not
installed the integration subsystem stops the run the same way: every arm's `read:` block is a `DetectionConfig`, which
the job's handler base types against the integration subsystem, so the rejection names the job, the arm and `codegen
subsystem install integration` (#745). "Installed" is what the subsystem barrel composes from — the vendored
`integration.module.ts` under `runtime: vendored`, `subsystems.install` under `runtime: package`. Under `runtime: vendored` a provider that serves a surface stops the run without that install too: its adapter imports the subsystem's files. The app has no `yaml`
dependency.

The backend layout is backend — a module folder per entity under `paths.modules_dir` — and there is no other. The `clean` pipeline and its `generate.architecture` key were deleted (ARCH-0, #677): a config that still sets the key fails with `generate.architecture: unknown key`, naming the file. Delete the line.

ARCH-1 (#682) deleted the rest of the surface only `clean` read, so these fail the same way — delete them too:
`naming:` (file-case / suffix-style / terminology: backend file names are fixed), `database:` (`dialect`),
`behaviors:` (`strategy`), the 14 `locations.backend*` names plus `locations.dbSchemaServer` / `dbSchemaClient` /
`dbMigrations` / `dbContextEngine`, and, in **entity YAML**, `folder_structure:`, `file_grouping:` and
`behavior_strategy:`.

`expose:` lists an entity's ways in: `rest`, `trpc`, `mcp` (ADR-051). `repository`, which it used to take, is an error, and so
is a way in the project doesn't generate. Delete the whole `expose:` line, unless you mean to hide the entity from a way in.

SYNC-1 deleted two entity YAML keys that claimed Electric and did nothing: `electric` under `expose:`, and
`integration.electric`. Each is an error naming the one key that says it, `entity.sync` (README › How an entity's rows
reach the browser). `integration:` is strict now, so any other unknown key in it is an error too.

**Live feeds are off until you ask for them.** `frontend.sync.mode` used to be `electric` when it wasn't written, and is `api`
now. A project with a frontend that meant every entity to stream writes `frontend: { sync: { mode: electric } }`; one that
says nothing gets REST collections. `entity new` says so once while nothing in the project mentions sync. A junction no longer
follows that mode: its links stream when both the entities it joins do.

In a project with a frontend, whatever its `frontend.sync.mode`, an entity that says `api: false` is no longer in the
frontend. The files an earlier version generated for it stay, and one no longer compiles. **Delete four files for each such
entity** from the generated frontend folder (`apps/frontend/src/generated` by default): `api/<entity>.ts`,
`fields/<entity>.ts`, `entities/<entity>.ts` and `collections/<entity>.ts`.

**`paths.*` defaults.** Each key has exactly one default, declared in `PathsConfigSchema`; every command, generator and
scaffold reads the same resolved value (PATH-0). Three keys default relative to `backend_src`:

| Key | Default |
|---|---|
| `backend_src` | `src` |
| `frontend_src` | `apps/frontend/src` |
| `entities` | `entities` (no second candidate: a configured directory that does not exist is not replaced by `entities/`) |
| `events_dir` | `events` |
| `jobs_dir` | `definitions/jobs` |
| `providers` | `definitions/providers` |
| `generated` | `<backend_src>/generated` |
| `modules_dir` | `<backend_src>/modules` — the backend module tree (every entity and junction module, the barrels' and integration assemblies' imports, the `@modules/*` alias) and the `auth-integrations` vendor root |
| `orchestration_src` | `<backend_src>/orchestration` |

`project init` and every `subsystem install` honour them. In a monorepo, write `codegen.config.yaml` with e.g.
`paths.backend_src: apps/backend/src` **before** `codegen project init`: init then writes `app.module.ts`, `main.ts`,
`schema.ts`, `shared/**` and the barrels there, `README.md` (how to add an entity — not YAML, so no loader reads it) into `paths.entities`, and tsconfig aliases
(`@shared/*`, `@modules/*`, `@generated/*`) and `include` pointing at them. The imports in the emitted files are computed
relative to each file.

There is no `paths.subsystems`: the subsystem runtime lives at `<backend_src>/shared/subsystems`, the only place the
`@shared/subsystems/<name>` imports reach (PATH-1). Setting it is an unknown-key error.

`paths.generated` and `paths.modules_dir` must sit inside your `tsconfig.json` `"include"` globs — otherwise TS won't
typecheck them. (`project init --with-tsconfig` adds each one that lies outside `backend_src`.)

## App-defined patterns

`pattern:` in entity YAML selects a base-class bundle (repository + service + implied columns + implied behaviors + per-entity config schema) that the generated concrete class extends. See [ADR-031](./adrs/ADR-031-app-defined-patterns.md) for the binding decisions.

### Library-shipped patterns

The codegen package pre-registers five patterns. Consumers never list these in `codegen.config.yaml`:

| Pattern | Repository class | Notes |
|---------|-----------------|-------|
| `Base` | `BaseRepository` | Identity pattern — base CRUD only |
| `Integrated` | `IntegratedEntityRepository` | Adds `external_id` / `provider` / `provider_metadata` + integrationUpsert |
| `Activity` | `ActivityEntityRepository` | Time-bounded interaction entities (notes, calls, meetings) |
| `Knowledge` | `KnowledgeEntityRepository` | Long-form content. A stub today: semantic search and workflow status wait for pgvector |
| `Metadata` | `MetadataEntityRepository` | History-tracked auxiliary rows |

Declare one in entity YAML:

```yaml
entity:
  name: opportunity
  pattern: Integrated
behaviors:
  - timestamps
  - soft_delete
```

### App-defined patterns

Consumers who need a domain abstraction beyond the library set (e.g. a `CrmEntity` bundling EAV routing + canonical field mapping) write their own `*.pattern.ts` file:

```ts
// src/patterns/crm-entity.pattern.ts
import { definePattern } from '@pattern-stack/codegen';
import { z } from 'zod';

export const CrmEntityPattern = definePattern({
  name: 'CrmEntity',
  extends: ['Integrated'],
  repositoryClass: 'CrmEntityRepository',
  serviceClass: 'CrmEntityService',
  repositoryImport: '@/patterns/crm-entity.pattern',
  serviceImport: '@/patterns/crm-entity.pattern',
  configSchema: z.object({ entityType: z.string() }),
  description: 'CRM entity with EAV dual-write + canonical field routing',
});
```

Discovery is via globs in `codegen.config.yaml`:

```yaml
# codegen.config.yaml
patterns:
  - src/patterns/*.pattern.ts          # the default when `patterns:` is absent: <backend_src>/patterns/*.pattern.ts
  - vendor/internal-patterns/*.pattern.ts
```

Use it in entity YAML:

```yaml
entity:
  name: opportunity
  pattern: CrmEntity
  config:
    CrmEntity:
      entityType: opportunity
```

The generated concrete class emits `protected override readonly patternConfig = { entityType: 'opportunity' } as const;` for the pattern's base class to read. No reflection; identical shape to `behaviors: BehaviorConfig`.

### Wrapping a write in a pattern's service base

A service base has no `create`, `update` or `delete`: the generated service declares those, when its entity has them. Wrap the
protected body instead, and every generated write of an entity on the pattern goes through it:

```ts
import { IntegratedEntityService, type IIntegratedEntityRepository } from '@shared/base-classes/integrated-entity-service';
import type { CreateInput, WrittenRow } from '@shared/base-classes/base-service';

export abstract class CrmEntityService<TRepo extends IIntegratedEntityRepository<TEntity>, TEntity> extends IntegratedEntityService<TRepo, TEntity> {
  protected override async createRow(input: CreateInput<TRepo>, tx?: unknown): Promise<WrittenRow<TRepo>> {
    // …your rule, then:
    return super.createRow(input, tx);
  }
}
```

Keep the word `protected` on `createRow`, `updateRow`, `deleteRow`, `writing` and `repository`. An override without it is public on
every service of the pattern, `generate: { writes: false }` or not, and TypeScript doesn't report it.

A `create`, `update`, `delete` or `upsertByNaturalKey` of the base's own is refused, as a method or a field: at generation when
the pattern lists it in `serviceInheritedMethods`, else when the service is constructed. On a version (`version_of`) that goes for
the names of its operations too (`publish`, `freeze`, …). A write under a name of its own is yours, and an entity with
`generate: { writes: false }` keeps it.

### tsconfig alias requirement

App-defined patterns reference their hand-written base classes via path aliases (`@/patterns/crm-entity.pattern`). Codegen emits the string verbatim into the generated `import` — resolution is the consumer's `tsconfig.json` responsibility. Add your alias alongside the others:

```jsonc
{
  "compilerOptions": {
    "paths": {
      "@shared/*": ["./shared/*"],
      "@modules/*": ["./modules/*"],
      "@/*": ["./src/*"]
    }
  }
}
```

If the alias is missing, TypeScript compile of the generated code fails at import resolution — the codegen step itself does not verify the path resolves on the consumer side.

### Composition (multi-pattern)

Two or more patterns combine via `patterns:`:

```yaml
entity:
  name: deal
  patterns: [CrmEntity, Event]
  config:
    CrmEntity: { entityType: opportunity }
    Event:
      states:
        qualifying: [developing, closed_lost]
      initial_state: qualifying
```

The **first** pattern in the list wins the base-class selection. Subsequent patterns contribute columns + implied behaviors. Column-name conflicts, unknown pattern names, and invalid `config:` blocks are caught at codegen time with a hard error; `config:` keys for undeclared patterns produce warnings.

### Caveats (Phase 1)

- **Single-depth `extends` chain only.** A pattern may `extends: ['Integrated']` but transitive resolution of `CrmEntity extends Integrated extends Base` is deferred.
- **Method-name conflicts are caught by TypeScript**, not codegen. Two patterns declaring methods with the same signature surface as a compile error at the consumer class, not a codegen validation error.

## EAV dual-write — opt-in per entity

**`eav:` is removed in the next release.** Write new custom fields with `custom_fields:`; the entities skill's `custom-fields.md`, "From `eav:`", says what replaces each key.

Two YAML flags light up the EAV (entity-attribute-value) surface. Both default to `false` — entities that don't declare them get the non-EAV shape unchanged.

**`api: false` on `field_value` or `field_definition` takes away their own routes only:** custom fields are still read through the
entity they belong to. To keep them out of a way in, leave that way out of the owner's `expose:`.

### `eav: true` on owning entities

Declare this on the entity that has a dynamic `fields` bag alongside its core columns (e.g. `opportunity`, `account`, `contact`).

```yaml
# entities/opportunity.yaml
entity:
  name: opportunity
  plural: opportunities
  pattern: Integrated
eav: true
fields:
  name:
    type: string
    required: true
  user_id:            # required: each custom-field value is stamped with its owner
    type: uuid
    required: true
  # ... core columns
```

With writes, `user_id` must be NOT NULL: a field, a `belongs_to`'s key, or the one `behaviors: [user_tracking]` adds (the
value table declares the column itself, without `user_tracking`). `entity new` refuses an entity without it, by name.

Codegen emits:

- `Create<Entity>UseCase` / `Update<Entity>UseCase` in transactional compound-write shape — splits `{ fields, ...core }` from the DTO and runs both halves in `db.transaction(async (tx) => ...)`.
- `Find<Entity>ByIdWithFieldsUseCase` / `List<Entity>sWithFieldsUseCase` — paired reads that merge the EAV `fields` bag onto the entity.
- `GET /<entity>/:id/with-fields` + `GET /<entity>/with-fields` routes on the controller.
- `findByIdWithFields` + `listWithFields` methods on the service.
- Module imports of the paired value-table module so DI resolves.

### `eav_value_table: true` on the value-table entity

Declare this on the entity that IS the value table (e.g. `field_value`). Paired with `eav_definition_table: <singular-entity-name>` pointing at the field-definitions entity.

```yaml
# entities/field_value.yaml
entity:
  name: field_value
  plural: field_values
  pattern: Metadata
eav_value_table: true
eav_definition_table: field_definition
api: false                      # closed: see "Closed, or with a tenant" below
generate: { commands: false }
fields:
  entity_type:
    type: string
    required: true
  entity_id:
    type: uuid
    required: true
  field_definition_id:
    type: uuid
    required: true
  user_id:
    type: uuid
    required: true
  value:
    type: json
    required: true
```

`entity_type`, `entity_id` and `field_definition_id` are required, and each is NOT NULL: `entity new` refuses a value table without them, by name. It refuses `user_tracking` too: a custom field belongs to the row it describes, not to whoever saved it last, and `user_id` already says who that was.

**Closed, or with a tenant.** A value row doesn't say which user's it is, and only `tenant_scoped` says which tenant's. When an entity with custom fields, or the definitions, belong to a tenant or a user, an open value table gives everybody's custom fields to anybody, and `entity new` refuses it. Close it with **both** `api: false` and `generate: { commands: false }`: the first alone leaves it in the commands table, the second alone leaves its feed. (On Nest `api: false` alone closes everything generated today. Write the second all the same: Nest gets a commands table next.) When they belong to a tenant and to no user, `tenant_scoped: true` does instead. **When the definitions have a tenant, the value table needs one, closed or open:** a `belongs_to` or a `foreign_key:` onto a tenant's definition holds the tenant, so `entity new` refuses the table without one. The starter has the line in both files, and an app without tenants deletes it from both. It adds a column that every row must have: add it without NOT NULL, fill it for the rows you have, each from the entity it belongs to, then migrate the rest, all before the new code runs. The table's unique goes from three columns to four, so between the migration and the new code the old code can't save a custom field, and the entity's own write goes back with it. Do the two together, or stop saving custom fields meanwhile. A script or a sync then has to run in a tenant: one that runs with none, or with the tenant set to `null`, is refused. Where custom fields are synced onto an entity every tenant shares, let the definitions be shared too (`generate: { writes: false }`, below) and close the table instead. The `entities` skill has the table of which to write when.

**The definitions need a tenant too.** They say what the custom fields are, and an open definition entity lets every tenant read, change and delete everybody's. When the entities with custom fields, or the value table, belong to a tenant, `entity new` refuses it until it has one of two lines. The same when the custom fields are a user's and anything else in the app belongs to a tenant:

- `tenant_scoped: true`, on the value table too: each tenant has its own definitions. The column codegen adds is NOT NULL, so a migration that leaves a row without its tenant stops. On an existing table, give every row its tenant before the new code runs. A definition several tenants use becomes one copy for each, with that tenant's values pointed at its copy (`field_definition_id`).
- `generate: { writes: false }`: one set for everybody, on purpose. No route, procedure, tool or command changes it; your own code still does. **Every tenant still reads all of it**, so nothing in a definition may be one tenant's secret.

`api: false` alone is not enough, because the commands table still writes. A base, a kind or a part of the definitions counts too, and so does what they are a part of, because deleting it deletes them. The message names each. One thing it doesn't refuse: definitions that `belongs_to` another entity with `on_delete: cascade` still go when somebody deletes that row, and `set_null` still empties their key. Write `on_delete: restrict`, or close that entity's writes, if that isn't meant. Definitions that are `user_tracking` pass: only their own user reaches them. An app in which nothing belongs to a tenant needs neither line: everybody then reads and changes the one set of definitions, and `generate: { writes: false }` is the line if they shouldn't.

Closing the value table ends what called the table itself. Reads go through the entity that has the fields. Nothing generated can write one over the network then, so an app that wrote custom fields through `/field_values` needs the route below.

Codegen emits:

- A unique over `(entity_type, entity_id, field_definition_id)`, named `uq_<table>_current_value`: one current value per owner and field, and per tenant on a `tenant_scoped` table. Don't declare it yourself; an entry over the same columns is refused. A value table holds current values only, so history needs a table of its own.
- `upsertCurrentValues(rows, tx?)` on the repository — it conflicts on that unique, so saving a field again updates its row in place rather than appending.
- `upsertFieldsTransactional(entityType, entityId, userId, fields, tx?)` on the service — resolves field keys to definition ids internally (via the injected definition repo) and delegates to the repo's upsert. It asks for the table's `create` and `update`.
- `requireFieldsWrite()` on the service — asks for the same two and writes nothing. Call it first when you save something else before the fields.
- `findMergedByEntity(entityType, entityId)` on the service — reads value rows + definitions in parallel, collapses via `mergeEavRows` into a flat `{ key: value }` bag.
- Auto-imports the paired field-definitions module so DI resolves.

**Adopting this on a table that has rows:** the migration adds the unique, and fails if one owner has two rows for one field. Remove the older ones first.

**v1 assumption:** `eav_value_table: true` expects a NOT-NULL `user_id` column on the value table. A future `eav_user_scoped: false` flag will relax this for audit/system EAV with no user context.

### What the consumer has to author for EAV

Nothing beyond the YAML flags. Every consumer contract item — tx-aware base classes, the EAV helpers, the value table's unique and the upsert on it — ships via `codegen project init` (the vendored runtime files above) or via the generated templates.

Two things consumers do own.

**Creating `field_definition` rows** before they reference them, in the tenant they are for when the definitions have one. `upsertFieldsTransactional` silently skips keys with no definition; auto-create is a later step.

**A route that writes custom fields, if the app needs one.** A generated create or update body has no `fields`: a request that sends one is refused with a 400 that names it, and nothing is saved. Write a route that reads the entity through its own service, then saves. On Nest, a module that imports the two modules and lists no provider:

```ts
import { Body, Controller, Module, Param, ParseUUIDPipe, Patch } from '@nestjs/common';
import { FieldValueService } from './modules/field-values/field-value.service';
import { FieldValuesModule } from './modules/field-values/field-values.module';
import { OpportunitiesModule } from './modules/opportunities/opportunities.module';
import { OpportunityService } from './modules/opportunities/opportunity.service';

@Controller('opportunities')
class OpportunityFieldsController {
  constructor(
    private readonly opportunities: OpportunityService,
    private readonly values: FieldValueService,
  ) {}

  @Patch(':id/fields')
  async set(@Param('id', ParseUUIDPipe) id: string, @Body() fields: Record<string, unknown>) {
    const row = await this.opportunities.get(id); // read as whoever is asking: a row they can't see is a 404
    await this.values.upsertFieldsTransactional('opportunity', row.id, row.userId, fields);
  }
}

@Module({
  imports: [OpportunitiesModule, FieldValuesModule],
  controllers: [OpportunityFieldsController],
})
export class OpportunityFieldsModule {}
```

Under pattern-stack with Hono, the same two services of the composition. `attempt` and `answer` turn the not-found into the 404; without them it is a 500:

```ts
import { Hono } from 'hono';
import { attempt } from '@shared/commands';
import { answer, badId, jsonBody, requesterStep } from '@shared/http/hono';
import type { RequesterPort } from '@shared/requester';
import type { App } from './generated/commands';

export function opportunityFieldsRoutes(app: App, requester: RequesterPort): Hono {
  const { opportunity, fieldValue } = app.module('entities');
  const step = requesterStep(requester, app.system('access')); // refuses whoever your sign-in refuses: without it they get here as nobody
  return new Hono().patch('/opportunities/:id/fields', step, async (c) => {
    const id = c.req.param('id');
    const malformed = badId(c, id);
    if (malformed) return malformed;
    const read = await jsonBody(c);
    if (!read.ok) return read.response;
    const saved = await attempt(async () => {
      const row = await opportunity.service.get(id); // read as whoever is asking: a row they can't see is a 404
      await fieldValue.service.upsertFieldsTransactional('opportunity', row.id, row.userId, read.body as Record<string, unknown>);
    });
    return answer(c, saved, 200);
  });
}
```

Mount it on what `createApp` returns, with the requester that app has: `http.route('/', opportunityFieldsRoutes(app, requester))`. With identity installed that is `app.system('requester')`, and the path is its `workspaces.routePrefix`.

- **Never call `upsertFieldsTransactional` with an id the app hasn't read for this caller.** It asks for the value table's `create` and `update`, and nothing about the row: it saves onto whatever row the id names, another tenant's or another person's included.
- A key with no definition is skipped in silence.
- No `updated` event is recorded, and the entity's `updated_at` doesn't move.
- It works with the entity's writes off too. Its `user_id` may then be nullable or missing: pass the id of whoever is asking instead of `row.userId`.

## Verification

After authoring the shims, `DatabaseModule`, `schema.ts`, `app.module.ts`, and `codegen.config.yaml`:

```bash
# Regenerate the full entity set
bun /path/to/codegen-patterns/src/cli/index.ts entity new --all
# (or `just gen-all` / `npx @pattern-stack/codegen entity new --all` depending on install form)

# Typecheck — zero errors expected
bun run typecheck
# or: bunx tsc --noEmit
```

If typecheck is clean, the contract is satisfied. If there are errors, they'll almost always trace to one of the causes below.

## Troubleshooting

### `Cannot find module '@shared/constants/tokens'` (or any `@shared/*` path)

The `@shared/*` alias is missing from `tsconfig.json` `compilerOptions.paths`, or the shim file at the aliased location doesn't exist. Re-check the [shims list](#shared-re-export-shims) and the [path aliases block](#tsconfig-path-aliases).

### `Nest can't resolve dependencies of the <X>Repository (?)`

The `DRIZZLE` token isn't being provided. Either `DatabaseModule` isn't imported in `AppModule`, isn't `@Global()`, or you've declared a second `DRIZZLE` constant locally that shadows the runtime one. The token must be re-exported from `@shared/constants/tokens` (see above), not redefined.

### `AUTO-GENERATED` barrels never appear in `src/generated/`

You're likely using the legacy CLI (`bun src/cli.ts entity entities/foo.yaml`), which doesn't regenerate barrels. Use the noun-verb CLI: `codegen entity new --all` (or `src/cli/index.ts entity new --all`). See `DOGFOOD-LOG.md` entry about "Barrels are only regenerated by the noun-verb CLI".

### `Cannot find module 'config/paths.mjs'` when invoking the CLI

Stale import in `templates/entity/new/prompt.js`; fixed upstream. Update your `codegen-patterns` checkout to a recent commit.

### `Error: I can't find action 'new' for generator 'entity'`

The CLI can't locate its templates dir. Default path resolves relative to the CLI's own file — if you're invoking from outside the `codegen-patterns` repo, set:

```bash
export CODEGEN_TEMPLATES_DIR=/path/to/codegen-patterns/templates
```

### Type errors referencing private Drizzle internals, or `Property 'table' … is not assignable`

Two incompatible `drizzle-orm` copies in the resolved module graph. The runtime base classes must typecheck against the same `drizzle-orm` your generated entities do — `drizzle-orm` is a **peer dependency** of `@pattern-stack/codegen` precisely so that there is only one. Fix the resolution, in this order:

1. Make sure your project declares `drizzle-orm` as exactly `1.0.0-rc.5`, with no `^`, and that nothing else in the tree pins an older major. `bun pm ls drizzle-orm` / `npm ls drizzle-orm` should show exactly one version.
2. In a monorepo, dedupe it at the workspace root rather than per package.
3. **If you `bun link` / `npm link` the generator**, its own dev copy of `drizzle-orm` is still on disk next to it, and a linked package resolves its own `node_modules` first — so you get two copies even with a correct declaration. Either install the generator from a tarball (`npm pack` → `bun add ./pattern-stack-codegen-*.tgz`, which is what `just test-post-publish` exercises), or force resolution with a tsconfig `paths` entry mapping `drizzle-orm` (and `drizzle-orm/*`) at your own copy. `preserveSymlinks` also works, with the usual caveats.

### `Types have separate declarations of a private property 'shouldInlineParams'`

You have two copies of drizzle-orm installed — one in your project and one in codegen-patterns. This happens when `shared/base-classes/*.ts` re-exports from `../../codegen-patterns/runtime/` via relative paths instead of containing vendored copies.

Fix: copy the runtime files into your project rather than re-exporting. Use `codegen project init --runtime vendored` to set up vendored copies, or copy `runtime/base-classes/` into `shared/base-classes/` manually. Each file should contain the actual code, not a `export * from '../../../codegen-patterns/runtime/...'` re-export.

### HTML-escaped entities in generated TypeScript (`&#39;` instead of `'`)

EJS template escape bug, fixed upstream. Pull the latest `codegen-patterns` and regenerate.

### Generator emits files outside `paths.generated`

It shouldn't — that's a bug. File an issue. The only files codegen writes are (a) per-entity module trees under `paths.modules_dir` and (b) the two barrels under `paths.generated`. If `app.module.ts` or a hand-authored file changed, something is wrong.

## References

- [ADR-017 — Barrel Files over Hygen Injects](./adrs/ADR-017-barrel-files-over-injects.md) — why `@shared/*` exists and why codegen never mutates your files
- [ADR-015 — CLI Command Architecture](./adrs/ADR-015-cli-command-architecture.md) — install forms and the noun-verb interface
- [ADR-031 — App-Defined Patterns](./adrs/ADR-031-app-defined-patterns.md) — `pattern:` / `patterns:` / `config:` surface; supersedes the legacy ADR-005 `family:` enum
- [consumer/drizzle.md](./consumer/drizzle.md) — the Drizzle 1.0 peer range, the `drizzle({ client })` constructor, and drizzle-kit's 1.0 migration-folder layout
- [consumer/sync.md](./consumer/sync.md) — feeds, `electric.sql`, the login Electric connects as, and the check of a database
- [GETTING-STARTED.md](./GETTING-STARTED.md) — entity YAML authoring and the generator lifecycle
