# TRPC-1: a tRPC router over the commands

**Status:** built · **Decision:** ADR-051 · **Follows:** H-1, WAYS-1, SYNC-1 (which removed `electric` from `expose:`) · **Next:** MCP-1

## What it does

`generate: { trpc: true }` under `target: { wiring: pattern-stack, http: hono }` emits `<generated>/trpc.ts` and mounts it at
`/trpc` in `createApp`.

```ts
// <generated>/trpc.ts
export const appRouter = router({
  contacts: router({
    find: query('contact find', contactCommands[0], (app: App) => app.module('crm').contact.useCases),
    list: query('contact list', contactCommands[1], (app: App) => app.module('crm').contact.useCases),
    create: mutation('contact create', contactCommands[2], (app: App) => app.module('crm').contact.useCases),
  }),
});
export type AppRouter = typeof appRouter;
```

- `query` and `mutation` are `runtime/trpc.ts`: the only code that knows tRPC. Each takes a command and where its APIs are, and calls `invokeCommand`. The generator picks one of the two from the derived
  `effect`.
- **Names** come from the derivation: the router's key is the entity's camel-cased plural, and each `EntityCommand` has a `procedure` (`find`, `findWithFields`) beside its `name`. A key tRPC keeps for itself
  (`call`, `apply`, `then`) is a generation error naming the entity. An entity *named* `call` is fine: its key is `calls`.
- **Each procedure names the command it means** (`query('contact find', contactCommands[0], …)`), and the app doesn't start when that place holds another. `trpc.ts` is written on every run and an entity's list only when that entity is
  generated, so after `entity new <another>` the two can differ, and a place could hold the wrong command. `entity new` also names such an entity among the ones to generate again. The check is `expectCommand` (`runtime/commands.ts`),
  for every generated view.
- **Input type:** what the caller may send (`z.input`), so a field with a default is optional, and where every field is optional there may be no input at all. The runtime check is `invokeCommand`'s alone, so an
  invalid input is the same refusal as over REST.
- **Output type:** the command's result as it arrives. tRPC's own typing turns a `Date` into a `string`.
- **`defineCommand` keeps its schema's type** (`packages/wiring`). `Command` itself is unchanged, so a typed command still fits every table. The router imports each entity's own list, never `COMMANDS`, whose types
  are erased. An app needs the `@pattern-stack/wiring` release that has this; the version is bumped with the next release, not here.
- **What a caller may send is spelled out.** A coerced field's input type is `unknown` in Zod, so a date would accept anything: generated DTOs print the coercion's input type (`z.coerce.date<string | Date>()`), on
  both targets. The list's and the search's open index is dropped from the procedure's input type, so a misspelt filter does not compile.
- **A required field with a `default:` is still one a caller must send,** over REST and here: the create schema says so. One that is only `nullable: false` with a default may be left out.
- **A day with no time** (`type: date`) is sent as `2027-03-12`. The command's result still holds a JavaScript `Date` there, because the column is read that way (`mode: 'date'`), so the router writes the day itself
  (`runtime/days.ts`). Which fields those are, on the row and through every relation it can carry, is derived from the table's own columns (`src/derived/api/days.ts`) and printed into `trpc.ts`. A value that is already a string passes as it is, so
  when the column gives the day as a string, this can go. A custom field's value is not covered.
- **Hand-written commands** join under the name their `expose.trpc` gives (`workspaces.create`). `<generated>/commands.ts` exports identity's as `workspaceOperations`, each with its own types.
- **Refusals:** `TRPCError`, its code from `refusal.data.statusCode` by one table (400, 401, 403, 404, 409, 422), typed over the statuses an error body can carry. `error.data.refusal` is `{ reason, detail, instead,
  body }`, `body` being the one REST sends for the same refusal. One differs: a malformed `id`, which a REST route answers itself (`Validation failed (uuid is expected)`) and which is here the command's own refusal, with its issues.
  Anything else an operation throws is a crash, tRPC's own error class included: logged, and answered `INTERNAL_SERVER_ERROR` with no message and no stack.
- **A body over 100 kB** is refused before tRPC reads it, with REST's 413, which is not in tRPC's form: a client reports it as an answer it can't parse.
- **Who is asking, and what they may do:** `resolveRequester(port, access, facts)` runs once per request, before the handler. `access` is the app's `access` system, which the generated handler passes. A refused requester is every call's error, in a batch too. The mount is under the workspace source's `routePrefix`, and at the root too
  when there is one. With no port at all, every call is refused with a 401 and nothing runs (the HTTP status is 401 too, except for a batch that asks for
  `application/jsonl`: that answer is a 200 with a 401 for each call inside it), and `createApp` still refuses to start when an entity exposed to *any* way in has rows that depend on who is asking.
- `@trpc/server` is an optional peer. The adapter is tRPC's own fetch adapter, so it runs on Bun and Node.
- **Turning it on in an app:** the key, `bun add @trpc/server@11`, and `codegen project update` when the runtime is vendored. `entity new` names what is missing (`needs` in its `--json`). Turned off, `entity new` removes
  `trpc.ts` and `project update` its runtime.

**Nest:** `generate.trpc` there is a generation error that says so. Commands exist only under `wiring: pattern-stack` today. When Nest has the same command table, `WAYS_IN.trpc` gains a row.

## `expose:` and `WAYS_IN`

- `expose:` takes `rest | trpc | mcp` (`src/schema/expose.ts`); not writing it means every way in the project generates. Errors, each saying what to write: `repository`; `electric`; `expose:` beside
  `api: false` or beside `generate: { commands: false }` (every way in runs a command, and there are none); `expose: []`; a way in the project does not generate.
