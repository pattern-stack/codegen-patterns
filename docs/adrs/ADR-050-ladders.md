# ADR-050 — Ladders: ordered tiers a subject moves through, as a primitive any app gets

**Status:** Draft
**Date:** 2026-12-23
**Owner:** Doug
**Related:** ADR-008 (subsystems), ADR-042 (tenant scoping), ADR-046 (derived once), ADR-049 (one owner per operation), RFC-0006 (joined-table
inheritance), `docs/specs/{ID-1,PART-1}.md`
**Builds on, all three being built beside it:** `DDL-1` (checks, partial uniques), `KEY-1` (a key held to a shared column and to the tenant), `VERSION-1` (versions of an entity)
**Spec keys:** `LADDER-1` (the tables, writing a definition, publishing, the evaluator), `LADDER-2` (attaching a ladder to an entity in YAML, and the wiring)

## Context

The same mechanism turns up in most business apps under different names:

- a **hiring pipeline**: an application stands at Screening, Interview, Offer or Hired, and moves on when a stage's gate is met;
- a **loyalty program**: a customer is Bronze, Silver or Gold, whichever is the highest they qualify for.

Each app builds it by hand, and the hand-built versions go wrong in the same places. The rules sit in a JSON column, so a rule that reads a deleted tier is
found out at run time. Editing the rules changes what past decisions meant. New rules move half the subjects now and half later. A subject's tier is a column
somebody updates, and nobody can say when it changed or why. And there is a column per kind of subject, so the second use of the mechanism touches every reader.

## Decision

Codegen ships **ladders**: a subsystem whose tables are ordinary generated entities, and whose engine is runtime code that knows neither what stands on a ladder nor
what owns one.

### 1. The words

| Word | Means |
|---|---|
| **Ladder** | An ordered set of tiers for one kind of subject, in one mode. Neither the subject's kind nor the mode ever changes |
| **Tier** | One step of a ladder. Its id is stable: it stays the same tier through every version, whatever its name, rank or conditions |
| **Conditions** | What a tier asks of a subject: a tree. In `independent` mode, what it takes to be **in** the tier. In `sequential` mode, what it takes to move **past** it: its gate |
| **Version** | One definition of the ladder: which tiers, in which order, each with its conditions. It is a **draft**, then **frozen**, then **live**, then past |
| **Publishing** | Freezing a draft, working out where it puts everyone, and making it live |
| **Subject** | The row that stands on the ladder. Any entity can be one |
| **Owner** | The row the ladder belongs to. Any entity can be one |
| **Membership** | The tier a subject stands at now |
| **Membership event** | One move, with its time: `enter`, `advance`, `regress`, `exit` |
| **Cause** | Why it moved: a condition that decided the new tier, with the row it read; the version that went live or ended; or that the subject now belongs to another owner |

### 2. The tables

Installed as entity YAML (`context: ladders`), as identity's are (ID-1). Their generated writes are off; their generated reads are on, tenant-scoped like any entity's.

```
ladder                                  mode, subject_type
├─ ladder_tier                          the stable id
└─ ladder_version                       `version_of` the ladder (VERSION-1); description, frozen with it
    └─ ladder_version_tier              → tier; rank, name
        └─ ladder_version_tier_node     kind, position, → parent node            the tree of conditions, one root per tier
            ├─ ladder_at_least_group    kind `at_least`: how many
            ├─ ladder_field_condition   kind `field`: field, operator, one typed value
            ├─ ladder_tier_condition    kind `tier`: → another ladder's tier, which question
            └─ … one table per kind the app adds

ladder_next_membership                  → ladder; subject, → version, → tier or none       where the version being published puts each subject
ladder_membership                       → ladder; subject, → tier, → the event that put it there      one per subject
ladder_membership_event                 → ladder; subject, number, → version, move, → from tier, → to tier, occurred_at
└─ ladder_membership_event_cause        because `condition`, `version` or `owner`; for a condition → node, what it read, and the row it read it from
```

