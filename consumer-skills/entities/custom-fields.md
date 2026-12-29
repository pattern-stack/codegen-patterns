<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Custom fields

Fields a tenant adds while the app runs: a tag, a stage, a budget. Every value is in a typed column with a key to its field, its
option and its tenant. There is no JSON column.

**Use one when people of the app decide what the field is.** A field every tenant has and your code reads by name is a column:
put it under `fields:`.

**A tag is a custom field of type `options`**, so it needs no table of tags and no link table. If a tag has data of its own (an owner, a
description page), make it an entity and link it (`links.md`).

## Set it up

Three files, in a project whose tenant column is `workspace_id` (`tenancy: { column: workspace_id }` in `codegen.config.yaml`; identity sets
it). With another one, declare that. `examples/custom-fields` in the package's repository is a whole project with them, on Hono.

```yaml
# purchase.yaml: what has custom fields
entity: { name: purchase, plural: purchases }
tenant_scoped: true
custom_fields: true                      # or { references: [warehouse] }: entities a field may point at
fields:
  workspace_id: { type: uuid, required: true }
  shop: { type: string, required: true }
```

```yaml
# field_definition.yaml: the fields themselves. One in the project, for all entities with custom fields
entity: { name: field_definition, plural: field_definitions }
tenant_scoped: true
behaviors: [timestamps, soft_delete]     # soft_delete is required: it is how a field is retired
defines_custom_fields: { options: field_option }
fields:
  workspace_id: { type: uuid, required: true }
  label: { type: string, required: true }
```

```yaml
# field_option.yaml: the options of a choice. No soft_delete here
entity: { name: field_option, plural: field_options }
tenant_scoped: true
relationships:
  field: { type: part_of, target: field_definition, foreign_key: field_id, inverse: options, match: [type] }
fields:
  workspace_id: { type: uuid, required: true }
  label: { type: string, required: true }
```

Codegen adds `entity_type`, `key` and `type` to the first, `key` and `position` to the second. Don't declare them. Then
`codegen entity new --all`, and a migration.

**The definitions are each tenant's own,** as above. If what has custom fields belongs to a tenant and the definitions or their options
don't, generating stops while a way in writes or deletes them: any tenant could change everybody's fields. To share one set among all
tenants on purpose, write `generate: { writes: false }` on both: then only the app's own code changes it, and every tenant reads all of it.

An entity with custom fields that is a live feed needs `behaviors: [timestamps]`, or `sync: api`: without the timestamps a save of a field changes nothing in its row, so generating refuses it.
Its live rows have the same `fields` as a REST answer: the server puts them in, and there is nothing to set up.

## Define a field

A field and its options are rows of those two entities, made through their own routes, tools or services.

```
POST /field_definitions  { "entityType": "purchase", "key": "budget", "label": "Budget", "type": "number" }
POST /field_definitions  { "entityType": "purchase", "key": "tags", "label": "Tags", "type": "options" }
POST /field_options      { "fieldId": "<the id of tags>", "key": "food", "label": "Food" }
```

An option goes after the field's last one when you leave `position` out; give one to put it elsewhere.

## Values

`fields` is in the body of a create and an update, and in every answer, a list's rows too. The same over tRPC and MCP.

```
POST  /purchases       { "shop": "Corner Bakery", "fields": { "budget": "1200.50", "tags": ["food"] } }
PATCH /purchases/<id>  { "fields": { "budget": null } }      clears budget, leaves tags
GET   /purchases/<id>  → { "shop": …, "fields": { "tags": ["food"] } }
```

| `type` | Send | Get back |
|---|---|---|
| `text` | text, 10,000 characters at most | the same |
| `number` | `"1200.50"`, or a JSON number of 15 digits at most (send an amount as text) | text, `"1200.50"`: don't do sums on it as a float |
| `boolean` | `true` or `false` | the same |
| `date` | `"2027-03-12"` | the same |
| `moment` | `"2027-03-12T09:30:00+02:00"`, always with its zone; the seconds may be left out | in UTC, to the millisecond, `"2027-03-12T07:30:00.000Z"` |
| `option` | the option's `key` | the same |
| `options` | a list of keys, each once, 100 at most | the list, by `position` |
| an entity in `references:` | the id of one the caller can read, not deleted | the same |

- **A field with no value is not in the answer.** `fields` is always there, `{}` at least. Read `purchase.fields.budget`, and expect `undefined`.
- **`null`, `""` and `[]` clear a field.** A key you leave out stays as it is.
- **A list of options is replaced whole.** To add a tag, send the ones there are and the new one.
- **An unknown option is refused by name; it is not made.** Make a new tag first, with `POST /field_options` and the field's `id` from `custom-fields`. Offer that
  to the person, rather than make it unasked.
