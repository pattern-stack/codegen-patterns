# An MCP server for your app

An AI client (Claude, an editor, an agent of your own) can read and change your app's data through MCP. Codegen generates the
server: the same operations, checks and refusals as your REST routes, as six tools.

It needs `target: { wiring: pattern-stack, http: hono }`. Under Nest, turning it on is an error.

## Turn it on

```yaml
# codegen.config.yaml
generate:
  mcp: true
```

```bash
bun add @modelcontextprotocol/server@2
codegen project update      # only with `runtime: vendored`: brings src/shared/mcp.ts
codegen entity new --all
```

`createApp` now answers at `/mcp`, and at `/w/<workspace id>/mcp` too when `identity.workspace_from` is `path`. Give a client that URL and the
headers your sign-in reads. A request from nobody is 401, as it is over REST.

**One connection works in one workspace.** No tool takes a workspace, so say which one where you set the client up: with
`identity.workspace_from: header`, an `X-Workspace: <workspace id>` header beside the sign-in's; with `path`, the URL. Somebody in two
workspaces sets up two connections. A connection that names none can still make a workspace and list its own; a tool that needs one tells the
client what is missing. `list_my_workspaces` gives the ids.

## The tools

| Tool | What it does | A client is told it |
|---|---|---|
| `describe_entities` | lists your entities; with one, its fields, filters, includes, and what create and update take | reads only |
| `get_record` | one record by id | reads only |
| `find_records` | a page of records, by filters, a piece of text, or neither | reads only |
| `create_record` | adds one | writes; twice adds two |
| `update_record` | changes one | destroys (it overwrites); twice is the same as once |
| `delete_record` | removes one | destroys |

A tool that none of your entities has an operation for is not listed. `find_records` takes filters only for an entity with a `queries: - name: search`, and a `query`
only where that names a `search:` field: it looks for one piece of text in that field.

A client that asks for something an entity does not have (a filter, a field to sort by, an include, a value, an operation) is refused and told
what there is, and so is a filter that is empty or of the wrong kind. Nothing it sends is ignored.

A page of records has the fields of the entity's `shapes: { summary: [...] }`; `describe_entities` says which, and `get_record` returns them all.

A record also has, without being asked, what it refers to: a `contact` comes with `account: { id, name }` (the account's `shapes: { reference: [...] }`), or
`null`. `get_record` returns its parts in full too, but not its versions, nor parts that are only ever added (`insert_only`). For an entity with custom fields it
returns no related record. Where the entity's `api.includes` allows it, naming a related record in `include` gets all of its fields.

`describe_entities` lists the related records for each tool under `comes_with`: the name in the record, the entity, the fields it has there (`all` for a part, but
for a part that is a kind of a base), and whether it can be empty or is a list. A kind asked for by its own name has none.

## An owner and its parts in one create

Where an entity's create [takes its parts](../specs/PART-4.md), `create_record` takes each list in `values`, and saves
the record and its rows together or not at all. `describe_entities` names the lists under `takes_parts` and says what a
row takes. A refused row is named by its place, counted from 0: `lines.1`. An update takes no lists.

## Which entities

Every entity with a way in, unless its YAML says otherwise:

```yaml
entity:
  name: ledger
  expose: [rest]      # REST, and not MCP
```

`api: false` hides an entity from every way in. An entity hidden from MCP must not be readable through a neighbour that isn't: generating stops and
names both. In a family, a base and its kinds must be exposed alike, or the kind be `api: false`: then no tool names that kind, but its rows are still its
base's, and are read, changed and deleted as rows of the base.

## Say what things are

A client sees your entities' and fields' names, and what you say about them:

```yaml
entity:
  name: invoice
  description: What we asked an account to pay.
fields:
  amount:
    type: decimal
    description: Before tax, in the account's currency.
```

A sentence or two each; both are printed in the API docs too. A number's `min:` and `max:` are told as well, so a client knows the range
before it writes. `entity new` names the entities that have none in one warning.

## The workspace operations

With identity installed, `create_workspace` and `list_my_workspaces` are tools of their own. The operations that change who is a member are
not offered to an AI client.

## Before you put it on the internet

- **Who is asking** comes from your sign-in, as it does for REST. An app with no sign-in [doesn't start](../CONSUMER-SETUP.md#an-app-nobody-can-sign-in-to).
- **A web page can't call it** unless the page is the app's own or `HTTP_ORIGINS` names it. An AI client that runs in a browser is such a page, and needs CORS as well ([an HTTP server](../CONSUMER-SETUP.md)). On your own machine, and with
  `HTTP_HOSTS` set anywhere else, a request sent to a name that isn't the app's is refused as well. An app that listens beyond its machine needs `HTTP_HOSTS` if its sign-in lets everybody in, or goes by where a request comes from.
- **One request holds at most 20 messages,** so that one can't keep everybody else waiting. How many requests somebody may send is yours to limit.
- **A refusal never names what the client can't see.** It says which of its own fields was at fault. Your REST responses still name the other table.
