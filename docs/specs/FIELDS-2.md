# FIELDS-2: custom field values, written, read, searched and synced

**Status:** steps 1 and 2 built, step 3 specified · **Builds on:** FIELDS-1 (the tables), ACCESS-2c-2 (services ask for permissions), LAYER-3b (a
service's writes), HTTP-1 (a request's keys), SHAPES-1, CURSOR-1 (the runner), SYNC-4 (rows that follow other rows), CURSOR-2 (step 3 brings the part of it that a sync needs)

FIELDS-1 made the tables: one row per value, in a column of its own type, held to its record, its field and its tenant by keys.
Nothing uses them. This is the rest, in three steps, each a branch on the one below:

1. **Write and read:** `fields` in a create, an update and every answer, on REST, tRPC and MCP, on Nest and Hono.
2. **Filter and sort** by columns and custom fields in one request.
3. **Sync and live feeds.**

```
POST /purchases   { "shop": "Corner Bakery", "fields": { "budget": "1200.50", "stage": "won", "tags": ["food", "travel"], "paid": "2027-03-12" } }
GET  /purchases/search?shop=Corner%20Bakery&fields.tags=food&sort_by=fields.budget
```

## Step 1: write and read

### What a value is

One table, a row for each type (`runtime/base-classes/custom-field-values.ts`; a test holds it to `CUSTOM_FIELD_TYPES`):

| `type` | Takes | In a query string | Answers | At most |
|---|---|---|---|---|
| `text` | text with no zero byte and no half of a surrogate pair | the same | the text | 10,000 characters |
| `number` | a decimal as text, `"1200.50"`, or a JSON number | the text | text, as decimal columns are | 100 digits; a JSON number 15 that count |
| `boolean` | `true`, `false` | `true`, `false` | the same | |
| `date` | a day that exists, `2027-03-12` | the same | the same | years 0001 to 9999 |
| `moment` | a moment with its offset, `2027-03-12T09:30:00Z`; in process a `Date` too | the same | the same instant in UTC, with milliseconds | the same years |
| `option` | an option's key | the key | its key | |
| `options` | a list of keys, each once | a key, or the parameter repeated | the keys, by `position`, then key | 100 |
| an entity in `references:` | the id of one | the id | the id | |

- **Empty is no row.** `null`, `""` and `[]` clear a field. An answer leaves a field with no value out: `fields` is `{}` for a record with
  none. It is always there, so a reader needs no check.
- **A decimal is what a column's is** (`readDecimal`, `runtime/http/request.ts`, NUM-1): digits with a minus, a point and an exponent at most,
  no space, no `1_000`. A JSON number with more than 15 significant digits is refused: `JSON.parse` has rounded it before we see it. Its text is
  taken. The column is `numeric`, so `1e-7` comes back as `0.0000001`.
- **At most 200 custom fields in one request:** each is a parameter of the look-up, and Postgres has a limit on those.
- **The look-up asks only for what could be a key:** a text Postgres can't take, or a list longer than a field takes, names nothing, and is then refused by its type or as unknown.
  Before that, a zero byte or 65,600 texts in one list ended in the driver's error (found by the attack on `b4c0f5b8f`).
- In process, a field sent as `undefined` is left out, as a column is.
- An option's `key` gets a `max_length` of 255, as a field's has 63: an index refuses a key of thousands of characters, and that was a 500.

### The write

`create` and `update` take `fields: { <key>: <value> }`. A key that isn't sent is left as it is.

```ts
await purchases.create({ shop: 'Corner Bakery', fields: { budget: '1200.50', tags: ['food'] } });
await purchases.update(id, { fields: { budget: null } });       // clears one, leaves the rest
```

The record's own repository writes them. All statements on the two tables are in one runtime class, `CustomFieldStore`, which the
generated repository builds from its two tables and the definitions' and options' tables. In the write's one transaction:

1. **An update finds and locks its row first.** One that isn't there is a 404, whatever else is wrong with the request.
2. **The keys are looked up,** with the options named and the rows referred to, on the same connection: live definitions of this entity **in the
   record's own tenant**, not the caller's. So a create inside `withAllTenants()` is right too. Then every value is checked. All that is wrong
   is told at once, and nothing has been written yet.
3. **The row.** An update that sends only `fields` still sets `updated_at`, where there is one.
4. **The values:** one upsert, one delete for what was cleared, and for `options` a delete of the choices gone and an insert of the new
   ones. Each names the tenant, not the ids alone.