- `exposure(definition, way)` in `src/derived/api/exposure.ts` is the one reader of `api:`, `expose:` and `generate.commands`: yes, or no with the YAML line that says so. `http.enabled` and `http.disabledBy` come from it, and
  so does everything that read those keys: the shapes, the include allowlist, the routes, the class graph, Studio's surface view, the feeds, the frontend's set and its capabilities (each of `create`, `update`, `delete`,
  `list` and `get` is whether that route exists), and the OpenAPI document on both targets: only an entity with REST registers its schemas (the
  pattern-stack step, and the Nest module's constructor). The words on a key that points at one with none name no route (`foreignKeyDescription`); the parity gate compares both documents over such an entity.
- **One answer on every target.** `exposure(d, 'rest')` is no for an entity with `generate: { commands: false }`, on Nest too. Nobody on Nest had one: `entity new` failed on it, in the controller's template, and now generates it with no controller.
  What does change, on both targets, is **the entities that refer to it**: their reads no longer carry it, as they don't one with `api: false`. An allowed include through it is an error that names the line.
- `exposure` also answers for a feed (`sync`): only `api:` can close it. The frontend has an entity when its rows can reach the browser: over REST, or as a feed (`inBrowser`).
- **The browser's client of an entity with a feed and no REST** requests nothing: each method rejects, naming the line that removed its route, and the store's full load leaves the entity out, since one failed request fails the whole load.
- **The neighbour rule** (ADR-051 §2, `src/derived/api/neighbours.ts`) reads the shapes' own edges, a part's included, the compiled include allowlist, and an `eav: true` entity's custom fields, over the ways in the project
  generates. A family child's row carries its base's columns as its own, so its base is not a neighbour.
- **A kind hidden from a way in its base has is refused** (ADR-051 §2), naming both and the two ways out: expose the kind there too, or hide the base there. The base's list, update and delete reach every kind's rows. A kind with
  `api: false` is allowed under an exposed base: it has no way in of its own, and its rows are still its base's, which can be listed, changed and deleted through it.
- **Custom fields:** an `eav: true` entity reaches the entity that holds the values (`field_value`) and the one that names the fields (its `eav_definition_table`), since its reads and writes with fields go through both. Hidden
  from a way in the owner has, either one stops the run. `api: false` on either is allowed, as before, and takes away their own routes only: every custom field is still read
  and written through the entity it belongs to. To keep custom fields out of a way in, leave that way out of the owner's `expose:`. An app with nobody to ask who is asking does not
  start when they are scoped, whatever they say of themselves.
- **Where it stops the run:** in the pre-flight, before anything is written, and again in the composition.
- `WAYS_IN` (`src/targets/ways-in.ts`): a row per value (its `generate:` key, or none for `rest`, its file, runtime files, packages, mount path, and the targets it supports), with `WAY_IN_RENDERERS` typed over it: a row
  with a target and a file and no renderer does not compile. A `generate:` key under an unsupported target is refused, naming the ones that are. MCP-1 gave `mcp` its target, file and renderer.
  `projectWaysIn(config)` is the list of ways in a project generates.
- **Every way in that answers whole requests is mounted one way** (`mountWayIn`, `runtime/http/hono.ts`): its generated file exports `(app, requester) => WayInHandler`, a web `Request` in and a `Response` out, so MCP-1 adds
  a renderer and a row, and no mounting.
- **Hand-written commands** carry `expose` beside their `http`. Identity's are one table, `WORKSPACE_EXPOSE`, read by the commands and by the generator.

## Tests

- Unit: `src/__tests__/derived/exposure.test.ts` (every `expose:` error; the reader; the ways in per target; the neighbour rule through a reference, a part, what a part refers to, and an include);
  `runtime/trpc.spec.ts` (each status's code and body, a crash that says nothing, a refused requester in a batch, days); `emitters/ways-in/trpc.test.ts` (the golden, `test/trpc-golden/trpc.ts`, over a set with a
  hidden entity, one with no way in and one with no commands; an entity named `call`; the refused plurals); `cli/identity-pattern-stack.test.ts` (the workspace commands as procedures).
- **Types, compiled:** `test/smoke/fixtures-hono-usage/trpc-check.ts`, type-checked beside the generated app: a client typed by `AppRouter` alone, each promise a real assignment and each error a real
  `@ts-expect-error` (a missing required field, a date given a number, a wrong choice, a misspelt filter, an unknown procedure, a read called as a mutation, a hidden entity).
- **On Postgres,** the same file, run by `just test-smoke-hono`: tRPC's own client over a real port creates, finds, lists, searches, updates and deletes, the three reads compared with REST's; every refusal's status and body beside REST's for the same call; two
  workspaces see only their own rows; one person's rows are no one else's, and `UNAUTHORIZED` with nobody signed in; a hidden entity has no procedure; a batch of two calls.
- It fails on its own subject. Four breaks, each of which fails the check: nobody asked who is asking, a refusal's code changed, a day left as a moment, the hidden entity given a procedure.

## Left

- The mount under `/w/<id>/trpc` (`workspace_from: path`) is unit-tested (`mountWayIn`), not run with a client on Postgres: the smoke's identity names the workspace in a header.
- `entity validate` does not run the neighbour rule; `entity new` does.
- **An app's own hand-written command can't join the router yet.** Nothing gathers an app's commands into the table, so the generator reads identity's names from `WORKSPACE_EXPOSE`, and the `expose` on a command is a copy that a test holds to it.
- A body over 100 kB in tRPC's own form.
