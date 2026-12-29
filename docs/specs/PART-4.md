# PART-4: an owner and its parts, saved in one request

**Status:** step 1 (P7 checks columns) and step 2 (the derived list, the part's `createWithOwner`, its permission,
`inTransaction`) are built. No route takes parts in a body yet. The class-graph edge from the owner's create use case to
the part's service is step 3's: nothing can use it before that use case exists.

The list is `src/derived/api/parts-in-create.ts`. A tenant-scoped part takes its owner row's tenant, and a part with a
user of its own takes its owner's when it names none.

## The design

### What the body takes

The owner's create body has one more key for each part that passes all of these. One derived list says which, with the YAML line behind each yes or no (`apiSurface`, ADR-046), and every way in prints from it.

| A part is in the body when… | Because |
|---|---|
| its rows come with a whole read of the owner (`readWithOwner`, `src/schema/parts.ts`) | This leaves out versions and `insert_only` parts, as `detailed` does. |
| it has a create of its own | Not with `generate: { writes: false }`, and not a base whose every kind has a table (`createDisabledBy`). |
| the way in has it (`exposure`) | An `api: false` part isn't in the HTTP shapes, so it isn't in the body. |
| neither it nor its owner is `eav: true` | The old custom fields are written by the create use case itself (`create.ejs.t`), and they are to be removed. |

- A part left out is an unknown key, so the existing 400 names it and lists what the request takes (`requestSchema`, `runtime/http/request.ts`).
- The part's create DTO file exports a second schema, `Create<Part>WithOwnerSchema`: the same keys less the owner's key and less its own parts. The tenant is in neither. The owner's DTO imports it. No part's DTO imports its owner's, so there is no import cycle.
- The key is optional and is a list. `[]` means none. `null` is refused.

### Which class does it

`Create<Owner>UseCase` exists today, is one line, and is what REST and commands both call. For an owner with parts in its body it becomes a real use case:

```ts
async execute({ lines = [], ...purchase }: CreatePurchaseDto) {
  if (lines.length === 0) return { ...(await this.service.create(purchase)), lines: [] };
  this.lines.requireCreateWithOwner();
  return this.service.inTransaction(async (tx) => {
    const row = await this.service.create(purchase, tx);
    return { ...row, lines: await eachAt('lines', lines, (line) => this.lines.createWithOwner(row, line, tx)) };
  });
}
```

- **Each entity keeps its own rules.** The owner goes through its service's `create`. The part goes through a new method on its own service, `createWithOwner(owner, input, tx)`: it sets the key from the owner's row, then calls `createRow`, the same body its `create` calls. So stamps, custom fields, the version guard, events and an app's override of `createRow` all hold. `tx` is required there.
- **Rows go in one at a time, in order,** never in parallel: they share one connection.
- **`createWithOwner` takes only the row the owner's `create` returned on the same transaction,** that object itself. `createRow` records it (`base-classes/made-rows.ts`, weak on the transaction and the row), and any other row is refused: one read back, a copy, one of another transaction, or what an override of `createRow` returned instead of the row `super.createRow` gave it. So an app's own code can't use the method to add to an owner that is already there and skip its `update`. The owner's id is the one the row was made with.
- **`inTransaction` is new on `BaseService`,** one line over `repository.transaction`. Today only a service's own methods can open one (`base-service.ts:418`), and a use case may not take a repository.
- **All rights are asked for before the first write.** On a bus that ignores the transaction, a later refusal would leave the owner's event already sent. The old custom-fields use case does the same, for the same reason.

**No cycle.** The new class edge is owner's use case → part's service, with its own reason in the class graph (`parts`), and the matching module import. A part's classes don't take their owner's (PART-1, "Wiring"), a kind's module imports its base's, and P3 refuses an ownership chain that comes back on itself or through a family. Both are in one context (P4). One case needs a test: an `eav_value_table` entity whose *service* takes its definition's repository while it is also that definition's part. The `eav` rule above should exclude it.

**The alternative, the owner's repository writes the parts.** It would need the part's stamps, custom fields and version guard, and the owner's service would record the part's events. That is a second copy of each rule, and an app's override on the part's service would be skipped.

**ADR-049 needs a dated note.** It says "codegen generates no use cases" once LAYER-5 is in. This is the one that stays, and it fits the ADR's own definition of one.

### Rights