- **A row deleted for good takes the references to it along,** and no event on the records that had them says so: only the row's own `deleted` does. Whoever
  may delete the row does this to records they can't see too. With `soft_delete` on its entity the values stay.
- At most 200 custom fields in one request. A record with more is saved in several.

In code, through the entity's own service. Never write the two value tables yourself: the service checks each value and records the events.

```ts
const saved = await purchases.create({ shop: 'Corner Bakery', fields: { tags: ['food'] } });
await purchases.update(saved.id, { fields: { budget: '12.00' } });
const whole = await purchases.get(saved.id);                                    // whole.fields
const row = await purchases.findById(saved.id, { extras: PurchaseFields });     // row.fields; without `extras` the plain row
```

`upsertByNaturalKey` takes no `fields`: save them with an update after it.

## On a screen

The rows of the generated browser code have `fields`, from a hook, a live feed, a graph or nested in an owner:

```ts
const budget = usePurchase(id).data?.fields.budget;          // string | boolean | string[] | undefined
const tags = usePurchaseGraph(id, { lines: true }).data?.lines[0]?.fields.tags;
await useUpdatePurchase().mutateAsync({ id, data: { fields: { budget: '12.00' } } });
```

- **A key is not checked by the compiler:** the workspace defines it. A field with no value is `undefined`.
- **A reference has no `fields`.** Read the record itself.
- **A declared `shapes.summary` that leaves out `fields`** gives list rows without them, and a REST entity's hooks too: ask `purchaseApi.get(id)`.

## Which fields are there

`GET /purchases/custom-fields`, tRPC `purchases.customFields`, and `customFields()` on the service. Draw a form from it. Over MCP
`describe_entities` has them, for the entity you ask about.

```json
[{ "id": "…", "key": "tags", "label": "Tags", "type": "options", "options": [{ "id": "…", "key": "food", "label": "Food" }] }]
```

In the generated browser code each entity with custom fields and a list route has a hook for a form:

```ts
const { data: fields } = usePurchaseCustomFields();   // CustomFieldDefinition[], in the form's order
```

A page that is open hears of a change within about 20 seconds through a live feed of the entity, and the hook shows it. A new option or label changes no row.
Another change (a key, a retired or restored field, another order) has the feed read its rows anew, without an empty list in between. An entity with no REST
routes has no hook, and every change reads its feed anew. An entity over REST only hears of nothing by itself: the hook keeps what it read for the session, so call its `refetch()`.

The REST answer has a header, `fields-version`: it changes when the fields or their options do, and a live feed of the entity says the same one. MCP leaves out an option's `id`.

Inside `withAllTenants()` it throws: one key is another field in each tenant. Name one with `withTenantScope(tenantId, fn)`.

## Filter and sort

An entity with custom fields has a search, whether or not its YAML declares one; `queries: - name: search` adds columns to it. Every live field is a filter,
and every one but an `options` field is a sort.

```
GET /purchases/search?fields.tags=food&fields.tags=travel&shop=Corner%20Bakery&sort_by=fields.budget&sort_order=asc
GET /purchases?sort_by=fields.budget                                                the list sorts too; it takes no filter
```

| | REST | tRPC, MCP, a command |
|---|---|---|
| Filter | `fields.stage=won` | `fields: { stage: 'won' }` |
| Several options, all of them | `fields.tags=food&fields.tags=travel` | `fields: { tags: ['food', 'travel'] }` |
| Over 100 | `fields.budget.over=100` | `fields: { budget: { over: '100' } }` |
| In March | `fields.boughtOn.from=2027-03-01&fields.boughtOn.to=2027-03-31` | `fields: { boughtOn: { from: '2027-03-01', to: '2027-03-31' } }` |
| Sort | `sort_by=fields.budget` | `sort_by: 'fields.budget'` |

tRPC: `purchases.search` and `purchases.list`. MCP: `find_records` with `filters: { fields: { … } }` and `sort_by`. In code, through the service:

```ts
const page = await purchases.search({ fields: { tags: ['food'] }, sort_by: 'fields.budget', sort_order: 'asc', page: 1, pageSize: 20 });
page.items;                                                                    // and page.total: all that match
```

