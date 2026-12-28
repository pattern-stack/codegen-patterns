# MCP-1: six tools over the commands

**Status:** built · **Decision:** ADR-051 §4 · **Follows:** TRPC-1 (`WAYS_IN`, `expose:`), WAYS-1

## What it does

`generate: { mcp: true }` under `target: { wiring: pattern-stack, http: hono }` emits `<generated>/mcp.ts` and mounts an MCP server at `/mcp` in
`createApp`, and under the workspace's prefix where a request names its workspace in the path. Streamable HTTP, no session, each request answered by itself.

```ts
// <generated>/mcp.ts: data, and the one function createApp mounts
export const MCP_ENTITIES = {
  contact: {
    about: 'A person at an account.',
    fields: [{ name: 'email', type: 'text' }, { name: 'accountId', type: 'id', points_at: 'account' }],
    includes: { list: ['account'] },
    table: 'contacts',
    operations: { find_by_id: expectCommand('contact find', contactCommands[0]), create: expectCommand('contact create', contactCommands[2]) },
    apis: (app) => app.module('crm').contact.useCases,
  },
};
export const MCP_COMMANDS = [{ tool: 'create_workspace', command: expectCommand('workspace create', workspaceOperations[0]), apis: (app) => app.module('workspaces') }];
export function mcpHandler(app: App): WayInHandler;
```

- **Under Nest it is a generation error** that says where it is generated: commands exist only under `wiring: pattern-stack` so far. (`WAYS_IN.mcp`'s row says which targets.)
- `runtime/mcp.ts` is the only code that knows MCP. It holds `MCP_TOOLS`, one typed row per tool: title, description, hints, input schema, the kinds of command it may run, and how it calls one.
- **The handler never receives `COMMANDS`.** That table holds the commands of `api: false` entities too. The generator prints both lists: the exposed entities, and the hand-written commands that
  name an MCP tool. Each command is checked by its name when the app starts (`expectCommand`), since a list written by another run may hold another at that place.
- **Nothing a client is told names an entity MCP does not have:** a key to one is a plain `id` field with no word on whose id it is, a base's `kind` leaves out the choice of an `api: false` kind (and so does a field with the
  same choices), and a refusal names no table and no constraint. (The generated file does hold one: `DAYS`, the shared map of which tables have a day, never leaves the server.)
- **A kind hidden from MCP under a base that isn't stops the run** (`hiddenKinds`, `src/derived/api/neighbours.ts`): the base's tools reach its rows. An `api: false` kind is allowed: it says it has no way in of its own, and its rows are
  still the base's, so such a row says its `kind`. That is the one place a client meets the name.
- **Every command kind is accounted for:** in `McpCommandKind`, or in `NOT_OFFERED` with its reason; a kind in neither does not compile (`src/emitters/ways-in/mcp.ts`), and a test holds each to exactly
  one tool. `list_with_fields` is not offered: it takes no input and is not paged, so it would return the whole table.
- **`get_record`** runs the read with custom fields where the entity has them. That read takes no include, so one is refused there.
- **`find_records`** runs `search` when `filters` or `query` is given, else `list`. Default page size 20 (`MCP_DEFAULT_PAGE_SIZE`, beside the app's own in `runtime/http/pagination.ts`), most the app's `MAX_PAGE_SIZE`.
  The answer is `{ records, total, page, pages, next_page }`. A page has the fields of the entity's summary shape; `describe_entities` says which (`returns`), from the function the shapes are printed from. It never has an entity's custom fields, which is said beside it (`without`).
- **`query` is one piece of text, looked for in one field** (the search's `search:`), as one piece and whatever its capitals. `describe_entities` names it (`query_field`); without one, `query` is refused.
- **A sort puts the records with no value first in `desc`, the default, and last in `asc`:** it is the list's own order (Postgres's), so the tool says it rather than changing it.
- **Refused, never ignored,** each naming what there is: a filter, a `sort_by`, an include or a value the entity does not have (since HTTP-1 the command refuses each itself; the tool
  checks first because its words are for a model); an empty filter (`null` or `''`: the command would look for records whose text is empty); a choice the field does not have, or a required one left out, before the command, whose own words list every choice, a hidden kind's
  too; `sort_order` with no `sort_by`; a search of a kind sorted by its base's field; an update of nothing; `filters` or `query` with no search; `query` where only filters are taken; `include` beside them; a date in a create or an update that is not written as one (a day as
  `2027-03-12`, a moment with its offset, `null` only where the field may be empty: a body's schema guesses at the rest, and this check goes when it doesn't); a page size over the limit; a parameter the tool does not have. A filter's value of the wrong kind (a day that isn't one, `5.5` for a whole number) is the command's own refusal, by the search's schema (`FILTER_KINDS`).