What is indented is `part_of` the line above it; `→` refers to. References inside a ladder cascade, so a ladder is deleted whole; a condition's reference to **another** ladder's tier does not, so a ladder that is still read
can't be deleted. The database holds what it can: one draft, one version waiting and one live version per ladder; a version's tiers are its own
ladder's; a node's parent is in its own tree; a move's two ends fit its word; one event per number for a subject on a ladder; a membership's tier and subject are its event's; every key stays in one tenant.

- **What a condition points at can't be deleted while a version uses it, past versions included.** A frozen version says what was asked, and a rule with a hole in it would say something else. So a condition kind's reference to an app's own row is `restrict`, and an app that wants such a row gone archives it.
- **The subject is `subject_id`, with no foreign key,** and the ladder's `subject_type` names the entity. A column per kind of subject was rejected: each new kind would change these tables and every reader. The cost: the
  engine must check that a subject exists in the tenant, and clear up after one that is deleted (§6).
- **Definitions and results are different things.** Tiers, versions and conditions are what the ladder is: its parts, written through the engine's own operations (§5). Memberships, next memberships and events are results about it: they refer to the ladder and go when it goes, but they are
  not parts of it, and only an evaluation or a swap writes them. It matters when a ladder is read: a whole read carries an entity's parts (ADR-048), and everyone who ever stood on it does not belong in there.
- **A cause that is a version says so, and has no key to it.** It is always its event's version, and a key that can only repeat another is a copy.
- **The current membership is stored although the latest event implies it,** because a screen, a synced table and a condition all need one keyed row per subject. The key to its event holds the two together, and events are numbered
  per subject, so "the latest" is never a matter of clocks. That the event is the latest is what the database can't hold, so a test compares the two after every evaluation, publish, rebuild and forget, and with two evaluations at once. A subject on no tier has no row.
- **Which version is live, and a tier's name, have one home.** The live version is read from the versions' own dates. A tier's name belongs to the version, frozen with it: a past event says what the tier was called then. That is a record of what was decided, not a synced copy of the name it has today.

### 3. Conditions are a port with registered kinds, stored as typed rows

Four kinds group others; every other kind is a **leaf**. A leaf reads one of three ways, because "we don't know" and "we know it isn't so" move a subject differently (§4):

| Kind | `met` | `refuted` | otherwise |
|---|---|---|---|
| leaf | it holds | the facts say it does not | `unmet`: nothing says either way |
| `all_of` | every child is met | any child is refuted | `unmet` |
| `any_of` | any child is met | every child is refuted | `unmet` |
| `none_of` | every child is refuted | any child is met | `unmet` |
| `at_least` n | n or more are met | fewer than n could still be met | `unmet` |

An empty group is refused. `none_of` is strict on purpose: if "nothing says either way" counted as "no", a condition that merely aged out inside two nested groups would turn into a refusal.
A `field` with no value reads `unmet`, except for the operators that ask about that (`is_set`, `is_empty`), which always know.

A leaf kind is two things under one name:

- **a table**: an entity that inherits the node (`inherits: { base: ladder_version_tier_node, as: <kind> }`), with its own typed columns, foreign keys and checks. The node's list of kinds is its own four plus its children's, so an app adds a kind by adding a file, and edits
  nothing it did not write;
- **a row in `CONDITION_KINDS`**, typed over the leaf kinds, so `tsc` refuses a kind with no evaluator. The table is in a file the app owns, written once, and `createLadders` takes it:

