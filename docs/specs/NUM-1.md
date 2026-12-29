# NUM-1 — a number is a number, on every way in

**Builds on:** DATE-1 (the request schemas, `runtime/http/request.ts`), RANGE-1 (`requestDecimal`), DDL-1 (`min:` / `max:`), ZOD-1.

## The problem (run on a generated Hono app)

A `decimal` or `integer` is checked only when the YAML gives it a range. Without one:

| Sent for a required decimal | Answer |
|---|---|
| `"NaN"`, `"Infinity"` | 201, saved; `sum(amount)` over the table is `NaN` from then on |
| `"0x10"`, `"1_000"`, `["1"]` | 201, saved as 16, 1000 and 1 |
| `"12,50"`, `""`, `null`, `true`, `{}` | 500, no field named |
| an integer over 2,147,483,647 | 500 |

Over MCP the 500 reads "the app failed … part of the change may have been made", which is wrong: nothing was written. A range doesn't help the
database either: `NaN >= 0` is true in Postgres, so `min: 0` stores a `NaN` that a sync sends past the DTO.

## The decision

1. **Whether a value is a number is the type's business, not the range's.** Each of the two types has one request schema, beside the three for time.
2. **The database refuses `NaN` and the infinities too**, in every `decimal` column, for what is written past a request: a sync, an import, a repository.
3. **A NUL character in a text or in JSON is a 400.** The other codes for a wrong value stay a 500, because after 1 they are a fault of the app's (below).

## The two schemas

```ts
// runtime/http/request.ts
export const DECIMAL_TEXT = /^-?\d+(\.\d+)?([eE][+-]?\d{1,3})?$/;
/** A decimal as text or as a JSON number; its text comes out. */
export const requestDecimal = z.union([z.string(), z.number()], NUMBER)
  .transform(/* readDecimal */).meta({ sentAs: { type: 'string', pattern: DECIMAL_TEXT.source } });
/** A whole number a 32-bit column holds. A JSON number, no text. */
export const requestInteger = z.int32('expected a whole number from -2147483648 to 2147483647');
```

- **One rule, `readDecimal`,** for a write, a search's filter and a custom field's number: the form (`DECIMAL_TEXT`); a text has at most 100
  digits before its exponent and is within a double's range (`1e400` was a 201 and a row of 401 digits, and `Number(…)` of it is `Infinity`); a JSON number has at most 15 significant digits and, when whole, is a safe integer, or is refused with the words to send text.
- The limit of that last rule: JSON is read into a double before anybody looks, so a fraction that a double rounds to 15 digits or fewer
  (`12.3000000000000000001`, `1e-400`) is taken as what it was rounded to. A whole number past the safe integers is refused instead, `1e20` too, as nobody can tell what was sent. A text is never rounded.
- `z.int32()` has the limits, and documents them itself (`integer`, `minimum`, `maximum`; run). It needs no `sentAs`. Those words are for the
  type and the 32-bit limits: a declared `min:` / `max:` keeps Zod's, which name the bound (read from the issue's `minimum` / `maximum`).
- `DECIMAL_TEXT` is the runtime's; `src/schema/field-range.ts` passes it on, as the runtime can't import from `src/`.
- `min:` / `max:` add only the comparison, and keep their words: `ZOD_RANGE.decimal` loses its `DECIMAL_TEXT` test, and `ZOD_RANGE.integer` prints only the bounds the YAML has.
- `null` passes only where the column is nullable: `.nullable()` comes after, as today. A list checks each element.
- An `example:` is held to `DECIMAL_TEXT` already (`field-example.ts`). A `default:` of a number is held to the same schema, range or not (`fieldRangeIssues`), and refused by name: `abc` on either type, `1.5` or a text on an integer. Not beside `choices:`.

## Every way in

| Way in | What it uses |
|---|---|
| REST, tRPC, MCP: create and update | the entity's DTO: `ZOD_TYPE_MAP` (`VALUE_SCHEMAS` after DATE-1) in `entity-locals.js`, the rows `decimal` and `integer` |
| Search filters | `FILTER_KINDS` in the same file. **`integer` is right already** and stays: a number or its text, 32 bits. `decimal` takes `["1"]`, and refuses `1e-7`, which a body takes: it becomes `requestDecimal`, and its document the same text pattern |
| A junction's fields | `processFields`, the same rows |
| `by:` finders | none: they are methods, not routes. Their arguments come from the app's own code |
| Jobs' input | written by the author in `defineJob`; the guide names the two schemas |
| Events' payloads | `number` is `z.number()`, which refuses `NaN` and the infinities already. There is no decimal type |
| Custom field values | a number is read by `readDecimal`, so it takes an exponent; the column is `numeric`, and `1e-7` comes back as `0.0000001`. The table has the check already (`src/schema/custom-fields.ts`) |

## The check in the database

Each decimal column has the one check a range has today, `<table>_<column>_range_check`:

```sql
CHECK ("amount" not in ('NaN', 'Infinity', '-Infinity') AND "amount" >= 0)
```

- **`deriveRanges` (`src/derived/constraints/range.ts`) gives a fact for every field of type `decimal`**, with or without bounds. Not for one with `choices:` (its column is an enum), not for a list (`not in` doesn't take one; a list is held on
  the way in only), and an integer only with a bound, since its type refuses the rest.