5. **The answer's `fields`,** read back once. A create that sent none has none, and reads nothing.
6. **The events,** last (`BaseService`).

The row comes before its values so that two writers of one record wait for each other on it. The other way round they deadlock on
the values (32 of 40, measured for the older storage).

**What an update asks for, and what it does:**

| Sent | Read | Written, recorded | Answers |
|---|---|---|---|
| nothing, or `fields: {}` | the row, its `fields` | nothing (HTTP-1) | the row with its `fields` |
| columns only | the row's `fields` once | the row; its columns' events, none about `fields` | the same |
| `fields` | its `fields` before and after | the row's `updated_at`, the values; an event for each that changed | the same |

**What is refused:**

| The request | Answer |
|---|---|
| a key nobody defined, or whose field was retired | 400, `fields.<key>`: there is no such custom field |
| a value of the wrong type or too long, one option twice | 400, `fields.<key>`: what it takes. The value is not repeated |
| an option that isn't there | 400, `fields.<key>`: names the option, and what to add to have it, so an agent can offer to make the tag |
| a reference to a row that isn't there, that is another tenant's, that is deleted, or that the caller can't read (somebody's private one) | 400, `fields.<key>`: the same words for all four, or the answer would say that a hidden row exists. The look-up asks the target's whole scope, from the relations manifest (`SCOPES.<table>`). **A value the record has already passes,** so a form can send the whole record back after its row was deleted |
| the field's type changed, or the option or the row was deleted, between step 2 and step 4 (a save Postgres ended because it and such a delete waited for each other is `try_again`: RETRY-1) | 409 `custom_field_changed`: send it again. It names no constraint, no table and no key of another field |

The 400 is the body a wrong column value gets (`validationErrorBody`: `issues`, each with its `path`), so a form shows both the same way. A new
error carries it, `InvalidInputError` (`runtime/validation-error.ts`), with its row in `known-errors.ts`, so both targets send it and a command refuses with
`invalid-input`. Keys are looked up as own keys, so `constructor` is unknown like any other. (`__proto__` in a body is dropped by Zod before anything can
refuse it; no field can have that key. In process it is refused.)

A `belongs_to` answers a missing row with a 422 from its key. A custom field is looked up anyway, and two fields may share one column, so the
key couldn't say which was wrong.

**Events.** `purchase.created` holds `fields`. An update that sends `fields` records `purchase.field_changed` for each one that
changed, as `fields.budget`, from and to, beside the columns'. They are compared key by key, never as one field called `fields`.

**What takes no `fields`:** `upsertByNaturalKey` (`fields?: never` in its input, and in process it throws) and the batch upsert, which refuses a key
that is no column. Dropping them in silence would lose them.

### The read

**One expression,** generated beside the two tables: a correlated subquery that builds the object, handed to Drizzle as `extras: { fields: … }`. It
is Drizzle's own key, at the root and inside a `with`, so a page stays one statement and the type of the result follows. A number is
cast to text inside it, so no digit is lost, and a moment is printed in UTC there, or the session's zone would show. The definition is joined
live, so a retired field disappears from answers, and comes back with its values when it is restored.

- **Every answer holds them:** `detailed`, `summary` and `asPart` ask for them, and a record reached by `?include=` is a whole one, so it does too; a
  create and an update answer with them. There is no `/with-fields` route beside the ordinary one. A declared `shapes.summary` holds them when it lists `fields`.
- `reference` never does. A plain in-process read (`findById(id)`) is the plain row, as for parts.

**What it costs,** measured through the generated service on Postgres 16: 100,000 purchases of 5 tenants, ten fields each, two choices in one of them.

| A page of | Without | With ten fields | Answer |
|---|---|---|---|
| 50 | 3.0 ms | 6.1 ms | 8 kB, then 16 kB |
| 200 | 3.5 ms | 13.3 ms | 31 kB, then 65 kB |

Two statements both ways: the page and its count.

### Who may

**What the record's own operation asks, and no other:** `purchase.create`, `.update`, `.read`; for a part, its owner's. Defining a field is
`field_definition.create`, through the app's own entity. An option is a part of its field, so adding one, a new tag for instance, asks for
`field_definition.update`.

Whoever may read a record also sees its fields' names, labels and options without `field_definition.read`. `codegen project access` prints that under what a
read also shows. A role that may create and not read can save `fields`, and can't list them.

### What fields there are

