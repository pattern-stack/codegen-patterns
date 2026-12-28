# LADDER-1: the ladder engine and its tables

**Status:** part A (the logic) built, and what this says of it is what was built; part B (tables, store, operations) waits for DDL-1, KEY-1 and VERSION-1. **Decision:** ADR-050, which has the words and the why. **Next:** LADDER-2 attaches a ladder to an entity, generates the subject registry and prints the wiring. A **gate** is a tier's conditions in `sequential` mode.

# Part A: the logic

`runtime/subsystems/ladders/`: no database, no Nest. `core.ts` is the entry, and joins the list in `nest-free.test.ts`.
`names.ts` (the lists, importing nothing, so YAML checks can read them), `conditions.ts` (`readingOf`, `decisiveConditions`), `modes.ts` (`LADDER_MODES`), `gates.ts` (`passedGates`, `moveBetween`), `order.ts` (`evaluationOrder`),
`condition-kinds.ts` (the port, and the `tier` kind) and `place.ts` (`placeSubjects`: all of it put together, for many subjects on many ladders). Those are the public functions.

`rowFor` moves to `runtime/keyed-row.ts`: the engine reads tables by a stored value, and runtime code can't import `src/`. `src/utils/keyed-row.ts` becomes a re-export of it.

## Reading a tree

A condition is a group, `{ id, kind, of: [...] }` (`at_least` has a `count`), or a leaf, `{ id, kind }` with its kind's own columns. A leaf nobody answered for reads `unmet`.
**All four groups ask one thing:** do at least so many children read as wanted? So a group is one row of data, `GROUP_KINDS`, and one rule reads them all: `all_of` wants every child `met`, `any_of` one, `at_least` its `count`; `none_of` wants every child `refuted`.

Call the children that read as wanted *for*, and those that read the opposite *against*. The group is `met` when *for* ≥ how many, `refuted` when children − *against* < how many, else `unmet`. That is the ADR's table; the tests write the table out in full.

`decisiveConditions` gives the leaves that settled a reading: under `met` the children *for*, under `refuted` those *against*, under `unmet` every child that is not *for*, asked in turn why it is not (what is still missing). The promise, tested on random trees: keep those leaves and
change every other one at will, and a `met` tree stays `met`, a `refuted` one `refuted`, and an `unmet` one never becomes `met`.

## `LADDER_MODES`, one row per mode

| Column | `independent` | `sequential` |
|---|---|---|
| `bareTier`: the one that may have no conditions, and then reads `met` | the first; it may have some | the last; it must have none |
| `remembers`: do past moves count | no | yes |
| `everyoneStands`: does everyone on the ladder stand somewhere | no | yes, so to enter is always to come onto the ladder |
| `stands(tiers, passed)` | the highest tier that reads `met`, or none | the first gate that reads `refuted`, or `unmet` and not passed; else the last tier |
| `standsAtOrAbove(tier, tiers, passed)` | `any_of` over that tier and those above | `met` if it does; `refuted` if a gate below it is; else `unmet` |
| `decidedBy(from, to, tiers, passed)`: the tiers that say why | up or in: the new tier. Down or out: every tier above the new one, up to the old one | up or in: each gate it went over that was `met` and not passed before. Back: the gate it went back to |

## Passed gates, and the word for a move

Both functions take `versions`: every version that went live, oldest first, each with its tier ids lowest first; the last is the one asked about (the live one, or one that is waiting). One helper answers "which tiers of this
version are below where the subject stood": those below its tier or, if the version dropped that tier, the highest remaining one that was below it in the version before, and all below that.

- **`passedGates`** goes through the subject's events in number order. While a subject stands still, each version that goes live adds what that version has below it. A move adds what is below the tier moved to and takes that tier away; an `exit` clears all.
  An event under a version it was not given is an error, never skipped.
- **`moveBetween`** gives `enter` from nothing, `exit` to nothing, `null` for no change, `advance` when the new tier is at or above the place the subject stood, else `regress`.

One run through a pipeline of Screening, Interview, Offer, Hired. It is a test:

| What the facts say | Move | Stands at | Passed |
|---|---|---|---|
| nothing yet | `enter` | Screening | – |
| Screening met | `advance` | Interview | Screening |
| Screening's evidence ages out | – | Interview | Screening |
| Interview and Offer met | `advance` | Hired | Screening, Interview, Offer |
| Interview refuted | `regress` | Interview | Screening, Offer |
| Screening refuted as well | `regress` | Screening | Offer |
| both met again, Offer's evidence aged out | `advance` | Hired | Screening, Interview, Offer |

**A move's causes.** *Conditions:* the decisive leaves of the tiers `decidedBy` names, each with its reading and the row it read. *The version:* the one cause of a move made by a swap or a retirement. *The owner:* an `exit` because the
subject is no longer on the ladder; and, on a ladder with `through`, an `enter` in `sequential` mode, or in `independent` mode when the subject left another owner's ladder in the same evaluation (otherwise it entered because it qualified). The conditions stand beside it. An `enter` that nothing decided has no cause.
A subject that changes owner and in the same evaluation first qualifies on a third owner's `independent` ladder gets `owner` there too: the engine can't tell the two apart. **Causes with the reading `unmet` say what is still missing,** not what changed: an `at_least` 2 of 5 that lost one of its two names four conditions. A screen says "still missing" beside those, not "because".

## Order, loops, and whose subjects

- **`evaluationOrder`** takes each ladder with the ladders its `tier` conditions read, and gives rounds: the first reads no other ladder, each later one only earlier ones. A round is read in one go, so 50 pipelines behind one shared
  gate cost two rounds, not 51. A loop throws `LadderLoopError` with the ladders in order. A ladder that reads itself is a loop of one.
- **Whose subjects** (ADR §7) is the registry's answer, `on`: per subject, the ladders it is on, and for each whether its owner put it there. `placeSubjects` compares that with where the events say it stands: on it, place it; standing there and no longer on it, `exit`.
- **`placeSubjects({ subjectIds, ladders, on, events, kinds, context })`** gives, per ladder and subject, the tier, and the move with its number and causes if there is one. `ladders` holds the ladders asked for and every ladder those read. One
  that a subject is not on is still read, so `conditions_hold` has an answer; `stands_there_or_above` is then `unmet`.

## The port for kinds: ADR §3's `ConditionKind`, and what its functions are given

```ts
interface SubjectShape { subjectType: string; fieldTypes: ReadonlyMap<string, SubjectFieldType> }                                                  // toRow
interface FreezeContext extends SubjectShape { tx: DrizzleTx; inForce: readonly VersionInForce[] }                                                 // check: the other ladders' live and waiting versions, each tier with its name
interface Problem { conditionId: string; message: string }
interface ConditionContext {                                                                                                                       // read
  readonly at: Date;                       // the moment asked about; a kind never reads the clock
  readonly subjectType: string;
  readonly tx: DrizzleTx;                  // the evaluation's own: its subjects are locked. The tenant is the request state's, as for every read
  fields(names: readonly string[]): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>>;   // the subjects' own, by subject id
  readonly ladders: WorkedOutLadders;      // those of earlier rounds: conditionsHold(tierId, subjectId), standsAtOrAbove(tierId, subjectId), versionTierOf(tierId)
}
```

The table of kinds is the app's own file, written once as identity's `principal-source.ts` is: `{ field: fieldKind(ladder_field_conditions), tier: tierKind(ladder_tier_conditions), badge: badgeKind }`, typed `ConditionKinds<Exclude<NodeKind, GroupKind>>`, so `tsc` refuses a kind of the YAML with no row.
`tier` is an ordinary row: it asks `ctx.ladders` by the table `TIER_QUESTIONS`, and its cause names the version tier it read, so history leads to what was asked then. The engine goes by `readsTier` and never by the name `tier`, or an app's kind that reads a tier would escape the order and the checks; one that asks `ctx.ladders` without it is stopped by an error.

## Tests of part A