- **A create's lists of parts (PART-4)** are in the entity's `takes_parts`. Their rows are told and checked with the part's fields, and a refusal names the row (`lines.1`).
- **`describe_entities`** with no entity: each one's tools, what it is a part or a kind of, and a base's kinds with "ask for the kind itself". With one: its fields, and what each tool takes for it.
  What `values` and `filters` take is the command's own Zod schema, through the OpenAPI registry's conversion (`inputJsonSchema`), so it can't differ from what the call accepts. The filters are what a search takes
  that a list does not, so no second list of them exists. A pattern beside a format is left out: the format says it in a word. A key's description says whose id it is, never the REST route the OpenAPI document names, and the
  example leaves the placeholder ids out.
- **The fields** are what `outputColumns` leaves of `entityTableColumns`' (`src/derived/api/describe.ts`): the columns an answer holds (HTTP-1), by the functions the tables, the answers and the feeds use; a kind's include its base's. A number's declared `min` and `max` are in its
  field: a decimal is text in the command's schema, whose range JSON Schema can't say. The includes are the compiled allowlist's.
- **What an entity or a field means** comes from the YAML: an optional `description:` on both, one or two sentences, 300 characters at most (`src/schema/description.ts`, whose `descriptionOf` is its one reader). Every
  request and response body's schema carries it, so the OpenAPI document prints it on both targets; `describe_entities` gives it once, as `about`. A missing one is left out, never made up. A kind's copy of its base's column
  takes the base's words. `entity new` prints one warning, not an error, naming the entities a way in would tell a client about that have none (`undescribed` in `--json`; `WAYS_IN`'s `describes` says which ways in tell). A junction's
  payload field refuses the key: it has no body in the API docs, so nothing would print it.
- **What comes with a record is said** (`comes_with`, per tool): each entity it refers to, with the fields of that entity's reference, and for `get_record`
  the parts in full (`fields: all`, and what comes inside each). Each entry is its name in the record, the entity, the fields, `may_be_empty` (the rule the
  generated shapes are printed with) and `list`. It is the hops of `deriveEntityShapes`, never listed again; a hop to an entity MCP does not have is left out,
  as the read over the API leaves it out. Nothing comes with a kind read by its own name (it is read flat), nor with a `get_record` that reads custom fields
  (it reads the plain row, and adds `fields`). A part that is a kind has its own table's columns only, so its entry lists them. An entity with nothing has no
  key. Asking for an include can make a reference the whole row; `comes_with` is what comes without asking.
- **A day with no time** (`type: date`) is described as a `date` and sent as `2027-03-12`, by TRPC-1's `runtime/days.ts`. A `datetime` is a moment.
- **Results** carry `structuredContent` and the same as text. **Refusals** are `isError: true` with `{ reason, detail, instead }` and the fields at fault. `detail` is the wording that names no table and no constraint (`ConstraintViolation.detail`), but for a broken `checks:` rule, which
  it names without its table, since the name is all there is to act on; REST's body is as it was. A crash is logged and says only that it failed, and that part
  of a change may have been made only when it was a write.
- **A delete** says that no such record is there now that the caller can see. One that wasn't there, or is somebody else's, is `not-found`, as everywhere (LAYER-3).
- **An unknown entity or operation** is a refusal that lists the valid ones. An unknown tool is MCP's own error.
- **Hand-written commands** are tools of their own, their input schema and words from the command. A name one of the six has, one another command has, or one a client would not take is a generation error. One whose input is not a single object stops the app: a client refuses the whole list of tools for it. A name its input does not have is refused at any
  depth.