`purchase custom-fields`: a command, `GET /purchases/custom-fields`, the tRPC procedure `purchases.customFields`. It asks for
`purchase.read`, so a form can be drawn by somebody who may not see the definitions' own routes. It answers with the tenant's live fields:

```json
[{ "id": "…", "key": "stage", "label": "Stage", "type": "option", "options": [{ "id": "…", "key": "won", "label": "Won" }] }]
```

**Inside `withAllTenants()` it is refused,** naming `withTenantScope`: one key is another field in each tenant.

`id` is the definition's, which a new option names. An option's `id` tells one that was deleted and made again under its key from the one before it. `label` is there when the app's two entities have a text field of that name. MCP's `describe_entities` for one entity calls it and
shows the same list under `custom_fields`. When it is refused (no `read`, no workspace named) the description comes without the list, and says why. `create_record`,
`update_record` and `get_record` hold `fields` by themselves.

### When a definition changes

| | |
|---|---|
| **Its label, position, anything of the app's** | touches no value |
| **Its key** | touches no value; callers use the new key from then on |
| **Its type, or its entity** | 409 `still_referenced` while it has values: Postgres refuses it. Retired values count. Nothing is converted. The definition's repository turns the refusal into words (`explainTypeChange`): make a new field, and a tag's starts as `options`. Or convert with SQL of the app's own. **A choice with options is held by them too,** so it can't become a multiple choice, even with no value: a tag starts as `options` |
| **It is retired** (a soft delete) | its key is unknown to writes and filters, and out of answers. Its values stay |
| **It is restored** | they are back; 409 when a newer field has the key |
| **An option in use is deleted** | 409 `still_referenced`. So the entity that holds the options may not have `soft_delete`: refused when it generates |
| **A row a reference points at is deleted for good** | the values that point at it go too (FIELDS-1's key cascades), other people's records' too, and no event on those records says so. With a soft delete they stay |

One race is left: a field retired while a value is being saved may keep that value, unseen. Holding it off would lock the definition
on every write of every record.

## Step 2: filter and sort

**An entity with custom fields has a search,** `GET /purchases/search`, whether or not its YAML declares one; the YAML's `queries: - name:
search` adds columns to it. Every live custom field is a filter. Their columns are indexed already (FIELDS-1), and every answer
holds them, which are the two reasons a column has to be declared.

| | REST | tRPC, MCP, a command |
|---|---|---|
| Filter | `fields.stage=won` | `fields: { stage: 'won' }` |
| Several choices, all of them | `fields.tags=food&fields.tags=travel` | `fields: { tags: ['food', 'travel'] }` |
| Sort, on the list too | `sort_by=fields.budget` | the same |

- A filter is an exact match, as a column's is, or a range (Step 2b). An unknown key, a wrong value and an empty one are 400s, as in a write. A query string is text, so
  each type says how it is read from one (the table above).
- **A filter by a row the caller can't read is a 400,** in the words for an id that names none, as in a write. An empty page would tell the two apart: it
  would find the record that names the hidden row. So a filter by a row deleted since is a 400 too.
- **A search matches at most 20 values,** each option in a list being one; more is a 400. Each is a condition of its own, and the time Postgres takes to plan
  them grows with their square: 20 took a fifth of a second on a busy machine, 50 took one and a half, 100 took three.
- **One function folds the query's `fields.<key>` into `fields: { <key> }`** (`runtime/http/query-fields.ts`), before the strict schema, on Nest and Hono. It refuses
  `fields[stage]`, which Express would nest and Hono wouldn't. The API document lists `fields.{key}` in words: a tenant's keys aren't known to it.
- **`sort_by=fields.<key>` is taken apart before a column's name is turned to camelCase,** so `fields.due_date` stays that key. `SortTerm` gets a second
  form, a custom field with its value's column, and MCP's `find_records` lets it through.
- **Inside `withAllTenants()` a filter and a sort by a custom field are refused,** as the list of fields is. Reading records there is not.
- **Keys are looked up first,** then the page is one statement and its count another, as today. Each filter is an `EXISTS` on the value's own
  column, written as its index is, with its tenant. Text compares its first 100 characters and then the whole.
- **Records without the field come last, in both directions.** A column's empty values come first in `desc`, and MCP's text says both. An option sorts by its `position`. `options` can't be sorted by: a 400.
- The record's id breaks ties, so pages don't overlap.

Measured (Postgres, 100,000 records of 5 tenants; the whole `search` call, median of 5):

| | tenant of 90,000 | tenant of 2,500 |
|---|---|---|
| a tag on 1 record in 10: page 1, last page | 27, 38 ms | 7, 6 ms |
| a tag on 1 in 1,000 | 6 ms | 3 ms |
| a tag and a column (no index on the column) | 23, 31 ms | 4 ms |
| two tags | 19, 16 ms | 5 ms |
| a text, an option, a number | 4, 21, 6 ms | 5, 7, 3 ms |
| a tag, sorted by a number | 57, 60 ms | 8 ms |
| sorted by a number, nothing filtered | 732, 717 ms | 14, 17 ms |
| sorted by an option, nothing filtered | 970, 1,170 ms | 43, 35 ms |
| sorted by a column without an index, for comparison | 59, 132 ms | 17, 16 ms |

Tag filters use `<entity>_field_choices_option_id_idx`, except where a tag is on half the records, when Postgres reads the table. The last two sorts by a
custom field read a value for each record of the tenant, so they grow with it.

## Step 2b: ranges

The words, what is refused and how a client learns of it are a column's too: `RANGE-1.md`. For a custom field:

- **Each type's row says how it is matched** (`custom-field-values.ts`): its exact match, and whether it has an order. `number`, `date` and `moment` do.
- **Each end is read as an exact filter's value is.** A moment given as a day is refused with `2027-03-01T00:00:00-05:00`.
- **One `EXISTS` for the field,** with both ends in it, found in the index on field, value and record. No new index.
- **A query string's `fields.<key>.<word>` splits at the first dot:** a definition's CHECK holds a key to letters, digits and `_`.
- Each end is one of the 20 values.

## Step 3: sync and live feeds

### A sync

- **The part of CURSOR-2 this needs comes with it:** the sink's `findByExternalId` is given the record and answers what else its upsert would change
  (`otherChanges`). So every sink changes, custom fields or not.
- The generated sink's `buildWrite` hands on `record.fields`, and its canonical type has them. `integrationUpsertOne` saves them in
  the row's transaction through the same `CustomFieldStore`.
- **A change to a custom field alone is seen,** each as `fields.<key>` in `otherChanges`. It is compared in the read already made, by type: `1200.5` is
  `1200.50`, a moment is its instant, choices are a set.
- **A sync owns the keys it carries.** What a person typed there is replaced; `null` clears. A key the record leaves out is left alone.
- **A value that doesn't fit is left out, the record is saved, and the run says so:** `integration_run_items.left_out`, a new text column,
  `budget: takes a number`. `findByExternalId` answers it as `leftOut`, beside `otherChanges`, and the runner writes it on a saved item and on an unchanged one. It
  is no change, or the record would be written on every run. A reference that names no row is the same: it is looked up, so the key never ends the transaction.
- **A reference is our id.** A provider has its own, so the author's `buildWrite` translates it.
- A key nobody defined is skipped and not named: a provider sends hundreds.
- The new column is a migration for every app that syncs.

### Live feeds

**A live row has `fields`, as an answer over REST has them:** `purchase.fields.budget` is the same key, the same text for a number, a list for tags, and nothing for a retired field or an empty value.

**The server puts them into the record's own feed.** The browser's feed already goes through our server (`runtime/sync/gateway.ts`). For an entity with custom fields there is one step more: it takes the ids of the rows in Electric's answer, reads their `fields` in one
statement (`db.execute`, which no scope is added to and no replica answers), with the expression every REST answer uses (`customFieldsOf`) and under the record's scope, and adds them to each row that was added or changed: always all of them, also to a change that names only some columns. The two value tables have no feed.

The values are read after Electric's row, so they can be newer than it and never older. Of two saves close together the first message may bring the second's values already; the last one always does.

The other ways, by the live requests a page holds. Over HTTP/1.1 at most four of a page's feeds wait at once (`emit-live.ts`), and the others are asked every 5 seconds:

| Live entities with custom fields | Values and choices each a feed, plus definitions and options | Values and choices in one table | The record's row as signal, `fields` over REST | **Put in by the server** |
|---|---|---|---|---|
| 1 | 5 | 4 | 1, and a request for each change | **1** |
| 3 | 11 | 8 | 3, the same | **3** |
| 6 | 20 | 14 | 6, the same | **6** |

**How it is sent:** as Electric sends a `jsonb` column, JSON in a text, with `"fields": { "type": "jsonb" }` added to the `electric-schema` header, also of an answer without rows: the client keeps the schema of its first one. The browser's Electric client reads that by itself. Sent as a plain object, a tag field with the key `value` came
out as `{"0":"x","1":"y"}`: the client takes a list under that name for a row. A subset's answer (`load: on_demand`) is `{ metadata, data }` and not a list; the step reads both.

**The record's row is the signal.** A save that changes only a custom field sets `updated_at`, so the feed hears of it.

- **An entity with custom fields and a live feed needs `behaviors: [timestamps]`; without it, generating is refused.** Such a save would change no row, and Electric would say nothing. It is a row of `SYNC_RULES`, `custom_fields_silent`, an error, raised where a feed's other
  refusals are (`refusals`, `src/derived/sync/feeds.ts:224`), so an entity without a live feed is not asked:

  > 'gift' is a live feed and has custom fields, and no 'timestamps': a save that changes only a custom field would change nothing in its row, so no open page would hear of it. Write 'behaviors: [timestamps]' on it (a migration adds created_at and updated_at), or 'sync: api' to read it over REST.

- **`updated_at` must move.** It is the app's clock, in milliseconds (`withTimestamps` in `base-repository.ts`; a sync's upsert in `integrated-entity-repository.ts`). When two servers' clocks differ, or one is set back, a save can write the moment that is already there: the feed then says
  nothing and the page stays wrong. So a write that sends `fields` to a row that is there sets the later of now and one millisecond after what the row has, in the `UPDATE` itself (`CustomFieldStore.update` marks the row with
  `WRITES_FIELDS`, and `withTimestamps` writes `greatest(...)`, `laterThanStored`). That is `update`, the one way that writes the fields of a row that is there: `create` makes the row, both upserts and `restore` take none, and a sync saves none yet
  (A sync, above); when it does, its upsert takes the same expression. (480 saves of one record on one server gave 480 moments; with the clock held still the feed missed one.)

**What is refused, and what isn't.** On a save of only `fields` the repository's update gets no column. Only `withTimestamps` adds one (`runtime/base-classes/base-repository.ts:1864`; for a sync's upsert `integrated-entity-repository.ts:200`); with none, no `UPDATE` is sent (`base-repository.ts:658`).
Each case was generated, and the repository's `timestamps:` read; a pattern's and `user_tracking` were only read:

| A live entity with custom fields | |
|---|---|
| `timestamps`, as a word or as `{ name: timestamps }`, or implied by a pattern (`resolvedBehaviorNames`, `src/patterns/implied-behaviors.ts:53`) | passes |
| none, but a field `updated_at` of its own | **refused:** nothing sets it but the caller |
| none, but `soft_delete` or `external_id_tracking` (so `pattern: Integrated` too) | **refused:** neither writes a column on such a save |
| a part without it, whose owner has it | **refused:** the part's feed follows the part's own row, and the save doesn't touch the owner's |
| `user_tracking` | refused already: it has no feed (`user_rows`, `src/derived/sync/feeds.ts:237`) |
| a family's base or child, a version, `insert_only` | can't have custom fields at all: `src/schema/inheritance.ts:306`, `src/parser/validate-versions.ts:207`, `src/schema/insert-only.ts:51` |

An app whose own repository class or trigger moves the row is refused too, because the YAML doesn't show it. It writes `timestamps`.

**Who sees a value is who sees its record.** The step runs after the feed was opened, for the same person.

| Who may not | What holds it | Asked through the step |
|---|---|---|
| no permission | `requireAnyOf`, `runtime/sync/open-feed.ts:151`, on every request | 403 |
| a permission taken away while a request waits | the same, asked again just before the answer is sent (SYNC-2, "An answer that has waited") | 403, and no value |
| a permission taken away while a request waits its turn (a big answer, below) | the same, asked again after the turn | 403, and no value |
| another workspace | `tenantScoped`, `runtime/sync/feed-rule.ts:113`, and `scopeFilter` in the look-up | no row; with the other's handle a 409 without one |
| a deleted record | `softDelete`, `feed-rule.ts:108`, and `scopeFilter` | no row |
| a part whose owner is deleted | `ownerScope`, `feed-rule.ts:128`, and `scopeFilter` | the waiting page is told that it left; a new page has no row |
| a private row | it has no feed: `user_rows`, `src/derived/sync/feeds.ts:237` | not asked |

A record deleted after Electric has answered and before the look-up comes with `fields: {}`, and the feed's next message takes it away. A look-up that fails is an error (502, asked again), never rows without values.

**When a definition changes** no record does. So each answer of such a feed carries a header, `fields-version`: a digest of the workspace's definitions and options, taken before the values are read. It always has a value, also when there is no definition: Bun's `fetch` drops a header
without one. `GET /purchases/custom-fields` carries the same header, read before its list, and both are read where the values are, not from a replica. The digest is of the live fields and their options: id, key, label and type, and an option's id, key, label and position. Electric ends a wait after 20 seconds, so an open page hears within that. It then asks for the definitions again, and:

| What changed | The rows it holds |
|---|---|
| an option was added | are right. A record saved with it brings it |
| a label | are right |
| a field or an option has another key; a field was retired; options have another order (tags come in it) | the feed is opened anew |
| a field appeared: a new one, or a retired one restored, whose values are back | the feed is opened anew |

**In the browser** (`custom-fields.ts`, emitted when an entity has custom fields; `sync/live.ts` puts a feed's requests through it):

- The rows are right only while **every version they came with is one the page has read the fields of**, and the fields changed in no way of the last two lines above. So fields that changed and changed back before the page read them open the feed anew: a row saved in between has the other key.
- Fields that can't be read leave the rows as they are, and are asked for again with the next answer.
- The fields are first asked for with the first rows, once for each entity and session, and `use<Entity>CustomFields()` reads the same copy.
- **A feed is opened anew by the library's own start over.** The page answers the feed's next request itself with a 409, after up to 5 seconds, a random part, so that open pages don't all ask at once. The library then takes the old rows away and puts the new ones in one commit: no reader sees the collection without rows, `isLoading` and the
  feed's problem stay as they were, and a save under way is not touched. The library takes no handle it was told to leave, and Electric keeps a table's handle, so after a start over the page hands the library `<handle>~n` and sends Electric the handle without it.
- Changes until then are served by that one opening. Another person signing in drops it: their feed is new anyway.
- **An entity with a live feed and no REST routes** (`generate: { commands: false }`, or `expose:` without `rest`) has no list of fields to read: every change of the version opens its feed anew, and it has no hook.
- **A page that gets the list without `fields-version`** (a server of another origin that shows the header for the feed only, or a proxy that drops it) can't say which rows the list is right for, so it does the same: every change of the version opens the feed anew. The fields are read again for the form at each change, not with every answer. When a change then brings the list with the header, the rows are still from a list that had none, so the feed is opened anew once more, and the fields are judged by again from there.
- The browser reads no feed on demand (a feed with `load: on_demand` is read over REST), so there is nothing to ask for again in parts.

**What a live row can miss:** a row that a value names, deleted for good, takes the value with it (above), and nothing tells the feed. The row shows the old id until its record changes or the page is loaded again. REST is right at once.

- **Before the values have come** there is no row either: both come in one message, and the hooks say `isLoading`, as today.
- **An own save** shows when the feed has it, as a column's does. Nothing is shown early (SYNC-3), so a refused save, a 400 with `fields.<key>`, never changed the row.
- **The type** is `fields: CustomFields` in `src/derived/rows`, on the row of every entity with custom fields, over REST and live alike: which kinds of value, not which keys. A reference has none, and a declared `summary` only when it lists `fields`; the row a REST entity keeps in the browser is then without it.
- **A form's definitions and options** come from `GET /purchases/custom-fields`, kept once for each entity and session. It asks for `purchase.read`, which whoever sees the row has.
- **An app does nothing:** no line in `electric.sql`, no config, no migration, unless such an entity has no `timestamps`.

**What it costs,** measured on a generated Hono app under Bun with Postgres 16 and Electric 1.7.10, ten fields a row, two choices in one of them, the middle and the worst:

| | Without | With the step |
|---|---|---|
| First load, 200 rows (5 runs) | 5.9, 8.5 ms | 18.8, 33.1 ms |
| First load, 10,000 rows (5 runs) | 29, 51 ms; 3.9 MB | 559, 600 ms; 6.7 MB. 501 ms of it is the look-up |
| Ten people's first load of 10,000 rows at once | 0.2 s, no more memory | 1.5 s, some 500 MB more, and another request waited up to 187 ms |
| One change, 50 pages waiting (5 runs) | 11.7, 16.8 ms; 7 ms of CPU | 24.5, 36.8 ms; 22 ms of CPU |
| A save until the page shows it, one live entity (24 runs, twice) | a column: 3.8 and 4.2, 11.7 ms | a column: 5.6 and 7.6 ms, once 201; only `fields`: 8.0 and 10.3, 15.9 ms |
| `fields-version` | | 1.3, 23 ms an answer |

- **A big answer waits its turn, one at a time in each server.** Today's answer is streamed; with the step it is held whole. Electric cuts a first load into parts of 10.5 MB (27,000 of these rows, 18 MB with `fields`), so one request holds no more than a part, but many at once do. One at a time the
  ten took 77 MB, and the last had its rows after 5.4 s. With one queue for all, the 50 pages that waited for a change heard after 61, at worst 163 ms.
  - **By its size, not by its request** (`SMALL_ANSWER_BYTES`, `runtime/sync/feed-fields.ts`): up to 256 KB are read without a turn. An answer that ends there is worked on at once: a change, a small table, a page that asks every 5 seconds. One that goes on takes its turn first and is then read to its
    end, also when its request waited for a change: an import of thousands of rows brings every open page a big one.
  - The turn is asked for once Electric has begun to answer, so an Electric that is slow to begin holds up nobody. Who leaves is out of the queue at once, and a failure gives the turn back. A reader who leaves in the middle of their big answer gives it back at once, but one who leaves while the values are being looked up keeps it until the database has answered: the turn guards the server's memory, and pages opened and closed quickly would pile up big answers.
  - **The turns go round by person:** whoever has had one goes behind everybody else who waits. In one queue for all, somebody who asked for 40 first loads of 8.6 MB at once held up another workspace's for 16 seconds, where it takes half a second alone. Now it waits for the one that has the turn, and for one of each other person who waits.
  - **A turn lapses after 30 seconds** (`TURN_LAPSES_MS`): the next one goes ahead, and the answer that had it goes on by itself. So neither an Electric that stops half way nor a look-up that hangs holds up everybody.
  - Permission is asked before the wait, as for a request that waits for a change: whoever loses it meanwhile still gets that one answer. When a Hono app stops, whoever waits for a turn or asks for one then gets the 502 at once, with no line in the log, and the one that has its turn may finish; a Nest app tells its feeds of no stop.
- **It grows with the open pages:** each change is a look-up and a digest for every page that has the feed, where Electric alone asks no database. Each answer of such a feed asks it once more, for the version, also when it has no rows: for each open page and feed every 20 seconds, or every 5 where feeds take turns. With thousands of pages open in one workspace this is the first thing to look at.
- **A renamed option is a first load for every open page** that has the entity, all within 20 seconds: the figures of the first loads above, turns included.
- The look-up reads the database that was written to. From a replica that lags it could read the values from before the save.

**Run:** the table, who sees a value, `fields-version`, and the real generated collection: its `row.fields` was REST's after a first load, a save of only `fields`, one of only a column, a clearing and a new record. **Counted:** the feeds a page holds. **Run in the frontend smoke,** with the real library over a made-up server: a page opens one feed anew and keeps its rows meanwhile (`run/fields-live.ts`), and each change of the table (`run/fields-rows-right.ts`). **Not measured:** HTTP/2, and an import of
thousands of rows while pages wait, which brings each of them a big answer at once.

**Run on a real Electric, both targets** (`just test-electric`, `test/integration/live-fields.integration.test.ts`): Hono on Bun 1.3.14 and Nest on Node 25, the real generated collections. One run on a shared, busy Mac, so the figures say what order of time, not what a change of the code costs:

| Middle and worst | Hono on Bun | Nest on Node |
|---|---|---|
| First load of 10,000 rows alone, until the page holds them (3 runs) | 1.3, 1.7 s | 1.8, 1.9 s |
| Ten such first loads at once; each ended (10) | 8.4, 13.9 s | 9.0, 14.1 s |
| A save until a waiting page shows it, nothing else going (5) | 45, 167 ms | 11, 22 ms |
| The same during the ten loads (76 and 99 saves) | 71, 239 ms | 29, 279 ms |
| First load of 200 rows, one live entity with custom fields (5) | 93, 121 ms | 85, 148 ms |
| The same, four of them on one page (5) | 132, 192 ms | 140, 202 ms |
| A save of only `fields` until the page with four shows it (24) | 23, 74 ms | 44, 121 ms |

A change showed 20.0 to 20.2 s after a field or an option changed: Electric ends a wait after 20 seconds.

**Tests, each red without its rule:** a live row equals REST's for every type, for tags under the key `value` and in a subset · a save of only `fields` shows, also with the clock standing still · of two saves close together the page ends with the last · an entity without `timestamps` is refused, with its name and both ways out, also one with an `updated_at` of its own and a part of an owner that has them; with `sync: api` it generates as before · for each line of "who may not", the value is in no
answer, also when the record goes between Electric's answer and the look-up · a look-up that fails is no answer with empty `fields` · a renamed key, another order, a retired and a restored field show within 20 seconds, and an added option opens nothing anew · the header has a value
without definitions · two big answers don't take the step together, also one to a waiting request, a small one passes them, and the next goes ahead when one hangs · an entity without custom fields generates byte for byte what it did, and its answers are still streamed.

**Steps,** each a branch that can be read alone, with its tests. The sync route, the gateway, `emit-live.ts` and the row types have another owner: steps 1, 3 and 4 are agreed with them first.

1. `fields` in the row types (small; the other owner's: the rows).
2. The refusal without `timestamps`, and `updated_at` that always moves (small).
3. The server's step in `createFeedServer`, on Hono and Nest: the feeds' list names each entity's `fields`, both mounts hand in the database, big answers take turns (middle; the other owner's: the route and the gateway).
4. `fields-version`, in the list of headers a page on another origin may read too, the definitions' hook, and the feed opened anew (middle; the other owner's: `emit-live.ts`).
5. The live tests on real Electric, both targets (middle).

## Tests

- **Postgres, two tenants, Nest and Hono:** every type written, read back, changed and cleared; each refusal, with nothing saved after it, also
  when the caller catches it and commits; B's field, option, reference and record ids sent by A, over every way in; a pool of one connection; two
  writers of one record with their keys in opposite orders; a type changed and an option deleted during a save.
- **The parity gate** gets an entity with custom fields: every request above to both targets, the answers and the API document compared.
- **tRPC's and MCP's own clients,** in the Hono smoke. Permissions: with the record's alone all of it works; without it nothing does.
- **`no-unguarded-write`** knows the two tables: a write outside `CustomFieldStore` fails it.
- Each rule broken once, and a test that names it fails.
- **An update four ways** (nothing, `fields: {}`, a column, `fields`): the answer, `updated_at` and the events of each.
- **Inside `withAllTenants()`:** a create in each tenant; the filter, the sort and `custom-fields` refused.
- A part's `fields` in its owner's answer, an included record's, a session in another time zone; a JSON number of 20 digits; an option's key of 300
  characters; two fields that point at one entity, one id wrong; `constructor` and `__proto__` as keys.
- **Over a query string:** `fields.paid=true`, one tag, `fields[stage]=won` on both targets, a sort by `due_date`.
- `describe_entities` without `read`. A sync whose reference names no row, and one whose value doesn't fit, twice.
- Goldens: in steps 1 and 2 an entity without custom fields generates byte for byte what it did.

## `eav:`, the older way

It stays as it is, and can go. Nothing in FIELDS-1 or here reads it, and one entity can't have both. It is 82 files that aren't tests (49 in
`src/`, 9 templates, 6 in `runtime/`, 18 of docs, skills and examples) and 89 test files, most with a few lines each. That is one step of its own,
after these three. It deletes `src/schema/eav.ts`, `runtime/eav-helpers.ts`, two use cases, the `examples/eav` starter and the
closed-value-table rules (EAV-1). An app that stored values needs FIELDS-1's move first.

## Decisions, and what each costs to flip

| Decision | Alternative | To flip |
|---|---|---|
| Every answer holds `fields`, a list's rows too | Only a read of one record, or a route of its own | One shape option |
| A reference to a missing row is a 400 naming the field | A 422, as a `belongs_to` | One row of the refusals |
| A field with no value is left out | `null` for every field defined | The read's join |
| Every custom field can be filtered by | A key in the YAML that opens it | One condition |
| An unknown option is a 400: a new tag is made first, at `POST /field_options` | A write makes it | A second permission in every save |
| A type can't change while it has values | Convert them | A route and a rule for each pair |
| A custom field's change is an event | None, as `eav:` has it | One read less |
| A sync names what it left out on the item | Fail the record | One row |

## Left

- **"Contains"**, for columns and custom fields together: a step of its own.
- `upsertByNaturalKey` with `fields`. Custom fields under a version, in a family, on SQLite (FIELDS-1 refuses them).
- One tenant's values on a record every tenant shares (FIELDS-1 refuses it).