- `rangeCheck` takes each database's words for "is a number" as a value, because the operand differs. Postgres: the words above, from one constant that `custom-fields.ts` uses too. SQLite, on the text and not on the `CAST`:
  `"amount" NOT GLOB '*[^0-9.eE+-]*' AND "amount" GLOB '*[0-9]*'`. It refuses `NaN`, `Infinity`, `abc`, `12,50`, `0x10` and empty text, and nothing the request schema takes. It lets `1.2.3` by (run).
- An empty column passes, as in every check.
- **Tables:** a family's base and child each print their own fields' checks; a version is an entity like any other. **A junction prints no range check at all today**, not even for `min:` (`deriveRanges` is called only in `entity-locals.js`:2642;
  read): `templates/junction/new/prompt.js` calls it too.
- **Names:** codegen adds this check to every decimal, so a long name must not stop an app that generated before. `rangeCheckName` (`src/derived/constraints/keys.ts`): the full name where it fits in 63 bytes, else the column as eight hex characters,
  else the table too, as an enum's check does. A CHECK's name only has to be free on its table.
- **`declaresValueRules` (`src/derived/constraints/declared.ts`:201) stays as it is.** It decides whether the API document promises a `check_violation`, and no request can break this check: the schema refuses the value first.
- **Accepted:** a `NaN` from the app's own SQL or sum is a 422 `check_violation`, as every broken CHECK is, though no caller sent it. It was saved before. With bounds one check holds both rules, so the answer can't tell them apart.
- An app gets a migration with one check for each decimal column.

## What still reaches Postgres

After the schemas, only a NUL can come from a caller, in any text, in JSON and in a search. Postgres says 22021 or 22P05 (run), and no generated statement causes either. In a database that isn't UTF-8 a character its encoding lacks is a 22P05 too, and as much the caller's value; the app's own SQL (`convert_from`) could raise them, and the log has the warning. `knownErrorAnswer` (`runtime/known-errors.ts`)
answers them 400, code `invalid_character`, "A text in the request has a character that can't be saved, such as NUL. Take it out and try again.", as a `BadRequestError`, so its reason is `bad-request` and REST, tRPC and MCP all have it. The driver's error is logged as a warning.

**22P02, 22003, 22007 and 22008 stay a 500.** The draft made them a 400. But 22P02 is also what Postgres says when a choice's migration hasn't run, and for a wrong id in the app's own SQL; 22003 when a sum in the app's own SQL is too large (run). As a 400 the caller is
blamed, and nobody is woken. "Only from a repository's own write" would not help: the choice that isn't migrated is one.

## Tests

1. `runtime/http/request.spec.ts`: each form of the table, for both schemas, with its words; `0.0000005` as a number, and `12345678901234567890.12` as text, come through whole; the two copies are equal.
2. Parity (Nest and Hono, REST): each form is a 400 that names the field, on create and on update; the same bodies through tRPC and MCP in their client tests; a list with one wrong element; a filter by `1e-7`.
3. Scaffold on Postgres: `NaN`, `Infinity` and `-Infinity` written by a repository are refused by the check, with and without `min:`, on an entity, a family child and a junction. Empty passes.
4. `known-errors`: the two codes are a 400, 22P02 is none; the parity gate sends a NUL in a name, in a `json` field and in a search over HTTP, on
   both targets and a real Postgres (no scaffold entity has both a `json` field and a search route).
5. `test/sqlite`: `NaN`, `abc`, `12,50` and empty text are refused; `12.50`, `-1e-7` and an empty column are taken.
6. Unit: `default: abc`; a decimal with `choices:` and a list have no check; a name that is too long is shortened; the API document of an entity with a plain decimal promises no `check_violation`.

## Build order

1. `feat(request)`: `requestDecimal` and `requestInteger`, in the DTOs, the decimal filter and the API document (tests 1, 2).
2. `feat(schema)`: a `default:` that is no number is refused.
3. `feat(ddl)`: the check on every decimal column, on Postgres and SQLite (tests 3, 5, 6). Many goldens change, each by one check: leave them in this commit and nothing else.
4. `fix(junction)`: a junction's decimals and ranges have their checks.
5. `feat(errors)`: a NUL is a 400 (test 4).
6. `docs`: `yaml-reference.md`:151–158 and the changelog: "A migration adds a check to each decimal column. It fails on a table that already holds a NaN, so look first: `select id from payments where amount in ('NaN', 'Infinity', '-Infinity')`."

## Not in this

An integer wider than 32 bits (there is no such type yet); `precision:` and `scale:`; numbers inside a `json` field; the DTO of a custom field's number; half a surrogate pair inside a `json` field (22P02, stays a 500).

## What was run

- Before the build: both schemas over 19 forms; the SQLite check; each of Postgres's codes above on Postgres 17.
- The table at the top was seen on an app generated before this step.
- On a real Postgres: a push and a migration add the check to a table that is there, or replace a bound's; a second push changes nothing; a row with a
  `NaN` stops both.
- The rules of the check were broken one at a time, and a test caught each.
