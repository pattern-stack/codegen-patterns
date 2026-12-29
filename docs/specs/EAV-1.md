# EAV-1 — an open value table doesn't give custom fields away

**Status:** built (this file is what was built)
**Builds on:** UPSERT-1 (a value table may have a tenant, and never a user), ADR-051 (`exposure`), SYNC-1 (feeds), PART-2 and FAM-2 (scopes)
**Then:** EAV-2 asks the same of the definitions (`docs/specs/EAV-2.md`)
**Later:** LAYER-4 adds its other rules on custom fields to the same file

## What was wrong

A custom field's value is a row of the value table (`field_value`). Whose it is, only its owner says (a `lead`), or its definition. The row doesn't. So
the value entity's own ways in reach every value: REST, tRPC, MCP, the commands table and its feed. For a caller in tenant A, the feed's rule was
`{ "table": "\"field_values\"", "where": null }`. Nothing refused it, and the lead beside it, scoped by tenant, looked safe.

## The rule

`entity new` and `entity validate` refuse it alike, on every target, before anything is written.

| The custom fields belong to | The value entity has to be |
|---|---|
| nobody | anything |
| a tenant | closed, or `tenant_scoped` |
| a user, with a tenant or without | closed. A value table can't say which user, so a tenant on it would still show one person's to the whole workspace |

- **Whose they are** is asked of every `eav: true` entity and of the definitions (`eav_definition_table:`). The scope is the one the manifest carries
  (`scopeOfEntity`, `hasUserAxis`), so a base's and a part's owner's count.
- **The definitions are asked first, and with no `eav: true` entity in the project too.** On a `person` every tenant shares, a field one tenant defined is that
  tenant's, and so is its value. An app can also save values from its own code.
- **Closed is both `api: false` and `generate: { commands: false }`.** The first alone leaves the entity in the commands table. The second alone leaves its feed,
  because a feed runs no command (`GATES.sync`, `src/derived/api/exposure.ts`). On Nest `api: false` alone closes everything generated today. The rule asks
  for the second all the same, because Nest gets a commands table next.
- **A scope that can't be worked out** (a base, an owner, a definition entity or a pattern nobody has) is reported, never taken for none. A closed table needs no answer.
- **An entity with custom fields names no table**: its values are in `field_value`, whatever that YAML says of itself. A value table of another name is asked about
  its own definitions only.

It is one issue, on the value entity, because that is the file to change:

```
'lead' belongs to a tenant, and 'field_value' doesn't: whoever reaches it has every tenant's custom fields. Its YAML leaves open:
REST, tRPC, MCP, a feed, the commands table. Add 'tenant_scoped: true' to 'field_value', and fill the new column for the rows there are before the new code runs.
Or close it: add 'api: false' and 'generate: { commands: false }'. Whatever calls 'field_value' itself then stops working.
```

**It says nothing when the tenant is all that is missing and the table's own key is refused for that** (KEY-1: a value with no tenant names a definition that has
one; P5 for what it is a part of). One mistake is one message, and there closing the table wouldn't be enough. Which entities say `tenant_scoped` is
`tenantSayersOf`'s answer, so a table that is a part of a row is asked for it on both.

It names what the YAML leaves open (`exposure` and `waysInOf`), whether or not this project generates each, and only the line that is missing. It doesn't say how the
values are written afterwards, because nothing generated takes them over the network (below).