- **Tables a person can read:** the ADR's readings, kind by kind; `LADDER_MODES`; the run above; a new version (a tier inserted below, above, below and already refuted; removed; removed with the one below it; the top removed; replaced; reordered).
- **Each sequence in the ADR, by its name:** the gate met in March; only the refuted gate re-opens; two gates refuted at once, and the second aged out by the way back; sent back twice; a gate met while the subject stood lower; a shared gate refused, in two
  pipelines; a shared gate aged out; one pipeline passed it in March and one first asks in July; two pipelines with one subject each; a subject moved between them, and back again; an empty reference; a ladder that asks about a subject not on it; retired and published again; a subject that moves while a version waits.
- **Properties, over random trees, ladders, versions and histories:** losing evidence never makes a tree `refuted` that wasn't (so `none_of(none_of(x))` can't refuse because `x` aged out); `at_least` 1 is `any_of`, `at_least` all is `all_of`; the promise about decisive conditions; a sequential subject stands on
  exactly one tier; with nothing `refuted` it never moves back, across versions too, unless one takes away the top tier under it; asking twice moves nobody; `passedGates` over a subject's own events agrees with a second, slower definition (for each gate, the last time the subject stood on it or above it: above, it is passed). Cases are drawn from one seeded list of numbers, so a failure shrinks by shortening the list; it prints the seed and the smallest case.

# Part B: the tables and what reads and writes them

Twelve files in `examples/ladders/definitions/entities/ladders/`, all `context: ladders`, `tenant_scoped: true` (the three kinds take it from the node) and `generate: { writes: false }`; plain fields are in the comments. `match: [ladder_id]` keeps a row inside its ladder.

```yaml
ladder:               # mode: enum (independent, sequential); subject_type: string, max 64. Both required
ladder_tier:          # no field of its own
  relationships: { ladder: { type: part_of, target: ladder, foreign_key: ladder_id, inverse: tiers } }
ladder_version:       # description: string
  relationships: { ladder: { type: version_of, target: ladder, foreign_key: ladder_id, inverse: versions } }
ladder_version_tier:  # rank: integer, min 1; name: string, max 255. Both required
  relationships:
    version: { type: part_of, target: ladder_version, foreign_key: version_id, inverse: tiers, match: [ladder_id] }
    tier: { type: belongs_to, target: ladder_tier, foreign_key: tier_id, on_delete: cascade, match: [ladder_id] }
  unique_indexes: [{ fields: [version_id, rank] }, { fields: [version_id, tier_id] }]
ladder_version_tier_node:
  discriminator: kind
  fields: { kind: { type: enum, choices: [all_of, any_of, none_of, at_least], children_add_choices: true, required: true }, position: { type: integer, required: true, min: 1 } }
  relationships:
    version_tier: { type: part_of, target: ladder_version_tier, foreign_key: version_tier_id, inverse: nodes }
    parent: { type: belongs_to, target: ladder_version_tier_node, foreign_key: parent_id, nullable: true, on_delete: cascade, match: [version_tier_id] }
  unique_indexes: [{ fields: [version_tier_id], where: "parent_id IS NULL", name: ladder_nodes_one_root_uniq }, { fields: [version_tier_id, parent_id, position], name: ladder_nodes_position_uniq }]
ladder_at_least_group:   # inherits the node as at_least. count: integer, required, min 1
ladder_field_condition:  # inherits the node as field. field; operator; text_value, number_value, boolean_value, date_value, time_value
  checks: [{ name: ladder_field_conditions_one_value, sql: "num_nonnulls(text_value, number_value, boolean_value, date_value, time_value) = CASE WHEN operator IN ('is_set', 'is_empty') THEN 0 ELSE 1 END" }]
ladder_tier_condition:   # inherits the node as tier. asks: enum (conditions_hold, stands_there_or_above), required
  relationships: { tier: { type: belongs_to, target: ladder_tier, foreign_key: tier_id, on_delete: restrict } }     # indexed: "which ladders read this tier"
```

The results. The first three have a required `subject_id` and refer to their ladder (`belongs_to`, `on_delete: cascade`); they are not parts of it. Every reference stays inside the ladder and cascades. A reference has no index of its own, so each one something looks rows up by is given one.

