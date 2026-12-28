# HTTP-1 — the request, the answer and the document agree

**Status:** built. **Closes:** #773, #901, #741, #777 (its tags; its schemas were ZOD-1's), the status half of #776, and with the last commit #914.
**Starts from:** LAYER-3 at `fb67d409`, which holds the integration line at `4a5dace2`.
**Builds on:** H-1 (commands, Hono, the parity gate), REL-2 (`api.includes`), LAYER-2 and LAYER-3 (the service's `page`, `update` and its not-found),
SYNC-2 (`outputColumns`), TRPC-1 (a procedure per command). **Next:** DATE-1.

## The problem

Each was run on the code `295df358` generates: controllers in Nest over fake use cases, the generated browser client under Node, the DTOs,
the repository over a fake client, and every baseline table against its output schema.

| Sent | Answered today |
|---|---|
| `GET /deals?stage=won`, `GET /deals/search?stge=won` | 200 and **every** deal. Nothing reads the key. |
| `GET /deals?sort_by=nmae` | 200, in the default order. |
| `GET /deals?include=a&include=b` | Nest: **500**, on `/deals/:id` too. Hono: 400 on the list, and the find reads only the first. |
| `PATCH /contacts/:id` with `{ "nmae": … }` | The DTO drops the key. With `timestamps`: 200, `updated_at` moves and `contact.updated` is recorded (read). Without: `No values to set`, a **500**. |
| `POST /contacts` with a misspelt optional field | 201, and the value is lost. |
| `PATCH` with JSON text and no `content-type` (what `fetch` sends as `text/plain`) | Both layers read `{}`: a 200 and no change. Sent as a form, Nest reads the keys and Hono reads `{}`. |
| `DELETE /deals/:id` | 200 and empty, where the document says 204. The generated client then calls `res.json()` and throws `SyntaxError: Unexpected end of JSON input`, after the row is gone. |
| `GET /contacts/:id` of a synced contact, or `?include=contact` on a row that refers to one | The whole row, with `provider` and `providerMetadata` (what the vendor sent). The output schema leaves both out. |
| `GET /docs-json` | No tag on any operation. `listOpportunitys`, `DealSearchController_search`. The search lists no parameter. `sort_by` says "default 'created_at'" on entities with no such column. |
| `api: { includes: { findByEmail: … } }` in the YAML | Accepted. No finder has a route, so nothing can ask for it. |

## The decision

1. **A read's query holds only what its route takes.** An unknown key on a find, list, search or `with-fields` is a 400 that names it and lists
   what the route takes.
2. **A `sort_by` that names no column of the answer is refused**: a misspelt one, and a hidden one (`provider`), which would order by what the answer
   leaves out. An empty one is none, as an empty `include` is.
3. **An update that names no field is a 200 with the row as it is**, on every entity (but under a frozen version, which takes no update: 409): nothing is written, `updated_at` doesn't move, no event.
   **A body that isn't empty and isn't JSON is a 400**, on both layers, so `{}` always means that nothing was asked.
4. **A successful delete is 204 with no body**, on Nest, on Hono and in the document. A miss is LAYER-3's 404.
5. **An answer holds the columns the output schema has**, on every route and command, in an include too.
6. **Every operation has its entity's tag and an id made from the YAML's `plural:`**, and the search is documented.
7. **`api.includes` takes the routes that exist**, `find_by_id` and `list`.
8. **A write's body holds only what its route takes**, as rule 1 says of a query. It is a commit and its follow-up, so it can be left out: see
   "The commits".

**Why refuse a filter, and not apply it** (#773 offers both): that would open every column to every caller, unindexed ones included, with no line
in the YAML that says so. The author opens a filter with `queries: - name: search`.

**Why an empty update is not an error.** `{}` is a form nobody changed, or a job whose diff came out empty: asking for nothing changes nothing.
(MCP's tool still refuses an empty `values`: a model that sends one meant something.) A `PATCH` that knows none of its keys is such an update
while the DTO drops them: a 200 that changes nothing, and no longer moves `updated_at` as if it had. With rule 8 it is a 400 that names them.
It is never a 500 either way.

**Why a body too.** A dropped key is worse there than in a list: the caller gets a 201 and the value is gone. MCP's tools already refuse one for that
reason. The server's own keys are unknown too: `id`, `createdAt`, the tenant, a kind. They were stripped
(RFC-0006 §5). So a client that sends the whole row back is refused, and that is this step's widest break.

## The commits

Each type-checks and passes its own tests. Nothing before the last two depends on either, and neither depends on the other.
The baseline and the junction snapshots of 1 to 4 are a commit of their own before the last one.

| | Commit | Rules |
|---|---|---|
| 1 | A read refuses a key and a sort it doesn't take; the browser's list hook | 1, 2 |
| 2 | An empty update changes nothing, and a body that isn't JSON is refused | 3 |
| 3 | A delete is 204; tags, ids and the search's document; `api.includes` | 4, 6, 7 |
| 4 | **An answer holds its schema's columns**, includes and the sort with it | 5, the hidden half of 2 |
| 5 | **A body refuses a key it doesn't take**, with the browser's input types, its tests, its changelog line, its upgrade item and RFC-0006's note | 8 |

## The shape: one owner per fact

| Fact | Owner | Who reads it |
|---|---|---|
| A request's keys, and the words of the refusal | `requestSchema(keys, filters?)` (`runtime/http/request.ts`, new) | every query schema and the commands made from them; from commit 5 the create DTO (the update is made from it) and the workspace commands' inputs |
| What a list takes | `listQuerySchema(keys, filters?)` (`runtime/http/pagination.ts`), over `requestSchema`. `ListQuerySchema` goes | the list DTO, the search |
| Which keys a body holds (commit 5) | `inputColumns` (`src/derived/tables/columns.ts`): one row per kind of column, less the tenant and the user column. By what made it, never by its name: a declared `is_active` is a field | the create DTO (the update is made from it), the browser's input types |
| Which columns leave the server | `outputColumns` (`src/derived/tables/columns.ts`, SYNC-2's: one row per kind of column) | the output schema, the feeds, and now REST and the commands |
| Whether a column can be sorted on | the service's `page`, beside `sort_not_combinable`: the table's columns, and from commit 4 `outputColumns` | every way in |
| Whether a body is JSON | `isJsonBody(contentType, empty)` (`runtime/http/request.ts`): empty, or `application/json` | Hono's `jsonBody`; Nest's `JsonBodyGuard`, printed on the create and the update |
| A result's status, by verb | `SUCCESS_STATUS` (`runtime/commands.ts`, was `NEST_SUCCESS_STATUS`), `DELETE: 204` | the commands, both printers |
| An entity's tag | `http.tag` on the surface: the `plural:` | `@ApiTags` on both controllers, `tags` on each Hono path |
| An operation's id | `operationId(kind, entityName, plural)` (`src/derived/api/names.ts`) | as today |
| The routes an include can open | `INCLUDE_ROUTES` (`src/schema/entity-definition.schema.ts`) | the YAML and editor schemas, the allowlist compiler |

- **The words:** `Unknown 'stage'. This request takes page, cursor, pageSize, sort_by, sort_order, include. Its filters are on its search: stage,
  ownerId, search.` No route is named, so they hold under a workspace path, for an `api: false` entity's command, and in MCP. The list of keys is
  read from the schema that refuses, so it is right after `.omit()`, `.partial()` and `.extend()` (run on Zod 4.6.7).
- **The refusal is the schema's**, and a command's input is that schema: a call that isn't HTTP refuses the same key.
- **Both layers check what was sent before the path's `id` is added**, so an `id` in it is refused alike, and before the `id` itself is
  checked, which is the order Nest's pipes run in: a request with both wrong gets the same words. Hono checks with the command's
  input less its path fields, then binds what was sent. On a find it binds the whole query, not `c.req.query('include')`. Commit 5 needs
  no change here: the same check reads a body, whose schema then refuses.
- **The empty update** is one condition in `BaseService.updateRow` (which each generated `update` calls, LAYER-3b): no value given, so it returns the row `findForWrite` finds, or not-found.
- **A body that isn't JSON:** `Send the body as JSON, with the header content-type: application/json.` A guard, because Nest's parser has turned the text into `{}`
  before any pipe sees it (run). It sits on the generated handlers only, so an app's own upload route keeps its body. No body at all is `{}`, as today.
- **The answer's columns.** `<Entity>Shapes.http` names them, and so does an allowlisted include of such an entity, so the database isn't asked
  for the rest. **`widenRelation` keeps the columns an include asks for.** Over a relation the shape already reads as a reference it drops the list and ignores
  the asked one: `?include=contact` becomes `contact: { with: {} }`, the whole row (run). A row that comes back whole (a write's, a family child's, `with-fields`) goes through one `pickOutput`, at the controller and
  the command. An entity with nothing to hide generates the same bytes, but for the type of what an `api.includes` adds to its row: a related row
  may lack a column (`IncludedOf`). A shape that lists a hidden column is a generation error; today
  the app doesn't start (run).
- **The status:** a controller prints `@HttpCode` where the table differs from Nest's own. `answer` sends a 204 with no body. The `OPERATIONS` rows
  stop writing a success status: two owners is how the document came to say 204 over a 200. `membership remove` is a 204 too.
- **The tag** is required on `CommandHttp`, so a hand-written command without one fails `tsc`.
- **The document:** ids are `listOpportunities`, `searchOpportunities`; the search gains its summary, paging, filters, 400 and security; the other reads gain their 400; `sort_by` prints
  the entity's own default, `id` without timestamps. `nestDefaultOperationId` and `readRouteKeys` go.
- **The browser's hooks:** the package's `useList` copies `where` into the query. `use<Entity>List` is printed with `where` taken out of its options. The
  api client's `ListQuery` drops "arbitrary where-filters" and gains `include`.
- **The browser's input types (commit 5).** `<Entity>CreateInput` and `<Entity>UpdateInput`, and a child's flat ones, are printed from `inputColumns`, the keys the DTOs are made from: those
  keys, and every other key of the row as `never`. Leaving the others out is not enough: `tsc` lets a whole row through a narrower type, and stops it at a `never` (run). The api
  client and the hooks take them, so `dealApi.update(id, deal)` and `mutate({ id, data: deal })` don't compile.

## When custom fields open

On this base no generated body has `fields`, so custom fields sent over HTTP are an unknown key, refused by name (commit 5).
From an app's own code the update use case takes them already, and there `fields` alone still counts as an update:
its event is recorded, and its `updated_at` moves where it has one (`savedBeside`, which the generated `update` of an entity with custom fields takes and hands to
`BaseService.updateRow`). The step that opens them (LAYER-4) keeps to two things:

- **Custom fields sent alone are not an empty update.** They are saved, and the update counts as one.
- **An unknown key inside them is that step's own 400**, beside this step's for a key of the body.

## What else follows

- `known-differences.ts`: `search: a bracket query key › status` goes (a 400 on both, by reading). The deletes' content type stays: the Hono server
  names `text/plain` on a 204 too (run). The parity step `a page size over the cap is 400` is a 200 and is renamed.
- MCP's own check of an unknown `sort_by` becomes a second net, and with commit 5 its check of an unknown value. They may stay: their words are
  for a model.
- Corrected: `422` for a bad body in two skills, the finder key in `yaml-reference.md`, `families-and-queries.md`, dated notes on H-1 and REL-2, the
  changelog. In commit 5: the comments and the RFC-0006 §5 line that say "stripped".

## Tests

Each fails before its commit. The parity gate only compares the two apps, so its script also states the status it expects of each new step.

| Commit | Test | Where | Today |
|---|---|---|---|
| 1 | `an unknown key is 400, and named`: list, search, find; a repeated include on list and find | parity (Postgres, both layers) | 200; 500 on Nest |
| 1 | `an unknown key is refused with no route`: `invokeCommand` on an `api: false` entity's list; the words name no path | `derived/request-keys.test.ts` (new: the generated code itself, run) | accepted |
| 1 | `with-fields refuses ?page=2` | `derived/request-keys.test.ts` | 200, unpaged |
| 1 | `a sort by no column is 400; an empty one is none` | parity; `inheritance-http.test.ts` | 200 |
| 1, 3 | `list({ stage })` and `useDealList({ where })` don't compile; `the generated client's delete resolves` | the frontend smoke's usage file; `emit-api.test.ts` | both compile; throws |
| 2 | `an empty update changes nothing`: `{}`, with and without timestamps, a family child (neither half has anything to set), its base, a missing row (404), a key set to `undefined` (from code), the event table | `base-service-writes.spec.ts`; parity; `write-misses-http.test.ts` | 500; or an event |
| 2 | `a body that is not JSON is 400`: a `PATCH` and a `POST` with no header, and as a form; one with no body is `{}` | parity (Postgres, both layers) | 200, unchanged; the form's keys on Nest |
| 2 | `a PATCH that knows none of its keys is no crash`: not a 5xx, and the row and the events are as they were. It states no status, so it holds before and after commit 5 | parity; `write-misses-http.test.ts` | 500; or an event |
| 3 | `a delete is 204 with no body, and the document says the status that is sent` | parity | 200 over a 204 |
| 3 | `every operation has its tag, a unique id and its command's status; the search documents its filters` | `derived/openapi-operations.test.ts` (new) | none; `listCategorys` |
| 3 | `api.includes: a finder key is refused, by name` | `schema/api-includes.test.ts` (new) | accepted |
| 4 | `an answer holds the keys its schema lists`: a synced contact found, listed, created, updated, included in its account's list of them, and included by a row that refers to it | parity (`contact` gains `external_id_tracking`), each answer against its `/docs-json` schema | `provider`, `providerMetadata` |
| 4 | `the same, for every baseline entity's shapes`, and for a synced family child's reads and writes | `derived/answers.test.ts` (new: the generated code itself, run) | two entities differ |
| 4 | `an include over a reference keeps the columns it asks for` | `derived/shapes.test.ts`, `build-includes.test.ts` | `{ with: {} }` |
| 4 | `a sort by a hidden column is 400` (`provider`) | parity | 200, in its order |
| 5 | `a body refuses a key it does not take, and names it`: a create, an update that knows one key and not the other, an `id`, a kind, a tenant, a `match:` copy, a row sent back whole; a command with no route | parity; `inheritance-http.test.ts`; `derived/body-keys.test.ts` (new) | 201, 200 |
| 5 | `the browser client's input types take the keys the DTOs take`, and each DTO takes the example its document prefills | `derived/body-keys.test.ts` | `Partial<Row>` |
| 5 | `a whole row is no input`: `dealApi.update(id, deal)`, `useUpdateDeal().mutate({ id, data: deal })`, a child's too, each a `@ts-expect-error` | the frontend smoke's usage file | compiles |

`passes through arbitrary where-filters` is rewritten to a refusal in commit 1. The tests that send a kind, a tenant or a `match:` copy (`communicationKind`) in a body
and expect a 201 or a 200 (`inheritance-http.test.ts`, four of them) stay as they are until commit 5, which turns them into a 400: that they pass through commits 1 to 4 is how we know nothing leans on it.

## What an app must change

`codegen project update` first, with the vendored runtime: the generated code imports three runtime files that are new.

1. **A filter on a list is a 400**; it never worked. Declare a search. `useDealList({ where })`, `dealApi.list({ stage })` and `service.page({ stage })` stop
   compiling. `?_=…` or a token in a read's query has to go. `with-fields` takes no key at all, so a table that adds `?page=1` to every URL stops working there.
2. **REST and the commands no longer send** `provider`, `providerMetadata`, a tenant column codegen added, or a `match:` copy, and none can be sorted on. A column
   you declared in the YAML stays, unless a behavior also adds it: declaring `provider` doesn't bring it back, and no shape can list it. A screen that says "Synced
   from …" reads it from a route of yours. The service's own read still has the whole row (the same line in a Hono route over `contact.service`):

   ```ts
   @Get('contacts/:id/source')
   async source(@Param('id', ParseUUIDPipe) id: string) {
     const { provider, externalId } = await this.contacts.get(id);
     return { provider, externalId };
   }
   ```
3. **`DELETE` is 204**, `…/memberships/:userId` too. Code that checks for 200 changes.
4. **Generate your API client again, and expect its call sites to move:** tags turn one `DefaultApi` into a class per entity, and ids change where the
   plural isn't the name plus `s` and for every search.
5. **`sort_by` with a wrong name is a 400**, `created_at` on an entity that has none included. **An entity that declares `created_at` itself, without
   `timestamps`:** its list came newest first and now comes by id. Ask for `sort_by=created_at`, or use `timestamps`. An upsert that passes `createdAt` now
   sets it on a row that is there: leave it out to keep the old one.
6. **`service.update(id, {})` no longer touches a row**: no `updated_at`, no event. **A body without `content-type: application/json` is a 400**; it was read as empty,
   but a form worked on Nest: look for an HTML form, or a webhook that posts one, on a generated route.
7. **In code:** `ListQuerySchema.extend({ … })` becomes `listQuerySchema({ … })`; `NEST_SUCCESS_STATUS` is `SUCCESS_STATUS`; a routed command of your own
   needs a `tag`; an `api.includes` finder key goes (pass `with` to the finder). A generated controller's method called by hand takes the query whole
   (`getById(id, { include })`), and `bindInput` is gone. `tsc` names each. It doesn't name `contact.provider` in the browser: that row type is yours.
8. **With commit 5: send only the fields that change.** A form that sends the whole row back on `PATCH` or `POST` is a 400, and so is an `id` or a kind in
   a body. Through the generated client `tsc` names each one; a `fetch` of your own it doesn't see. From code, a key the command doesn't take is refused
   when it is set to `undefined` too (`{ ...form, nmae: undefined }`, run): leave it out. Code of yours that parses a vendor's payload with
   `CreateContactSchema` refuses a key too many now: `CreateContactSchema.strip()` drops it as before.

## A search looks only in what an answer holds (HIDDEN-1)

Rule 2 refuses a sort by a hidden column when it is asked for. A declared search named such a column and generated: `filters: [provider]` or
`search: provider` let a caller find out a value that no answer shows them. Whoever can search by a value finds it out, so generating
refuses it, whatever ways in the project has.

- **The rule** is `searchIssues` (`src/derived/api/searches.ts`), run beside `encryptedIssues` before anything is written, so `entity validate` and `entity new` stop
  on it alike. It has no list of its own: a search may name `outputColumns`, and the reason a column stays is in the same table (`IN_OUTPUT`, one row per kind of
  column: `null`, or why).
- **Only a search a caller can reach.** It has a route in a project that generates REST, or a command in one that generates commands: both are the
  derivation's (`deriveEntityApiSurface`). `generate: { commands: false }` alone closes both, on Nest and on pattern-stack: no controller, route, tRPC
  procedure, MCP tool or command is left (`cli/search-columns.test.ts` reads the output). It is the one line the message asks for. `api: false` ends the entity's
  live feed too, and on pattern-stack leaves the command. A `by:` finder has neither, and may name any column. A target that generates tables only has no search.
- **What the message says:** the entity, the key in the YAML, the column, what keeps it in, and what to do instead. A `match:` copy is refused like the
  rest, and its message names the parent's column where a caller can read it there: the parent has a way in, and its answer holds the column.
- **A name the table does not have is refused too**, in a closed entity as well, with the nearest name or the list of them: it generated code that reads a
  column that isn't there. A family child's search over its base's column stays R7's (RFC-0006).
- **Each key takes the kinds of column it can use** (`KEYS`), in a closed entity too. `search:` looks in text columns only: text can't be looked for in an id, an enum
  or a time. `filters:` compares one value, so it takes any column but JSON and a list. The lists in the messages hold only what the key takes: the shown
  columns, and in a closed entity the hidden ones too.
- **A filter's type is its column's own**, from the column facts (`FILTER_KINDS` in `entity-locals.js`, a row per kind), so a column codegen adds has one:
  `id` takes an id and `created_at` a moment.
- **An entity has one search.** A second `name: search` is refused: every reader takes the first, so it was dropped without a word.
- **An encrypted column** is not a hidden one: `encryptedIssues` makes the author close the entity, and a closed entity's search is reached from nowhere.
- MCP's refusal of a text search over a column it doesn't show (`src/derived/api/describe.ts`) is a second net.

Tests: `derived/searches.test.ts` (each kind of column), `cli/search-columns.test.ts` (every command stops, on each target).

## Not in this

- `?__proto__=1` on a read: Zod's strict object skips that one key, so it is ignored and not refused. Nothing reads it.
- What a search filter does with `0`, empty text or `false` (`da19a072`, its own fix). `cursor`, accepted and ignored as documented. Paging `with-fields`.
- A stray key in the **query** of a write, `@ApiBearerAuth()` whatever `openapi.auth` says, the auth controller's tag.
- `dealHooks.useList` keeps `where` in its type: it is the package's. Only the named hook is narrowed.

**Calls to flip.** **Strict bodies: they come out whole.** They have their own tests, changelog entry and upgrade items, and nothing else changes (a patch for it is kept with the pull request, since a revert meets the merge with LAYER-3): a
misspelt key in a body is dropped as today, and a `PATCH` that knows none of its keys is a 200. The answer's columns: revert its commit, by hand in two
places: later commits' steps in the parity script and its `note.yaml` build on it. With DATE-1 already on top, regenerate the goldens after either: the create DTOs import from the same file. The rest are a line each: the
empty update and the unknown sort (one condition), a body that isn't JSON (one guard and one line in `jsonBody`), strict `with-fields` (one parameter).

## The service's `get` and `page`, and `public<Entity>` (2026-12-27)

**Why.** The generated routes asked for public columns by name, and a service's own reads did not. A route of an app's
own that returned `service.get(id)` gave out what the vendor sent, with nothing said.

**The reads.** `get(id)`, `page(query)` and `search(input)` default to the `http` shapes, so their type has no hidden
column and no relation to an `api: false` entity but a person's. Asked for another read (`get(id, ContactShapes.detailed)`) they give it.
`findById`, `findByIds` and `list` stay the plain row, which syncs and the base classes live on. A kind's `get` and `page`
take an include tree and are unchanged.

**Every other row.** `<generated>/public.ts` has `public<Entity>(row)` for each entity: its public columns
(`outputColumns`), and the same for every related row it holds, however deep. A list is mapped, `null` stays `null`, a
row may lack anything. A relation to an `api: false` entity is dropped. A kind's takes the flat row, with its base's
columns and relations. An encrypted column is dropped, as no generated answer holds one. The generated controllers and
commands use the same function; `pickOutput` and `pickOutputPage` are gone, and `publicPage(page, publicX)` maps a
page.

**A person** (`seen_through`, PEOPLE-1) is the exception: the relation stays, as their reference and nothing else,
also out of a row read with the whole person: the table has a row for it (`'user.reference'`), and which relations
have it is what the shapes say (`ShapeHop.exposed`), so there is no second rule. `publicUser(row)` itself gives a
person's public columns, the email among them, as it does for any entity with no way in. A person with a way in (`api:
true`) is an entity like any other: `public<Entity>` gives their public columns there too.

It is one file and one table (`PUBLIC_ROWS`), written by the relations step over the relation graph the manifest is
printed from, and not a function beside each entity's shapes: relations have cycles, so those files would import each other.

**What it doesn't catch.** A row returned as it is from `findById`, `list` or a write. People at the far end of a link
(`project.members`) are dropped, not shown: no shape reads that hop. `publicCommunication` over a row of
`findAllKinds` keeps the base's columns only: take the kind's own function for its columns. A column of your own called
`token` or `secret` is public.
