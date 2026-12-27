# DRZ-3: Drizzle 1.0.0-rc.5

**Status:** built. **Follows:** DRZ-2 (rc.4). The steps for an app are in `docs/consumer/drizzle.md`, "Moving up from an earlier release candidate".

## Why

On rc.4 `NodePgSession.transaction` sends `begin` outside its `try`, so a connection that is cut there is never released. With a client that survives a cut
(a listener on the pool and on each connection), on Postgres 16:

| | rc.4 | rc.5 | rc.6 |
|---|---|---|---|
| two cuts at `begin`, `max: 2`, with the listeners | the next query waits for ever, 3 of 3 | goes on, 12 of 12 | goes on, 12 of 12 |
| the same, with no listener | the process ends, 12 of 12 | **the process ends, 12 of 12** | goes on, 12 of 12 |
| three restarts under load, `max: 10`, with the listeners | 6 of 10 held for ever | none held | none held |

rc.5 releases the connection, but as a healthy one, so the pool reports the cut on itself while the connection lies idle, and with nobody listening Node ends the process. (If the next query takes that connection at once, it goes on.) **So rc.5 needs a listener on the
pool.** The listeners are a change of their own, in `scopedClient`, and the two belong in one release. rc.6 hands the pool the error.

## Why rc.5 and not rc.6

On rc.6 `db.execute` leaves dates to the `pg` driver. Measured with the process in New York:

| `db.execute` of | rc.4, rc.5 | rc.6 |
|---|---|---|
| timestamptz | text, with microseconds | `Date`, in milliseconds |
| timestamp | text | `Date`, read as local time: five hours off |
| date | `2026-01-02` | `Date`, 05:00 UTC |

A typed select, and a raw `sql` field in one, are the same on all three. An app's own SQL would change with no error and no type to say so. That is for an app to choose, not for this upgrade to
bring along.

## What moved

- `drizzle-orm` and `drizzle-kit` together, exact, from **one constant**: `DRIZZLE_VERSION` in `src/config/drizzle-version.ts`. The install lines, Studio's demo
  and every harness import it. `src/__tests__/config/drizzle-version.test.ts` holds the package files, both peer ranges and the guides to it.
- **The peer range of both packages is rc.5 and nothing else**, `>=1.0.0-rc.5 <1.0.0-rc.6`: `DRIZZLE_PEER_RANGE`, beside the constant.
- **rc.6 is promised to nobody, and our own code is held to it all the same**: it is the next one to move to, and a range only warns. It is `DRIZZLE_NEXT`, installed as `drizzle-orm-next`:
  - `just test-baseline` type-checks the generated tree and the whole runtime against it, as it did rc.5;
  - `just test-drizzle-next`, new and in `test-all`, **runs** the runtime's and the jobs package's own tests on it. A type check sees none of the changes in the table below.
  - Not held in CI: the suites that need Postgres run on the pin only. A release after rc.6 is seen when somebody moves the constants.
- `@pattern-stack/query-surface` 0.4.0 admits both (`^1.0.0-rc.4`), and resolves to the pin.
- `codegen dev up` and Studio's push ask the project's kit whether the migrations folder is an old one (`src/cli/shared/migrations-folder.ts`), and say what to run. They only warn: a push doesn't
  read the folder, so to stop there would break what works. No other command here runs an app's drizzle-kit. `dev up` also names an installed `drizzle-orm` or `drizzle-kit` that isn't the pin, looking from where the backend is.

## What an app gets, by what it writes

A stand-in package with our peer range, in empty projects (bun 1.3.14, npm 11.11.1). **No caret gives rc.6.** Drizzle publishes test builds as `1.0.0-rc.5-<sha>`, and semver sorts those above
`rc.6`, because a number sorts below a word. The highest is `1.0.0-rc.5-ab785fc`, of 11 August; rc.5 is of 21 October.