```ts
interface ConditionKind<TRow, TInput> {
  readonly table: PgTable;                                              // where its rows are
  readonly input: z.ZodType<TInput>;                                    // what an author writes, and is given back
  toRow(input: TInput, subject: SubjectShape): Omit<TRow, 'id' | 'kind'>;   // `subject` has the fields' types: '2026-01-01' is a date for one field and text for another
  toInput(row: TRow): TInput;
  readsTier?(row: TRow): string;                                        // the tier of another ladder it asks about. The order, the loop check and "is this tier read" all go by it
  /** Read many conditions for many subjects in one go, as of `ctx.at`: never a query per subject. */
  read(rows: readonly TRow[], subjectIds: readonly string[], ctx: ConditionContext): Promise<ConditionReadings>;
  check?(rows: readonly TRow[], ctx: FreezeContext): Promise<readonly Problem[]>;   // run when a version is frozen: a field that isn't there any more
}
/** By condition, then subject. `source` is the row the condition read, kept on the cause. Absent means `unmet`. */
type ConditionReadings = ReadonlyMap<string, ReadonlyMap<string, { reading: 'met' | 'unmet' | 'refuted'; source?: { type: string; id: string } }>>;
```

Two leaf kinds ship.

- **`field`**: one of the subject's own fields against a value.
- **`tier`**: a question about the same subject on another ladder, worked out from the facts in the same evaluation, never read from a stored membership. There are two questions, and the author picks one:
  - *Do that tier's conditions hold for it?* The tier's own reading, whatever the mode and wherever the subject stands.
  - *Does it stand at that tier or above?* Each mode answers for itself, on its row of `LADDER_MODES` (§4).

So **a gate used in two pipelines has one home**: an `independent` ladder of one tier that holds the conditions, and a `tier` condition asking the first question from each pipeline. A refusal passes through and closes the gate in both; evidence that merely aged out does not. The remembering stays with each pipeline: one that
passed the gate in March keeps it, and one that first asks in July gets July's answer.

### 4. Two ways to place a subject, one row each

`mode` picks a row of the `LADDER_MODES` table. Nothing else in the engine reads it.

| Mode | Where the subject stands | "Does it stand at T or above?" | The one tier that needs no conditions |
|---|---|---|---|
| `independent` | The highest tier whose conditions are met; none met, on no tier | `any_of` over the conditions of T and every tier above it | The first (then everyone is on the ladder) |
| `sequential` | The first tier whose gate stops it: the gate is `refuted`, or is `unmet` and was not passed before. None stops it: the last tier | `met` when it does; `refuted` when a gate below T is refuted; else `unmet` | The last. Conditions there would be read by nothing, so they are refused |

**In sequential mode a passed gate stays passed.** A gate met in March does not close because the evidence aged out in June; it closes when it is refuted. Then only that gate re-opens: the subject goes back to it, and returns to where it was once it is met again.

**Passing is a matter of moves, and is read from the events; nothing extra is stored.**

- A subject has passed every tier below where it stands, under every version it stands there through. A tier that a version puts below it, and a later one moves above it, stays passed.
- A move adds every tier below its higher end to what was passed before, and takes away the tier it moved to. "Below" is by the ranks of the event's own version. An `exit` clears them all. So for a subject sent back twice, from Hired to Interview
  and from there to Screening, the gate at Offer is still passed.
- A gate that was met for a while with nobody moving over it was not passed. A subject held at Screening does not collect Offer.
- It works the other way too: a gate that was refuted for a while with nobody moving back to it stays passed. When two gates are refuted at once the subject goes back to the lower one, and the higher one stops it on the way up only if it still reads `refuted` by then.

**When a new version changes the tiers:**

- **Inserted below a subject:** passed, by the first rule, unless its conditions already read `refuted`. Then it stops the subject like any refuted gate. What a version would do is there to look at before it goes live (§5).
- **Removed under a subject:** it stood just above the highest remaining tier that used to be below it, by the ranks of the version that was live until then. It is placed again from there: that tier and all below it are passed, and a move to anything above it is an `advance`.
  A version that drops Interview from Screening, Interview, Hired moves everyone who stood there to Hired, an `advance`, because the last tier has no gate to stop them. One that drops the tier at the top moves those on it down to the new last tier, a `regress` though nothing was refuted. `prepare` shows either before it happens.
