# EAV-2 — the definitions of a tenant's custom fields are not everybody's to change

**Status:** built (this file is what was built)
**Builds on:** EAV-1 (the value table, and `src/parser/validate-custom-fields.ts`, which holds both rules), PART-1, PART-2, FAM-2, USER-1

## What was wrong

EAV-1 looks at the value table. The entity that defines the fields (`eav_definition_table:`, `field_definition`) was asked for nothing. With a `lead` in a
tenant and its values closed, its definitions had open routes and no tenant. Run on Postgres, on Nest and on Hono: tenant B listed A's definition, read
it, changed it (200) and deleted it (200), and A then got a 404 for its own.

## The rule

`entity new` and `entity validate` refuse it alike, on every target, before anything is written. All three have to hold:

1. **What the definitions serve is somebody's, in an app with tenants.** It belongs to a tenant, or it belongs to a user and the app has tenants: an entity of the set belongs to one,
   or is the tenant itself (identity's `workspace`, where nothing else says `tenant_scoped`). What
   they serve is each `eav: true` entity, for the definitions `field_value` names, and each value table that names them.
2. **They aren't**: neither a tenant's, nor each some person's.
3. **A way in writes them, or deletes them with something else.** Definitions that are each some person's are asked the second half only.

Whose is `scopeOfEntity`'s answer, as in EAV-1. A scope that can't be worked out is reported, never taken for none, and needs no answer once nothing
writes the definitions. It is one issue, on the definition entity, however many value tables name it:

```
'lead' belongs to a tenant, and 'field_definition', which defines its custom fields, doesn't: every tenant reads and changes everybody's definitions.
Open for writing: 'field_definition' (REST, tRPC, MCP, the commands table). Add 'tenant_scoped: true' to 'field_definition' and
'field_value'. Give every row there its tenant before the new code runs: a definition that several tenants use becomes a copy for each, with their values pointed at it. Or, if every tenant is meant to share one set, add 'generate: { writes: false }' to
'field_definition': then only the app's own code changes them, and every tenant still reads all of them.
```

### The new kind (`custom_fields:`)

The same rule, through the same functions, for the entity that says `defines_custom_fields:`. What it serves is every entity with
`custom_fields:`, and its options are reached as its part.

- Another entity with `custom_fields:` that has no tenant is named among those that need `tenant_scoped: true`: a shared entity can't
  have a tenant's definitions.
- Where one of them can never be `tenant_scoped` (people seen through a membership, a part of such a person, a part of the tenant
  itself), only `writes: false` is offered, and the message says why. The same holds for a value table's definitions.
- Definitions whose own YAML gives them a tenant are not reported because their scope can't be worked out: another rule refuses that.
- Two entities that both say `defines_custom_fields:` get only the refusal of that.

### What ends every write

Asked of the derivation (`custom-field-table-closed.test.ts`), for the REST routes of both targets, the tRPC router, the MCP server and the commands table:

| Written on the entity | What still writes it |
|---|---|
| nothing, or `insert_only: true` | all four |
| `api: false` | the commands table |
| `generate: { writes: false }` | nothing |
| `generate: { commands: false }` | nothing: every way in runs a command |

A feed writes nothing. The message offers `writes: false`, because it says what is meant and leaves the reads. The rule reads the two owners
(`writesDisabledBy`, `commandsDisabledBy`), and the test holds them to what the generated files carry.

### Which entities it asks

One walk, `waysTo`, from the definitions to every entity through which one is changed or removed. The message names each that is open:

| How the other entity is tied to the definitions | What a write there does | Asked |
|---|---|---|
| their base (`inherits`) | its update and delete reach every kind's rows | yes |
| their kinds | adds, changes, deletes one | yes |
| their parts (`part_of`), theirs, and versions of a definition (`version_of`) | changing a part is changing what it is a part of (`onOwner`, `src/access/actions.ts`) | yes |
| the base of a part, and the parts of a base | the same row, or a part of it | yes |
| another kind of their base, its parts, what it is a part of | nothing: another row | no |
| **what they are a part or a version of**, and what that is, upward; the same from a base, a kind or a part of theirs | deleting it deletes them, or takes them out of every read when it is `soft_delete` | yes, for a delete: not when it is `insert_only` |
| the base and the kinds of such an owner | one delete takes both rows, and what is under them | yes, for a delete |
| another part of such an owner | nothing | no |
| what they point at (`belongs_to`, a to-one role) with `on_delete: cascade` or `set_null` | deleting it deletes them, or empties their key | **said, not refused** |
| the same with `restrict`, `no_action`, or a field's `foreign_key:` | nothing: the delete is refused | no |
| what points at them (`belongs_to`, `has_many`, `has_one` are its two ends) | nothing | no |
| a junction, and a many-role, which names one | nothing. A link is a row of its own, and no route, tool or command is generated for it | no |
| a link written as an entity (PART-3) | what its own edges say: the rows above | as they say |
| an entity with custom fields, a value table | nothing: saving a value never adds a definition | no |

An open entity whose every row is one person's is not asked for: a write there reaches only what is that person's.

**A person's own definitions are asked one thing, in every app:** whether they go with a row that isn't that person's. A tenant doesn't settle it (a colleague deletes the shared form), and
neither does an app without tenants: there is no one shared set there, each row is somebody's. Two edges are left as they are:

- Closed definitions of which only one kind is a person's, themselves part of an open `form`, pass in an app without tenants: they count as the shared set.
- A `form` that is a kind of an open `doc` and part of a person's `profile` is refused, and the message asks to close `doc`, though a delete there is held to that person's rows. Closing `doc`
  closes its other kinds too.

**`on_delete: cascade` is not refused** because a tenant on the definitions wouldn't stop it, so neither way out would end the issue. What the message must not do is say that only the app's own code
changes them, so there it says: `except that deleting a row of 'group' still deletes or changes the definitions that point at it ('on_delete')`. The guides say the same.

`tenant_scoped` is asked for where it has to stand: on a family's base (R5), and on a row and its parts alike (P5). The column is
codegen's own and NOT NULL (KEY-1), so Postgres refuses a migration that leaves a row empty, and the message asks for no field beside the line.

### Not stopped a second time

A value is in its definition's tenant, and its key holds the two together (KEY-1). So the message names every value table of theirs that has no tenant yet, closed or
open, beside the definitions. What it says is written and validated again in `validate-custom-fields.test.ts`, each way out: none leads to another refusal.

### The value table has the same neighbours

EAV-1 asked the value table alone. A closed one that is a family base is read and written through an open kind, whose row is its row, and one that is part of an open `batch` goes with it.
A cascade its author wrote is not named once the table, or the definitions, are closed: deleting a row of an open `group` still deletes what points at it.
The same walk answers there, and `docs/specs/EAV-1.md` says what is asked. A value table can't be a kind (RFC-0006 §8), so it has no base.

## The starter

Both files of `examples/eav` say `tenant_scoped: true`; until KEY-1 only the definitions did. `starters-validate.test.ts` holds the starter to every rule. Both forms were run on Postgres, on both targets:

- **In an app without tenants** the line has to go. With it, creating or listing definitions is a 400, "this needs a workspace", and saving a custom field throws. Without it, all of it
  works, and everybody changes and deletes everybody's definitions. That is meant: there is one set and no tenant to keep out. So the README says to delete it at the step where the file is copied.
- **`writes: false` was not chosen,** though it runs in both. In an app with tenants it passes in silence, while every tenant reads the definitions the app makes for another, and a
  save by B finds A's definition under the same key. A line that fails loudly in the wrong app is better than one that shares quietly.

## Decisions, and what each costs to flip

| Decision | Alternative | To flip |
|---|---|---|
| **A user's custom fields are refused in an app with tenants, and pass in one without.** Without tenants there is one set and no second tenant to keep out. With them, people of every tenant would change it | Refuse both | One condition (`hasTenants`). Every app without tenants that uses the starter stops generating |
| **Definitions whose every row is one person's pass**, by themselves, through their base or through their owner. Nobody else of the tenant, or of another, reads or writes one. What they are a part of is still asked, in every app, when it isn't one person's | Ask for a tenant beside the user | One condition |
| The base, the kinds, the parts and what they are a part of are asked | The definition entity alone: `PATCH /settings/:id` then changes a definition, and `DELETE /forms/:id` deletes everybody's | One walk (`waysTo`) |
| An `on_delete` its author wrote on a reference is said, not refused | Refuse it: the way out is `on_delete: restrict`, which is no line of this rule | One list, and a third way out |
| One shared set is allowed, though every tenant reads it | Refuse it, or close the reads too | One condition |
| A project that generates storage only (SQLite) is refused, as in EAV-1 | Ask nothing there | The rule reads the target |

"Nobody else" is for an ordinary requester. A requester in the `org` scope reaches the rows of the people in its own list, and a `superuser` everybody's, here as everywhere.

## Gates

- **`validate-custom-fields.test.ts`**: what the definitions serve, against seven ways to write them; each row of the table above, open and closed; every type of
  `RELATIONSHIP_KINDS` held to what a delete takes along (`takenWith`), so a new type has to be placed; the entities beside a value table; the messages; scopes that can't be
  worked out; the starter as it ships, and without its line.
- **`custom-field-table-closed.test.ts`**: what writes each entity, read from the generated files, against what the refusal says. And whose rows a person's definitions are, on the scope the
  manifest carries: for a second person of the same tenant, and for one of another.
- **`custom-fields-refusal.test.ts`**, through the CLI on Nest, pattern-stack and SQLite: both commands exit 1 and nothing is written; with either line the project generates. **The rule has two
  callers, and `entity validate` runs both**, so it can't show that one is missing. `entity new` holds `entity-render.ts`'s, and `project inspect --kind analyze` the one in `analyzeDomain`.

Each condition was taken out once, and a test named it.

## What an app has to change

In the changelog. The one that is easy to miss: a definition left without a tenant is found by none, so its field disappears from what every tenant reads, and saving it is skipped in
silence. The column is NOT NULL (KEY-1), so the migration that would leave it so stops.

## Out of scope

- **Refusing an `on_delete: cascade` on a reference** (above). A tenant on the definitions wouldn't stop that delete, unless what they point at has one too.
- What a custom field's key finds when two definitions share it (LAYER-4).
