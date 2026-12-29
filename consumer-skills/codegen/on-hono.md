<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# codegen on Hono (no NestJS)

Read `SKILL.md` first. This file is for `target: { wiring: pattern-stack, http: hono }`. With `http: none` there is no
server: skip everything about routes, sign-in and feeds. There are no decorators, no DI container, no `app.module.ts`.

## Start an app

```bash
bun init -y
bun add @pattern-stack/codegen
bunx codegen project init --yes --with-tsconfig --wiring pattern-stack --http hono
bun add @pattern-stack/wiring drizzle-orm@1.0.0-rc.5 pg@8 zod@4 'hono@^4.13.0' @hono/node-server@1
bun add -D drizzle-kit@1.0.0-rc.5 typescript@5 @types/pg@8
# write entities/<name>.yaml, then:
bunx codegen entity new --all
bunx tsc --noEmit
DATABASE_URL=postgres://… bunx codegen project database --push
# say who is asking (below), then:
DATABASE_URL=postgres://… bun src/main.ts
```

`entity new` stops until every entity is granted to a role, and prints the lines to paste into `codegen.config.yaml`.
An entity's `context:` is what the default grants name (`context: work`).

You own these, and init never replaces them:

| File | What it is |
|---|---|
| `src/compose.ts` | `composeApp()`: the systems and the modules. Your own go here |
| `src/database.ts` | `databaseSystem()`: the Drizzle client. There is no token to import |
| `src/main.ts` | composes, starts, serves `createApp`, stops on a signal |
| `src/identity/principal-source.ts` | who is signed in, once identity is installed |

## What `entity new` writes

- Per entity, a folder `src/modules/<context>/<plural>/` with the repository, service, use cases, DTOs,
  `<entity>.commands.ts`, `<entity>.routes.ts` and `<entity>.wiring.ts`.
- One `src/modules/<context>/module.ts` per `context:` (an entity with none is in `entities`).
- In `<generated>/`: `composition.ts` (`SYSTEMS`, `MODULES`), `wiring.ts`, `commands.ts`, `http.ts` (`createApp`),
  `settings.ts`, `access-system.ts`, `openapi.ts`, the schema files.

**Nothing to wire.** `compose.ts` already takes `SYSTEMS` and `MODULES`, so a new entity or subsystem needs no edit.
There is no `modules.ts`, `GENERATED_MODULES` or `subsystems.ts`.

## Who is asking

REST, tRPC, MCP and the live feeds ask one `RequesterPort`. It is passed in `main.ts`. An app with a route or a feed and
no port **does not start**. A 401 is nobody: a port's refusal, or a requester with no user id and no role.

**Your own sign-in.** This one is for development only:

```ts
// src/requester.ts
import type { RequesterPort } from '@pattern-stack/codegen/runtime/requester'; // vendored runtime: '@shared/requester'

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

In `main.ts`: `createApp(app, { listenOn, requester, stopping: stopping.signal })`. A `tenant_scoped` entity also needs a
`tenantId` in the answer, or it is a 400 (`workspace_required`).

**Identity** gives users, workspaces and memberships: `codegen subsystem install identity`, `codegen entity new --all`,
`codegen project database --push`. Then `createApp` takes **no** `requester`, and the port is
`app.system('requester')`. You say who is signed in:

```ts
// src/identity/session.ts
import { parseSigned, serializeSigned } from 'hono/utils/cookie';

const NAME = 'session';
const SECONDS = 60 * 60 * 24 * 14;

/** The key the cookie is signed with, from the environment. With none, or a short one, the app doesn't start. */
export function sessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('set SESSION_SECRET to 32 or more random characters: openssl rand -base64 32');
  return secret;
}

/** The `Set-Cookie` value that signs this user in. */
export function sessionCookie(userId: string): Promise<string> {
  const until = Math.floor(Date.now() / 1000) + SECONDS;
  return serializeSigned(NAME, `${userId}:${until}`, sessionSecret(), { path: '/', maxAge: SECONDS, httpOnly: true, secure: true, sameSite: 'Lax' });
}