**The entities beside a value table are asked too** (added with EAV-2's second round). Closing the table closes its own ways in, and not those of its kinds (a
kind's row is its row, read flat), its parts, or what it is a part of (deleting that deletes the values). While its custom fields are somebody's, an open one of these is a second issue on the
value entity, with the line each needs: both lines for a kind or a part, `generate: { writes: false }` for what it is a part of. A tenant on all of them
is enough for a tenant's. What it is a part of passes when every row there is one person's.

The rule is `src/parser/validate-custom-fields.ts`, over raw definitions, beside `validate-parts.ts`.

## Gates

- **`validate-custom-fields.test.ts`**: fourteen kinds of "whose", each against six ways to write the value entity; the messages; four scopes that can't be worked out;
  the starter as it ships, and with either line taken out.
- **`custom-fields-refusal.test.ts`**, through the CLI, on both wirings: both commands exit 1, `entity new` names the file and writes nothing. Closed, or with a tenant, the
  same project generates.
- **`custom-field-table-closed.test.ts`**: each of the five ways in, asked where it is derived (the routes, the tRPC router, the MCP tools, the commands table, the feeds). Both lines close all
  five. `api: false` alone leaves the commands table, `commands: false` alone leaves the feed. What the refusal says is open is held to the same answer.
- **`custom-fields-route.test.ts`**: the guide's write route, run as `docs/CONSUMER-SETUP.md` prints it, on Nest and on Hono, over HTTP and the generated services with a stand-in
  database client. A row of another tenant is a 404 and nothing is written; one of the caller's is saved with the row's own user.
- **`custom-field-feeds.test.ts`**, on the sync derivation and `feedRule`: open, the feed has no `where`; `commands: false` alone leaves it; closed, there is no feed and no published
  table; with a tenant it is filtered by it.

Broken on purpose, one at a time, each caught by a test that names it: a tenant's let through; a user's let through; a tenant enough for a user; a base's and an owner's user not
followed; the owners not asked; the definitions not asked; nothing asked with no owner; `api: false` alone counted as closed; `commands: false` alone counted as closed; an
unknown scope taken for none; a tenant offered for a user's; the starter open; either command not asking; each way in that ignores the line that closes it; the refusal
forgetting the feed. And in the guide's route: the row not read first, on each target; `findById` unchecked; Hono with no `attempt`, and with no requester step; the module
without the value table's; a value saved with somebody else's user.

## What an app has to change

1. **Generation newly stops** for an app whose value table is open and whose custom fields are somebody's. The message says which way out fits.
2. **Closing it** ends `/field_values`, its procedures, tools and commands, and its feed.
   - Reads go through the entity that has the fields: `GET /leads/:id/with-fields`.
   - **Writes don't.** Nothing generated can write a custom field over the network once the table is closed. A generated create or update body has no `fields`: a
     request that sends one is a 400 that names it (HTTP-1; LAYER-4 opens it). An app that wrote custom fields through `/field_values` needs a route of its own, and there is
     one recipe: read the entity through its own service, then save.

     ```ts
     const row = await this.leads.get(id); // read as whoever is asking: a row they can't see is a 404
     await this.values.upsertFieldsTransactional('lead', row.id, row.userId, fields);
     ```

     `get` throws the not-found (LAYER-2), so nobody can forget the check. Both services are exported by their modules, and it works with the entity's writes off, with no
     `timestamps`, and with events or without. `docs/CONSUMER-SETUP.md` has the whole route for Nest and for Hono, where `attempt` and `answer` make the not-found a 404.
     - `upsertFieldsTransactional` asks for `field_value.create` and `field_value.update` (since ACCESS-2c-2), and nothing about the row: it saves onto whatever one the id names. Never call it with an id the app hasn't read for this caller.
     - A key with no definition is skipped in silence. No `updated` event is recorded, and the entity's `updated_at` doesn't move.
     - **Not the update use case** (ran in review): with only `fields` it updates the entity with an empty body, which throws on an entity without `timestamps`, and
       with events installed an id nobody has is a crash.
3. **`tenant_scoped: true`** adds a column. **Fill it for the rows there are before the new code runs**, each from its owner's tenant, or from its definition's where the owner has
   none. The column is NOT NULL (KEY-1): add it without that, fill it, then migrate the rest.
   - **The migration and the new code go together,** or the app stops saving custom fields meanwhile. The table's unique goes from three columns to four, and the old code's
     upsert names three, so Postgres refuses it (`42P10`) and the entity's own write goes back with it. Read from the generated code, not run.
   - **What runs outside a request then needs a tenant** (ran in review). With nobody set, or with the tenant set to `null` (`TenantRequiredError`,
     KEY-1), a save is refused, and so is the record it came with. It hurts most where custom fields are synced onto an entity every tenant shares. There, let the definitions
     be shared (`writes: false`) and close the table instead: definitions with a tenant need one on the table as well (KEY-1).

## Decisions, and what each costs to flip

| Decision | Alternative | To flip |
|---|---|---|
| Closed needs both lines | Only what this project generates today: a later `sync:` or `trpc:` in the config would then open it in silence | One condition, and the rule reads the config |
| It is asked with no `eav: true` entity too | Only beside one: an app that saves values from its own code hears nothing | One condition |
| A tenant on the table is enough for a tenant's | Always close it | One condition |
| A value table that is a part of its one owner is refused, though its rows follow that owner | Let it stay open when what it follows is what it holds | The table's own scope is asked for the user too, not only for the tenant |
| A project that generates storage only (`target: { database: sqlite }`) is refused, though it generates none of the five. Closing costs it nothing | Ask nothing there | The rule reads the target |

## Out of scope

The other rules on custom fields, how they are written and read, and how a value is stored (LAYER-4). A with-fields read inside `withAllTenants()`.

Known, for later: what the message says beside `expose:` or `sync: electric`. `api: false` is refused next to either, so an author who adds it meets a second error, which says
what to take out. And where a definition entity or an owner is missing from the project, the message should say to add it.
