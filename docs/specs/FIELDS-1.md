# FIELDS-1: typed custom fields, the tables

Slice 1 of 4: **nothing reads or writes a value yet.** This slice is the YAML, the tables, the refusals and the tests on Postgres.

## The problem

A field the app knows is a column, under `fields:`. A custom field is one a tenant adds while the app runs. `eav:` keeps their
values as JSON in one table that nothing ties to the record, the field or the tenant. Here every id is a key, a value is in a
column of its own type, and Postgres refuses what doesn't fit.

## The YAML

```yaml
# customer.yaml
entity: { name: customer, plural: customers }
tenant_scoped: true
fields: { tenant_id: { type: uuid, required: true }, name: { type: string, required: true } }
custom_fields:
  references: [warehouse]          # what a custom field may point at; `custom_fields: true` when nothing
---
# field_definition.yaml: the app's own entity, with whatever else it wants on it
behaviors: [timestamps, soft_delete]
defines_custom_fields: { options: field_option }
---
# field_option.yaml
relationships:
  field: { type: part_of, target: field_definition, foreign_key: field_id, inverse: options, match: [type] }
```

## The tables

`src/derived/tables/custom-fields.ts` owns every fact; the pair's renderer (`src/targets/drizzle/postgres/custom-fields.ts`)
writes `<module>/customer.custom-fields.ts`, which the schema barrel exports. The exact file for the example is
`src/__tests__/_custom-fields.customer.txt`.

The two tables are **facts, not entities of the set**: an entity gets an `id`, routes, commands and a feed unless every reader
skips it, and one that forgot would give everybody's values away.

- `customer_field_values`: one row per value, primary key `(customer_id, field_id, tenant_id)`; `entity_type`, `type`, the tenant, and one
  nullable column per type (`text_value`, `number_value`, `boolean_value`, `date_value`, `moment_value`, `option_value`, one
  `<reference>_value` per reference). A check per column: the column is set exactly when `type` is its type. Text is not
  empty, a number is finite, a date and a moment are finite.
- `customer_field_choices`: one row per chosen option, primary key `(customer_id, field_id, option_id, tenant_id)`; `type = 'options'`.
- The tenant ends both primary keys (where the owner has one). A record has one tenant, so it is still one value per field. Without
  it, another tenant's `insert … on conflict (customer_id, field_id) do update` found the row and wrote over it, and no key was asked.
  With it, the upsert names the tenant, finds no row, and the record's key refuses the insert.
- Keys: to the record (cascade), to the definition on `(id, entity_type, type, tenant)`, to the option on
  `(id, field_id, tenant)`, to a referenced row (cascade). The tenant is in a key exactly when both ends have one.
- Names start with the table's. One over 63 bytes becomes its first 54 bytes, `_` and 8 hex of the sha256 of the whole.
- Value tables are `<entity>_field_values` under `tables.prefix`, whatever the entity's own `table:` says.
- No hash in a check's name: with one, `drizzle-kit` asks "rename or create" and stops where nobody can answer.

The two entities get columns added after their own, in the set, by `withCustomFieldColumns`, which every loader of a set calls:
`field_definition` gets `entity_type`, `key`, `type`; `field_option` gets `key`, `position` (its `type` comes from `match:`).
Uniques and checks on them hold the keys' targets, one key per field and per option, and which types an entity's fields may be.
Every entity a key points at gets `unique(id, tenant)`.

`position` is NOT NULL, and a create may leave it out: the option goes after the field's last one, and a definition created
with its options numbers them in the order they are listed. A given `position` is stored as given. The repository numbers
the rows (`behaviors.numbered`) in the write's transaction: it locks the definitions (`FOR NO KEY UPDATE`), and only then
reads each field's highest position. One statement would not do, because two creates at once would each read what was there
before the other. So two creates for one field go one after the other, and a row that only points at the field does not
wait. An upsert numbers each row that names no position, and a row that is there keeps its own. Sync writes
(`integrationUpsert*`) don't number: they must give one.

