<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Entity YAML reference

Every block of an `entities/<name>.yaml` file and what it generates.

## `entity:` — identity

```yaml
entity:
  name: contact            # REQUIRED. singular snake_case. Drives class names.
  plural: contacts         # REQUIRED. snake_case; the Drizzle table export, db.query key and route. The module folder
                           #   is its kebab-case: `private_tasks` is in `private-tasks/`, served at `/private_tasks`
  description: A person at an account.   # optional. what it is, in a sentence or two (below)
  table: crm_contacts      # optional. the literal SQL table name, used verbatim (no prefix)
  table_prefix: crm__      # optional. overrides codegen.config.yaml `tables.prefix`; '' opts out.
                           #   Exclusive with table.
  pattern: Synced          # the family — Base | Synced | Activity | Metadata | Knowledge
                           #   (or an app-defined pattern). See families-and-queries.md.
  context: sales           # optional. the model it belongs to (lowercase snake_case); nests its module folder, names its API group
  surface: crm             # optional. the integration surface it belongs to (calendar, mail, crm, …)
  sync: electric           # optional. how its rows reach the browser (below)
```

**`context:` and `surface:`** are orthogonal: `context` is which model the entity belongs to, `surface` which
integration feeds it. The backend nests the module under `<modules>/<context>/` and groups a surface's entities into its
adapters. The API document groups its tags by context (`x-tagGroups`): `sales_entities` is the group `Sales entities`, an
entity with no `context:` is in `Other`. The frontend prints both into `<camel>Metadata` (`fields/<entity>.ts`) as `context: string | null` and
`surface: string | null`, `null` when the key is absent, so an admin UI can group its navigation by them.

**`description:`** says what the entity is, in a sentence or two (300 characters at most). A field takes one too. The API
docs print both, and MCP's `describe_entities` tells them to an AI client, which has nothing else to go by but the names. With
`generate: { mcp: true }`, `entity new` prints one warning naming the entities that don't have one. Say what a reader could not
guess (`amount`: "Before tax, in the account's currency."), not the name again. A junction's
field refuses the key: nothing would print it.

**The SQL table name** (TABLE-0) is `table:` if set, else `<table_prefix ?? tables.prefix><plural>`. With neither
key and no project prefix it is `plural`. Only SQL-facing names follow it: `pgTable('…')`, index / constraint names
(`<table>_…`), the Electric shape's `table`, and a field's `foreign_key: <table>.<column>`, which names the **SQL** table.
The export, `db.query` key, folder, classes and REST route stay on `plural`. `table:` equal to `plural` is the same as leaving it out. Two definitions
(entities or junctions) resolving to one SQL table is a generation error. Junction YAMLs take the same
`table:` / `table_prefix:`.

