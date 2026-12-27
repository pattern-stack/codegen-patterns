# MCP-1: six tools over the commands

**Status:** spec · **Decision:** ADR-051 §4 · **Follows:** TRPC-1 (`WAYS_IN`, `expose:`), WAYS-1

## What it does

`generate: { mcp: true }` under `target: { wiring: pattern-stack, http: hono }` emits `<generated>/mcp.ts` and mounts an MCP server at `/mcp` in
`createApp` (streamable HTTP, stateless, one JSON answer per request).

```ts
// <generated>/mcp.ts: data only
export const MCP_ENTITIES = {
  contact: {
    about: 'A person at an account.',
    fields: [{ name: 'email', type: 'string', about: '…' }],
    includes: ['account'],
    operations: { find: contactCommands[0], list: contactCommands[1], create: contactCommands[2] },
    module: (app: App) => app.module('crm').contact.useCases,
  },
} as const;
```

- `runtime/mcp.ts` is the only code that knows MCP. It holds `MCP_TOOLS`, one row per tool (title, description, hints, input
  schema, which operation kinds it may run, how it binds its parameters onto that command's input), and `createMcpHandler(app, entities, handWritten, …)`.
- **The handler never receives `COMMANDS`.** That table holds the commands of `api: false` entities too. The generator prints both lists: the exposed entities, and the hand-written commands that
  name an MCP tool. An `api: false` entity in the fixture proves it.
- **Every command kind is accounted for:** in a tool's row, or in `NOT_OFFERED` with its reason, as `UNGATED_SERVICE_KINDS` does; a kind in neither does not compile. `list_with_fields` is not offered: it takes no
  input and is not paged, so it would return the whole table.
- **`get_record`** runs the read with custom fields where the entity has them.
- **`find_records`** runs `search` when `filters` or `query` is given, else `list`. Refused, never ignored: a filter the entity does not have (naming the ones it has); `filters` or `query` on an entity with no
  search; `include` beside them, since a search takes none. Default page size 20 (`MCP_DEFAULT_PAGE_SIZE`, beside the app's own in `runtime/http/pagination.ts`), most the app's `MAX_PAGE_SIZE`, over which is refused. The answer says how
  many there are and how to get the next page.
- **`describe_entities`** builds each operation's JSON Schema from the command's own Zod schema, so it can't differ from what the call accepts. It uses the OpenAPI registry's conversion, exported for this: the plain one throws on a date.
- **What it describes is derived, not re-read:** fields from the table and field derivations (a family child's include its base's); a search's filters from `src/derived/api/`, where their names and kinds
  move from `entity-locals.js`; a part names its owner; a base names its kinds and says to ask for the kind.
- **Results** carry `structuredContent` and the same as text. **Refusals** are `isError: true` with `{ reason, detail, instead }` and the
  fields at fault. A crash is logged and says only that it failed.
- **An unknown entity or operation** is a refusal that lists the valid ones.
- **Hand-written commands** are tools of their own, their input schema from the command.
- **What an entity is** comes from the YAML. Neither an entity nor a field can say it today, so both gain an optional `description:`, one or two sentences, also printed in the OpenAPI schemas. A missing one is left out, not
  invented.
- **Hints:** `readOnlyHint` and `idempotentHint` from the command's effect; `destructiveHint` from a new `destructive` fact on each row of `ACTIONS`, and on a hand-written command.
- `@modelcontextprotocol` packages are an optional peer, from `WAYS_IN.mcp`'s row. The server name and version are the project's
  (`openapi.title`, `openapi.version`).

## Tests

- Unit: each tool's hints agree with the effect of every command it can run; binding per tool; each refusal; an entity with a date, custom fields, a base with kinds, and a part are described.
- A golden of `<generated>/mcp.ts`, and one of the tool list as a client receives it (the wording is the product).
- On Postgres, in the Hono smoke, with the official MCP client over HTTP: list the tools (six, plus the workspace ones), describe, get, find
  with a filter, page, create, update, delete; a refusal of each kind; an entity with `expose: [rest]` is in neither the enum nor
  the description; two workspaces; nobody signed in is 401.