Today every write to a part asks for its owner's `update`: `onOwner: 'update'` in the `create` row of `ACTIONS`, resolved in `requirements.ts`. The baseline's part service has `require('opportunity.update')` in its `create`.

- `createWithOwner` is a new service method kind, `create_with_owner`, gated by `create`. It asks what **creating the owner** asks: `purchase.create`. Otherwise somebody who may add receipts and not change them could only save empty ones.
- A part that declares its own `create` (`permissions: [create]`) keeps it. The caller then needs both.
- `ACTIONS` needs a place for "this kind asks the owner for `create`", because `onOwner` is one value per action. The catalog, `ACCESS.md` and Studio print the new row from there.
- The method is public, and takes only an owner that is being created (above).

This is also why there is one level. A line's note asks for what creating the *line* asks: `purchase.create` inside a new receipt, `purchase.update` when a line is added to a saved one. One method can't ask for both. With one level, `POST /purchase-lines` still takes a line with its notes, so a deeper tree is saved in whole branches.

### All or nothing, and where it went wrong

- One transaction: the owner, then each part with its events. Any error rolls everything back. With the Drizzle bus the events are part of it. The memory and Redis buses ignore the transaction, as LAYER-3 says of every write.
- **A wrong value** is refused before the transaction opens, by the one schema. Its path is already `lines.1.amount` (`validationErrorBody`).
- **What only the database knows** (no such category, a value already taken) needs the place added. `eachAt` puts the list's name and the index on whatever a row throws. `knownErrorAnswer` (`runtime/known-errors.ts`) is the one reader: it answers for the error inside and puts the place in front of `fields` and of each issue's path. REST, tRPC, MCP and commands then agree without work of their own.

```json
{ "statusCode": 422, "error": "Unprocessable Entity", "code": "foreign_key_violation",
  "fields": "lines.1.categoryId", "constraint": "…", "message": "…" }
```

- Another tenant's category gets the same answer as one that doesn't exist, because the key includes the tenant (KEY-1).
- **An app that must create the category too** creates it first, in its own request: a category with no receipt is not a broken record. If both must be one step, that is a route or command written by hand over the generated services. MCP can't offer that one yet.

### The answer

The owner's saved row as today, plus each list in the body's schema, always present: a new receipt that was sent no lines has `lines: []`. The row goes through `public<Owner>` (HTTP-1), which goes into each part, so no answer holds a column it shouldn't. This is a new output schema, `<Owner>CreatedSchema`, in the API document. `ACCESS.md` already says who sees a row by writing it; that list gains the parts.

### How many

100 per list, as `.max(100)` on the schema, so the refusal is the usual 400 and the limit shows in the API document and the MCP schema. The 100 KB limit on a body is already there on Hono, copied from Nest's default (`BODY_LIMIT_BYTES`, `runtime/http/hono.ts`), and answers 413.

**One insert per row, not one per list.** A failing row then says which it is; one statement for the list gives only the failing value. Expect about three statements a line with events on: the look at the owner, the insert, the events (from `create` in both base classes). A declared event adds one.

**To measure before the release:** a receipt with 1, 10 and 100 lines, with events and without, through the generated use case, with 1 ms added to each round trip. If 100 lines take more than half a second, the part's repository gets an insert for many rows, and a refusal is matched back to its line by value. No client would see the difference.

### Each case