**Reserved names.** `promise`, `array` and `date` are rejected: the generated type
would shadow the `Promise`, `Array` or `Date` global, which generated code uses in nearly every signature. No other
name shadows a TS global: `record`, `item`, `map` and `error` work, and no plural collides with a generated local
(`items`, `options`, `conditions`). (#813)
A name that a generated file imports is fine where an entity is likely to have it: `post`, `patch`, `query`, `body`, `page`, `base`, `client`, and every word of
JavaScript (`case`, `package`, `import`). The rare rest is refused, by name and with what to rename: a class such as
`RowFilter`, `ListOptions` or `Optional` (`entity.name: row_filter`), and a table exported as `text`, `date`, `index` or `sql`
(`plural: text`). With a generated frontend so are `live`, `index`, `field_type` and `field_meta`. (#833)
With a generated frontend, two entities can't lead to one name there: `task` has `useTaskList`, `useCreateTask` and the type `TaskSummary`, so there is no `task_list`, `create_task` or
`task_summary` beside it (`checklist` is fine). `entity validate` names both.

## `sync:` — how rows reach the browser

```yaml
entity:
  sync: api                                   # requested over HTTP
  sync: electric                              # a feed: Electric streams the rows, and every one is loaded
  sync: { mode: electric, load: on_demand }   # a feed whose rows are loaded as screens ask for them
```

- Absent, it is `frontend.sync.mode` in a project that emits a frontend (`generate.frontend: true`, and neither
  `http: none` nor SQLite, which emit none), else `api`. That mode is `api` unless the config says `electric`, so
  nothing is a feed until the project or the entity says so.
- `load` is `whole` (the default) or `on_demand`, and only with `mode: electric`. A generated frontend reads such an entity, and its whole
  family, over REST for now, and `entity new` says so.
- It is the one key. `electric` under `expose:` and `integration.electric` are errors that name it.
- **A feed gives the rows the entity's own reads give:** its tenant's, not soft-deleted, a part only while its owner is
  in sight, a kind only while its base row is, a link only while both its ends are. An open feed follows the other row: delete
  the owner and its parts leave the browser, restore it and they return.
- **Not everything can be one.** `user_tracking` on it, or on a row it follows (its owner, its base, and theirs), is an
  error. So is `api: false` with `sync: electric`, and any `sync: electric` on SQLite. The message lists every entity to
  write `sync: api` on: a base and its kinds share one mode (their `load` may differ).
- In a generated frontend, a relation from a live entity to one that isn't live (or through a junction that is no feed)
  is left out of the client graph, with a warning naming the `sync: electric` line that brings it in.
- An `api: false` entity is not in the frontend, in either mode.
- A junction has no `sync:` key. **It is a feed exactly when both the entities it joins are**, whatever
  `frontend.sync.mode` says and with a frontend or without. So `sync: api` on an entity keeps its links out with it. An
  entity whose feed would have a junction's name (`note_tags`) is an error.
- `entity new` writes `<generated>/sync/electric.sql`: what Electric needs from Postgres for every table a feed reads.
  Apply it after each migration. With it come the routes a browser opens feeds through (`codegen` skill → "Streaming rows").
  `codegen project sync` prints the feeds, and `--check --database-url` compares them
  with a real database.
- What an on-demand feed is asked by needs an index. A reference's key has one unless its field says `index: false`
  (see `indexes:` below), and `project sync --check` warns about a key without one.

## `tenant_scoped:` — the tenant column

```yaml
tenant_scoped: true                        # scope on the project's tenant column (tenant_id by default)
tenant_scoped: { column: organization_id } # scope on this column instead
tenant_scoped: { nullable: true }          # some rows belong to no tenant
```

`tenant_scoped` scopes the entity's repository on one column. Which column is decided in one place
(`src/schema/tenancy.ts`): the entity's `tenant_scoped: { column }`, else the project's `tenancy.column` in
`codegen.config.yaml`, else `tenant_id`. The name is snake_case.

- **Adoption.** If the entity already declares that column, as a `fields:` entry or as the foreign key of a
  `belongs_to`, codegen uses it instead of emitting a second one. It keeps the declaration's own type and
  nullability (`required: true` makes a field NOT NULL; a `belongs_to` FK is NOT NULL unless it says
  `nullable: true`); a `belongs_to` keeps its `.references()`. A `fields:` entry
  must be `type: uuid`: the ambient tenant is a uuid, so a string column is a generation error naming the entity.
- **Otherwise** the tenant block emits a NOT NULL `uuid` column with that name and no foreign key.
- **Every row belongs to a tenant, unless the entity says otherwise.** For an entity with rows that belong to none (a
  shared template beside each tenant's own), write `tenant_scoped: { nullable: true }`, or `nullable: true` on the column
  if the entity declares it. A declared tenant field must say `required: true` or `nullable: true`; one that says neither is
  an error.
  - A write with no tenant (`withTenantScope(null, …)`, or a job that names none and so runs under `SYSTEM_TENANT`) into
    an entity without it throws `TenantRequiredError`, naming the repository and the column. Run it inside
    `withTenantScope(tenantId, fn)`.
  - Rows with no tenant are read only by a requester with no tenant (`IS NULL`), never by a tenant.
- Either way the column gets one `<table>_<column>_idx` index (an adopted column's own `index: true` folds into it),
  is the prefix of every `unique: true` / `unique_indexes:` constraint, is left off the create/update DTOs and the
  integration write surface (the repository stamps it), and is the column the hop scope in the relations manifest
  filters on.
- **Collisions are refused.** The column may not be `id`, nor a column the entity's behaviors emit (`created_at`,
  `updated_at`, `deleted_at`, `user_id`, `provider`, `external_id`, `provider_metadata`, including the ones
  `pattern: Integrated` implies). The error names the entity, the column and what owns it.
- **Not listed in `fields:` of a unique entry**, except as its only field. The tenant column is prefixed automatically;
  listing it beside others is an error. `{ fields: [tenant_id] }` is one row per tenant (on a `user_tracking` entity, per
  tenant and person; add `user: false` for one per tenant). It can't be the `natural_key`.
- **In an app with tenants, a table every tenant reads says so:** `tenant_scoped: false`. `entity new` warns of an entity that writes neither, and
  `project access --check` and `entity validate --strict` fail on it. Not of a part, which follows its owner, nor of one with `user_tracking`.

### The tenant's own table

The entity your tenant column points at (`household`, for `household_id`) is the tenant itself. Codegen finds it from the key, a
`belongs_to`, a `part_of` or a field's `foreign_key: households.id`, so write one on at least one `tenant_scoped` entity. **A requester
reads and changes only the row that is their own tenant, whatever their role;** another tenant's is a 404. Its kinds and its parts
follow it. `codegen project access` says which entity it is, or that the tenant is outside the app.

- **`entity new` stops when it can't tell:** two entities under one tenant column, a key onto another column than `id`, or an entity named
  as the column is (`household` for `household_id`) with no key onto it. The tenant's entity can't be `tenant_scoped` or a kind.
- **When the warning above names your `household`,** no key says it is the tenant: check that `tenancy.column` is the column your entities use,
  and that one of them has the `belongs_to`.
- **Anybody with the `create` permission can make one,** with a tenant or without. It is a 404 to them until a request names it as its tenant.
- **Code that reads several of them says so:** `withAllTenants(() => households.findByIds(ids))`. It can't change them that way,
  nor write a part of one that has no tenant column: act in each with `withTenantScope(id, fn)`.
- **A key onto it that isn't the tenant column** (`to_household_id`) may name only your own tenant: a write that names another is a 422. With
  `cross_tenant: true` it may name any, reads back as `null` when it names another tenant, and is typed so.
- **It can't point at a row of its own** (`main_account_id` on `household`), and that is refused: it has no tenant column, so no key can
  hold the two together. Say it on the other row (`is_main` on `account`), or write `cross_tenant: true`, and it can name any tenant's.
- **A unique on it holds over all tenants.** With a unique `slug`, a create answered with 409 tells that another tenant has that value.
- `custom_fields:` and `eav: true` are refused on it for now. Put them on a part of it.

## `seen_through:` — people, and their names on rows

```yaml
# entities/user.yaml
seen_through: member                 # the entity whose rows say who is a member of which tenant
shapes: { reference: [name] }        # what others see of them
api: false
# entities/purchase.yaml
relationships:
  paid_by: { type: belongs_to, target: user, foreign_key: paid_by_id, nullable: true }
```

A person is in several tenants, so no tenant column holds their row. **`seen_through` names the entity that says who belongs where,
and a requester sees the people of the tenant it names, and itself.** A reference to one is then shown although `user` is `api: false`:
`GET /purchases/:id` has `"paidBy": { "id": "…", "name": "Bob" }`.

- **`member` has one `belongs_to` onto the person and a tenant column, both NOT NULL.** The column is its own (`tenant_scoped`), or its key onto the
  tenant's entity. A link (`pattern: Junction`), a kind, a part of the person and an entity with `user_tracking` can't be one. One with `soft_delete`
  can: a deleted one has left. **Nothing else ends a membership:** with an `ended_on` in the past or `status: invited` it still counts, so delete the row
  (or add it only once they accept). Give it `unique_indexes: [{ fields: [user_id] }]`, or somebody can be a member twice.
- **Somebody who left, or was never there, reads `null`,** and `paidById` stays. To keep the name, write it on the row: `paid_by_name`.
- **A write may name only somebody its caller sees:** any other id is a 422, as one that names nobody is. A row that has them already can still be changed.
  `member.user_id` itself isn't asked, because it is what makes a person visible: whoever may add a member adds anybody whose id they have.
- **Only `shapes.reference` is shown,** and `?include=paidBy` stays refused. An encrypted column in it is refused.
- **With `api: true` on the person,** `GET /users` lists the tenant's members in whole rows, email included, and a create or an update with an email
  somebody has is a 409: it tells that the email exists, in any tenant. Whoever creates a person reads a 404 until there is a membership.
- **Code with no requester throws** when it reads a person, or writes a row that names one: `systemActor(tenantId)` for one tenant, `systemActor(null)` for
  none, `withAllTenants` for people who left. The requester's `userId` has to be the `id` of their row here.
- **A semantic query (`generate.semantic`) doesn't apply it.** Your app gives such a query its scope. For the person's entity, let that be the ids of the workspace's members, and
  don't declare people as shared by every tenant: then whoever may ask counts and filters by everybody's columns.
- Not beside `tenant_scoped`, `user_tracking`, `part_of`, `inherits:` (write it on the base) or `pattern: Integrated` (a sync would lose the people who are
  no members), nor on the tenant itself. `custom_fields.references` can't name a person, or a part of one. A part of a person, and a link onto one, are read only with them.

## `fields:` — columns

Each key is a `snake_case` column; the generated TS property is `camelCase`. Only an underscore before a lower-case
letter is folded: `address_2` stays `address_2`, `billing_address_2` is `billingAddress_2`. The same holds for
relationship and entity names.

```yaml
fields:
  email:
    type: string           # string | integer | decimal | boolean | uuid | date | datetime | json | enum | string_array
    required: true         # NOT NULL + required in Create DTO
    max_length: 255        # varchar(255) column + z.string().max(255) on create/update
    description: Where we write to them.  # optional: what it means, for the API docs and MCP clients
    example: ada@example.com  # optional: the API docs' "Try it out" prefill (must be a value the field accepts)
    index: true            # single-column index (several columns, an order, live rows only: `indexes:` below)
                           # a reference's key has one unasked: `index: false` there says no
    unique: true           # unique index; per tenant under tenant_scoped, per person under user_tracking (`user: false`: not), live rows alone under soft_delete
  status:
    type: enum
    choices: [active, inactive, archived]   # enum members
  metadata:
    type: json             # jsonb column
  score:
    type: decimal
    nullable: true
    min: 0                 # integer or decimal, inclusive: a CHECK in the database and a bound on create/update
    max: 100
  pts:
    type: integer
    nullable: false        # NOT NULL, optional on create: the DB fills the default
    default: 0
```

`example:` is what Swagger's "Try it out" prefills for the field. Without it the prefill is the field's `default:`
(when that is a value, not `now`), else its first choice, else a value from its type and name (`name` →
`'Example name'`, integer `1`, decimal `'10.00'`, or the nearer of `min` / `max`, a fixed date, `{}` for json). A
value the field does not accept (an enum example outside its choices, a string over `max_length`, a number outside
`min` / `max`) is a validation error on the field.

**What a request may send for a number,** with or without `min:` / `max:`, on every way in. Anything else is a 400 that names the field.
- **`decimal`:** a text (`"12.50"`, `"1e-7"`) of at most 100 digits before its exponent and up to 1.7e308, or a JSON number. It is saved and answered as text.
  A JSON number with more than 15 digits, or past 9007199254740991, is refused, since it may have been rounded on the way. **Send an
  amount as text:** digits past the 15th of a JSON fraction can be lost before anybody sees them (`12.3000000000000000001` arrives as `12.3`). No `"NaN"`,
  `"Infinity"`, `"1e400"`, `"0x10"`, `"1_000"`, `"12,50"`, `""`, `".5"` or space around it.
- **`integer`:** a JSON number, whole, from -2147483648 to 2147483647. A text (`"7"`) is taken by a search's filter only.
- `null` only where the column is nullable.

**In the database a decimal is a number.** Every `decimal` column, a junction's `confidence` among them, has the CHECK
`<table>_<column>_range_check`, which refuses `NaN`, `Infinity` and `-Infinity` from whatever writes it: a sync, an import, a
repository. NULL passes. On SQLite it also refuses text such as `12,50`, `0x10` or an empty string. A decimal with `choices:`
is held to its choices. Where the name is over 63 bytes, the column in it is eight hex characters, and the table too if need be.

`min` / `max` — on `integer` and `decimal` only, both inclusive, either alone:
- **In the database** they are one CHECK, `<table>_<column>_range_check` (a decimal's is the one above, with its bounds).
  Adding them to a table that has rows needs those rows to fit first: the migration fails on one that doesn't. NULL always
  passes.
- **On create and update** a value outside is a 400.
- **The API docs** give an integer's bounds as `minimum` / `maximum`. A decimal is text, so its range is a sentence in the
  create and update fields' description, after your `description:`.
- **A synced row skips the DTO**, so an out-of-range value from a provider is refused by the database: that record fails,
  and the run goes on.
- "Greater than 0" on a decimal is a `checks:` entry: `sql: "rate > 0"`.
- Generation errors: `min` above `max`; a fractional bound on an integer, or one no Postgres `integer` holds; a `default:`
  or `example:` outside the range; either key on another type, on an enum or on the key of a reference. A `default:` of a
  number field that a request couldn't send (`abc`, `"NaN"`, `1.5` on an integer) is one too, range or not.

Nullability — `required` is the create contract, `nullable` the column:

| Declaration | Column | Create DTO | Read type |
|---|---|---|---|
| `required: true` | NOT NULL | required | `T` |
| `nullable: false` + `default:` | NOT NULL, DB default | optional | `T` |
| `nullable: true`, or neither declared | NULL | optional, accepts `null` | `T \| null` |
| `nullable: false` without `default:` | — | generation error: say `required: true` | — |
| `required: true` + `nullable: true` | — | generation error | — |

A `belongs_to`'s FK column is the exception: it is **NOT NULL unless it says
`nullable: true`**, on the relationship (or role) or on its `fields:` entry, and
the relationship's `nullable:` outranks the field's. `required:` does not decide
it; `required: false` on an FK field without `nullable:` is a generation error.
See `relationships:` below.

Uniqueness — a field's `unique: true` emits `uniqueIndex('<table>_<col>_uniq')`
(#511). Under `tenant_scoped: true` it is per tenant (the tenant column is `tenant_id` unless `tenant_scoped:` names
another, see below), and no bare global unique is emitted:

- a `required: true` field: the constraint `unique('<table>_<tenant column>_<col>_uniq').on(<tenant column>, <col>)
  .nullsNotDistinct()` (#784);
- an optional one: `uniqueIndex` of that name over the same columns and, if the tenant column can be empty,
  `uniqueIndex('<table>_<col>_uniq').on(<col>).where(<tenant column> IS NULL)`.

Either way it means **unique when present**: any number of rows may have no value. For at most one such row per tenant,
declare it as `unique_indexes: [{ fields: [<col>], nulls_not_distinct: true }]` instead of the flag. `unique: true` on
the tenant column itself means one row per tenant: `unique('<table>_<tenant column>_uniq')
.on(<tenant column>).nullsNotDistinct()`. A
`belongs_to` FK column declared in `fields:` with `unique: true` is a one-to-one.
On a non-tenant entity, `unique: true` + `index: true` on one field emits only the
unique index (it already leads with the column); under `tenant_scoped` both are
kept, since `(<tenant column>, <col>)` cannot serve a lookup on `<col>` alone, and under `soft_delete` too, since the
unique covers the live rows alone.
A `queries:` entry's `unique: true` is a finder hint (one row or null) and emits no
DDL; declare the constraint with field `unique: true` or `unique_indexes:`. It throws `SeveralRowsError` when two rows
fit, naming the finder and never whose rows they are.

**On a `user_tracking` entity a unique is per person:** two people can each have a "Taxes", and the field's `unique: true`
is no exception. The person's column (`user_id`) goes last in the index, under the name the index had without it.
**A token, or any other value that must be one for everybody, needs `user: false`**: without it two people can each hold the
same one, and nothing tells you. `unique: true` on a field takes no `user:`, so move it to an entry:
`unique_indexes: [{ fields: [token], user: false }]` (one for all people of the tenant; with `tenant: false` it is already one
for everybody, so leave `user:` out). A rule that lists `user_id` as a field is left as you wrote it. A part or a kind of such
rows has no `user_id`: add the key to its owner to the rule, or say `user: false`. Also refused, each with the line to write:
a `has_one` onto rows that are each one person's, and a field's `foreign_key:` to a column other than `id` that no unique
holds over every row. Warned of: a `queries:` finder with `unique: true` that leaves `user_id` out, over the columns of a
rule that is per person. If it is only for one person's own rows, nothing has to change.

**On a `soft_delete` entity a deleted row's value is free again.** The unique covers the live rows alone. `restore(id)` is
then a 409 if somebody took the value. **Write `after_delete: taken` for a value that is never used twice,** such as an
invoice number: `unique_indexes: [{ fields: [number], after_delete: taken }]`. A `natural_key` always stays taken: a sync or
an import would otherwise bring back what a person deleted. So a link with a natural key that was soft-deleted can't be made
again by a `create`; `restore(id)` in code brings it back. A `where:` that names `deleted_at` is left as you wrote it.

- A rule over the live rows can't be what a `foreign_key:` points at, nor what `upsertMany` upserts on: say
  `after_delete: taken` on it.
- It can't be NULLS NOT DISTINCT: `nulls_not_distinct: true` needs `after_delete: taken`.
- A part is deleted with its owner, and a kind with its base, and neither marks the row itself. So a rule on a part of a
  soft-deleted row lists the key to the owner (one per owner) or says `after_delete: taken`; on a kind it says
  `after_delete: taken`, or the field and its unique move to the base.

Type notes:
- `uuid` — typically the PK and foreign keys.
- `enum` — requires `choices:`; a TS union, and `text` held by a CHECK `<table>_<column>_in` (never a Postgres enum type, so
  the list can change). The list itself is `invoices.status.enumValues`. `ORDER BY` such a column is alphabetical, not the
  declared order. Renaming a choice takes a hand-written `UPDATE` in the migration.
- `json` — `jsonb`; typed `unknown` on the row and the DTOs (`z.unknown()`) unless you
  narrow it in your own code. On `<Entity>OutputDto` the key is required, as on the row:
  the type is `Required<z.infer<…>>`, because Zod 3 infers a `z.unknown()` key as optional.
  A schema you derive yourself (`<Entity>OutputSchema.pick(…)`) still infers it optional,
  so wrap that in `Required<…>` too.
- **`date` is a day, `datetime` a moment.** A `date` is the text `2027-03-12` in the column's type, the row, the DTOs, OpenAPI, filters, events, commands and sinks, never a `Date`. A request, a command and `tsc` refuse a `Date`. A service doesn't check at run time: called with `any` it stores one, east of Greenwich as the day before, and `tsc` takes any text (`'03/04/2027'`, a `toISOString()`). A request sends a real day in that form; a moment, `03/04/2027` and `2027-02-30` are refused. A `datetime` is a `Date` in code, and a request says which moment, with its zone: `2027-03-12T09:30:00Z` or `…+02:00` (the seconds may be left out, a `Date` from code is taken). With `timezone: false` it is a time on a wall: `2027-03-12T09:30:00`, or with the `Z` our own JSON sends back; an offset and a `Date` are refused. A request takes a moment and a time on a wall in the years 100 to 9999 (some languages send `0001-01-01` for "not set": leave the field out or send `null`). `null` is refused on a required field. A `default:` is `now`, or for a `date` a day; `default: now` on a date is the day in the database session's zone on Postgres, and the UTC day on SQLite.
- `datetime` vs `date` — timestamp vs date-only column. `datetime` is `timestamp with time zone`
  (#796), as are the `timestamps` / `soft_delete` columns (unless switched off — see `behaviors:`
  below) and the time columns a junction emits itself (which follow the project's
  `behaviors.timezone`). `timezone: false` (datetime only) keeps a wall-clock `timestamp without time zone`
  column, read through the `Date`'s UTC fields. A generated frontend reads it as UTC (the `codegen` skill,
  Rows and dates). Upgrading with a push (`codegen project database --push`): set the database's default
  TimeZone to UTC first, or generate a migration instead. Casts such as `::date` and `date_trunc` on a
  timestamptz follow the session TimeZone; pin it.
- `string` — `text`, or `varchar(n)` with `max_length: n` (and `.max(n)` on the create /
  update DTOs); `min_length: n` adds `.min(n)` to the same DTOs. `min_length` may not exceed
  `max_length`. Neither key goes with `choices:` / `choices_from:`: an enum's values bound its
  length, so the pair is a schema error on entity and junction fields. Junction
  payload fields take `max_length` only, enforced by the column (no DTOs). Adding or lowering `max_length` on an existing column is a column-type migration,
  and `drizzle-kit push` / `generate` emit it as `USING "col"::varchar(n)`, which **silently
  truncates** longer values. Check `select max(length(col)) from <table>` first.
- `string_array` — a Postgres `text[]` column; `string[]` on the entity, `z.array(z.string())` in the DTOs.
  Add `choices:` to constrain the elements: the column is `text[]` held by a CHECK `<table>_<column>_in`, typed
  `('pg' | 'sg')[]`, not a single value. `default: [pg]` gives the column an array default.

## `behaviors:` — cross-cutting columns + logic

Do not declare a column a behavior adds (nor another name for its key, `updatedAt` beside `updated_at`): the table has one
column per key, so it is refused by name. A declared `user_id` is the exception, as below.

```yaml
behaviors:
  - timestamps             # createdAt, updatedAt (auto-managed; timestamptz)
  - soft_delete            # deletedAt; queries auto-filter deleted rows; GET, PATCH and DELETE :id 404 on deleted; repository.restore(id) brings one back
  - user_tracking          # userId; the row belongs to a user, and is read and written as one
```

Behaviors compose — list any subset.

A synced entity (`pattern: Integrated`) with `soft_delete` also gets `deleted_at_source` (nullable, the zone of
`deleted_at`): when the source deleted the row. Only the sync writes it: it is in no request body and no answer, and a
field can't take its name. `repository.restore(id)` empties it with `deleted_at` (`integration:`, below).

**`user_tracking`: whose row it is.** It adds `user_id` (uuid, NOT NULL, indexed, no foreign key: the users table is
yours). Declare the column yourself, as a `uuid` or `string` field or as a `belongs_to`'s `foreign_key`, and it keeps your
type, key and nullability.

- **Every read and write needs a requester** (`withRequester`), or throws `No requester context active`, naming the
  repository or the include. `scope: 'user'` (the default) sees its own rows, `'org'` the rows of `orgUserIds` (list
  the requester too, or their own rows aren't theirs to read, and a create is a 403 `row_of_somebody_else`), and
  `'superuser'` everyone's. The auth middleware sets it for a request, and the runtime for a job, an event's handler and a
  sync; a seed, a script, a timer or a webhook does it itself, on the app's access step:
  `access.runAs(systemActor(null), fn)` for the app's own work, `systemActor(tenantId)` for one
  tenant's. An unscoped entity that includes a user-tracked one needs a requester for that read too.
- **A create stamps it** from the requester. It is in the response, and in no create or update body. Code may name it
  (`create({ userId })`) only for a user the requester reads as; anyone else is `CrossUserWriteError`. A job acts for
  nobody, so it names the owner of each row it creates (`MissingUserIdError` if it doesn't).
- **Not with `eav_value_table: true`**: a custom field belongs to the row it describes (below).
- **A part follows its owner** (`part_of`): creating one under an owner the caller can't read, or moving it there, is a 422.
- **Its uniques are per person** (Uniqueness, above). So it is not for a record that changes hands. If an order gets a new
  owner at its source, an upsert for the new owner makes a second row and the first stays behind. Such a record is shared:
  leave `user_tracking` off, or keep its key one row with `user: false`.
- Who created or last changed a row is another fact. `created_by` / `updated_by` are ordinary fields: declare one, and write
  it yourself.
- Adding the behavior to a table with rows: declare `user_id: { type: uuid, nullable: true }`, backfill, then delete the
  declaration. Only a superuser reads the rows still NULL.

**Behavior columns over a host's naive timestamps.** `timestamps` and `soft_delete` emit
`timestamp with time zone`. When you adopt tables whose `created_at` / `updated_at` / `deleted_at`
are `timestamp without time zone` holding UTC, switch them off — for the whole project in
`codegen.config.yaml`, or per behavior on one entity (the entity wins):

```yaml
# codegen.config.yaml
behaviors:
  timezone: false          # default true

# entity YAML
behaviors:
  - name: timestamps
    options: { timezone: false }   # created_at / updated_at without time zone
  - name: soft_delete
    options: { timezone: true }    # override a project-level false
```

Why it matters: Drizzle parses a column by its *declared* type. Declared timestamptz, a naive
column's offset-less text is read in the **process** time zone (a 4-hour skew measured in
America/New_York); declared naive, it is read as UTC. With the knob off, values written through
the generated repositories are stored as UTC wall time — every write path (create, update, soft
delete, integration upserts) stamps the timestamp itself as a JS `Date`. A database-side
`DEFAULT now()` (a raw `INSERT` that omits the column) is stored in the **session** TimeZone, so
keep sessions at UTC. A generated frontend reads a switched-off behavior column as it reads a
`timezone: false` field (see `datetime` above). `timezone` is accepted only on `timestamps` and
`soft_delete`, and only as `true` / `false`.

The project setting means "this host's generated timestamps are naive UTC", so it also covers every
time column a junction table emits on its own: `created_at` / `updated_at` and `started_at` /
`ended_at` / `matched_at`. A junction has no `behaviors:` list, so the project value decides; there is no per-junction knob. A `datetime` field you declare keeps its own
`timezone:`.

## `relationships:` — foreign keys + typed accessors

A relationship's name, and an `inverse:`, is a plain identifier: letters, digits and `_`, not starting with a digit.
`my-thing` is refused; write `my_thing`.

```yaml
relationships:
  account:
    type: belongs_to       # belongs_to | part_of | version_of | has_many | has_one
    target: account        # the referenced entity (must have its own YAML)
    foreign_key: account_id
```

- `belongs_to` adds the FK column on this entity. **It is NOT NULL unless it says
  otherwise** (Rails 5's `belongs_to`): `nullable: true` on the relationship (or
  `cardinality: one` role), or on the FK's own `fields:` entry, makes it optional;
  the relationship's `nullable:` outranks the field's. A NOT NULL FK is a required
  key on the create DTO; a nullable one is optional and accepts `null`.
  `required:` on the FK field does not decide it, and a written `required: false`
  without `nullable:` is a generation error pointing at `nullable: true` (it used
  to mean nullable). `on_delete: set_null` needs `nullable: true`, and so does a
  self-reference whose root has no parent:

  ```yaml
  relationships:
    parent_account: { type: belongs_to, target: account, foreign_key: parent_account_id, nullable: true }
  ```
- The include's type (`with: { account: true }`) is `optional` (`T | null`) when the
  FK is nullable, **or** when the hop can filter the target out: the target
  soft-deletes or is user-tracked (a deleted or another user's row reads `null`),
  or the reference says `cross_tenant: true` and the target is `tenant_scoped`
  (another tenant's row reads `null`).
  Between two tenant-scoped entities the tenant does not widen it: the database
  holds the reference to the row's own tenant.
- `has_many` / `has_one` are the inverse side (no column here). They add the
  edge to the relations manifest, so the repository's typed `with` and the
  shapes can read it: `accountRepo.findById(id, { with: { contacts: true } })`.
- A relationship adds no method to the service. Read related rows through the
  repository (`contactRepo.findById(id, ContactShapes.detailed)` for the
  referred `account`, or `{ with: { account: true } }`); the key holder's
  repository also keeps its FK finder (`contactRepo.findByAccountId(accountId)`).
- A role (`roles:`, on a `Communication` entity) is an edge too, keyed by the
  role name, so `callRepo.findById(id, { with: { caller: true } })` reads the
  actor in the same statement, scoped like any hop. A `cardinality: one` role
  is the actor's reference in `detailed` and `summary`; a `cardinality: many`
  role (`attendees`, `via:` a junction) is the list through that junction,
  read with `{ with: { attendees: true } }`. Its FK finder is
  `findBy<Role><Target>Id` (`findByCallerContactId`): the calls a contact made.
- Cross-entity targets must resolve at generation time — regenerate the set with
  `codegen entity new --all`.
- The target's table export and folder come from the target's own YAML (`plural:`,
  `context:`), never from pluralizing its name. A `belongs_to` (or field
  `foreign_key:`) whose target has no YAML in the entities directory is a
  generation error; a `has_many` onto one simply gets no edge.

### A reference stays inside its tenant

A reference between two `tenant_scoped` entities is **held to the tenant**, and you write nothing for it: its foreign key is
`(author_id, tenant_id) → members(id, tenant_id)`, so Postgres refuses a row that points into another tenant, whoever writes
it. A `belongs_to`, a `cardinality: one` role and a `part_of` follow this one rule. A tenant's row that points at a shared
table (one that is not `tenant_scoped`) keeps a plain key. To the caller, another tenant's id and one that names no row get
the same 422.

```yaml
tenant_scoped: true
relationships:
  author:   { type: belongs_to, target: member, foreign_key: author_id }
  customer: { type: belongs_to, target: customer, foreign_key: customer_id, on_delete: cascade }
  order:    { type: belongs_to, target: order, foreign_key: order_id, nullable: true, on_delete: set_null, match: [customer_id] }
  source:   { type: belongs_to, target: note, foreign_key: source_id, nullable: true, cross_tenant: true }
```

- **`cross_tenant: true` is the only way out**, on a `belongs_to` or a to-one role, for two cases: a tenant's row that may
  point outside its tenant, and a row of an entity that is not `tenant_scoped` that points into one. The second is refused
  without it, because a row every tenant reads would name one tenant's row. Reads still filter by tenant, so such an
  include can be `null`. Deleting the target can be refused with "still referenced from notes" by another tenant's row, which
  the caller can neither see nor clear: give such a reference `nullable: true` and `on_delete: set_null`. `on_delete: cascade` is
  refused beside it: one tenant's delete would take another tenant's rows, or a row every tenant reads.
- **A target that has the tenant's column without being `tenant_scoped`** (a membership is one) is not held by itself, and
  generation warns and names the line that holds it, a `match:` on the tenant column. If the reference is meant to cross, say
  `cross_tenant: true`: the warning goes, and nothing else changes. Reads don't filter such a target by tenant, so an include
  shows another tenant's row too.
- **An entity some of whose rows belong to no tenant** (`tenant_scoped: { nullable: true }`) can't have a *required* held
  reference, and a row of it with no tenant can't use an optional one: a foreign key with a NULL in it is not checked.
- **A field's own `foreign_key: orders.id` is not held.** Between two tenants it is refused: declare the `belongs_to` over
  the column. So is a `has_many` / `has_one` over a column no reference holds, on a shared entity too.
- **The key is named `<table>_<relationship>_fk`,** and the target's table gains `unique(id, tenant_id)` for it. With a `match:` the
  name says its columns too (`notes_order_customer_id_tenant_id_fk`), so adding or removing one later makes a new key. So does
  another `foreign_key:`: a column that isn't `<relationship>_id` is in the name (`notes_order_placed_order_id_fk`).
- **A junction (`pattern: Junction`) is not held** (`links.md`, "Not a junction"). A link written as an entity is, at both ends.

**A write may name a row only if its writer can read it.** This holds for a `belongs_to`, a `cardinality: one` role, a field's `foreign_key:` and a junction's
`foreign_key:` field, when the target can drop a row from a read: it has `user_tracking` or `soft_delete`, or it is a part or a kind of such a row. It also holds
where the target is a tenant's row and the key can't hold it to yours, as a junction's field can't. Naming another
user's private row or a deleted one gets the same 422 `foreign_key_violation` as an id that names nothing. An upsert or a sync may name a deleted row, but not
another user's. An update that sends back the key the row already has passes. A write that names a private row with no requester throws; a job (`systemActor`)
may name anyone's. A junction's `integrationUpsertOne` checks none of this, and
neither does SQL or `db.insert()` written by hand.

### What happens when the parent is deleted

`on_delete:` is `restrict` (the default: the delete is refused with a 409), `no_action`, `cascade` (this row goes too) or
`set_null` (needs `nullable: true`).

- **`set_null` empties the reference and nothing else.** Every other column of its key must be required, or a delete could
  leave the reference pointing at nothing; generation says which one isn't.
  Drizzle can't print such a key, so it is made after the schema: push with `codegen project database --push`, or run
  `--apply` after a migration. Skipped, deleting the parent is a 500, and the app's log names the key and the command.
- **Generation doesn't see one case: a delete that empties the *parent's* own tenant column** (the column is a `belongs_to` with
  `set_null`). A row that points at that parent is held to the tenant it had, so the delete is refused with a 409 that names it,
  unless this row's own tenant column cascades from the same delete.
- **When two cascades meet, `restrict` can refuse the whole delete.** Deleting a project deletes its members and its boards;
  a card on a board points at a member. If the members go first, a `restrict` (or `no_action`) reference from the card
  refuses the project's delete, and which goes first depends on the order the keys were created in. Give such a reference
  `set_null`, or `cascade` if it is required and the row means nothing without its parent.
- **A row that every tenant shares takes no tenant's rows with it.** `vendor` isn't `tenant_scoped`, and a tenant's
  `price_line` cascades from it: one person's delete of a vendor would delete every tenant's price lines. `entity new` and
  `entity validate` refuse that, however far down the rows are, when REST, tRPC, MCP or the commands table deletes a vendor.
  Granting nobody the permission doesn't change it. If a vendor is one tenant's, write `tenant_scoped: true` on it. If not:

  | Write | And a delete of a vendor |
  |---|---|
  | `on_delete: restrict` on the reference | is refused with a 409 while any tenant's row points at it |
  | `on_delete: set_null`, `nullable: true` | empties the reference in every tenant's rows; generation warns of it |
  | `behaviors: [soft_delete]` on `vendor` (on its base, for a kind) | only marks it |
  | `generate: { writes: false }` on `vendor` | is only for the app's own code, through the repository: the service has no writes either |

  With `api: false` on it already, `generate: { commands: false }` is enough, and the service keeps its writes. Not refused:
  the tenant's own entity, and one person's row (`user_tracking`), unless a shared row goes with it that tenants' rows cascade from.
  A person (`seen_through: resident`) whose `resident` rows cascade from them is refused too when a way in deletes people: there
  the way out is `soft_delete` on the person.
- **Its key is indexed, unasked** (`indexes:` below). With `index: false` on the field, each delete of a parent reads the
  whole table.

### Loading many rows

The database checks every key when a row is written. On a new or just emptied table it has no statistics yet, and then it can look
the parent up through an index that starts with the tenant and read the tenant's rows for each check: a load of 70,000 rows takes
minutes instead of seconds. The generated code writes few rows at a time and hardly notices; a backfill, an import script or a large
fixture does.

- **Run `ANALYZE` on the tables the rows point at,** after the first few thousand rows and again at the end: `ANALYZE customers`. For
  the children of an `inherits:` family that is the base's table too. It also helps the lookup that fills a derived `match:` column. It
  takes a tenth of a second and needs the table's owner; for anyone else Postgres only warns and does nothing. Not after a handful
  of rows: Postgres then settles on reading the whole small table, and keeps to it.
- **Rows committed as they are loaded recover by themselves,** when autovacuum comes by: about a minute after they are written with
  its default settings. A server with autovacuum off, or set to come less often, takes that much longer or never does.
- **Inside one transaction nothing rescues the load:** autovacuum can't see the rows. Run `ANALYZE` yourself, in that transaction.
- `SET plan_cache_mode = force_custom_plan` on the loading connection helps too, but not for a `match:` key whose column has an
  index of its own.

### `part_of` — a part of its owner (ADR-048)

A part belongs to one entity and has no life outside it: a line item of an order, a section of a document. Declare
it on the part (a *version* of something is a part too, with rules of its own: `version_of`, below):

```yaml
# entities/order_line.yaml
relationships:
  order:
    type: part_of
    target: order          # the owner
    foreign_key: order_id
    inverse: lines         # required: the owner's name for its parts
```

- **Stored as its own rows.** A part is always its own table with a foreign key to its owner, never an array or a
  JSON column on the owner.
- **What it implies, it does not let you write.** The key is NOT NULL (`nullable:` is refused, on the relationship
  and on the key's own `fields:` entry) and `ON DELETE CASCADE` (`on_delete:` is refused). `through:` is refused;
  `match:` is allowed, as on a `belongs_to`.
- **Its key is indexed,** like every reference's (`indexes:` below): every include of the owner and every cascade looks
  parts up by it. It gets no index of its own when a unique already serves it, such as `(order_id, position)`, or when
  its `fields:` entry writes `index: false`.
- **It follows its owner's soft delete.** A hard delete of the owner cascades; when the part is a family child
  (`inherits:`), the owner's repository deletes its base row too. A soft delete of the owner writes
  nothing to the parts, but hides them on every read: the part's own reads and counts, and every include that reaches
  it. An update or a delete of a hidden part is not found too. Restoring the owner (`repository.restore(id)`) brings them back. The same goes for an owner the reader may not see (`user_tracking`), and
  down a chain of parts. A reference from another entity to such a part can therefore read back `null`; a part's own
  edge to its owner never does. A create or an update that puts a part under such an owner, or under one that isn't yours, is a 422.
  When the part is a family child (`inherits:`), its base row is hidden with it, on every read of the base. With a
  `user_tracking` owner, the base, every kind of it and every part of it then need a user, not only a tenant, to read and to
  write. Only a kind's `findById` without its base doesn't.
- **The owner gets the edge.** `inverse: lines` gives the owner `with: { lines: true }` (and its typed include),
  though the owner's YAML never mentions the part. Do not also declare a `has_many` onto the part over the same key.
- **The rules across files** (`entity validate`, `entity new`): one `part_of` per entity, an owner that exists and
  is not the part, no cycle (parts can have parts), the owner's `context:` (write the same value, or none on both),
  and the owner's tenancy: a part is `tenant_scoped` exactly when its owner is, on the same column (a part of the tenant itself may
  be either: it is read only with its tenant). A cycle through a
  family is one too: a child's owner can't be a part of that child's base, nor a base a part of its own child.
  `inverse:` is a name the owner doesn't have yet: not a relationship or role of it, and not a column, its base's
  columns and the ones codegen adds (`createdAt`, `tenantId`, `deletedAt`) included.
- **Held to its owner's tenant,** as every reference is. A part's own rows can't belong to no tenant (`nullable: true` is
  refused), and `cross_tenant:` is refused too: a part lives in its owner's tenant.
- Not derived from `on_delete: cascade`: a task can cascade from its opportunity without being part of it. Use
  `belongs_to` for "refers to", `part_of` for "is part of".
- **A reference between rows one delete takes** must not stop that delete. An `order` has `lines` and `shipments`, and
  each line of a shipment names an order line. Deleting the order deletes both, but the shipment's line is a step
  further down: with `restrict` (the default) or `no_action` the database then refuses, or does so by the order its keys
  were created in. Generation refuses the model and names the line to write: `on_delete: cascade` (deleting an order line
  deletes the shipment lines naming it), or on an optional reference without `match:` `on_delete: set_null` with
  `nullable: true`. "A shipped line can't be deleted but the order can" is not built. A referring row that can go no
  further down by `part_of` than the row it names goes needs nothing; an extra `cascade` written on the referring row
  doesn't bring it higher.
  Roles follow the same rule; a `fields:` `foreign_key` in such a place moves to `relationships:`. The delete of an owner
  with `soft_delete` only marks it, so it doesn't count, unless a written `cascade` from above deletes that owner's row
  for real (an account that cascades to its orders). Under `version_of` that rule applies instead.
  **Not checked:** rows a delete takes only by a written `cascade`. A `folder` whose `parent` cascades takes the child
  folders' links with it, and a link there naming a document of the folder above still stops that delete.
- **A part may name another row of its owner's kind and keep `restrict`.** A `task_dependency` is part of a task and
  `depends_on` another: a task is deleted with its dependencies, and a task others depend on can't be deleted (a 409).
  A dependency that names its own task stops that task's delete too. In a family the base and its kinds are one kind,
  and a kind with no `part_of` of its own has its base's. Where one delete takes more than one row of that kind (tasks
  are part of a project; an album, an item, takes its photos, items too), generation still refuses, and names it.
- Today a part is read back as a list on its owner, and it keeps its own module, service and routes.
- **Saved with its owner.** The owner's create takes each part as a list under its `inverse` name, and saves all of it or
  nothing. `POST /orders` with two lines:

  ```json
  { "title": "Spring order", "lines": [ { "sku": "A-1", "quantity": 2 }, { "sku": "B-7", "quantity": 1 } ] }
  ```

  The answer is the saved order with `lines`, in the order sent, each with its id (`[]` when none were sent). A line
  gives neither its order nor its workspace or person: they come from the order.
  - What is wrong in a line is answered with its place, counted from 0: `lines.1.quantity`.
  - At most 100 rows in each list, and one level: a line's own parts are not taken there.
  - The caller needs the right to create the owner. A part that declares its own `create` (`permissions: [create]`)
    asks for that too.
  - Left out, so refused by name as any unknown key is: a part without a create of its own (`writes: false`), an
    `insert_only` part, a version, a part (or its owner) with the older `eav` custom fields, and one that isn't open to
    every way in its owner is open to (`expose:`, `api: false`). A kind's create doesn't take its base's parts.
  - Only a create takes them. An update refuses the list: change saved lines through their own routes.

### `version_of` — versions of an entity: one draft, one live, frozen once published

Use it for something that is edited, then published, then never changes: a price list, a form, a set of rules.

```yaml
# entities/price_list_version.yaml
relationships:
  price_list:
    type: version_of
    target: price_list
    foreign_key: price_list_id
    inverse: versions      # the owner also gets `live_version`
```

A version is a part of its owner (everything under `part_of` holds), and also gets five columns: `number`, `label`,
`frozen_at`, `live_from`, `live_until`. They say which state it is in, and nothing else stores it:

| State | Set | Per owner |
|---|---|---|
| draft | none | at most one |
| waiting | `number`, `frozen_at` | at most one |
| live | those, and `live_from` | at most one |
| past | those, and `live_until` | any number |

- **`create` makes a draft.** Edit it, and its parts, like any row. The service then moves it: `publish(id)` numbers it
  and puts it in force, ending the version that was, in one transaction a reader sees all or none of. `freeze(id)` and
  `goLive(id)` are its two halves, for work in between. `withdraw(id)` turns a frozen version that never went live back into a
  draft, `retire(id)` ends the live one with nothing after it, and `draftFrom(id)` makes a new draft from any frozen
  version, with a copy of everything under it. Each takes an optional `tx`. The service records each one as a write of every
  version it changed (`<version>.updated`, `.created` for `draftFrom`, and the event `emits:` declares), in its transaction.
- **Once frozen, nothing in it changes.** A create, update or delete of the version, or of anything under it (its parts,
  their parts, a family child), is a 409, `version_frozen`. Only `label`, a person's own name for the version, can
  always be written. `versionState(row)` (from the runtime's `versions`) says which state a row is in. The generated
  repository enforces it, and a SQLite project has none yet: there the states hold, but nothing stops an edit.
- **Writing your own repository method?** One that issues its own INSERT, UPDATE or DELETE on the version's table, or on one
  under it, wraps it in `this.changing({ kind: 'update', id, input }, tx, (handle) => …)`. That is the check, and the
  generated writes all go through it. When no live row in the caller's scope has the id, your function isn't run and the answer
  is `null`. Raw SQL and `db.insert(…)` elsewhere go past it.
- **A row stays in its version, and refers only to rows of it.** Moving a line to another section is fine; moving it to
  another version, or naming a section of another version, is refused. A row of another list, another user or another tenant
  answers as an id that names nothing does.
- **`lockDraft(id, tx)` first,** in any transaction that writes the version or anything under it and then touches the
  version, its owner, or runs an operation. It takes the locks in the order the operations do; without it, two of them can
  deadlock. After a refused edit, start a new transaction: the refused one still holds the version.
- **A soft-deleted owner hides its versions.** Every write of one answers 404, its `label` and the operations included.
- **A cascade still works.** "Frozen" is about edits. When a row outside is deleted for good, a part that refers to it
  with `on_delete: cascade` goes too, out of frozen versions as well, and the version stays. Choose per reference:
  `cascade` (someone's data can be erased), or `restrict`, the default (the version stays whole, and the outside row can't
  be deleted). A cascade, or a `set_null`, is refused where an edit of a draft could set it off: a question that cascades from a flag, which
  cascades from a question, would let one document's draft take a row out of another's live version. Write `restrict`.
- **Reading.** `with: { versions: true }`, `with: { liveVersion: { with: { lines: true } } }`, and `api.includes` paths
  `versions` and `live_version.lines`. The owner's default read carries neither.
- **References inside a version are `on_delete: cascade`.** Two rows that go in one delete can't restrict each other. A
  reference to another part of the *owner*, or to anything under an owner further up, must say which it is.
- **A version's own references are `restrict` or `set_null`, and point outside it.** A cascade would delete the whole
  version, live or not, with the row it refers to: declare that reference on a part of the version, so only the part goes.
  To point a version at one of its parts (a form's first page), mark the part: `is_first: { type: boolean }`, with a
  partial unique over its key. Naming a version of something else is fine: a price list's version and the tax table's
  version it was priced with, by `restrict`. Name a frozen one: nothing checks that, and a draft can still change under a
  live price list.
- **A `checks:` entry on a version must hold for a fresh draft.** `label` is not copied, and a draft has no number and no
  dates, so a check such as `label IS NOT NULL` makes every `draftFrom` fail.
- **A unique on a part names the part's key** (`fields: [price_list_version_id, code]`), because a new draft copies the
  row. A partial one doesn't help: the copy matches the same `where:`. On the version itself, include `number`, or write a
  `where:` that no draft matches: `frozen_at IS NOT NULL`, or `live_from IS NOT NULL AND live_until IS NULL`.
- **`generate: { writes: false }`** takes the operations off the service, for an engine that has work to do between
  freezing a version and putting it live. They stay on the repository.
- **Refused, or not built yet:** `soft_delete` on a version, `user_tracking` on a version or under one, versions inside a
  version, a version in an `inherits:` family (a part of it can be one), synced entities (`Integrated`), custom fields,
  and links (`links.md`, a junction too) to a row under a version that are part of nothing. Each message says what to write
  instead.

### `insert_only: true` — rows that are only ever added

For a log, or an event that was recorded: what a row says was true when it was added, and stays.

```yaml
entity: { name: price_change, plural: price_changes }
insert_only: true
relationships:
  price_list: { type: part_of, target: price_list, foreign_key: price_list_id, inverse: changes }
unique_indexes:
  - { fields: [price_list_id, entry], natural_key: true }   # add an entry once, however often it arrives
```

- **No update or delete is generated:** no use case, route, command, frontend mutation or method of the service. The
  repository's `update` and `delete` answer 409, `insert_only`, and so does `upsertMany`, which couldn't say which rows were there.
- **`upsertByNaturalKey` adds the row, or returns the one that is there as it is,** with `created: false`, `changed: false` and no event.
- **The owner's default read leaves these rows out,** because a log only grows. Ask for them: `with: { changes: true }`, or
  `changes` in the owner's `api.includes`. They come as bare rows: what a row refers to needs a path of its own
  (`changes.vendor`).
- **A live feed loads the whole log into the browser,** and keeps it there as it grows. Where the project syncs, write
  `sync: api` on a log that grows, so a page of it is read when it is asked for.
- **A row still goes with its owner,** or by a cascade from a row outside. Hand-written SQL is not stopped.
- **A `set_null` reference does change a row:** when the row it names is deleted, the key is emptied. Use `restrict` where
  the reference must stay.
- **Only the row itself is fixed.** Parts of it can still be added, changed and deleted, unless they are `insert_only` too.
- **A frozen version takes no more of them.** Sending an entry that is already there then answers `version_frozen`, not the
  row.
- **On SQLite nothing enforces it:** it is accepted, and there is no generated repository yet to refuse a change.
- **Refused with** `soft_delete`, synced entities (`Integrated`), `version_of`, a family, and custom fields: each changes a row
  that is there. `emits:` can't list the entity's `_updated` or `_deleted` event, which nothing would publish.

## `inherits:` + `discriminator:` — joined-table inheritance

An entity that IS a kind of another (a `meeting` is a kind of `communication`) says so on the child. The rows are
one thing across two tables under one `id`.

```yaml
# entities/communication.yaml — the BASE
entity: { name: communication, plural: communications }
tenant_scoped: true
discriminator: kind              # an enum field of this entity; its choices are the kinds
behaviors: [timestamps]          # lifecycle lives on the base only
fields:
  tenant_id: { type: uuid, required: true }     # the base declares its own tenant column, NOT NULL
  kind: { type: enum, choices: [meeting, email, message], required: true }
  external_id: { type: string, required: true }
  source: { type: string, required: true }
unique_indexes:
  - fields: [source, external_id]
    natural_key: true            # makes upsertByNaturalKey exist (below)

# entities/meeting.yaml — a CHILD
entity: { name: meeting, plural: meetings }
inherits: communication          # or: inherits: { base: communication, as: meeting }   (as = the kind value; default the entity name)
fields:
  title: { type: string, required: true }
```

- `message` has no child: a **base-only kind**. A choice has at most one child.
- **A kind by adding a file.** With `children_add_choices: true` beside the discriminator's `choices:`, the kinds are
  its own and then each child's, by name, so an app can add a kind to a base it did not write. After adding a kind run `entity new --all`: `entity new <the child>` renders its base again, but not an entity
  that takes its choices from that base (`choices_of:`).
- **One level.** A child cannot be a base. A child declares no `timestamps` / `soft_delete` / `user_tracking` /
  `external_id_tracking` / `tenant_scoped` (the base owns them), no `eav: true`, no `pattern: Junction`, and no field or
  relationship named like one of the base's. Its `queries:` name only its own columns. Base and children share one `sync:`.
- **A child's uniques are per tenant when its base is tenant-scoped**, by its own copy of the base's tenant column. Don't list
  that column: it is put in front for you.
- The database enforces the kind: the child's `id` is the base's `id` (no default), a composite FK `(id, kind)` and a
  `CHECK` make a `meeting` row under an `email` base row impossible. Deleting the base removes the child.
- **Deleting something else the child hangs under** (a `part_of` owner, or a `belongs_to` with `on_delete: cascade`, any
  number of levels up) removes both rows when it goes through a generated repository, in one transaction. Hand-written SQL
  removes the child's row only and leaves its base row; `findOrphans()` lists those. A `belongs_to` onto the base is
  `restrict` by default, so it refuses such a delete with a 409. So does a child of another tenant on the way (409
  `rows_out_of_reach`), which a cascading `belongs_to` onto a row with no tenant can meet.
- **Reads / writes.** A child's repository and service read and write the pair as one thing (`create`, `update`, `delete`
  across both tables in one transaction; `findWithBase`, `listFlat` return the flat `<Child>Flat`). A `kind` in an update
  is refused. The base reads across kinds in one statement (`findAllKinds`, `listKind('meeting', query)`), and
  `findOrphans()` lists base rows with no child.
- **HTTP is flat.** `POST /meetings` takes the base's fields and the child's; `GET /meetings` returns both together. A
  `kind` or tenant column in a body is a 400 that names it. The base's `POST /communications` accepts only base-only kinds, and when
  **every** kind has a child the base has **no create route** (create through the child).
- **Frontend** (`generate.frontend`): both edges are in the graph; the child's hop to its base is an inner join; an
  `electric` child gets `useMeetingsWithBase()` / `useMeetingWithBase(id)` returning the flat `MeetingWithBase`.

### `shapes:` — how an entity looks when read (ADR-048)

```yaml
# account.yaml
shapes:
  reference: [name]                         # how an account looks when something refers to it
  summary:   [name, industry, owner_id]     # a list row
```

- **`reference`** is the id plus the listed columns. With none declared it is `{ id }`: nothing leaks until the entity
  says so. The entity decides its own reference; whatever refers to it never picks the columns.
- **`summary`** is a list row: the id plus the listed columns (every column when none are declared), plus each entity it
  refers to as that entity's reference. On an entity with `timestamps` it also carries `created_at`, the list's paging
  key.
- **`detailed`** is derived and never written: every column, each referred entity as its reference, and the parts in
  full (each part read as its own `detailed`, without its edge back to the owner). Versions (`version_of`) and
  `insert_only` parts are left out: both only grow, so an include asks for them by name.
- **A shape names columns only:** any column the table has (a field, a key column, a behavior column such as
  `updated_at`). Not `id` (always in), not a relationship or part, not the same name twice, and not a column that never leaves
  the server (below). `detailed:` is refused, and so is `shapes:` on a family child (`inherits:`) for now.
- **What never leaves the server:** the `provider` and `provider_metadata` that `external_id_tracking` (so `pattern:
  Integrated`) adds, a tenant column codegen added, and a `match:` copy of a parent's column. No route, command, include or
  live feed carries one, none can be sorted on or searched by (a `queries:` search that names one is refused when you generate),
  and declaring the field yourself doesn't change it. Your code reads them:
  `service.get(id)` has the whole row, so a "Synced from …" on a screen is a small route of yours over it.
- **Emitted** per entity: `<entity>.reference.ts` (`<Entity>Reference`, a leaf) and `<entity>.shapes.ts`
  (`<Entity>Shapes` with `reference`, `summary`, `detailed`, a part's `asPart`, and `http`; the result types
  `<Entity>Summary` / `<Entity>Detailed`). A read is `repository.findById(id, AccountShapes.detailed)`: one statement,
  every hop scoped.
- **Defaults live in the service's API reads** (LAYER-2). `service.get(id, read?)` reads `detailed` and throws
  not-found; `service.page(query, { read?, where? })` reads a page of `summary`; the read use cases call them.
  `where` is a function of the table that gives one Drizzle condition, `(t) => eq(t.done, false)` (`and(…)!` for
  several). It narrows the rows and `total`, within what the caller may see. Filter there, never the page you got back. A
  repository read with no options is still the plain row, and so are the service's `findById` / `list`, which return
  null for a missing row. `GET /:id` returns `detailed` and `GET /` a page of
  `summary` (and so does search), minus any hop to an `api: false` entity (but for a person's reference, `seen_through:`); `?include=` widens them through the route's `api.includes`
  allowlist. A `find_by_id` include path that names only parts is refused: `detailed` already reads them.

### `choices_of:` — share a list of choices

```yaml
fields:
  kind: { type: enum, choices_of: communication.kind, required: true }   # one hop; the owner's choices
```

The field's values are another entity's enum, with its own CHECK over the same list, so a composite FK can hold the two
columns equal. Use it on a lookup or a second base whose kinds follow the first's.

### `match:` — a reference that must agree on more than its id

```yaml
relationships:
  communication:
    type: belongs_to
    target: communication
    foreign_key: communication_id
    match: { communication_kind: kind }   # local column: target column   ([kind] is shorthand for { kind: kind })
```

The FK is `(communication_id, communication_kind) → communications(id, kind)`, and the target entity is given a
`unique(id, <cols>)` for it. What the local column is decides who writes it:

- **One the entity doesn't have is derived.** It takes the target column's type and is filled from the referenced row by the
  write itself, never by the caller. It can't be set on its own. Its target column must be required.
- **One the entity has is held.** A declared field (its own `discriminator:` included), another relationship's key, the key two
  references share, or the tenant column. The caller writes it, it stays in the DTOs, and the database refuses a row where the
  two differ. The two columns must have one type; for an enum that means `choices_of:`.

  ```yaml
  # a note about a customer names only that customer's orders
  order: { type: belongs_to, target: order, foreign_key: order_id, nullable: true, match: [customer_id] }
  # a membership holds its workspace without being tenant_scoped
  reviewer: { type: belongs_to, target: membership, foreign_key: reviewer_id, match: { tenant_id: workspace_id } }
  # a wish is on a list of the same user
  list: { type: belongs_to, target: wish_list, foreign_key: list_id, match: [user_id] }
  ```

- **Another user's row in the same tenant can be referred to** unless you say otherwise: some apps want it, as a task on a
  colleague's order. Between two `user_tracking` entities `match: [user_id]` forbids it, and that row then gets the same 422 as an
  id that names nothing. Without it the write is stored, so whoever sends the id learns that the row exists.

- **A column that can be NULL:** a set reference needs it (a CHECK, answered as "orderId needs customerId", 422), because a
  foreign key with a NULL in it is not checked. A required reference can't have one beside it.
- Naming the tenant onto a target that is `tenant_scoped` is refused: the key already holds it.
- On a family child, `match:` on its base's column is not built: put the relationship on the base.

**Use `match:` when the target's column can't change.** While any row matches it, derived or held, the database refuses to change
that column on the target (23503, a 409 to the caller). With the note above, an order that a note names can't move to another
customer. If the column can change, leave `match:` out, or do it in three steps: empty the reference (`orderId: null`), change the
target, and name it again, with the row's own column if it holds one (`customerId` and `orderId` in one write). A sync that changes the target can't take those steps, so every run is refused until a person does.
There is no `on_update:` key.

### `natural_key: true` — the upsert key

```yaml
unique_indexes:
  - fields: [source, external_id]
    natural_key: true
```

At most one entry per entity, every column `required: true`, none on a child (a child upserts on its base's key). When
having no value is itself a value of the key (a lookup by source, group and code, where some sources have no groups),
an optional column is allowed by saying so: `nulls_not_distinct: true` on the entry, and two upserts that leave it empty
are one row. It adds
**`upsertByNaturalKey(input, tx?)`** to the repository and service of that entity — family or not — returning
`{ row, created, changed }` (a child: `{ row, created, changed, baseCreated }` through its base's key; a child of a keyless base has no upsert). One transaction. An existing
soft-deleted row is updated and **stays deleted**; under `tenant_scoped` the tenant is part of the key; a key that
already exists under another kind throws `KindMismatchError` and writes nothing. So does one on a row the caller may not
change (another user's, or a part of one): `OutOfScopeWriteError`, which a route of yours answers with a 409
`key_out_of_reach`. An input key that is no column is refused by name.
On a `user_tracking` entity the person is part of the key too, unless the entry says `user: false`: each person upserts their
own row, a job names `userId` (`MissingUserIdError`), and `userId: null` on a column that allows it is `EmptyKeyError`.
With `generate: { writes: false }` only the repository has it.

**A row whose values are the same is left alone**: no new `updated_at`, no event, `changed: false`. A new row is
`changed: true`. Postgres compares the columns you name, so `12.5` is `12.50`, and `jsonb` compares by content.

- So `updated_at` is no "last seen" stamp. Use a column of your own that you send. A new value in it is a change, though:
  every such row then gets a new `updated_at` and publishes `_updated`.
- A value you encrypt anew for each write is always another value, so its row always counts as changed.
- In a table of your own, a column whose type has no `=` (`json`, `point`) can't be named in an upsert. A `citext` value
  that differs only in case is the same value.
- In a table of your own, a trigger that rewrites a key column (lower-casing an email) gets an unchanged row refused as
  `OutOfScopeWriteError`: the row is looked for under the key you sent.
- On a child, `changed` is true when either row was written, and `updated_at`, which is the base's, moves then.
- A frozen version refuses the upsert also when nothing would change.

A row that changed publishes what a `create` or an `update` publishes (`events` skill, "An upsert, and an import"). A
soft-deleted row that changed publishes the lifecycle event only, never the one `emits:` declares: it stays deleted, and
no read finds it.

## `expose:` — which ways in the entity has

```yaml
entity:
  expose: [rest, trpc]   # any of rest, trpc, mcp. Left out: every way in the project generates
```

- Errors, each saying what to write: `repository` (every entity has one), `electric` (write `sync:`), an empty list
  (write `api: false`), a way in the project does not generate, and `expose:` beside `api: false` or
  `generate: { commands: false }`.
- An entity a read reaches (a reference, a part, an allowed include) must have every way in the reader has. Otherwise
  `entity new` stops, naming both. An entity with `api: false` is left out of every read, so it is never in the way.
- With `eav: true` an entity also reaches `field_value` and `field_definition` (the entity that names its fields), so neither can
  be hidden from a way in the owner has. `api: false` on either takes away their own routes only: custom fields are still
  read through the entity they belong to. To keep them out of a way in, leave that way out of the owner's `expose:`.
- A kind (`inherits:`) can't be hidden from a way in its base has: the base's list, update and delete reach every kind's
  rows. Expose the kind there too, or hide the base there. The other way round is fine: a kind shows its base's columns
  as its own, even when the base is hidden.
- `api: false` on a kind is allowed under an exposed base. It takes away the kind's own routes and nothing else: **its rows
  can still be listed, changed and deleted through the base.** To hide the rows, hide the base too.
- `generate: { commands: false }` leaves an entity no way in at all, on every target: each one runs its commands. So it is
  also left out of what other entities' reads carry, as one with `api: false` is.

- **A column whose name ends in `_encrypted` never leaves the app.** `entity new`, `entity validate` and `--dry-run` stop on an entity
  that a way in, a command or a live feed would give one out from, and print the lines that close it. It is asked in any spelling
  (`tokenEncrypted` too), of a column that can hold a ciphertext (not a boolean, a number or a date). **It does not look for `secret`,
  `api_key`, `token` or `password`: close an entity that has one yourself.** Write the lines; don't rename the column. Then read the entity through its service, and give out what you choose in a route of your own:

  ```yaml
  entity:
    sync: api                     # only if it says `sync: electric`
  api: false                      # REST, tRPC, MCP and the feed
  generate: { commands: false }   # the commands table (pattern-stack wiring)
  ```

  A kind is read with its base's columns, so an encrypted column on a base closes its kinds too. A link (`pattern: Junction`) has no
  `api:`: keep such a column on an entity.

## `api:` — HTTP surface + include allowlist

```yaml
api: false            # no way in of its own over the network: no REST, tRPC, MCP or feed, and no OpenAPI schema
```

Two kinds of row are still reached through another entity, because they are that entity's too:

- `api: false` on `field_value` or `field_definition` takes away their own routes only: custom fields are still read through the
  entity they belong to (its with-fields reads). To keep them out of a way in, leave that way out of the owner's `expose:`.
- `api: false` on a kind takes away the kind's own routes only: its rows are still listed, changed and deleted through the base.

The key also takes an object, which opens `?include=` on chosen read routes:

```yaml
api:
  includes:
    find_by_id:                 # the two routes that take an include: find_by_id and list
      max_depth: 2              # explicit cap on hops
      paths: [fantasy_teams, fantasy_teams.home_league]
```

- **Closed by default.** No `api.includes` entry for a route means any `?include=` on it is a 400.
- A path is a dot path of relationships. Each segment may be the YAML relationship name
  (`fantasy_teams`) or the relation key (`fantasyTeams`), or any spelling whose camelCase is the key; all name the same edge. `a.b` implies `a`.
- **Clients send relation keys**, which are also the response property names: `?include=fantasyTeams.homeLeague`.
  The YAML spelling is rejected on the wire.
- Generation errors: a path deeper than `max_depth`; a segment that names no relation (the message lists the relation
  keys at that hop and suggests the closest one); a route key that is neither (a `queries:` finder has no route: pass `with` where you call it); a path through an entity declaring `api: false`; `api.includes`
  together with `api: false`; an entity that declares no relationship of its own.

## `indexes:` — indexes beyond `index: true`

```yaml
indexes:
  - fields: [customer_id, { field: issued_at, order: desc }]   # newest first per customer
  - fields: [customer_id, issued_at]
    tenant: false                                              # no tenant column in front
  - fields: [due_at]
    where: "paid_at IS NULL AND deleted_at IS NULL"            # only the rows a query wants; needs name:
    name: invoices_unpaid_due_idx
  - fields: [{ expression: "lower(contact_email)" }]           # serves WHERE lower(contact_email) = …; needs name:
    name: invoices_contact_email_lower_idx
  - fields: [labels]
    using: gin                                                 # an array (or jsonb) column: `labels @> …`
```

- **A key** is a column name, or `{ field | expression, order, nulls, opclass }`. `order` is `asc` (default) or `desc`;
  `nulls` is `first` or `last`; `opclass` is a Postgres operator class, such as `text_pattern_ops` for `LIKE 'abc%'`.
  Leave `nulls` out unless a query says it: the default matches a plain `ORDER BY`, which is what generated reads send.
- **On a `tenant_scoped` entity a btree index starts with the tenant column**, because every scoped read filters on it. Don't
  list it. `tenant: false` leaves it out, and then you may place it yourself. A gin index never has it.
- **A `tenant_scoped` table has an index on the tenant, unasked:** `<table>_<tenant column>_idx`. With `timestamps` it is
  `(tenant, created_at, id)`, the order of a list with no `sort_by`, and `deleted_at` follows under `soft_delete` (on
  SQLite it is the tenant alone). For a list you sort by another column write `indexes: [{ fields: [issued_at, id] }]`.
  For a very large list with soft delete, `indexes: [{ fields: [created_at, id], where: "deleted_at IS NULL", name:
  orders_live_idx }]` is faster still (3.9 ms against 9.4 at 50,000 rows), at one index more. A filtered list whose
  matches are many and all old can be slower than on an index on the tenant alone: at 250,000 rows of one tenant and
  10,000 matches, under soft delete, 21 to 29 ms against 1.3 to 1.5.
- **A reference's key is a column like any other.** Name it directly, with nothing declared again under `fields:`:

  ```yaml
  relationships:
    customer: { type: belongs_to, target: customer, foreign_key: customer_id }
  indexes:
    - fields: [customer_id]
  unique_indexes:
    - fields: [customer_id]      # one-to-one: a customer has at most one row here
  ```
- **Every reference has an index, unasked:** `<table>_<column>_idx` on the key's column alone, because deleting the row it
  names looks here for rows that refer to it. That is a `belongs_to`, a `part_of`, a role, a junction's right end, and a
  field's `foreign_key:` to a table codegen generates. None is added when an index or a unique of the table already serves
  the key: one over every row (or `where: <key> IS NOT NULL`) that starts with it, or with the tenant column and then the
  key, if the key carries the tenant, as every reference between two tenant-scoped entities does. One with
  `cross_tenant: true`, or to an entity with no tenant, doesn't, so your `indexes: [{ fields: [source_id] }]` gets the key's
  own index beside it; with `tenant: false` it doesn't. Say
  `index: false` on the field for none. A `gin` index is not counted. On SQLite a unique whose empty values are equal
  serves no key. Where the default name is over 63 bytes (Postgres), generating stops and says what to write; a
  junction's right end is `<table>_right_idx` instead, left out with a warning if that too is over. After a bulk import,
  run `ANALYZE` before you delete parents.
- `name:` defaults to `<table>_<columns>_idx`, and is required with `where:` or an expression. A database has one list of
  index names for all its tables, so two entities can't use one name.
- `where:` and `expression:` are raw SQL over this table's columns; the rules are under "Raw SQL" below.
- `using:` is `btree` (default) or `gin`. A gin index keeps no order. SQLite has only btree, no `nulls` and no `opclass`.
- Generation errors: an unknown column, a column listed twice, the tenant column listed under a prefixed entry, the same
  index declared twice (including a field's `index: true`).
- **A bare `drizzle-kit push` doesn't notice a changed index** whose name, method and number of keys stay the same.
  `codegen project database --push` replaces it.
  `drizzle-kit generate` notices every change.
- **A changed CHECK** (a choice, a `checks:` rule, a range) is brought by `codegen project database --push`, which replaces
  it after the push; one that a row refuses stays as it was, and the command says which rows. `drizzle-kit push` alone
  leaves every changed CHECK as it was.
- **On SQLite the `.sql` files say `CREATE … IF NOT EXISTS`**, so applying them again adds a new index, but a changed
  index, or an added or changed range or check, never reaches a table that already exists, and nothing says so: write
  that change yourself.

## `checks:` — rules every row must keep

```yaml
checks:
  - name: invoices_paid_has_a_date
    sql: "status <> 'paid' OR paid_at IS NOT NULL"             # paid implies a payment date
  - name: invoices_due_not_before_issued
    sql: "due_at IS NULL OR due_at >= issued_at"
```

- Each entry is one CHECK constraint, and both keys are required. The name is what a refused write names, so make it say
  the rule.
- **A write that breaks one is a 422** `check_violation` whose `constraint` is the name. `fields` is empty, because Postgres
  names no column. A rule over one number is `min` / `max` on the field, which a request is told about as a 400.
- A delete can break one too: `on_delete: set_null` clears a referring row's key, and that row's rule may need it. The delete
  is then the 422, and nothing is deleted. When a rule needs a reference's key, give that reference `on_delete: restrict`, so
  the delete says what it is really refused for: the row is still referenced.
- **A condition that comes out NULL passes:** `total > 0` lets a row with no total in. Say `total IS NOT NULL AND …` if not.
- **A flag that may be NULL needs `IS TRUE`.** `is_archived OR is_active` is NULL when neither was ever set, so that row gets
  in. `is_archived IS TRUE OR is_active IS TRUE` is false for it, and refuses it.
- A soft-deleted row is checked like any other. To leave it out, start with `deleted_at IS NOT NULL OR …`.
- A family child's rules are over its own table; a rule over the base's columns goes on the base.
- On SQLite a decimal is stored as text, so compare it with `CAST(total AS REAL)`.

## Raw SQL: `where:`, `expression:` and `sql:`

- One SQL expression over this table's columns, by their snake_case names. Those names become Drizzle column references, so
  drizzle-kit quotes them. `;`, `--`, `/*`, `$`, backtick, backslash, an unterminated quote and an unbalanced parenthesis
  are errors outside quoted text, and so is a text that names no column of the table.
- **A mistyped column is an error:** a word with an underscore must be a column, unless it is a function (`date_trunc(`), a
  type (after `::` or `AS`, or before a quote), qualified (`a.b`), one of SQL's own (`current_date`) or in double quotes. So is
  a column's TypeScript name (`paidAt`). A word without an underscore could be a keyword, so a typo in one fails at
  `drizzle-kit push`. In a `checks:` rule, `entity validate` warns of one that is a letter or two from a column.
- A word spelled like a column but used as a keyword is rewritten. On a table with a `time` column, `AT TIME ZONE` renders as
  `AT ${t.time} ZONE`; likewise `year` in `EXTRACT(YEAR FROM ...)`, and `precision` after `::double`.
- Escape a quote inside a string as `''`, not `E'\''`. Words are ASCII-only (`[A-Za-z_][A-Za-z0-9_]*`); a non-ASCII letter
  next to a column name splits the word.
- An index takes only functions Postgres marks immutable: `lower(x)` is, `now()` and `starts_at::date` are not.

## `unique_indexes:` — unique constraints

```yaml
unique_indexes:
  - fields: [customer_id]                   # 1+ fields
    where: "closed_at IS NULL"              # partial unique index; needs name:
    name: invoices_one_open_per_customer_uniq
  - fields: [customer_id, source_event_id]
    nulls_not_distinct: true                # every empty value is equal: at most one row per customer with no source_event_id
  - fields: [external_code]
    nulls_not_distinct: false               # none is, the tenant's included
  - fields: [{ expression: "lower(number)" }]   # `A1` and `a1` are one number; needs name:
    name: invoices_number_lower_uniq
  - fields: [share_slug]
    tenant: false                           # one value across every tenant
  - fields: [token]
    user: false                             # user_tracking only: one value for all people, not one each
  - fields: [number]
    after_delete: taken                     # soft_delete only: a deleted row keeps it
```

**Two empty values never collide, except that rows with no tenant count as one tenant; write `nulls_not_distinct: true`
to make every empty value equal, or `false` to make none equal.**

So a rule over several columns is freed by any one that is empty: under `{ fields: [parent_id, name] }` with an optional
`parent_id`, two rows with no parent may share a name. If "no parent" is itself a place, write
`nulls_not_distinct: true`. With `on_delete: set_null` on one of those columns, write `on_delete: restrict` instead:
deleting the parent would otherwise be refused (409) when the name is there already, and `entity new` warns of it.

**With a person** (a `user_tracking` entity, and no `user: false` or `tenant: false`) the person's column is the last one in
each row below, and `nulls_not_distinct` is never set for you: where the table says `unique(...).nullsNotDistinct()` for a
rule where nothing can be empty, it is `uniqueIndex(n).on(tenant, cols, userId)` and, if the tenant column can be empty,
a second one over the rows with no tenant. Rows with an empty `user_id` (one you declared nullable) don't collide, unless the
entry says `nulls_not_distinct: true`, which makes every empty value equal, the person's too.

**Live rows only** (a `soft_delete` entity, and no `natural_key`, `after_delete: taken` or `where:` naming `deleted_at`):
each rule below is partial, over `deleted_at IS NULL` (ANDed onto your `where:`), so it is a `uniqueIndex` with a `.where`
in every row, never `unique(...).nullsNotDistinct()`, with the second index for the rows with no tenant when the tenant
column can be empty.

What each entry becomes (the first column is on a non-tenant entity, the second on `tenant_scoped: true`, where the
tenant column is prefixed onto the columns. The one `tenant_scoped` adds itself can be empty only when you write
`tenant_scoped: { nullable: true }`):

| Entry | not tenant-scoped | tenant-scoped |
|---|---|---|
| `{ fields }`, none can be empty | `uniqueIndex(n).on(cols)` | `unique(n).on(tenant, cols).nullsNotDistinct()` |
| `{ fields }`, one of them can be empty | `uniqueIndex(n).on(cols)` | `uniqueIndex(n).on(tenant, cols)` and, if the tenant column can be empty, `uniqueIndex(n2).on(cols).where(tenant IS NULL)` |
| `{ fields, nulls_not_distinct: true }` | `unique(n).on(cols).nullsNotDistinct()` | `unique(n).on(tenant, cols).nullsNotDistinct()` |
| `{ fields, nulls_not_distinct: false }` | `uniqueIndex(n).on(cols)` | `uniqueIndex(n).on(tenant, cols)` |
| `{ fields, where, name }` | `uniqueIndex(n).on(cols).where(sql...)` | `uniqueIndex(n).on(tenant, cols).where(sql...)` and, if the tenant column can be empty, `uniqueIndex(n2).on(cols).where((sql...) AND tenant IS NULL)` |

- `name:` defaults to `<table>_<cols>_uniq` (with the tenant column first under tenancy). It is a lowercase snake_case
  identifier of at most 63 characters, and required with `where:`. Index names are schema-wide in Postgres, so prefix
  them with the table name. The second index (`n2`) is named as the rule would be on an entity with no tenant,
  `<table>_<cols>_uniq`, or `<name>_no_tenant` when you wrote `name:`, which then has at most 53 characters.
- `where:` and an `expression:` are raw SQL over this table's columns (see "Raw SQL" above). An expression counts as one of
  the optional columns of the table above, and takes no `order`, `nulls` or `opclass`: those say nothing about what is unique.
- **`tenant: false` makes the rule global**, for a value everyone shares, such as a public link. Know what it gives away: a
  value another tenant holds is refused, so a caller learns that it exists. Don't use it on something private, such as an
  email. It is the table's first column (no tenant column, no second index), and can't be the `natural_key`, nor what
  `upsertMany` upserts on. Under a `version_of`, neither can a unique that doesn't name what the row is under: a part's
  key to its owner, or, for a version itself, the key to the entity it is a version of and `number`.
- **A family child's uniques are per tenant too**, by its copy of its base's tenant column.
- A taken value is a 409 `unique_violation` whose `fields` name the columns; it repeats no value. An expression names one only when it is a
  function of a plain column, `lower(number)`. With any other in the rule, such as `lower(trim(email))`, `fields` is empty.
- `where`, or an expression, and `nulls_not_distinct: true` are mutually exclusive: drizzle-orm 1.0.0-rc.5 has no NULLS
  option on such an index.
- NULLS NOT DISTINCT needs PostgreSQL 15+.
- Generation errors: a `fields:` name that is not a column of the table, the tenant column listed on a tenant-scoped
  entity beside other fields (with `tenant: false` too: the rule would be per tenant again), a key repeated within an entry, two constraints with one name, and two uniques with no `where:` over the
  same columns (including a field `unique: true` repeated here).

## `generate:` — output toggles

```yaml
generate:
  writes: true             # default true — POST/PATCH/DELETE, the use cases, and the service's create / update / delete
  lifecycle_events: true   # default true — a write records `<entity>.created`, `.field_changed`, … (the `events` skill)
```

**`writes: false`** is for an entity nothing writes in the ordinary way: a sync writes it, or one method of yours. It has GET routes
and read use cases only, and its service has no `create`, `update`, `delete` or `upsertByNaturalKey`: calling one doesn't
compile. The repository keeps every write, and a sync uses that. Your own write goes on a subclass of the service, under
a name that says what it does:

```ts
export class AuditTrail extends AuditEntryService {
  /** One transaction: the row, its lifecycle event, and `audit_entry_created` when the YAML's `emits:` names it. */
  async record(input: CreateInput<AuditEntryRepository>, tx?: DrizzleTx): Promise<AuditEntry> {
    this.access.require('audit_entry.record'); // `permissions: [record]` in its YAML
    return this.createRow(input, tx);
  }
}
```

`createRow` asks for nothing, so ask first: declare a permission for your method (`permissions: [record]`), grant it (see
`access:` below), and require it on the first line.

`createRow`, `updateRow` and `deleteRow` are what the generated `create`, `update` and `delete` call, on every service. They are
`protected`, and `CreateInput` / `UpdateInput` / `WrittenRow` (from `base-service`) are the types your repository gives them. For
a keyed upsert with its events:

```ts
return this.writing(tx, async (handle) => {
  const result = await this.repository.upsertByNaturalKey(input, handle);
  await this.emitUpserted(result, handle);
  return result;
}, ['created', 'updated']);
```

On a version (`version_of`) it also takes the operations (`publish`, `retire`, …) off the service; they stay on the repository.

A column whose name ends in `_encrypted` is in no such event. Set `lifecycle_events: false` when the row holds a secret under any other
name (`api_key`, `token`): an event's payload is the rest of the row, old and new values both. A kind of a base (`inherits:`) follows its base. `emits:` is not affected.

## `integration:` — what a sync does with a row

```yaml
integration:
  sink:
    delete: tombstone            # soft | hard | tombstone | noop
    exclude_fields: [note]       # columns a sync neither writes nor compares
    emit_changes: true           # <entity>_created / _edited / _deleted events from each synced write
```

`delete:` is what happens to a row whose record the source deleted. Without it: `soft` with `soft_delete`, `hard`
(a real delete) without. `soft` needs `soft_delete` and `hard` is refused with it, wherever `soft_delete` comes from (a
pattern of the app's own too); `tombstone` takes the row's `external_id` and `provider` away (a row that is already
deleted is left as it is), `noop` does nothing. The whole rule, coming back included, is in the integration
skill's `change-sources-and-sinks.md`, "A record deleted at its source".

**A warning of `entity new` and `entity validate`.** A real delete is refused where a reference holds the row (`restrict`,
the default of a `belongs_to`). One warning names every synced entity that is really deleted and that a `belongs_to`, a
role, a key under `fields:` or a link can hold. Write `on_delete:` on each (`restrict` to keep the row, `cascade`,
`set_null`), which silences it; a key under `fields:` has to move to `relationships:`. It names direct references only: not a reference onto a part of the entity, or onto a row that a cascade takes with it. A junction link takes no
`on_delete:`: write it as an entity (`links.md`), or write `delete: tombstone` on the entity it holds.

## `permissions:` and `access:` — who can do what (ADR-049)

Every entity has a permission per built-in action it has an operation for: `<entity>.read`, `.create`, `.update`,
`.delete`. You write nothing to get these.

A `writes: false` entity has only `read`, unless a generated write still checks a permission of its own. There are four:

- **It owns a part that can be written.** The part's create, update and delete check the owner's `update`.
- **It is a parent in a junction.** The junction's attach, detach and set-primary on it check its `update`.
- **It is a kind of a writable base that also asks for it**: the base says `grant_children_automatically: false`, or is in
  another context. The base's update and delete then check the kind's `update` and `delete`, on a row of that kind.
- **It is a custom-field value table** (`eav_value_table: true`). Its service keeps `upsertFieldsTransactional`, which checks
  `create` and `update`. A coming release takes it off.

Turning an entity's writes off takes its other write permissions away, so take them out of `access:` too: a grant that names
one stops `entity new`, with `grants audit_entry.update, which does not exist. audit_entry has: audit_entry.read.`

```yaml
permissions: [reassign]            # adds task.reassign, for a hand-written method to check

permissions:                       # the long form says what it means (printed in ACCESS.md and `project access`)
  - name: archive
    about: Put a finished project away, out of every list.
```

- A name is snake_case and yours: naming a built-in action (`read`, `create`, `update`, `delete`) is an error, except
  on a part.
- **A part has no permission of its own.** Reading a part checks its owner's `read`; adding, changing or removing one
  checks its owner's `update`. To give a part its own permission for one action, name that action:
  `permissions: [delete]` on `invoice_note` gives `invoice_note.delete`, and the rest still follow the invoice. `read` is
  refused: a part is read with its owner's permission. Make it an entity of its own. Only a version (`version_of`) and a
  part that is `insert_only` (a log) can have one, because they are asked for by name: `permissions: [read]` on an
  `invoice_event` log keeps it for whoever is granted `invoice_event.read`. The invoice's
  own reads then don't take it: `invoices.get(id, { with: { events: true } })` is a compile error, so read it through
  its service. (An `api.includes` path that names it shows it to the invoice's readers after all, in code too. So does
  one on another entity, `invoices.events` on `account`, to that entity's readers. `project access` prints both.)
- **An operation codegen generates has its permission already**, so its name can't be an action of yours. `publish`,
  `freeze` and the other operations on a version check the owner's `update`, or the version's own with
  `permissions: [update]`. `draftFrom` makes a version and copies what is under it, so it also asks what `create` asks
  of the version and of each part it copies.
- **A family child has its own permissions.** A grant on the base covers the same action on each kind. To stop that,
  on the base:

  ```yaml
  access:
    grant_children_automatically: false   # default true: a grant that names the base covers its kinds
  ```

  `access:` is only valid on a base (an entity with `discriminator:`). With it off, the base's own operations do not
  get around a kind's permissions: each one that reaches a kind's row (a delete or update of the base row,
  `findKindById`, `listKind`, `findAllKinds`, `countKind`) also checks that kind's permission on a row of that kind. So
  `nobody: [image.delete]` holds even for a role granted `asset.delete`. An `api.includes` path from the base to a kind is
  refused.

- **A `default:` on a base's kind column can't name a kind that has a table**: a create that names no kind would leave a
  row with no child.

Who is granted what is not in the entity YAML. It is the `access:` block of `codegen.config.yaml`:

```yaml
access:
  default_role: member
  grant_sets:
    do_the_work:
      about: Read and change everything in the work context.
      grants:
        - { context: work, actions: [read, create, update, delete] }
  roles:
    member:
      about: Does the work.
      grants: [do_the_work, { entity: task, actions: [reassign] }]
    admin:
      about: Runs the app.
      includes: [member]
      grants: [{ entity: project, actions: [archive] }]
  nobody: [image.delete]

contexts:
  work:
    grant_children_automatically: true
```

- A grant is a grant set's name, or a line: `{ entity, actions }` or `{ context, actions }`. Grants only add. There
  is no wildcard and no "all but".
- `includes:` is the one inheritance, and only roles have it. A grant set does not include a set.
- A line may name a context only when `contexts:` turns `grant_children_automatically` on for it. It then covers every
  entity that says `context: <name>`, including ones you add later, and only those: a kind in another context than its
  base is not reached through the base, and the base's own methods ask for that kind's permission before they touch its row. An entity in no context is granted by name.
- A `contexts:` entry no entity is in reaches nothing, and is reported: a warning.
- A grant that names an entity, context, action, role or set that does not exist is an error that stops `entity new`.
- **Every permission must be granted to a role or listed under `nobody`, or `entity new` stops before it writes a file.**
  Its message has the lines to paste and where they go: to a list somebody already works with. Check the roles
  it names. So a new entity in no context that is granted always needs one line.
- Jobs, event handlers and integration runs run as the role `system`. Declare it under `roles:` and grant it what they do;
  `entity new` stops when one of the three is installed and it is missing. No person may hold it.
- With no `access:` block nothing is granted, so `entity new` stops and prints a whole one.

`codegen project access` prints the table, where each grant comes from (`member ← do_the_work ← context work`), and what a
read also shows. The check is on the entity that is asked for: `invoice.read` shows the account an invoice refers to, and
whatever `api.includes` allows, to a role that has no `account.read`. A create or an update answers with the whole row, so a role that has
one and no `read` is named too, under "Who sees a row by writing it".
`entity new` writes the same to `<generated>/ACCESS.md`, and `<generated>/permissions.ts` (`PERMISSIONS`, `Permission`,
`ROLES`, `Role`, `DEFAULT_ROLE`, `ROLE_GRANTS`), so a permission you mistype in your own code is a compile error.

**Every public method of a generated service starts by asking for its permission**: a 401 with nobody signed in, a 403 that names the
permission when their roles don't grant it. So do the reads it has from the library's bases. Your own method on a subclass asks for
an action the YAML declares; `this.access` is there, typed over your app's permissions:

```ts
export class TaskHandover extends TaskService {
  async reassign(id: string, to: string, tx?: DrizzleTx): Promise<Task> {
    this.access.require('task.reassign');        // the first line; for a read, this.requireRead()
    return this.updateRow(id, { ownerId: to }, tx); // not this.update(…), which asks for task.update as well
  }
}
```

- Override a generated method by calling `super`, or ask yourself: without either it answers anybody, and nothing says so.
- Hold them all in a test: `await assertEveryMethodAsks(new TaskHandover(untouched('tasks')), { reassign: ['id', 'to'], … })`
  (`access/testing`). A method with no row doesn't compile.
- A service that extends nothing of codegen's writes `new Access<Permission>()` (`@shared/access/index` vendored,
  `@pattern-stack/codegen/runtime/access/index` as a package).
- It reads the requester; there is nothing to inject. The generated HTTP layer resolves what it may do for every request, on Nest and
  on Hono; with nobody signed in it is nobody, who holds nothing. A job's
  step, an event's handler and an integration run act as the app itself, with what the role `system` grants. A script says
  who it is: `app.system('access').runAs(systemActor(tenantId), fn)`.
- Work that acts for one person: `app.system('requester').runAs({ principalId, workspaceId }, fn)` with identity, else
  `app.system('access').runAs({ userId, tenantId, roles: ['member'] }, fn)`.
- A socket or message handler of your own on Nest has no requester yet: `access.runAs(await requesterOf(client.request), fn)`
  (`REQUESTER_OF`, `ACCESS`).
- `roles` on the requester: `['member']` is a role, `[]` is somebody with none (nothing granted), and leaving it out says
  the way in names no role, which gives `access.default_role`.
- Never set `grants` yourself, and never check a role by name: name the permission.

## Junctions — `junctions/*.yaml`

The older way to write a many-to-many link, generated by `codegen junction new`, and on its way out: write a new link as
an entity (`links.md`). Use a junction only for what it alone gives today, `attach…` / `detach…` and list methods on
both parents' services.
Its key is composite (the two FKs, plus `role` when `role` is an enum); there is no `id`.
It takes no `on_delete:`: a junction refuses the delete of either of the rows it joins, a delete at the source of a
synced one too. A link written as an entity says what happens (`part_of`, or `on_delete: cascade`).

```yaml
pattern: Junction
between: [opportunity, contact]   # table opportunity_contacts, FKs opportunity_id + contact_id
temporal: true      # default true — started_at, ended_at
sourced: true       # default true — sourced_from, confidence, matched_at
is_primary: true    # default true — is_primary + setPrimary / <plural>SetPrimary
timestamps: true    # default true — created_at, updated_at (stamped on write)
expose_on_parent: { left: true, right: true }   # parent-service fan-out per side
fields:
  role:                           # with choices: the identity enum, NOT NULL, in the key
    type: enum
    choices: [champion, decision_maker, influencer]
  source: { type: string, required: true }        # NOT NULL
  weight: { type: integer, nullable: false, default: 0 }
  meeting_id: { type: uuid, foreign_key: meetings.id, index: true }
```

`fields:` entries are **entity fields**: the same schema, so `required`, `nullable`, `default`,
`foreign_key`, `index`, `timezone`, `choices` and `max_length` mean what they mean in `fields:`
above, and an unknown key is an error (it's `choices:`, not `values:`). `max_length: n` is a
`varchar(n)` column; a junction has no DTOs (`LinkInput` is a TypeScript type, not a Zod schema), so
on a junction the limit is enforced by the database only. Keys that nothing on a junction reads are
refused rather than ignored: `choices_from`, `type: entity_ref`, `unique` (a row is unique by its
composite key), `min` / `max` (a junction has no DTOs, and its CHECK says only that a decimal is a number), `min_length` (no column form) and the
analytics tags (`role` / `agg` / `aggs` / `additivity` / `time`). A field can't be named `id` or
after an endpoint column (`opportunity_id`). A `role` **without** `choices:` is an ordinary
column of its declared type. With `choices:` it's the identity enum and can't be `nullable: true`.

Payload fields are part of the service's `<Junction>LinkInput`, so `attach` (and the parents'
`attach<X>` / `addTo<X>`) can write them. A `required: true` field is a required key, and the
`link` argument becomes required too.

**A link is in scope exactly when both the rows it joins are.** A junction declares no scope and has no tenant
column; it follows its two entities. So a read through a repository, a `with` or `db.query` leaves a link out when
either end is another tenant's, another user's or soft-deleted, and has it again when that end is restored.

**Two reads don't apply this yet:** a semantic query, and an Electric shape of a junction table asked for from Electric itself
and not as a feed through the app. Both see every link in the table, every tenant's included. Don't count on either to keep
tenants apart.

- Reading or writing a link needs what reading its entities needs: a requester (`withRequester`) when one is
  `tenant_scoped` or `user_tracking`.
- A sync (`integrationUpsertOne`, `findByExternalIdProjected`, `deleteByExternalId`) is the exception. It finds both
  rows by external id in the requester's tenant, whoever owns them and soft-deleted or not, so it needs a tenant and no
  user.
- `attach` and `updateLink` to a row the caller can't read answer 422 `foreign_key_violation`, the same as for an id
  that names no row. `detach` still removes a link whose end is soft-deleted.
- A link write is refused inside `withAllTenants()` when an end is tenant-scoped, because a link has no tenant to name.
  Use `withTenantScope(tenantId, fn)`.
- A repository you write yourself on `JunctionIntegrationRepository` must say what its ends are:
  `ends: SCOPES.<table>.ends` in `behaviors`. It doesn't compile without it.

To adopt an existing link table that lacks some base columns, turn them off: `temporal: false`,
`sourced: false`, `is_primary: false`, `timestamps: false`. With `timestamps: false` you may
declare `created_at` / `updated_at` yourself as fields (for example, when the table has only one of them).

## `custom_fields:` — fields a tenant adds, typed

The entity keeps its columns under `fields:`; a custom field is one added while the app runs. Each entity with
`custom_fields:` gets two tables, one row per value in a column of the value's type and one per chosen option, every id a key.
A record's values are under `fields`, in a create, an update and every answer: `custom-fields.md` has the whole of it, and "From `eav:`" there says what to write in place of each older key.

```yaml
# customer.yaml
custom_fields:
  references: [warehouse]          # what a field may point at; `custom_fields: true` when nothing
# field_definition.yaml, one in the project (soft_delete required)
behaviors: [timestamps, soft_delete]
defines_custom_fields: { options: field_option }
# field_option.yaml
relationships:
  field: { type: part_of, target: field_definition, foreign_key: field_id, inverse: options, match: [type] }
```

- Codegen adds `entity_type`, `key`, `type` to the definitions and `key`, `position` to the options: don't declare them.
- No tenant entity involved may say `tenant_scoped: { nullable: true }`: a value carries its row's tenant in its keys. A shared
  entity can't have a tenant's definitions or point at a tenant's entity.
- Where what has custom fields is a tenant's, so are the definitions and their options (`tenant_scoped: true` on both). Shared ones
  must say `generate: { writes: false }`: otherwise any tenant could change everybody's fields, and generating refuses it.
- The value tables are `<entity>_field_values` and `<entity>_field_choices` under `tables.prefix`, **whatever the entity's
  `table:` says**. They are in the schema barrel and nowhere else.
- The entity that holds the options may not have `soft_delete`: an option in use can't be deleted.
- Types: `text`, `number`, `boolean`, `date`, `moment`, `option`, `options`, and the name of each entity in `references:`.
- Postgres only. Not with `eav: true`, `insert_only`, a family or a version.
- A new entity with custom fields, or a new reference, changes a check on the definitions. `drizzle-kit generate` writes it;
  on a database kept by `push`, drop `field_definitions_entity_type_check` and `field_definitions_type_check` by hand first.
  After a bulk load, run `ANALYZE`.

## EAV (custom fields, the older way)

**It is removed in the next release.** Write anything new with `custom_fields:` (above).

Two independent flags:

```yaml
# On a normal entity (e.g. opportunity): opt into custom fields
eav: true
fields:
  user_id: { type: uuid, required: true }   # required: each custom-field value is stamped with the row's owner
```

An `eav: true` entity with writes needs a NOT NULL `user_id`: the one `user_tracking` adds, a field, or a `belongs_to`
whose foreign key it is. A value table declares the column itself, without `user_tracking`. `entity new` refuses one
without it, by name.

When `eav: true`:
- Service gains **paired reads**: `findById` (typed entity) and
  `findByIdWithFields` (entity + merged `fields` bag; a missing row throws
  not-found, LAYER-2); same for `list`.
- `Create*` / `Update*` use cases accept `{ ...core, fields?: Record<string,
  unknown> }` and run a transactional dual-write.
- Controller adds `GET /:id/with-fields` and `GET /with-fields`.
- **Nothing generated writes custom fields over the network.** A create or update body has no `fields`: a request that
  sends one is refused with a 400 that names it, and nothing is saved. Write a route of your own that reads the entity
  through its own service, then saves
  (`docs/CONSUMER-SETUP.md`, "A route that writes custom fields", has it for Nest and for Hono):

  ```ts
  const row = await this.opportunities.get(id); // read as whoever is asking: a row they can't see is a 404
  await this.values.upsertFieldsTransactional('opportunity', row.id, row.userId, fields);
  ```

  **Never call `upsertFieldsTransactional` with an id the app hasn't read for this caller:** it asks for the value table's
  `create` and `update` and nothing about the row, so it saves onto another tenant's or another person's row. A key with no definition is skipped in silence, no `updated` event is recorded, and
  the entity's `updated_at` doesn't move.

```yaml
# On the value-table entity itself (e.g. field_value): mark it AS the EAV store
eav_value_table: true
eav_definition_table: field_definition   # where keys → definition ids resolve
```

`api: false` on this entity, or on `field_definition`, takes away their own routes only: custom fields are still read through the
entity they belong to. To keep them out of a way in, leave that way out of the owner's `expose:`.

**Close it, or give it a tenant, when its custom fields are somebody's.** A value's row doesn't say which user's it is, and only
`tenant_scoped` says which tenant's, so an open value table gives everybody's away: by its routes, tRPC, MCP, the commands table and its feed. `entity new` and `entity validate`
refuse one:

| The entities with custom fields, or the definitions, belong to | Write on the value table |
|---|---|
| nobody: every row is for everybody | nothing |
| a tenant | `tenant_scoped: true`, or close it |
| a user, with a tenant or without | close it. It can't say which user |
| people (`seen_through:`), or a part of one | close it. They are in several tenants, so a tenant on it doesn't help |
| *the definitions have a tenant* | `tenant_scoped: true` as well, closed or open, when a `belongs_to` or `foreign_key:` names the definition: that key holds the tenant |

They belong to one themselves, or through a base or a part's owner. The definitions count with no `eav: true` entity in the project
too. Closed is both lines, because each leaves something open by itself:

```yaml
api: false                      # alone, the commands table still has it
generate: { commands: false }   # alone, its feed still runs
```

On Nest `api: false` alone closes everything generated today. Write the second line all the same: Nest gets a commands table next.

Closing it ends what called the table itself. Reads go through the entity that has the fields; an app that wrote custom fields
through `/field_values` needs a route of its own (above).

Leave it open with a tenant when tenants are meant to see their own value rows directly. The new column is NOT NULL, so an existing table
gets it without that first, then a value for each row, from the entity it belongs to, or from its definition when that entity has
no tenant, and the rest of the migration after. All of it before the new code runs. The table's unique goes from three columns to four, so between the migration and the new code the old code
can't save a custom field, and the entity's own write goes back with it: do the two together, or stop saving custom fields
meanwhile. A script or a sync then has to run in a tenant: with nobody set, or with the tenant set to `null`, a save is refused.
Where custom fields are synced onto an entity every tenant shares, let the definitions be shared too (below) and close the table instead.

**Give the definitions a tenant, or close their writes, when they define a tenant's custom fields.** Left open, every tenant reads,
changes and deletes everybody's. `entity new` and `entity validate` refuse it when an `eav: true` entity, or the value table, belongs to
a tenant, and when the custom fields are a user's, or a person's (`seen_through:`), and the app has tenants (identity's workspaces are some):

| The definitions are | Write on the definition entity (`field_definition`) |
|---|---|
| each tenant's own | `tenant_scoped: true`, on the value table too |
| one set that every tenant shares, on purpose | `generate: { writes: false }`. Only the app's own code changes them, and **every tenant still reads all of them** |
| each person's own | `behaviors: [user_tracking]` already does it |

- `api: false` alone is not enough: the commands table still writes.
- Writes to its base, its kinds and its parts count, because they change definitions too. So does what it is a part of, because deleting that
  deletes them. The message names each entity that lacks the line.
- **`on_delete: cascade` on a `belongs_to` or a role of the definitions still deletes them** when somebody deletes the row they
  point at; `set_null` empties the key. Write `on_delete: restrict`, or close that entity's writes, if that isn't meant. It is refused only
  where the definitions are a tenant's and that row is every tenant's ("What happens when the parent is deleted").
- `tenant_scoped` goes on the base of a family, and on a row and its parts alike.
- On an existing table, give every row its tenant before the new code runs. A definition several tenants use becomes one copy for each, with that
  tenant's values pointed at its copy. The column is NOT NULL, so a migration that leaves a row without a tenant stops.
- In an app where nothing belongs to a tenant, a user's custom fields need nothing here: the definitions describe the fields, and everybody shares them.
- Definitions with `user_tracking` that are a part of a row that isn't one person's: close that row's writes, because deleting it deletes them.

When `eav_value_table: true`:
- The table gets a unique over `(entity_type, entity_id, field_definition_id)`, one current value per owner and field.
  Declare the three columns, each NOT NULL, and not the unique: saying it again is an error. It holds no history.
  With `tenant_scoped`, one per tenant; with `tenant_scoped: { nullable: true }` the rows with no tenant share one.
- It may not be `user_tracking`: a field belongs to the row it describes, not to whoever saved it last. Keep the
  `user_id` field, which says who that was.
- Repository gets `upsertCurrentValues(rows, tx)`, which conflicts on that unique.
- Service gets `upsertFieldsTransactional(...)` and `findMergedByEntity(...)`
  with internal definition-id resolution, and `requireFieldsWrite()`, which asks what a save asks and writes nothing: call it
  first when you save something else before the fields.
- The module auto-imports the definition-table module so DI resolves without
  consumer wiring.

The EAV dual-write is coordinated by the **use case** inside `db.transaction` —
services stay single-domain (see the layer rules in the `entities` L0 skill).

## `queries:` — declarative finders

See `families-and-queries.md` for the full `queries:` block (column finders,
unique, ordered, filtered+paginated search).

## Analytics field tags + `analytics:` — the semantic model

Optional. Tag the fields the semantic layer aggregates and groups by; declare
composite metrics in the entity-level `analytics:` block. Nothing is emitted
unless `generate.semantic: true` in `codegen.config.yaml`.

### Field tags

```yaml
fields:
  amount:
    type: decimal
    role: measure              # measure | dimension
    aggs: [sum, avg, min, max] # allowed aggregations → measures amount.sum, amount.avg, …
    additivity: additive       # REQUIRED on a measure — additive | semi | non

  win_probability:
    type: decimal
    role: measure
    agg: avg                   # a single aggregation → the measure is keyed `win_probability`
    additivity: non

  stage:
    type: enum
    choices: [prospecting, negotiation, closed_won]
    role: dimension            # declared value domain is derived from choices

  closed_at:
    type: datetime
    role: dimension
    time: true                 # the time axis; date / datetime only
```

- **`role`** — `measure` is something you aggregate, `dimension` something you
  group or filter by. The field **is** the measure; aggregation is config on it.
- **`agg` / `aggs`** — one of `count`, `count_distinct`, `sum`, `avg`, `min`,
  `max`. Mutually exclusive, and they key the measure differently: `aggs:`
  produces one measure per entry named `<field>.<agg>`, a single `agg:` produces
  one named `<field>`. That name is what a metric leg references.
- **`additivity`** — required on every measure, because it cannot be inferred
  from the type. `additive` = summable everywhere; `semi` = summable except
  across the time axis (a balance); `non` = never summable (a rate, a
  percentage, an average).
- **`time`** — marks the axis a semi-additive measure may not be summed across.
  Only `date` / `datetime` fields, and never on a measure. Grains (day, month,
  quarter) are chosen at query time, not declared.

The field's semantic type, physical column and whether its value domain is
declared are all derived from what the YAML already says — do not restate them.

### `analytics:` — composite metrics

Three kinds, all naming measures by the keys above. A "simple" metric is not a
kind: it is a measure-tagged field.

```yaml
analytics:
  metrics:
    win_rate:                          # numerator / denominator
      type: ratio
      numerator: won_amount.sum
      denominator: amount.sum
      label: Win rate

    gross_profit:                      # arithmetic over measure legs
      type: derived
      expr:
        op: '-'                        # + - * /
        left:  { ref: revenue.sum }    # { ref } names a measure
        right: { ref: cost.sum }       # { lit: 0.5 } is a numeric weight

    running_pipeline:                  # running total
      type: cumulative
      measure: amount.sum
      order_by: created_at             # a field on the measure's own entity
      partition_by: account_id         # optional — the total restarts per partition
```

The block is an **authoring home, not a scope**: the catalog is one flat
namespace across the whole domain, so a metric may name legs that live on
another entity. In exchange, measure keys and metric names must be unique across
every entity — `codegen entity new` and `codegen entity validate` both refuse a
duplicate or an unresolvable leg.

### What gets emitted

With `generate.semantic: true`, `codegen entity new` writes
`<paths.generated>/semantic/`:

- `model.ts` — `buildAggregateModel()`, returning the registry (tables, keys,
  columns, relationships, searchable columns), the per-field analytics tags, the
  Drizzle table + column references, and the composite catalog. It doesn't
  list `provider`, `provider_metadata`, a `match:` copy or an encrypted column;
  a measure declared on one is left out with a warning.
- `index.ts` — the barrel; it also re-exports the model's types.

Both files import their types from `@pattern-stack/query-surface`, so a project
with `generate.semantic: true` installs it (an optional peer of
`@pattern-stack/codegen`, `^0.3.1`). Without it the generated tree fails to
compile with `Cannot find module '@pattern-stack/query-surface'`.

Everything in it is **declared** from your YAML. Two consequences worth knowing:

- **Atomic measures are derived, not written out.** `buildAggregateModel()`
  builds its catalog by calling the semantic layer's own `measuresFromRegistry`
  over the `role: measure` tags and adding your `ratio` / `derived` /
  `cumulative` entries over it. So a query can name either kind —
  `{ ref: 'amount.sum' }` or `{ ref: 'win_rate' }` — and the key rule has one
  owner, the package.
- **Registry keys are your entity names** (singular snake), junctions are keyed
  by `<a>_<b>`, and relationship keys are your YAML relationship names verbatim.
  Those are the names a query uses.