`soft_delete` on the definitions is required: a field in use can't be deleted, so it is how one is retired.

## Indexes

A value is in the primary key and in one more, never in two. Measured with 100,000 values and 25,000 choices, 5 tenants.

| Index | Why |
|---|---|
| primary key `(customer_id, field_id, tenant_id)` | all custom values of 50 records: 0.9 ms; serves the owner's key on delete |
| `(field_id, <column>, customer_id) where <column> is not null`, for text (`left(text_value, 100)`), number, boolean, date, moment | field X has value Y: 0.14 ms against 5.5 ms without |
| `(option_value, customer_id)`; choices `(option_id, customer_id)` | an option belongs to one field; serves the key when it is deleted |
| `(<reference>_value, field_id, customer_id)` | two fields may point at one entity; serves the key on delete: 0.2 ms against 6 ms |

None on the tenant or `field_id` alone, so a definition deleted in SQL, or one whose `entityType` or `type` changes,
makes Postgres read both value tables whole. The generated delete is a soft one and doesn't.
No `CREATE STATISTICS`: by the option alone Postgres's estimate is good.

## What changes for an app without the keys

A field's `example:` now reaches its create, update and output DTO (the new columns need theirs), so those files change for any
entity with one; every version's output DTO shows a `liveUntil` later than its `liveFrom`. No table or column changes.

## Refusals

One file (`customFieldIssues`): `eav: true` with `custom_fields:`; a type's name or a repeat in `references:`; a field,
relationship or role called `fields`; definitions without `soft_delete`, with `user_tracking` or in a family; an added column
declared, or named by a `foreign_key:` or a role's `column:`; a family member or `insert_only` with custom fields.

Over the set (`validateCustomFields`, which `entity new` and `entity validate` both call): no definitions, two, or definitions
with no user; a missing options entity or reference; an option not tied by `part_of` with `match: [type]`, or declaring `key`,
`position` or `type`, or naming one by a `foreign_key:` or a role's `column:`; a shared entity with a tenant's definitions or reference; a tenant column that can be empty; an entity
called `<owner>_field_value` or `_field_choice`, with one of the two tables' exports as its `plural:`, or with a class name
that one of the file's types has (`<Owner>FieldValueInsert`); a part's `inverse: fields` on an owner; an entity whose record column would equal another column of the two tables
(`field`, `option`, or the tenant column without `_id`). Under a version: refused. The same SQL table is a collision.

**Definitions that any tenant can change** (`custom_fields_open_definition_entity`): EAV-2's rule (`EAV-2.md`), through the same
functions. What the definitions serve is every entity with `custom_fields:`; their options are reached as their part. Refused:
something served is a tenant's (or a person's, in an app with tenants), the definitions or their options aren't, and a way in writes
or removes them. The ways out are `tenant_scoped: true` on each entity the message names, or `generate: { writes: false }` on each that
is open: then every tenant reads one set, which only the app's own code changes.

SQLite: `entity new` refuses (the checks and partial indexes hold the rules). `entity validate` does not read the target.

## Tests

`schema/custom-fields`, `schema/custom-fields-loaders`, `parser/custom-fields-set`, `parser/open-definitions`, `backend/custom-field-tables` (the generated
file byte for byte), `cli/custom-field-tables-refusal`, and `test/scaffold/tests/custom-field-tables.test.ts`, where Postgres
refuses each wrong row by SQLSTATE and constraint name, for two tenants.

## What the write path (slice 2) must decide

- A write or a delete by the ids alone reaches another tenant's row, whatever the primary key: it names the tenant too.
- A number or an option's key of thousands of characters is refused by its index with 54000, which is no constraint error (it
  would be a 500): the write checks the length. A long text is taken; its index holds the first 100 characters.
- A retired field still takes new values.

## Left out

Writing and reading values, `fields` in a body or an answer, the relations manifest and scopes (so nothing reads the tables
through `db.query`), filters, sync, feeds, MCP, moving `eav:` values, removing `eav`. Until the
write path exists a body with `fields` for such an entity is a 400 that names it.