- **Reordered:** the word for a move (`advance`, `regress`) is by the ranks of the version it happened under.

### 5. Writing a definition, and publishing it

The engine's operations are the only writers of definitions: `create` a ladder; `draft` (a copy of the live version, or of the last one when none is live, with the same tiers; one draft at a time); `save` a draft's tiers and their conditions, whole; `prepare` (freeze and work out, to look at what would move); `publish`; `withdraw`; `retire`; `delete`. Freezing, the live
version and the swap are VERSION-1's; its own `publish` is not offered on a ladder's version, because going live without placing anyone would be wrong.

Publishing is three steps.

1. **Freeze.** Refused, naming the tier and the condition, unless: every tier that needs conditions has them; every kind's `check` passes; a `tier` condition points at a ladder with the same kind of subject and a tier its live version has; no other ladder reads a tier this version drops; no
   ladder ends up reading itself, directly or through others. The checks that look at other ladders run under one lock per tenant, over live and waiting versions, so two loops frozen at once can't miss each other; the evaluator also stops with an error naming the ladders, rather than run for ever. From here the version never changes.
2. **Work out.** Every subject is evaluated under the frozen version, a page at a time, into `ladder_next_membership`, with a row for "on no tier" too, so "not reached yet" can't be taken for it. Readers still see the live version. What will move is now a query.
3. **Swap.** One transaction closes the live version, opens the new one, and rewrites the memberships that differ, each with an event caused by the version. A reader sees all of it or none. A subject whose tier did not change keeps its membership, and so the date it got there.

One version may be waiting between 1 and 3. Publishing it again carries on from where it stopped; another can't be published until it is live or withdrawn. A withdrawn one is a draft again: it was never in force.

**Retiring** ends the live version with nothing after it, as archiving an owner does. In the same transaction everyone on the ladder leaves it: each membership goes, with an `exit` caused by the version that ended. The events stay, so what stood where is still known, and a later publish
starts everyone afresh from the facts. In `sequential` mode that means passed gates do not carry over a retirement: the ladder ended, and a new one began.

**The swap is one set of statements, not a loop, and it is not free.** Measured on a laptop, moving all of 100,000 subjects took about 8 seconds, in which evaluations of that ladder wait. A swap that moves few subjects is short, because only the differences are written.

### 6. Evaluating

`evaluate(subject type, ids)` places those subjects on every ladder that is theirs (§7), in one transaction: the ones that are read first, each reading shared, so two pipelines can't disagree about one gate. The app calls it when a subject changes.

- **Locks.** An evaluation shares a lock on each ladder; freezing and swapping take it alone. It then locks its subjects, in id order, **before** it reads any fact, and only then looks up the live version. So an older answer can't overwrite a newer one, and nobody is written under a version that is no longer live.
- **A subject whose owner changed** leaves the old ladder (`exit`) and enters the new one (`enter`) in that same transaction, both caused by the change. Coming back later starts afresh.
- **While a version is waiting,** an evaluated subject is worked out under it too.
- **After a swap,** the ladders that read this one are evaluated again for every subject, not only the ones that moved: a gate's reading can change for someone who stays where they are. This runs a page at a time after the swap commits, and until it ends those ladders are behind.
- **When only time passes,** nothing changes a row, so nothing calls `evaluate`. An app whose kinds look at dates runs `rebuild` on a schedule (LADDER-2 shows it with the jobs system).
- **`rebuild`** evaluates every subject of a ladder again. Independent memberships come out of the facts alone; sequential ones out of the facts and the past moves. Past events are the record of what was decided. They are never edited, and can't be worked out again, because most conditions can't answer for a past day.
- **A deleted subject** is forgotten: its rows are removed, with no `exit`, because it did not leave the tier, it stopped existing. The subject's delete calls this, and a sweep finds the ones deleted by a cascade or a script. A soft-deleted subject is only hidden: it keeps its rows and what it has passed, for when it is restored.

### 7. Who knows what