- **A filter is an exact match** or a range: there is no "contains". Filters on different fields and columns must all hold.
- **A range:** `from` and `to` include the value, `over` and `under` leave it out. A `number`, a `date` and a `moment` take one, and so does a column of
  such a type (`families-and-queries.md`). A moment needs its
  offset, a day alone is refused: "in March" is `from=2027-03-01T00:00:00-05:00&under=2027-04-01T00:00:00-04:00`. A record without the field is in no
  range. A range that can hold nothing (`from=200&to=100`) finds no records.
- **Records without the field come last,** in both directions. An `option` sorts by its `position`.
- **A search matches at most 20 values,** each option in a list and each end of a range being one.
- **A 400 by name:** an unknown key, a value that doesn't fit, an empty one, `fields[stage]`, a sort by an unknown field or by an `options` field. So is a
  filter by another tenant's key, option or row, by a deleted row and by one that is private to somebody else: all in the words for one that isn't there.
  And a range on a type without an order, an empty one, `from` with `over`, `to` with `under`, any other word, and a value and a range on one field.
  The role's `read` on the row's own entity isn't asked for, as it isn't in a write.
- **It asks for the record's `read`.** Inside `withAllTenants()` it throws.
- **Speed:** with 90,000 records in a tenant, a tag's filter takes 6 to 38 ms. A sort by a custom field reads the value of every record that
  passes the filter: all 90,000 take 0.7 s by a number and 1 to 2 s by an option, so filter first.

## When it is refused

- **400**, with `issues`: each has the path `fields.<key>` and what the field takes. All that is wrong comes at once, and nothing is saved. A
  reference to a row that isn't there, or is another tenant's, is one of these.
- **409 `custom_field_changed`**: somebody changed the field while you saved. Send it again.

## Changing a field

| | |
|---|---|
| Its label or position | any time |
| Its key | any time. Whoever sends the old one gets a 400 |
| Its type | only while no record has a value and it has no options: 409. So **start a tag field as `options`**, not `option` |
| Its entity (`entityType`) | only while no record has a value: 409. It then leaves the one entity and shows on the other |
| Retire it: delete the definition | **This hides the field's values on every record, and no screen or route brings them back, so ask before you delete.** It takes no value either. The values are kept, and `FieldDefinitionRepository.restore(id)` in your own code brings them back. That fails while a newer field has its key |
| Delete an option | only when no record has it: 409 |

## Who may

Reading and writing values asks for the record's own permission and no other: `purchase.read`, `.create`, `.update`. Whoever may read a purchase
sees the names and options of its fields, the id of every row its references point at, readable or not, and with `?include=purchase` on another entity its `fields` too, as
its columns. Defining a field is `field_definition.create`; adding an option, a new tag, is
`field_definition.update`, since an option is a part of its field. **To let everybody in a household make tags, grant their role this,** in
`codegen.config.yaml`. It lets them do everything the table above says to a field and its options, but not make a field or retire one: rename a tag for everybody, change a key, delete an
option nobody uses. It also lets them move a field that no record has a value in to another entity:

```yaml
access:
  grant_sets:
    make_tags:
      about: Add, rename and delete tags and other options, and change a field.
      grants:
        - { entity: field_definition, actions: [read, update] }
  roles:
    member: { about: Does the work., grants: [do_the_work, make_tags] }
```

## Events

`purchase.created` holds `fields`. An update records `purchase.field_changed` for each one that changed, with `fieldName: "fields.budget"`.

## Not yet

- **No "contains".**
- **A sync doesn't save them,** and leaves the values people saved as they are.
- Postgres only. Not together with `eav: true` on one entity, `insert_only`, a family (`inherits:`) or a version.

## From `eav:`

**`eav:` is removed in the next release.** Until then it works as it did, and `entity new` says in one line which entities use it. Start nothing new with it.

| With `eav:` | In its place |
|---|---|
| `eav: true` on the record | `custom_fields: true`, or `{ references: [...] }` when a field points at a record |
| `eav_value_table: true`, `eav_definition_table:` on `field_value` | nothing: codegen makes the value tables, so `field_value.yaml` goes |
| `entity_type`, `key` and the type as fields of `field_definition` | `defines_custom_fields: { options: field_option }`, which adds them |
| choices in a JSON column | `field_option`, an entity with a row for each choice |
| `GET /<plural>/with-fields`, `GET /<plural>/:id/with-fields` | the record's own answers hold `fields` |
| `FieldValueService.upsertFieldsTransactional` in your own code | the record's create and update take `fields` |
| `user_id` on the record, and on each value | not needed. Who saved a value last isn't kept: the event on the record says what changed |
| a JSON value | a column of the record, or a part of it (`part_of`) |

**Wait with an app that has values already, or that syncs them:** the next release has the SQL that moves the values, and a sync saves the new kind from then.
