<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# The browser's code (`generate: { frontend: true }`)

When on, `entity new` (and `--all`) ends with a **whole-set frontend emitter**
(ADR-038): the complete data layer is rendered into
`locations.frontendGenerated` (default `apps/frontend/src/generated/`) from the
full entity set — REST api client, TanStack DB collections (per-entity
`sync: api | electric`), `createEntityHooks` wiring, field metadata
(`<camel>Metadata` carries the entity's `context` / `surface`, `string | null`), a
plural-keyed `createStore`, `config.ts`, `query-client.ts`, root barrel. Every
file is a complete write with a `@generated` banner; re-runs are byte-identical.

A Nest app gets it, and a `wiring: pattern-stack` app with `http: hono`, the same files; with `http: none` there is none.

Non-obvious bits:

- **The app writes no row type and no schema**: the generator prints them in `rows/` (below). The one module the
  app supplies is the auth module (below).
- **The consumer mounts two providers and the session** in the app root, all from generated
  code: `QueryClientProvider(queryClient)` ▸ `EntityStoreProvider(store)` ▸ `<Session of={…}>` ("Whose page it is", below)
  (`EntityStoreProvider` from `@pattern-stack/frontend-patterns`).
- **Install the versions it is written for.** Put `"overrides": { "@tanstack/db": "$@tanstack/db" }` in the frontend's
  `package.json` first, then type the versions too:

  ```bash
  bun add '@pattern-stack/frontend-patterns@^0.2.0-alpha.18' '@electric-sql/client@^1.5.15' '@tanstack/db@0.6.17' '@tanstack/react-db@0.1.95' '@tanstack/electric-db-collection@0.3.15' '@tanstack/query-db-collection@1.2.1' '@tanstack/react-query@^5.0.0'
  ```

  Without a version npm gives an older `@pattern-stack/frontend-patterns`, and the tree doesn't compile. `entity new` names each
  package that is missing or in another version. `overrides` added after an install does nothing until the lock file and
  `node_modules` are deleted and installed again.
- **Path aliases are assumed**: default imports use `@/…` (and your
  `locations.*.import` values) — wire tsconfig `paths` + the bundler alias.
- **Providers catalog**: when `definitions/providers/` exists, the emitter also
  renders `providers.ts` — `PROVIDERS` (flat) + `PROVIDER_CATALOG` (grouped by
  each provider's `display.category` into `frontend.catalog.categories`).
  Providers are gen-time knowledge: the catalog is emitted, never queried, and
  never hand-duplicated in the frontend. `status: planned` provider YAMLs are
  roadmap stubs — catalog tile only, no auth/client needed, skipped by all
  backend emission.

## From the browser to the app

**The auth module** is the app's own file, `@/lib/collections/auth` (`locations.frontendCollectionsAuth`):

```ts
export function getAuthorizationHeader(): string {
  return `Bearer ${session.token}`; // your session
}

// With `identity:` only. `null` sends none, and the server decides.
export function getWorkspaceId(): string | null {
  return session.workspaceId;
}
```

The first is sent as `Authorization` on every request (`frontend.auth.function` renames it; `null` sends none). The
second says which workspace, by `identity.workspace_from`: the `X-Workspace` header, or `/w/<id>` in front of the path.
A 403 with the `code` `not-a-member` means that they were taken out of it: ask for `/workspaces/mine` again, which still answers
([When somebody is taken out](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/identity.md#when-somebody-is-taken-out-while-their-page-is-open)).

**The address.** The browser asks `/api/<entities>` (`frontend.sync.apiUrl`, default `/api`) and the app answers
`/<entities>`. In development, proxy it in `vite.config.ts` and take the prefix off:

```ts
server: {
  proxy: {
    '/api/': { target: 'http://127.0.0.1:3000', rewrite: (path) => path.replace(/^\/api/, '') },
  },
},
```

Keep the object form: it keeps `Host`. The string form (`'/api/': 'http://…'`) changes it, and then a write from a browser
that sends no `Sec-Fetch-Site` (Safari before 16.4, or plain http off localhost) is refused with 403 `foreign_page`.

Where the app is served otherwise, set `apiUrl` to where it answers: `''` for pages on the same server, or the app's own
address. Another origin needs `HTTP_ORIGINS` and CORS ([A page on another origin](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md#a-page-on-another-origin)), and the
client sends no cookie there. `frontend.sync.apiBaseUrlImport` names a module that exports `API_BASE_URL`, for an address
that is only known at run time.

## Whose page it is

**Every page says whose rows it holds,** with live entities or without:

```tsx
<Session of={user ? `${user.id} ${workspaceId}` : null}>…</Session>
```

`Session` comes from the generated root (`setSession(of)` outside React). `of` is any text that is another one for another person, and for one person in another workspace.

- **Put it around everything that reads generated data,** names looked up by id included. What is inside is mounted anew for each session.
- When it changes, every generated collection, list, lookup and hook lets go of its rows and asks anew. A call still under way ends in `SessionOver`; the write may have been made.
- **A page that never says it keeps the last person's rows** that were read over REST, and asks for no live feed.
- **Change the sign-in first, then `of`.** Where a write may be waiting to be sent (a page that was offline), go through `of={null}`: else it is sent as the next person.
- What the app keeps itself is the app's to empty: state outside `<Session>`, a cache it stores in the browser, a query client of its own that no generated hook goes through (`emptyWithSession(client)`).

A live entity's hooks need nothing more: turn it on as `live-rows.md` says. Its list asks for its page again when somebody else adds, changes or deletes a row. When its feed is refused or can't be reached, `use<Entity>List` and `use<Entity>` say so in `isError` and
`error`, a graph accessor in `problem`, and `useFeedProblem('tasks')` beside a query of your own. The whole of it: [The generated frontend](https://github.com/pattern-stack/codegen-patterns/blob/main/docs/consumer/sync-gateway.md#the-generated-frontend).

## Rows and dates

`rows/<entity>.ts` holds types only, printed from the YAML. A collection has no schema: the server validates what is
written. An encrypted column is in none of them.

| Type | What it is | Where you meet it |
|---|---|---|
| `Task` | a row of the table: what a live feed carries | a live entity's collection, hooks and graph; what a create and an update answer |
| `TaskReference` | the columns that name a row | nested in another row's answer |
| `TaskSummary` | what a list answers with | `taskApi.list` / `listAll` |
| `TaskDetailed` | what `get` answers with, related rows nested | `taskApi.get` |
| `TaskAsPart` | what its owner's answer nests (parts only) | inside the owner's answer |
| `TaskCached` | what is always there in a row read over REST and kept: the list's columns | a REST entity's collection and hooks, and lookups filled over REST |

**A create takes its parts.** An owner's create (`part_of` in the entities skill) has a list per part, without the owner's id:

```ts
const create = useCreateReceipt();
create.mutate({ merchant: 'Corner shop', boughtAt: new Date(), lines: [{ description: 'bread' }] });
```

All of it is saved or none of it. The hook resolves with the receipt's row, without the lists. Lines read over REST are
in their collection right after the save, a live part's come by its feed, and every part's lists are asked again.
`receiptApi.create` answers with the lists too, their dates as `Date`s. An update takes none.

**A refused request says why.** A hook's `error`, and what an api call rejects with, is a `RequestProblem` (from the generated root) when the server answered and
didn't do it. Its `message` is the server's words, each fault with its place, so a page can show it as it is:

```tsx
{create.error && <p role="alert">{create.error.message}</p>}
// lines.0.amount: expected a number, as 12.50; merchant: Too small: expected string to have >=1 characters
```

To put a message beside its input, or in words of your own: `error instanceof RequestProblem`, then `issues` (`path`, `code`, `message`), `code` (`unique_violation`, …), `fields` and `status`.

A live entity's hooks say `Task`; a REST entity's say `TaskCached`, so ask `taskApi.get` for the rest. A kind's
(`inherits:`) `Summary`, `Detailed` and `Cached` are the flat row, its base's columns and its own.

With `custom_fields:` each row and shape but `Reference` has `fields: CustomFields`; a declared `shapes.summary` must list
`fields` for `TaskSummary` and `TaskCached` to have it (the `entities` skill's custom-fields.md).

**A day is its text, a moment is a `Date`,** over REST and from a feed. A `date` is `'2027-03-12'` in the row, in a
write's answer and in what you send, so an `<input type="date">` value goes as it is. A `datetime` is a `Date`, and a write
takes one; a time with no zone (`timezone: false`) is read as UTC, and written from its UTC fields. So from an
`<input type="datetime-local">` over such a field write `input.value ? new Date(`${input.value}Z`) : null`, which stores
the time as typed (`new Date(input.value)` stores it moved by the visitor's offset). Format a day with `timeZone: 'UTC'`: `new
Date('2027-03-12')` is midnight UTC, the 11th in New York. A decimal is a string. What you add to a read with `include`
is in no type, and its dates stay the text the server sent.
