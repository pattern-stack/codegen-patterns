# PART-4: an owner and its parts, saved in one request

**Status:** built for REST and commands, on both targets, and in the generated browser client. tRPC and MCP run the same
command, so they take the lists too, and MCP says what a row takes (see "What MCP says"; its date check is in "Not built").

A receipt has lines, and each line points at a category. In separate requests, a failure half way leaves half a
receipt. Here the receipt and its lines are saved together or not at all. The YAML says nothing new: a `part_of` with
its `inverse:` is enough.

```
POST /purchases
{ "shop": "Corner Bakery",
  "lines": [ { "description": "Bread", "categoryId": "7c1e…" },
             { "description": "Cake",  "categoryId": "90ab…" } ] }
```

The answer is 201, with the saved receipt and its saved lines in the order sent, each with its id.

## What the body takes

The owner's create body has one optional list for each part its create takes, under the part's `inverse:` name in
camelCase (`line_items` is `lineItems`). `[]` means none. `null` is refused.

One list says which parts are taken, with the YAML line behind each yes or no:
`src/derived/api/parts-in-create.ts` (ADR-046). A part is in the body when:

| Rule | So these are left out |
|---|---|
| Its rows come with a whole read of the owner (`readWithOwner`) | versions, `insert_only` parts |
| Both it and its owner have a create | either end with `generate: { writes: false }`, and a base whose every kind has a table |
| Neither end has the old custom fields | `eav: true`, and `eav_value_table: true` (its service takes its definition's repository, so the two modules would import each other) |
| It is open to every way in its owner is open to | a part with `api: false`, or with fewer ways in (`expose:`) than its owner. One schema serves every way in, so a way the part is closed to stays closed. |

- A part left out is an unknown key: the usual 400 names it and lists what the request takes.
- **One level.** A part's body inside its owner's has no lists of its own. `POST /purchase-lines` still takes a line
  with its notes.
- **A kind's create doesn't take its base's parts.** Those ask what creating the base asks, and take a row the base's
  own create made. A kind's own parts are in. A base's create takes the base's parts, for a row of a kind with no table.
- A part that is itself a kind is in, and its body is flat.
- **An update takes no parts.** The update schema leaves the lists out, so `PATCH` with `lines` is a 400. A saved
  receipt's lines are added, changed and removed with the lines' own requests.

Inside the list, a part's body is its create body less the owner's key and less its own parts
(`Create<Part>WithOwnerSchema`, in the part's create DTO file). The tenant is in no create body. No part's DTO imports
its owner's, so there is no import cycle.

At most **100** rows in each list (`MAX_PARTS_PER_LIST`). 101 is a 400, and `maxItems` is in the schemas that the API
document and MCP are printed from. The 100 KB limit on a body still holds (413).

## What MCP says

The emitter prints each list into the entity's `takes_parts` (`name`, the part's `entity`, `at_most`), from the derived
surface. `describe_entities` gives it under `create_record`. The rows of a list are told with the part's own fields, as
the part's create is: whose id a key is, no kind this client doesn't have, and no placeholder id in the example.

A name a row doesn't have, and a wrong or missing choice in a row, are refused before the command runs, one at a time,
with the place as REST writes it: `lines.1: line has no value 'colour'`, `lines.2.kind: 'kind' of line can't be "lost"`.
A list that isn't an array, or a row that isn't an object, is the command's own refusal.

## Which class does it

`Create<Owner>UseCase` is the one thing REST and commands call. For an owner whose body takes parts it is a use case
that makes two services' writes:

```ts
async execute(dto: CreatePurchaseDto) {
  const { lines: linesSent = [], ...own } = dto;
  if (linesSent.length === 0) return { ...(await this.service.create(own)), lines: [] };
  this.linesService.requireCreateWithOwner();
  return this.service.inTransaction(async (tx) => {
    const row = await this.service.create(own, tx);
    const linesSaved = await eachAt('lines', linesSent, (part) => this.linesService.createWithOwner(row, part, tx));
    return { ...row, lines: linesSaved };
  });
}
```

- **Each entity keeps its own rules.** The owner goes through its service's `create`, and each part through its own
  service's `createWithOwner(owner, input, tx)`. That sets the part's key and tenant from the owner's row, then calls
  `createRow`, the body its `create` calls too. So stamps, custom fields, the version guard, checked references,
  events and an app's override of `createRow` all hold.
- A part with a user of its own gets the owner row's. A body can't name it.
- **What is shown is decided at the door:** REST and the command answer through `public<Owner>(row)`, which leaves out what
  the owner and its parts don't show. The use case hands back the rows as they were saved.
- **Rows go in one at a time, in order.** They share one connection.
- **`createWithOwner` takes only the row the owner's `create` returned on the same transaction,** that object itself
  (`base-classes/made-rows.ts`). A row read back, a copy, one of another transaction, or another object returned by an
  override of `createRow` is refused. So app code can't use it to add to a saved owner and skip its `update`.
- **All rights are asked for before the first write,** and only for the lists that hold a row. On a bus that ignores the
  transaction, a later refusal would leave the owner's event already sent.
- The class graph has an edge from the owner's create use case to each part's service (reason `parts`), and the
  matching module import.

The other way was for the owner's repository to write the parts. It would need a second copy of each part's rules, and
would skip an app's override on the part's service.

ADR-049 expects no generated use case once LAYER-5 is in. This one makes two services' writes in one transaction,
which is what ADR-049 §1 has a use case for.

## Rights

Any other write to a part asks for its owner's `update`. `createWithOwner` (service method kind `create_with_owner`,
gated by `create`) asks what **creating the owner** asks: `purchase.create` (`ACTIONS.create.asOwner`). Otherwise
somebody who may add receipts and not change them could only save empty ones. A part that declares its own `create`
(`permissions: [create]`) keeps it, and the caller needs both.

