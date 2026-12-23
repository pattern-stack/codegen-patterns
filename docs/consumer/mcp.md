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

A sentence or two each; both are printed in the API docs too. `entity new` names the entities that have none in one warning.

## The workspace operations

With identity installed, `create_workspace` and `list_my_workspaces` are tools of their own. The operations that change who is a member are
not offered to an AI client.

## Before you put it on the internet

- **Who is asking** comes from your sign-in, as it does for REST. An app with no sign-in answers whoever reaches it.
- **The server doesn't check the `Origin` or `Host` of a request.** A web page can't call it unless your app allows other origins to send JSON, so an app
  with a sign-in is no more exposed than over REST. One without a sign-in on your own machine is: put a check of both in front of it.
- **A refusal never names what the client can't see.** It says which of its own fields was at fault. Your REST responses still name the other table.