- **Hints:** `readOnlyHint` and `idempotentHint` follow the command's effect; `destructiveHint` follows `destructive`, a fact of each row of `ACTIONS`: it removes or overwrites what can't be had back, so an update does. A test holds every tool's hints to the rows of the commands it runs.
  A hand-written command says it itself (`Command.destructive`), and a write that does not say is told as one that may destroy.
- **Who is asking** is WAYS-1's step, once per request, before any tool is listed or run. A refused request is answered as REST answers it, status and body.
- `@modelcontextprotocol/server` 2 is an optional peer, from `WAYS_IN.mcp`'s row. Its `createMcpHandler` takes a web `Request` and gives a `Response`, so it runs on Bun and Node. It serves the 2026 protocol with one JSON answer, and
  the 2025 one, where the one answer comes as an event stream. The server's name and version are the project's (`openapi.title`, `openapi.version`).

## Tests

- `src/__tests__/runtime/mcp.spec.ts`, through MCP's own client: what each tool runs, each refusal (and that nothing ran), the hints against `ACTIONS`, twenty requests at once each as their own sender, a refused request as REST answers it, both
  protocols; and one entity as the generator writes it: filters that count as false, are empty, or are of the wrong kind, a key to a hidden entity, a short page, a base's own field. Goldens: `test/mcp-golden/tools.json` (the tool list as a client
  receives it: the wording is the product) and `described.json`.
- `src/__tests__/emitters/ways-in/mcp.test.ts`: a golden of `<generated>/mcp.ts` over a set with a part, a base and its kinds, a day, and an entity of every hidden sort; what is left out of it; what it refuses, an entity whose custom fields are held by hidden ones among them.
- `src/__tests__/schema/description.test.ts`: what the YAML takes, and that words with a quote, a backtick, `${1}`, `*/`, a template tag, a newline and a last backslash parse in every body and read back as they were written.
- On Postgres, in the Hono smoke (`fixtures-hono-usage/mcp-check.ts`), MCP's own client over a real port: the tools, describe, get (beside REST), filters (0, false, a day, a moment, a decimal, and a bad one of each, refused and not a crash), words, two pages, create, update, delete, each
  refusal. Hidden entities (`expose: [rest]`, `api: false`, identity's own) are in neither the enum nor the words, though an exposed one holds a key to one and another refers to it; the refusal that names a table over REST names none here. Two
  workspaces, forty requests at once; one person's rows; nobody signed in is 401, another's workspace 403; the same hostile words from `describe_entities` and `/docs-json`.
- On the same smoke, for every entity the server has: the keys of each real record from `find_records` and `get_record` are exactly the fields named and
  the names in `comes_with`, and each related object's keys are exactly its `fields`; every entry is seen with a record in it. The smoke has a part, a part
  of a part, a part that is a kind, a reference to a base and a reference that may be empty.
- They fail on their own subject: each rule above was broken in turn, and its test went red.

## Left

- **tRPC's `refusal.body`** is REST's body by design, so it still names the other table and the constraint beside the `detail` that doesn't.
- **`%` and `_` in a `query` match anything,** and a backslash is read as an escape: the generated search builds its pattern without escaping them, for REST too. The tool says what `%` and `_` do; that sentence goes when the search escapes them.
- **An app's own hand-written commands.** The generator builds the list of hand-written commands from identity's alone, so an app has no way to add one, to tRPC or to MCP.
- **`Origin` and `Host`** are checked in front of the handler, as MCP's own library says to, with everything else `createApp` serves (HONO-2).
- **Nest**, when commands exist there (LAYER-5).
- **Only what this caller may do.** Once the requester carries grants (ACCESS-2), the tool list and `describe_entities` can leave out the rest. The service checks either way.
- **OAuth discovery.** The 401 is REST's, with no `WWW-Authenticate` header; a client that needs one gets it from the app's sign-in.