/** The user a request's cookie names: null with no cookie, a changed one or an old one. */
export async function userOfCookie(header: string | undefined): Promise<string | null> {
  const value = header ? (await parseSigned(header, sessionSecret(), NAME))[NAME] : undefined;
  const [userId, until] = value ? value.split(':') : [];
  return userId && Number(until) > Date.now() / 1000 ? userId : null;
}
```

```ts
// src/identity/principal-source.ts
import type { PrincipalSource } from '@pattern-stack/codegen/runtime/subsystems/identity/core';
import { userOfCookie } from './session';

export const principalSource: PrincipalSource = {
  principalOf: (request) => userOfCookie(request.header('cookie')),
};
```

```ts
// src/identity/sign-in.routes.ts — in main.ts: http.route('/', signInRoutes(app))
import { Hono } from 'hono';
import { systemActor } from '@pattern-stack/codegen/runtime/base-classes/tenant-context';
import type { App } from '../generated/commands';
import { sessionCookie, sessionSecret } from './session';

/** MADE UP, replace it: your own check of who this is (a password, a provider's sign-in, a link by mail). */
function checkPerson(form: Record<string, unknown>) {
  const code = process.env.SIGN_IN_CODE;
  const email = String(form.email ?? '').trim().toLowerCase();
  if (!code || form.code !== code || !email) return null;
  return { email, displayName: String(form.name ?? '').trim() || null };
}