| Table | Columns and references | Constraints and indexes |
|---|---|---|
| `ladder_next_membership` | `version`; `tier`, nullable | unique (version, subject), `ladder_next_memberships_subject_uniq`; indexes: ladder; subject |
| `ladder_membership` | `tier`; `event`, matched on ladder, subject and `tier_id: to_tier_id` | unique (ladder, subject); indexes: subject; tier (who stands there); event (forgetting deletes events, and the membership goes with its own) |
| `ladder_membership_event` | `number`; `version`; `move`; `from_tier`, `to_tier`, nullable; `occurred_at` | unique (ladder, subject, number), `ladder_events_number_uniq`; indexes: subject; version; `(move = 'enter') = (from_tier_id IS NULL) AND (move = 'exit') = (to_tier_id IS NULL)`; `from_tier_id <> to_tier_id` |
| `ladder_membership_event_cause`, `part_of` the event | `because`: `condition`, `version` or `owner`; `node`, `reading`, `source_type`, `source_id`, nullable | `(because = 'condition') = (node_id IS NOT NULL) AND (node_id IS NULL) = (reading IS NULL)`; a source whole or not at all, and only on a condition; index: node (every `save` deletes a draft's nodes, and each looks here) |

**A cause keeps** the leaf, what it read then, and the row it read; the version is its event's. The engine never deletes a tier: one that no version has is a row with an id, and an undo brings it back.

## The change to families: `children_add_choices: true`

On a base's `discriminator:` field: its kinds are its own `choices:`, then each child's `as` that is not among them, by name. An app adds `badge_condition.yaml` with `inherits: { base: ladder_version_tier_node, as: badge }`, and the base prints `kind: text('kind', { enum: ['all_of', 'any_of', 'none_of', 'at_least', 'badge', 'field', 'tier'] }).notNull()`.
**Text, not a Postgres enum:** drizzle-kit puts the new kind and its table in one migration, and Postgres refuses to use an enum value in the transaction that adds it (55P04). Each child's CHECK and its key on (id, kind) hold the kind. A `choices_of:` on it is text as well.
**One rule, applied where a set is loaded** (`withChildrenChoices`, `src/schema/inheritance.ts`: the raw definitions, the parsed model, the templates' lookup), so whoever reads a field's `choices` reads the whole list. Two children with one `as` stay an error (R2). Refused on a field that is not the discriminator, and with no `choices:` of its own.

## The operations

`createLadders({ db, tables, kinds, registry, versions, tenantColumn })`, which loads no Nest: a `ladders` module over the `database` system under pattern-stack, a provider under Nest (LADDER-2 prints both). `versions` is the generated `ladder_version` repository. `tenantColumn` is the project's (`tenant_id`, `workspace_id`, or `null` for none), and its value the request state's.

| Operation | Does | Returns |
|---|---|---|
| `create({ mode, subjectType }, tx?)` | the ladder and nothing else | `{ ladderId }` |
| `draft(ladderId, tx?)` | VERSION-1's `draftFrom` on the live version, else the last one, else an empty first draft | the definition |
| `save(ladderId, definition, tx?)` | `lockDraft`, then replaces the draft's tiers and conditions. The last save wins | the definition, new tiers with their ids |
| `definition(versionId)` | reads any version, in the form `save` takes | the definition |
| `prepare(ladderId, versionId?)` | freezes the draft, unless a version is waiting, and works out where everyone would stand. Again: carries on | the version, and how many subjects move from which tier to which |
| `publish(ladderId, versionId?)` | `prepare`, then the swap, then `rebuild` of the ladders that read this one | the same |
| `withdraw(ladderId, tx?)` | VERSION-1's `withdraw`; deletes what was worked out | – |
| `retire(ladderId, tx?)` | VERSION-1's `retire`; everyone exits. What was worked out for a waiting version goes too: it counted moves that no longer count | the ladders that read it: `rebuild` them after the commit |
| `evaluate(subjectType, ids, tx?)` | places those subjects on every ladder that is theirs | the moves |
| `rebuild(ladderIds)` | `evaluate`, a page at a time, one pass over everyone who is on one of them or stands on one. A ladder that isn't there doesn't stop the others | the ids it did not find |
| `forget(subjectType, ids, tx?)`; `sweep()` | deletes their memberships, events and worked-out rows, on the ladders for that kind of subject; finds the ids that are gone, and forgets them | –; how many |
| `delete(ladderIds, tx?)` | deletes them whole, their own conditions first, so ladders that read each other go together. Refused while another ladder reads one | – |

**In a caller's `tx`** an operation holds the ladder until that caller commits, so commit at once. `evaluate` and `forget` come last, after the writes to the subjects. `save`, `withdraw`, `retire` and `delete` don't share a transaction with writes to subjects at all: in either order they can deadlock with an evaluation (40P01), and the caller is who tries again.
Anything but read committed is refused, because an older snapshot would place a subject under a version that is no longer live. A kind of subject the registry doesn't know is refused by name: an id that is no `customer` would otherwise pass for one that was deleted.

**A definition** is what an author writes and what every read gives back. The array's order is the rank, a tier with no `id` is new, and a leaf is its kind's own `input`, whole: a condition that is not finished is not saved. A key nobody knows is refused, never dropped: `condition:` for `conditions:` would let everyone in.

**What a condition names is not checked for its writer** (REF-2). `save` inserts a leaf's `input` into the app's own table directly, so an app that gives a
condition a key onto a private or deleted row checks it itself.

```ts
{ description: 'Interviews need a scorecard', tiers: [
    { id: '…', name: 'Screening', conditions: { kind: 'all_of', of: [{ kind: 'field', field: 'reviewed', operator: 'eq', value: true }, { kind: 'tier', tier: '…', asks: 'conditions_hold' }] } },
    { name: 'Interview', conditions: { kind: 'at_least', count: 2, of: [ … ] } },
    { id: '…', name: 'Hired' }] }
```

## Statements and locks

`store.ts` holds every statement, over the generated tables. A page is 500 subjects (`pageSize`); its rows go in as arrays through `unnest`. A page is about 20 statements when something moves and 3 to 5 more while a version waits, and one subject costs as many.

**`evaluate`, one transaction a page.**
1. Ask the registry which ladders these ids are on, and the tables where they have a membership or a worked-out row. Lock those ladders and the ones they read: `SELECT … FROM ladders WHERE id = ANY($1) ORDER BY id FOR SHARE`. In a caller's transaction the isolation level is read before that, in one statement of its own.
2. Lock the subjects through the registry, in id order. Ids it does not find are forgotten. Ask both questions of step 1 again (the answers can't change now), and share any new ladder too.
3. Read the clock. That is `occurred_at`, and the moment the kinds are asked about: read before the locks, it could be earlier than a move already written. Read the live versions, the tier order of the past ones, and the events: since the last `enter` where the mode `remembers`, else the latest. Then `placeSubjects`.
4. Insert the events (number = last + 1) and causes, write the memberships that changed, delete those that exited.
5. Where a version is waiting: `placeSubjects` again under it, **with step 4's moves among the events**, into `ladder_next_membership`. A subject that left the ladder loses its row there.

**Deadlocks** (run on Postgres). An evaluation and a swap can't make one: a swap holds one ladder and waits for no subject, so an evaluation may take a ladder late. Three can: an evaluation that holds a subject waits behind a swap queued for the ladder, while another that got the ladder first wants that subject. So can a page and a caller who writes subjects out of
id order. Every operation in a transaction of its own is tried again on a 40P01, three times in all (by `onceMore`, which also retries a 40001 and ends in a `GivenUpError`; RETRY-1). Evaluations also keep passing a swap that is queued, so on a very busy ladder it waits: 1 s beside 8 overlapping evaluations of 40 ms.

**`publish`.** Which version: the one named, else the only one there is. With one waiting and a newer draft beside it, it refuses and names both. It remembers that version's `frozen_at` and which version was live, and each page and the swap stop with a 409 when either changed: someone withdrew it, and may have frozen something else under the same id, or retired the live one, and what was worked out went with it.
- *Freeze:* one advisory lock per tenant, VERSION-1's `freeze` in the same transaction, then the checks below on what is now frozen; if one fails it throws, and the version is a draft again.
- *Work out:* pages of `subjectsOn`, skipping ids that have a row: step 5 alone, so looking moves nobody. Then `evaluate` for the subjects with a membership and no row (they left, or are gone).
- *Swap:* the ladder alone (`FOR NO KEY UPDATE`), that check once more, `goLive(id, tx)`, then five statements: insert an event for each worked-out row whose tier differs from the membership; insert their causes; delete the memberships that exit; upsert the others; delete the worked-out rows. The word comes in as a list of (from, to, word), made by `moveBetween` for each
  pair that occurs, so SQL has no second rule for it. The number comes from the events, since someone who left has no membership. `occurred_at` is the version's `live_from`.
- *After the commit:* `rebuild` of the ladders that read this one, directly or through others. If that fails, the error is a `LaddersBehindError` that says the version is live and carries their ids. After a crash, `publish` finds nothing to do, says so, and names `rebuild`.
- A kind that reads dates answers for the day it was worked out: after publishing a version that waited, `rebuild` it.

## The kind `field`: `FIELD_VALUES`, a row per field type

| Field type | Column | Operators |
|---|---|---|
| string; enum, uuid and a reference's key | `text_value` | `eq`, `ne`; a string also `contains` |
| integer, decimal | `number_value` | `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, compared as exact decimals |
| boolean | `boolean_value` | `eq` |
| date; datetime | `date_value`; `time_value` | `lt`, `lte`, `gt`, `gte`; a date also `eq`, `ne` |
| string_array | `text_value` | `contains` |
| all of these, and json | none | `is_set`, and its opposite `is_empty` (null, `''` or `[]`), which always know |

A day is its text, `2027-03-12`, and a `Date` given for one is refused (DATE-1). A day that doesn't exist and a time without a zone are refused, and ids compare as Postgres compares them. Whether a value is one of an enum's choices the engine can't know: LADDER-2's generated `fieldTypes` will say. On a field that is filled in it reads `met` or `refuted`, hardly ever `unmet`: a new gate "reviewed is true" sends back everyone whose `reviewed` is false. `prepare` shows how many.

## The registry: by hand here, generated by LADDER-2

```ts
interface SubjectRegistry {   // every answer is about the request's tenant, and includes soft-deleted subjects: a hidden one keeps its place, and a new version places it too
  subjectsOn(ladderId: string, after: string | null, limit: number, tx: DrizzleTx): Promise<readonly string[]>;                    // in id order; needs an index on the subject's reference
  laddersOf(subjectType: string, ids: readonly string[], tx: DrizzleTx): Promise<ReadonlyMap<string, readonly OnLadder[]>>;
  lockExisting(subjectType: string, ids: readonly string[], tx: DrizzleTx): Promise<ReadonlySet<string>>;                          // FOR NO KEY UPDATE, in id order
  fields(subjectType: string, ids: readonly string[], names: readonly string[], tx: DrizzleTx): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>>;
  fieldTypes(subjectType: string): ReadonlyMap<string, SubjectFieldType>;
  subjectTypes: readonly string[];                                                                                                 // every kind of subject there is
}
```

## What is refused

| Found | Message |
|---|---|
| no tiers; a tier that needs conditions has none | add a tier; only the first tier (`sequential`: the last) can do without conditions |
| conditions on a sequential ladder's last tier | nothing reads the last tier's conditions: put them on the tier before it, or add a tier after it |
| an empty group; a `count` above its children | the group is empty: add a condition or remove it; it asks for 3 of 2 conditions: ask for at most 2 |
| a field that isn't there; an operator or value that doesn't fit | 'application' has no field 'reviewd' (it has: …); 'lt' does not fit 'reviewed', a boolean: use eq, is_set or is_empty |
| a `tier` condition on this ladder's own tier (already by `save`), or on a ladder for another kind of subject | a ladder can't read itself; that ladder is for a 'customer', this one for an 'application': point it at one for the same |
| a tier that its ladder's live or waiting version lacks; `conditions_hold` about a tier with none | that tier is not in force on its ladder: publish it there first; 'Hired' has no conditions to ask about: ask `stands_there_or_above` |
| a tier another ladder reads is dropped, or loses the conditions that one asks for | the application ladder (Screening … Hired) asks about this tier: this version drops it, so change that ladder first |
| a loop | these ladders would read each other in a circle: (Screening … Hired) → (Cleared) → (Screening … Hired) |

A bad `save` is a 400, `ladder_definition`; a freeze with problems a 409, `ladder_not_ready`. Both say everything at once, as one list: `problems: [{ path: 'tiers[1].conditions.of[0]', tierId, message, ladderIds }]`, the other ladders' ids where the message names one, since a ladder has no name of its own. Over HTTP LADDER-2's routes put that list in the body beside `message`, as `errorBody`'s details are plain values. A `LaddersBehindError` is no failure of the publish: its route answers 200, with the ladders still to rebuild under `behind`. No such ladder is a 404; an operation in the wrong state VERSION-1's own 409. A loop met while evaluating is a crash, as the freeze should have caught it. A `tier` condition on a retired ladder reads `unmet`.

## Tests of part B, on real Postgres (`test/scaffold/tests/ladders*.test.ts`, two tenants)

Until KEY-1, DDL-1 and VERSION-1 are merged they run on tables written by hand as those three will print them (`test/scaffold/ladders-stand-in/`), with each of `tenant_id`, `workspace_id` and no tenant column; then on the generated ones. A raw insert against every constraint comes with those: here it would only test the hand-written copy.
A hiring pipeline (`sequential`, `through`) and a loyalty program (`independent`): every operation; a reader outside the transaction polling through a swap; an evaluation held open beside a second one of the same subject, and beside a swap; a subject evaluated while a version waits; a crash after the freeze, then `publish` again, and one after the swap;
a version withdrawn and frozen again under a running `publish`; a repeatable-read caller; a loop refused, and its two halves frozen at once; a dropped tier that is read; an app's own kind; another tenant's subject, ladder and tier refused; retired and published again; two ladders that read each other deleted.
After **every** one: each membership is its subject's latest event and its tier is in the live version; each event was written while its version was live; nobody whose latest event is an `exit` has a membership; every subject exists. A test of "at once" holds one transaction open on purpose. **Generator:** `src/__tests__/schema/children-add-choices.test.ts`, through every reader.

# What the probes showed (Postgres 16, drizzle 1.0.0-rc.4)

1. **The YAML validates and generates today,** with the keys the sibling specs add left out. Two names were over 63 bytes with a longer tenant column, hence the `name:`s. An app's own kind can have a table name of 28 characters before its keys are too long.
2. **With the siblings' constraints added by hand, 21 bad rows were refused,** each by the one meant for it, and the right rows went in.
3. **A ladder deletes whole.** One that another reads is refused, and so are both in one `DELETE`, with `restrict` and with `no_action`: hence `delete`. **The swap's five statements** took 9.9 s for 100,000 subjects that all move, and 0.4 s when 1,000 of them do.

# Calls taken, with the alternative

1. **`prepare` is an operation of its own.** ADR §4 says one can look at what a version would do before it goes live; `publish` alone never stops in between.
2. **`save` has no check for two authors at once.** One could send back when the draft was read. No screen needs it yet.
3. **One `read` per kind and round, for every subject of the page,** also where some are not on every ladder of the round. The other way is a call per ladder.
4. **`evaluate` takes no moment from the caller.** It could only date a move before one that is already written.

**Left out, for LADDER-2:** the `ladder:` key, the generated registry, tier names from an owner's part, an event published per move, the install command, `rebuild` on a schedule, and a warning when a subject's reference has no index. **Later:** caching a frozen version's tree, which never changes; a fair queue for the swap; `insert_only` on the events, when VERSION-1's second part is in.