The engine takes a **subject registry**: which subjects are on **this ladder**, a page at a time; which ladders these ids are on; which of them still exist in this tenant; their fields. Evaluating, publishing, `rebuild` and the sweep all ask it, so they can't disagree about who is on a ladder. Its rows are generated. An entity is a subject because some owner's ladder names it:

```yaml
# loyalty_program.yaml
ladder: { subject: customer, mode: independent }

# pipeline.yaml
ladder: { subject: application, mode: sequential, through: pipeline, tiers: pipeline_stage }
```

- **Whose subjects.** Without `through`, a ladder takes every subject of the tenant: any customer can be in the loyalty program. With it, only the subjects whose reference of that name points at this owner: an application is on its own pipeline and on no other. This matters most in `sequential` mode, where everyone on the ladder
  stands somewhere, so with two pipelines and no `through` each application would stand at the first step of both, and no condition could prevent it. `through` names a `belongs_to` on the subject whose target is the owner; anything else is refused when generating. A subject whose reference is empty is on none of them.
- **A subject that isn't on a ladder** stands nowhere on it. Another ladder's `tier` condition can still ask whether a tier's conditions hold for it; asked whether it stands there, the answer is `unmet`.
- **The owner** gets a required, unique `ladder_id`. Its service creates the ladder with it and deletes the ladder with it, in its own transaction, through the ladders port, as it would publish an event (ADR-049 §1). The ladder's tables never name an owner, so a third use nobody has thought of changes none of them.
- **`tiers: <part>`** is for an owner whose steps are already rows of its own. That part refers to its tier (its own ladder's: the database holds that), and a draft takes the tier's name from the part when it is frozen: from the part's own field, or from a field of one entity it refers to (`name: stage.name`), one step and no more. The app shows
  the part's name today; history shows the name then. The order is the version's and nowhere else, so reordering stages publishes a version. A part with no tier is allowed (a "Withdrawn" stage nobody is evaluated into), and one whose tier the live version lacks is "not published yet".
- **A stage shared by two pipelines** is an entity of its own that both pipelines' parts refer to. Its gate, if it is shared too, is the one-tier ladder of §3.

## Alternatives considered

- **Conditions as JSON.** Quicker to add a kind. Rejected: nothing in it can be a foreign key, and "which ladders read this" is a scan of documents.
- **One wide node table with every kind's columns and a CHECK.** What a hand-built version usually does. Rejected for a library: an app can't add a kind without editing a table it does not own.
- **Versions of its own.** Rejected: one draft, one live, frozen for good and a swap in one transaction are not about ladders. A price list needs the same.
- **A stored row per passed gate.** Would remember a gate that was met while the subject stood lower down. Rejected: a second record of what the moves already say, to keep right on every version change.
- **One membership row per version, with readers joining to the live one.** Makes the swap a single update. Rejected: a reader that forgets the join sees the next version early, and a synced table has no join at all.
- **Replaying history under a new version.** Rejected here: a condition would have to answer for any past day.
- **Triggers to freeze a version and clear deleted subjects.** Rejected: behaviour the YAML doesn't show and the generated code can't see.
- **Compiling a tier's tree into one SQL `where`.** Faster for a whole ladder, but it can't give the causes. A kind already reads in bulk, so this can come later as another way to run the same tree.

## Consequences

- A pipeline and a program are small entities over one engine, tested once.
- Codegen's joined-table inheritance gains one thing: a base's list of kinds can include its children's.
- An app must call `evaluate` when a subject changes. LADDER-2 gives it the call and one worked example through events, and publishes each move as an event of its own when the app has the events system. It does not guess which changes matter.
- An app with no tenancy gets the same tables without the tenant column. Both wirings are supported: the engine loads no Nest.
- Not in this decision: conditions that inform but don't block, moving a subject by hand, a `tier` condition across two kinds of subject, and dated evidence as a built-in kind. Each fits as a kind, a cause or a column.