| Case | What happens |
|---|---|
| A part that is itself a kind (`part_of` in the kind's own YAML) | In. Its body is flat, and its service writes both rows. |
| A base with kinds as the part | In for the kinds without a table of their own, which is what the base's create takes today. A kind with a table is added afterwards on its own route. Taking them all, told apart by `kind`, is a later step. |
| Order | Rows are saved in the order sent. Nothing stores that order or sorts a later read by it: The YAML has no `position:` key. An author who needs an order declares a column and sends it. |
| Custom fields | `fields` works on the owner and on each part. A bad key is `lines.1.fields.<key>`. |
| `user_tracking` | A part that has its own user gets the owner row's, so a job that names whose receipt it is needn't repeat it on every line. |
| A kind of a base that has parts | Its create doesn't take the base's parts, and the list says so with the kind's `inherits:` line. Such a part's `createWithOwner` asks what creating the *base* asks, which is not what creating the kind asks, and takes a row the base's create made. They are added on their own route. Taking them needs the right chosen by the owner's kind, which is a later step. |
| Soft delete | Nothing changes. |
| A version as the owner | If it has a create, its parts follow the same rule, and each row passes the version guard. Not checked: which creates a version has. |
| Upsert by natural key | Out. A sync would also have to say what happens to lines the source no longer has, which is the update question. |
| At least one part | Out. The body could ask for it cheaply, but deleting the last line would still break it. It would look like a guarantee and not be one. |
| The part's edge named like a column | A generation error. **P7 doesn't catch it today:** it compares `inverse` with the owner's relations only, not its columns (`validate-parts.ts`). It gets the columns too. `fields` on an entity with custom fields is already looked for (`validate-custom-fields.ts:534`). |
| Live feeds | The receipt and its lines arrive by different feeds. A page can show the receipt without its lines for a moment. The create's answer has both. |

### Update

What is needed before the release is that no receipt is ever saved in half, and create does that. A change made line by line can stop part way, but every step leaves a receipt somebody chose.

The other choice is to send the whole list: a line with an id is changed, one without is added, one that is missing is deleted. It costs:
- **Lost lines.** If somebody else added a line since the client read the receipt, saving deletes it. That needs a "this is the receipt I read" check, which there is none of yet.
- **A deletion nobody spelled out.** An AI client that sends the two lines it means to change removes the other eight.
- About two more PRs, with rules for `insert_only` parts, versions and kinds.

`PATCH` with `lines` stays a 400. Its text should say to use the lines' own requests.

## Tests that must be red without it

| # | Test | Where |
|---|---|---|
| 1 | A receipt with three lines is saved and answered whole, in order | scaffold (Nest, Postgres) and the Hono smoke |
| 2 | The third line names no category: 422 with `lines.2.categoryId`, and no receipt, line **or event** is in the database | the same two |
| 3 | The same for another tenant's category, for a taken unique value (409), and for a bad custom field (400) | scaffold |
| 4 | A role with `purchase.create` alone saves lines this way, and is refused on `POST /purchase-lines` | access tests |
| 5 | A part with its own `create` permission is refused before any event is published, on the memory bus | unit |
| 6 | An override of `createRow` on the part's service runs | unit |
| 7 | `lines` is refused by name when the part is `api: false`, `insert_only`, a version or `writes: false`; so is a line's own `notes` | derivation and DTO |
| 8 | 101 lines is a 400, and the limit is in the API document and in the MCP schema | unit, golden |
| 9 | `inverse:` equal to a column is a generation error | `validate-parts.test.ts` |
| 10 | Nest and Hono answer 1 to 3 the same | the parity gate |
| 11 | tRPC and MCP each do 1 and 2, with a `type: date` on the line | Hono smoke, MCP golden |
| 12 | The class graph has the new edge and no cycle, over every fixture | `class-graph.test.ts` |
| 13 | The browser client's create type takes `lines` and refuses a wrong key in one | frontend smoke |

## Steps, each one PR

| | What | Size | Main files |
|---|---|---|---|
| 1 | P7 also checks columns. Useful alone. | S | `src/parser/validate-parts.ts` |
| 2 | The derived list, the part's `createWithOwner`, its permission, the class edge, `inTransaction` | M | `src/derived/api/{entity,names,types}.ts`, `src/access/actions.ts`, `src/derived/access/requirements.ts`, `src/derived/wiring/{classes,types}.ts`, `service.ejs.t`, `base-service.ts` |
| 3 | The create itself on REST, both targets: bodies, use case, places in errors, answer, API document, ADR-049's note, the measurement | L | `dto/create.ejs.t`, `dto/output.ejs.t`, `use-cases/create.ejs.t`, `commands.ejs.t`, `controller.ejs.t`, `entity-locals.js`, `runtime/known-errors.ts`, `src/derived/examples/` |
| 4 | tRPC and MCP: the list in `describe_entities`, dates inside a line | M | `runtime/mcp.ts`, `runtime/trpc.ts`, `src/derived/api/{days,describe}.ts`, `src/emitters/ways-in/` |
| 5 | The browser client | M | `src/emitters/frontend/emit-utils.ts` and its callers |

Between 3 and 4, tRPC and MCP would take `lines` too, since they read the same command schema, but without the words and the date handling. So 3 and 4 go out in one release. The skills (`consumer-skills/entities`) change in the PR that changes what they describe.