## All or nothing, and where it went wrong

One transaction: the owner and its event, then each part and its event. Any error rolls everything back. With the
Drizzle event bus the events are part of it. The memory and Redis buses ignore the transaction, as they do on every
write.

- **A wrong value** is refused by the one schema, before anything is written. Its path is `lines.1.amount`. A key the
  line doesn't take is refused at `lines.1`, by name.
- **What only the database knows** (no such category, a value already taken) is answered about its row. `eachAt`
  (`runtime/each-at.ts`) keeps the list's name and the index beside the very error thrown, and `knownErrorAnswer`
  (`runtime/known-errors.ts`) puts that place in front of `fields` and of each issue's path, so every way in says the
  same. Counting starts at 0.
- **When Postgres gives the transaction up** (a deadlock, RETRY-1), the answer is 409 `try_again` and names no row: none was
  wrong. It isn't run again here, because an app's own `createRow` may run in it.

```json
{ "statusCode": 422, "error": "Unprocessable Entity", "code": "foreign_key_violation",
  "fields": "lines.1.categoryId", "constraint": "…", "message": "…" }
```

A body with no `fields` and no issues of its own gets `fields: "lines.1"`. A way in that answers in words puts the
place first: `lines.1: categoryId names no record that exists.`

A category of another tenant, or another person's private one, is answered as one that doesn't exist. An app that must
create the category as well creates it first, in its own request.

## The answer

The owner's saved row, plus each list in the body's schema, always present: a receipt sent with no lines has
`lines: []`. The use case returns the rows as saved; the controller and the command answer through `public<Owner>`
(HTTP-1), which goes into each part, so no answer holds a column it shouldn't. A line's category comes as its id. The schema is `<Owner>CreatedSchema`, and the API documents of both targets name it for the create.

`ACCESS.md` lists `createWithOwner` among the operations by which a role without `read` sees a row by writing it.

## The browser client

The create's type has the lists, typed from the same derivation as the DTO (`createPartsOf`); the update's has none. The
`api` client's answer is the row with its lists, and the dates inside them are `Date`s. TanStack DB's `$` props are taken
off a list's rows as off the row.

The hooks give `createEntityHooks` a create of their own (`savedWithParts`, `session-holders.ts`):

- the lists come off before the row reaches its collection, so the hook resolves with the row alone;
- the rows of a part read over REST go into its collection at once. A collection nothing has opened takes none and loads
  them when it is opened. A live part's rows come by its feed;
- every part's lists are asked again.

An answer to a request of a session that is over ends in `SessionOver` and writes nothing, also when the session ends in the
steps between the answer and the write (`run/session-moments.ts`).

## Cost

One insert for each row, so a refused row says which it is. Measured through the generated use case on Postgres 16,
with 1 ms added to each round trip, events on and a private category on every line:

| Lines | Median | Statements |
|---|---|---|
| 10 | 64 ms | 44 |
| 100 | 586 and 593 ms, two rounds; longest 693 ms | 404 |

Four statements a line: the look at the owner, the look at whether the category may be used, the insert, the event.

100 lines take more than the half second this spec set as the point to add an insert for many rows. That insert is not
built.

## Not built

| What | Where it stands |
|---|---|
| How MCP checks a date in a part | It looks at top-level fields only, so a date inside a line is guessed at, until the body's schema refuses a loosely written date itself. |
| An update with parts | Sending the whole list loses a line somebody else added since the read, and deletes every line a client left out. It needs a "this is what I read" check first. |
| More than one level | One method can't ask for both "a new receipt's" right and "a new line's". |
| A kind's create taking its base's parts | Needs the right chosen by the owner's kind. |
| Upsert by natural key with parts | A sync would have to say what happens to lines the source no longer has. |
| "At least one line" | Deleting the last line would break it anyway. |
| A stored order | Rows are saved in the order sent. Nothing stores that order: an author who needs one declares a column. |

Not checked: a version as the owner, which follows the same rules if it has a create.

## Where it is tested

`src/__tests__/derived/create-with-owner.test.ts` and `create-with-parts-render.test.ts` (the derived list, the
bodies and answers), `src/__tests__/runtime/each-at.spec.ts` (the place, on every way in), `src/__tests__/runtime/mcp.spec.ts` and
`test/smoke/fixtures-hono-usage/mcp-check.ts` (what MCP says of a list and checks in it),
`test/scaffold/tests/create-with-parts.test.ts` (over HTTP on Postgres) and the note with lines in
`test/smoke/fixtures-hono-parity/requests.ts` (both targets answer alike).