| The app's own line | bun | npm |
|---|---|---|
| `1.0.0-rc.5` | rc.5 | rc.5 |
| `^1.0.0-rc.4` or `^1.0.0-rc.5` | the test build, with "incorrect peer dependency" | rc.5 |
| `^1.0.0-rc.4`, with rc.4 in the lockfile | **stays on rc.4**, with that warning | rc.5 |
| not named | rc.5 | rc.5 |
| a caret, without our package | the test build | the test build |

`bun add drizzle-orm@1.0.0-rc.5` writes the exact version; npm writes a caret unless told `--save-exact`. The test build releases a connection cut at `begin`, and still gives dates as text (read in its
source, not run).

## What changed in Drizzle that touches us

| Change | Since | Here |
|---|---|---|
| A cut at `begin` gives the connection back | rc.5, whole in rc.6 | the reason for this |
| A `db.query` with an include finds the root rows in a subquery, then joins, when its filter is `RAW` or on a relation, or it has an order and a limit | rc.5 | so every generated read: the scope and the caller's filter are in that subquery. Two tests read the old shape |
| `undefined` in a `db.query` filter, or as the whole `where`, throws, and so does an empty `AND` or `OR` | rc.5 | generated reads always send `RAW`, which may still give `undefined`. `scopedClient` put the scope in the place of a `where` that was `undefined`, so the caller's mistake read every row in scope; now it hands it to Drizzle |
| `withReplicas` reads from the primary; `$replica` is a replica | rc.5 | `scopedClient` wraps each of them. **A generated repository's reads move to the primary, and that stays:** a read right after a write is then right |
| `sqlite-proxy` takes `{ run, all, get }`, and decodes nothing without `codecs` | rc.5 | the guide and two tests; no generated file calls it |
| `execute(…, 'objects')` answers an array | rc.5 | `PostgresJobStore` no longer reads the `QueryResult` form |
| A failed query's error has no parameters: `params` is there and `undefined`, unless the client sets `paramsInErrors` | rc.5 | `failureReason` (`runtime/subsystems/events/failure-reason.ts`) knew the error by its `params` array, and recorded "Failed query" in the place of the database's reason. It asks for the key now |
| `db.execute` gives a `Date` | rc.6 | nothing: the runtime's raw reads ask for text or numbers |
| ES modules only; `.concurrently()` and the query cache removed; `limit(-1)` is sent | rc.6 | not used here |

**Still a limit:** neither `uniqueIndex(…)` nor an index over an expression can be `NULLS NOT DISTINCT`, on either.

## What drizzle-kit does with an rc.4 project

Two schemas, on Postgres 16: the baseline's 21 tables (a family, checks, partial and expression indexes, NULLS NOT DISTINCT uniques, enums, composite keys), and a small app with a link table. rc.5
and rc.6 gave the same answers.

| Tried | Result |
|---|---|
| `generate`, `migrate`, `check` on a folder of rc.4 | **refused**: run `drizzle-kit up`. The database is untouched |
| `up` | the snapshots change their format (8 to 9; rc.6 writes 10); every `migration.sql` keeps its bytes |
| then `generate` | no schema changes; the same for a folder with migrations from two branches |
| then `migrate` on a database rc.4 migrated | nothing runs again, and the schema is the same |
| a real change, on the link table too | generated and applied |
| `up` on a folder with a migration deleted from the middle | refused, nothing changed. With the folder back from git it converts |
| `up` on two merged branches that made one column with two types | refused, nothing changed; the kit's advice includes a reset. With `prevIds` edited so that the snapshots are one line it converts: `generate` is empty, nothing runs again on a migrated database, and a fresh one ends the same |
| rc.4's kit on that folder | refused: "unsupported version". So is rc.5's on a folder of rc.6 |
| rc.6's kit on a folder of rc.5 | refused until `up` is run again |
| `push` on a database rc.4 pushed | no changes |
| `export` | the same SQL as rc.4 |
| `migrate()` of `drizzle-orm`, on a folder without `up` | runs, and nothing runs again: it doesn't read snapshots |
| `pull --init`, then `generate` from our schema | drops and creates every check and every partial or expression index once, as rc.4 does |
| `codegen dev up`, whole, on an app with an rc.4 folder | pushes, warns of the folder, and the app starts; after `up`, no warning |