export function signInRoutes(app: App): Hono {
  sessionSecret(); // stop at start, not at the first sign-in
  return new Hono().post('/sign-in', async (c) => {
    const person = checkPerson(await c.req.parseBody());
    if (!person) return c.text('not signed in', 401);
    // Nobody is signed in yet, so this runs as the role `system`.
    const userId = await app.system('access').runAs(systemActor(null), async () => {
      const users = app.module('identity').user.service;
      const found = await users.findByEmail(person.email);
      return (found ?? (await users.create(person))).id;
    });
    c.header('Set-Cookie', await sessionCookie(userId));
    return c.body(null, 204);
  });
}
```

- **Sign-in makes the person's row,** so in `codegen.config.yaml` take `user.read` and `user.create` out of
  `access.nobody` and grant them to the role `system`: `{ entity: user, actions: [read, create] }`. Fill `displayName`
  there: nothing else does.
- **The cookie is `HttpOnly`** (no script reads it), **`Secure`** (HTTPS only; `http://localhost` works in Chrome and
  Firefox) **and `SameSite=Lax`**: `Strict` is left out when a provider sends the browser back to
  [connect](#connect-an-outside-account) an account.

**A household is a workspace.** `POST /workspaces` with `{ name, slug }` answers `{ workspace, role }`: whoever makes it
is its owner. A request names its workspace in the `X-Workspace` header (or `/w/<id>/…`, with `workspace_from: path`),
and the membership there decides the role. A second person signs in, reads their id at `GET /users/me`, and an owner or
admin sends `POST /memberships` with `{ userId, role: "member" }`
([identity.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/identity.md)).

**To assign a row to somebody, `belongs_to: user`,** not `membership`. The page offers the people of `GET /memberships`,
whose `user.id` is what the row stores. With `seen_through: membership` on `user` (identity's has it) a write that names
anybody else is a 422, and every answer [shows the person's name](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/identity.md#people-on-your-rows).

## Your own code

A generated service is built by the generated wiring, which has **no place to swap in a subclass**. Don't subclass it.
Write your own service that takes the generated one, put it in your own module, and list that module in `compose.ts`.
For a route of your own, put `requesterStep` before it, and give out public columns. This compiles:

```ts
// src/reports/reports.service.ts
import { eq } from 'drizzle-orm';
import { Access } from '@pattern-stack/codegen/runtime/access/index';
import type { Permission } from '../generated/permissions';
import type { TaskService } from '../modules/work/tasks/task.service';

export class ReportsService {
  private readonly access = new Access<Permission>();

  constructor(private readonly tasks: TaskService) {}

  /** The newest tasks that aren't done. `page` asks for `task.read` and reads what this caller may see. */
  async openTasks() {
    this.access.require('task.read');
    const { items } = await this.tasks.page(
      { page: 1, pageSize: 50 },
      { where: (t) => eq(t.done, false) }, // filtered before it is paged
    );
    return items;
  }
}
```

```ts
// src/reports/reports.module.ts
import { defineModule } from '../generated/wiring';
import { ReportsService } from './reports.service';

// Your module has a name the generated types don't know, so add it to them.
declare module '../generated/wiring' {
  interface ModuleApis {
    reports: { service: ReportsService };
  }
}

export const reportsModule = defineModule({
  name: 'reports',
  kind: 'derived',
  dependsOn: ['work'],
  uses: [],
  create: ({ work }) => ({ service: new ReportsService(work.task.service) }),
});
```

```ts
// src/reports/reports.routes.ts
import { Hono } from 'hono';
import { attempt } from '@pattern-stack/codegen/runtime/commands';
import { answer, requesterStep } from '@pattern-stack/codegen/runtime/http/hono';
import type { RequesterPort } from '@pattern-stack/codegen/runtime/requester';
import type { App } from '../generated/commands';

export function reportsRoutes(app: App, requester: RequesterPort): Hono {
  const step = requesterStep(requester, app.system('access')); // without it the route runs as nobody
  return new Hono().get('/reports/open-tasks', step, async (c) =>
    answer(c, await attempt(() => app.module('reports').service.openTasks()), 200),
  );
}
```

In `compose.ts`: `modules: [...MODULES, reportsModule]`. In `main.ts`, keep what `createApp` returns and mount yours on it:

```ts
const http = createApp(app, { listenOn, requester, stopping: stopping.signal });
http.route('/', reportsRoutes(app, requester)); // with identity: reportsRoutes(app, app.system('requester')), and no requester above
// and give `serve` `http.fetch`
```

- **Give out public columns.** A service's `get` and `page` already give them, without `provider` and `providerMetadata`
  (`external_id_tracking`). Every other row (a write's, `list`, `findById`, a query, any read of a kind, a read you asked
  for yourself) is whole: put it through `publicContact(row)` and its like, from `src/generated/public.ts`. It takes a
  list too, and goes into related rows. Check a query with `ListXsQuerySchema.safeParse` before `page` (a thrown `ZodError` is a 500).
  A route that does all of it: [CONSUMER-SETUP.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#what-a-route-of-your-own-gives-out).
- **The step lets people in; the services protect the rows.** Behind `requesterStep` somebody who isn't signed in, or isn't a
  member of the workspace the request names, is refused before your code. Without it your route runs for everybody, as nobody, under
  `/w/:workspaceId` too, and only a generated service it calls refuses. A member whose role is granted nothing does reach
  your code, and gets a 403 `not_granted` from the first service. What your code does with no service (its own SQL, a file, a call to
  another system) nothing protects: `access.require('…')` first, as above.
- **A check of your own goes in front.** Narrow who may do what with `access:`. For anything else, `use('*', …)` on an app
  in front, as in the CORS block below (`cors` first): `use` on what `createApp` returns never runs for a generated route,
  which answers first.
- **Reach a service** with `app.module('<context>').<entity>.service`; a two-word entity is camelCase (`workOrder`).
  Every method asks for its permission. Yours asks with `new Access<Permission>()`.
- **A route without `requesterStep` runs as nobody** for a stranger, and anybody may call it.
- Your module's `dependsOn` names context modules, and `uses` names systems (`database`, `jobs`, `events`).
- A generated route runs the generated service, not yours. To change what it may see, change the YAML.

**Subscribe to an event in `composeApp`**, before `start()` (install `events` first). A payload's keys are camelCase,
and a handler runs as the role `system`, in the event's tenant:

```ts
// src/compose.ts, with the module above and a subscriber
export function composeApp(options: { databaseUrl?: string } = {}) {
  const app = compose({
    systems: [databaseSystem(options.databaseUrl), ...SYSTEMS],
    modules: [...MODULES, reportsModule],
  });
  // Subscribe before `start()`: that is when the events drain begins.
  app.system('events').typed.subscribe('task_opened', async (event) => {
    await app.system('jobs').starter.start('remind', { taskId: event.payload.taskId }, { tenantId: (event.metadata?.tenantId ?? null) as string | null });
  });
  return app;
}
```

**Start a job** with `app.system('jobs').starter.start('<key>', input, { tenantId }, tx?)`. Jobs need
`bun add @pattern-stack/jobs` beside the install. A process runs them when `JOBS_WORKER` is `true` (the default); there
is no `worker.ts`, and `jobs.worker_mode` is not read.

## Where it listens

`codegen project settings --check` lists every variable and what is missing. They come from the environment and `.env`.

- **It listens for its own machine alone** (`HTTP_LISTEN_ON=127.0.0.1`). In a container set `0.0.0.0`.
- **`HTTP_HOSTS`**: the names requests arrive with, behind a proxy. **`HTTP_ORIGINS`**: pages on another origin, another
  port on your machine too. Without them a request gets a 403 that says which to set.
- **CORS needs an app of yours in front.** `createApp` answers none, and `cors()` on what it returns comes too late:

```ts
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { SHAPE_RESPONSE_HEADERS } from '@pattern-stack/codegen/runtime/sync/gateway';

// in main.ts: serve `withCors(http, 'https://app.example.com').fetch`
export function withCors(api: Hono, page: string): Hono {
  const outer = new Hono();
  outer.use('*', cors({
    origin: [page], // the pages HTTP_ORIGINS names
    credentials: true,
    allowHeaders: ['Authorization', 'Content-Type', 'X-Workspace', 'x-dev-key'],
    exposeHeaders: [...SHAPE_RESPONSE_HEADERS], // a live feed's client reads these
  }));
  outer.all('*', (c) => api.fetch(c.req.raw, c.env));
  return outer;
}
```

  Always hand on `c.env`: without it a closed page's feed request is left waiting. Routes added to `outer` are not behind
  the address check.
- **`stopping`** ends held feed requests when the app stops. Keep it, and abort it before `server.close()`.
- **Every answer says `cache-control: no-store`,** a refusal too, so no browser and no cache keeps one person's rows for the next. A `cache-control` of your
  own on a route stands: give one only to what is the same for everybody. Files that `serveStatic` serves from this app get `no-store` as well, until you
  give them theirs, before the `serveStatic`:
  `http.use('/assets/*', async (c, next) => { await next(); c.header('cache-control', 'public, max-age=3600'); })`.

## Ways in: tRPC and MCP

`generate: { trpc: true }` and `generate: { mcp: true }` in `codegen.config.yaml`. `expose:` on an entity is in `SKILL.md`.

**To turn tRPC on:** set the key, `bun add '@trpc/server@^11.15.0'`, `codegen project update` (vendored runtime only), then
`codegen entity new --all`, which names whatever is still missing. `createApp` mounts it at `/trpc`.

```ts
// A client imports the type alone, from the generated file.
import type { AppRouter } from '../generated/trpc';
const trpc = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: '/trpc', maxItems: 20 })] });
await trpc.workOrders.create.mutate({ title: 'fix the roof' });   // the router key is the plural, camel-cased
```

- Procedures: `find`, `list`, `search`, `create`, `update`, `delete` (and `findWithFields` / `listWithFields` with
  custom fields): the entity's commands, each checking what REST checks and seeing the rows REST sees. Never write a
  check in a procedure.
- With `workspace_from: path`, the client's url is `/w/<workspace id>/trpc`. At the root, only what needs no workspace answers.
- **`maxItems: 20` belongs in the client's link.** A request holds at most 20 calls, so that one can't keep everybody else waiting; a page
  that asks for more at once is a 400 without it. MCP's limit is the same, for a client that sends a list of messages.
- A refusal: `error.data.refusal` is `{ reason, detail, instead, body }`, `body` being what REST sends.
- Dates arrive as strings: a `datetime` as an ISO moment, a `date` as `2027-03-12`.
- A create takes an owner's parts here too, as over REST (`part_of` in the entities skill).
- **MCP** is turned on the same way, with `bun add @modelcontextprotocol/server@2`, and mounts at `/mcp`. It has six tools
  (`describe_entities`, `get_record`, `find_records`, `create_record`, `update_record`, `delete_record`) with the entity as
  a parameter, each running one command, so never write a tool per entity. Identity adds `create_workspace` and
  `list_my_workspaces`. An app's own hand-written commands can't be added yet. See [mcp.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/mcp.md).

## Connect an outside account

A person connects their account (mail, calendar) and the app calls the provider as them. The routes are generated:
`GET /auth/<provider>/connect` and `/callback`, in `<generated>/http.ts`. Nothing to register, and never write them yourself.

1. `codegen subsystem install auth`, `auth-integrations`, `integration`; `bun add` the surface packages
   (`@pattern-stack/codegen-mail`, `-calendar`).
2. Write `definitions/providers/<slug>.yaml` (`auth.type: oauth2`, `scopes`, `surfaces`), with an entity on each surface.
3. Write the strategy: extend `OAuth2RefreshStrategy` and add `buildAuthorizeUrl` and `exchangeCodeForTokens`. In
   `<slug>.provider.factory.ts`, build it with `connections.reader` and `connections.tokenWriter`. `@app/*` goes in
   `tsconfig.json` paths.
4. `codegen entity new --all`, then push or migrate. Env: `AUTH_REDIRECT_URI_BASE`, `INTEGRATION_TOKEN_ENCRYPTION_KEY`,
   the provider's client id and secret.
5. Tell the person to register `<AUTH_REDIRECT_URI_BASE>/auth/<slug>/callback` at the provider, to the letter.
6. A link to `/auth/<slug>/connect?redirect=/settings` (with `workspace_from: path`, `/w/<workspaceId>/auth/…`).
7. Token: `app.system('connections').connections.findByUserAndProvider(userId, slug)`, then
   `app.system('<slug>Provider').auth.resolve(connection.id)`. In a job, inside `app.system('access').runAs(…)`.

Traps:
- The sign-in must be a cookie: a browser opening `connect` sends no header of yours.
- Check the connection's `scopes`: they are what the person granted, not what was asked.
- `ConnectionBrokenError` means only the person can mend it: `markRequiresReauth`, and send them to the link again.
- A job has no household unless it says so: `runAs(systemActor(<workspaceId>))`. As `systemActor(null)` it finds no
  tenant-scoped connection, with no error.
- Two people can get one id from a provider (a shared meeting). Save under `<userId>:<their id>`, or the second sync
  writes over the first person's row.
- A job over many accounts: list the households in `withAllTenants(…)`, catch what one account throws so the others are still read, and
  skip people who left the household. Disconnect them too, as the app: their tokens stay stored until then. That needs
  `connection.disconnect` taken out of `access.nobody` and granted to the role `system`.
- One account per person and provider: a second connect replaces the first.
- Signing in is not connecting. If people also sign in with that provider, give the sign-in another callback
  (`/sign-in/google/callback`) and register both: `/auth/<slug>/callback` belongs to connecting.
- Never put the provider in `HTTP_ORIGINS`; behind a proxy put the public name in `HTTP_HOSTS`.
- Test with a made-up `fetch`, the strategy's option of that name (`{ …, fetch }`), never against the provider with
  real keys.

Google, with all its files and console steps:
https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/auth.md#connect-google-for-mail-and-calendar

## Subsystems

`codegen subsystem install <name>`, then `codegen entity new --all`. What is installed is `subsystems.install` in
`codegen.config.yaml`.

| Installs | Refused here |
|---|---|
| `events`, `jobs`, `bridge`, `integration`, `auth`, `auth-integrations`, `identity`, `openapi-config` | `cache`, `storage`, `observability` |

- Import from `@pattern-stack/codegen/runtime/subsystems/<name>/core` (vendored: `@shared/subsystems/<name>/core`), never
  from `@pattern-stack/codegen/subsystems`, which loads `@nestjs/*`.
- No `forRoot`, no registration order. The next `entity new` puts each system in `SYSTEMS`.
- Events: `app.system('events').typed`. Jobs: `app.system('jobs').starter` and `.store`. Integration runs:
  `app.module('integrations').<surface>.<entity>.<provider>.execute(…)`.
- `bridge` needs `events` and `jobs` first. `redis` events are refused. `publishAndStart` is Nest only: publish and
  `starter.start(…, tx)` in one transaction.
- Where the `events`, `jobs`, `bridge` or `integration` skill shows a module, a decorator or `forRoot`, that is Nest.

## The browser's code

`generate: { frontend: true }` writes it, the same files as for a Nest app: `browser.md`.

## Not here

Don't look for these: the WebSocket broadcast, the semantic model and orchestration in `entity new`,
`codegen project upgrade-auth` and `upgrade-openapi` (both edit a Nest app). After an upgrade, compare your `main.ts` with
[CONSUMER-SETUP.md](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#a-maints-from-before).

## Tests

No server is needed: call the app. Send `host`, or the address check answers 403.

```ts
const app = composeApp();
await app.start();
const http = createApp(app, { listenOn: '127.0.0.1', requester });
const res = await http.request('/tasks', { headers: { host: 'localhost', 'x-dev-key': 'k' } });
```
