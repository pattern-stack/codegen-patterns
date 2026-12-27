# CLI-2 — a command that fails says so

**Status:** implemented. **Issues:** #925, #889, #671, #693, #527, #298, #885, #932, #920.
**Follows:** CLI-1 (`docs/specs/CLI-1.md`): it left #671 open, and fixed the JSON half of these faults for `entity new` only.

## 1. Migrations see every subsystem's tables (#348)

Built on its own, under its own spec: `docs/specs/SCHEMA-1.md`.

## 2. `entity validate` gives `entity new`'s verdict (#925)

**The problem.** `entity validate` ran `analyzeDomain` alone. `entity new` also refused in its pre-flight
(`entity-render.ts`), in the template prompt (`entity-locals.js`) and in the whole-set steps after rendering. Run with
one fault per project, exit codes of `entity validate --strict` / `entity new --dry-run` / `entity new`, and what the last
one had written by then:

| Fault | Before | Now |
|---|---|---|
| unknown `emits:` | 0 / 1 / 1, the entity skipped | 1 / 1 / 1, the same |
| a junction to a missing entity, or over an entity's table; an entity over an installed subsystem's; a bad job or provider YAML; a leftover `relationship:` file (PART-3); a live feed of one person's rows; a database client with no scope; under pattern-stack the bridge without events and jobs | 0 / 1 / 1, nothing | 1 / 1 / 1, nothing |
| one relation key declared twice; a grant on an entity that isn't there; a file codegen didn't write where `electric.sql` goes; under pattern-stack a junction across two contexts, whose modules then need each other | 0 / 1 / 1, 30 to 45 files | 1 / 1 / 1, nothing |
| a 94-byte index name; an index, a unique or a check on an unknown column; one unique twice; a bad event YAML; an `electric` hop to an `api` entity; a relation keyed `link` on an `electric` entity; two jobs exported under one name | 0 / 0 / 1, 15 to 53 files | 1 / 1 / 1, nothing |
| a trigger on an event nobody declares, in a project that declares none | 0 / 0 / 0, all of it | 1 / 1 / 1, nothing |

Moving the 63-byte rule, as the issue proposes, fixes one fault of the fourth row's.

**The decision.** One list, `preflightEntityTargets`, called by `entity new` (real and dry), `junction new` and
`entity validate`. Every check it had stays, and the refusals `entity new` made beside it join them: a bad event YAML, by
file; the database client's scope (SCOPE-1); what pattern-stack wiring has no output for. When none of that refuses the
whole run, it goes on to two more groups:

1. **The render inputs.** `templates/_shared/render-inputs.mjs`, run once with Bun as Hygen is, calls the entity prompt for
   every target that passed so far, writes nothing, and returns each throw as `{ file, message }`. It is the code that
   would refuse, so no rule is copied and `templates/entity/` is untouched. 45 entities took 0.54 s.
2. **The whole-set steps themselves.** `WHOLE_SET_STEPS` (`src/cli/shared/whole-set-steps.ts`) is one typed list each for
   `storage`, `nest` and `pattern-stack`: everything `entity new` does after Hygen, in order. The pre-flight runs each row
   with `dryRun`; the real run executes **the same rows**, so there is no second list to drift. Under `dryRun` a step
   builds all of its content and skips only the write. That holds the subsystem barrel and its job registry, the whole
   frontend tree, `electric.sql` and the feeds' routes, and the YAML jobs' files too, none of which could be built without
   writing before. The job registry reads jobs from their files, so the YAML jobs' files a run is about to write are
   handed to it (`plannedJobs`): it lists them, and finds a name used twice, before they are on disk.

Both are run-level: the run stops before Hygen whatever `--continue-on-error` says, because the barrels and the manifest
read the whole set (#915's reason). An entity with an `emits:` or `roles:` error keeps its own skip, and it doesn't switch
the new groups off: with that fault in one entity and an over-long index name in another, both are reported and nothing is
written. A check that can't run is a refusal, never a pass. What follows:

- `entity new` no longer half writes on these faults, and `--dry-run` predicts them. Their handling after rendering is
  gone; a file that can't be written still fails there, naming it. The dry run reports the pre-flight's own plans, not a
  second run, in one report per kind of target (`entity-new-report.ts`).
- **Stopped is one shape:** every refusal is in `failed[]` of the `stopped: 'pre-flight'` payload. So `access.error`,
  `sync.error` and `relations.error` are gone from the payloads, and a client with no scope is no longer a
  `status: 'error'` of its own. A pattern-stack dry run's payload names its skipped entities, as Nest's did.
- What a row has to tell the author it returns, and the command prints it: `barrels` returns the warning about a
  `drizzle.config.ts` that names a table twice (SCHEMA-1), on a real run only, since it says what to do once `schema.ts` is
  written. A way in's file (`trpc.ts`, `mcp.ts`, ADR-051) is one of the composition's, so it has no row of
  its own, and what it refuses is the `composition` row's refusal.
- `junction new` ends with a few of the same rows (`JUNCTION_STEPS`), and its own copies of them are gone.
- The bridge check reads the events just derived, not the last run's `registry.ts`, which is stale in a dry run:
  `generateBridgeRegistry` takes a required `events`, not `eventsGeneratedDir`. An empty set no longer skips the check:
  it means no event is declared, so every trigger is on an undeclared one.
- `entity validate` prints `analyzeDomain`'s errors, then the rejections (`rejectionIssues`). **The mapping:** a rejection is a
  message and its details, and is one error: its message and a bullet per detail. (Not one error per detail: a job's or a
  provider's first reason is its message, so the details alone would lose it.) The reason is therefore in the text and in
  `--json`, whose shape is unchanged. Some rules run in both, in the same words. When the analysis already reported the
  message for that file, the rejection is not repeated; a detail it reported is left out; and a heading whose details are
  all left out goes with them. The pre-flight's prefixes (`inheritance:`, `parts:`, `versions:`, `custom fields:`,
  `index names:`) are gone, so equal texts are equal. A fault the two word differently (a reference to an entity that isn't there) is printed twice.
- One fault can stop a template and several steps with the same words. It is said once, with the file when one knows it.
- `entity new` and `junction new` print the `emits:` warnings, not the pre-flight, so `--strict` counts what it counted. The
  same goes for a project with no database file to check.
- `entity validate [dir]` lost `[dir]`: generation wouldn't read that folder. `--cwd` names another project.
  `just validate-entities` takes a project folder.
- **`entity validate` is the stricter one, and is what CI should run.** The pre-flight is in all three commands; its own
  analysis (`analyzeDomain`) is in it alone, as before (see "Not in it").
- A refusal a step words itself names what is at fault, so it is printed without the output `generating` adds. Any other
  error in a step (a folder where a file goes, a bug) says nothing about where, and keeps the file (`isForeignError`).
  No rejection is cut at 500 characters, as `printError` cuts other errors: its end is often the list to choose from.
- A dry run names what the real run would delete, in the same words, and `--json` lists it as `removed` in both: the other
  wiring's files after a switch, and the registry of a bridge that was uninstalled. (The live feeds' files are in
  `sync.removed`, as before.) It leaves out a `.env.example` that is the project's own.
- One warning is new, in `entity validate` only (`src/parser/validate-check-words.ts`): a bare word in a `checks:` rule that
  is no column but is one or two letters from one. `size > 0 and sise < 5` passed: a rule that names no column is refused,
  but `sise` alone could be a keyword. The word after `extract(` is not said: `weeks > 0 and extract(week from
  starts) < 53` is right.
- **Not the project's fault, so not in it:** uncommitted changes in the generated output, and an entities folder with no
  YAML in it (`entity new --all` has nothing to do; `entity validate` says 0 checked and exits 0).

**The same bytes.** Four projects (Nest and pattern-stack, vendored and package; events, jobs, bridge and integration
installed; providers, YAML jobs, a junction, live feeds, the frontend and the semantic model) generated by the code before
and after this part, `entity new`, `junction new`, `entity new` again: no file differs.

## 3. `--json` never fails in silence (#889)

**The problem.** `printError` did nothing in JSON mode. Of 13 failing commands run with `--json`, 11 printed nothing at
all, `project graph` and `entity validate` among them; a bad config or an unknown command printed coloured text. Worse,
five commands stopped on uncommitted changes in text mode only (`if (!isJsonMode()) return 1`). Run: `subsystem remove
cache` kept an edited file; `subsystem remove cache --json` deleted it and exited 0.

**The decision.** One owner, not 76 call sites: `runCli(cli, argv)` in `src/cli/run-cli.ts`, called by `index.ts`. In JSON
mode `printError` keeps its message, and `printJson`, the one way a payload is printed, notes that there was one. A
run that exits non-zero without a payload then prints #669's `{ command, status: 'error', error }`, from those messages or
from what stopped the command (a config that doesn't parse, an unknown command), without its stack. Beside a
payload, kept messages go to stderr, so a payload that leaves a reason out can't lose it, as `relationship new` lost it: it
printed `failed: []` over a manifest it could not write (that command went with its kind, PART-3). `entity new`'s own
copy of the envelope is gone, `skills install`'s too, and `project settings`' `{ ok: false, error }` is the same envelope
now. The stops (`junction new`, `skills install`, `subsystem install`, `subsystem remove`, and `relationship new` until PART-3) are
`printError` and exit 1 in both modes.

`project inspect` printed its JSON past `printJson`, so it would have got a second document. `analyze` and `stats` go
through it now; `doc` under `--json` prints its markdown in a payload (it printed bare markdown), and `--output` says which
file it wrote.

Hygen's output is captured under `--json`: its lines no longer come before the payload of `entity new` and `junction
new`, and an entry in `failed[]` has Hygen's reason, or, when it gave none, what was on stderr and how it ended
(Linux's `sh` writes "Killed" there by itself, and that alone says too little). What the
templates warn of goes to stderr, as in text mode.

Studio's `getGraph`, `getSurface`, `getAccess` and `validateProject` share one reader (`src/studio/server/cli-answer.ts`) that
turns the envelope into the 502's detail.

## 4. A partial answer is reported as one (#671)

The graph and the manifest hold nothing from a pattern: `project graph --json` is byte-identical with a pattern file that
throws. What made them partial is a definition that doesn't load: it was dropped, exit 0, not a word.

- **`project graph`** still prints the graph, so one bad file doesn't blank Studio's canvas. It adds `errors[]` (the
  loader's and the analysis's), prints them in text mode, and exits 1, as `project inspect` does on any error. Studio
  reads the graph and not the exit code, and shows the files the canvas lacks something of, each with its reason, in a
  strip above it: `GraphResponse.unread`, by the errors' `type`. That is a file that didn't load, and a file that declares
  an entity another file declares too, since the two share one card. Whatever else the analysis found is not in it: those
  cards are drawn.
- **`project inspect --kind manifest`** refuses when a definition doesn't load: before it writes, and before it answers
  "up to date", so a manifest an older version wrote over a partial set isn't vouched for. A pattern file isn't its
  business (nothing in the manifest comes from one), so it no longer loads them.
- **`orchestration list`** lists what loaded and adds `loaderErrors`, exit 1, as `orchestration validate` does.

## 5. `codegen dev` uses its own database and the app's own path (#693, #527)

**What was left.** On this base the push already got the dev stack's `DATABASE_URL` (`devStackEnv`), with a test of the string
and none of the push; and every `subsystem install` step already read the layout. Both starts still spawned `src/main.ts`,
and a failed push was a warning, exit 0.

`devEnv(ctx)` is the one environment of the push and the app: the caller's, with the stack's `DATABASE_URL`, `REDIS_URL` and
`PORT` over it. `startApp(ctx)` is the one start `up` and `restart` share, and runs the layout's `mainTs`; `project init`'s
"next steps" name it too. A failed push is an error: the app still starts (*revised below*), the JSON carries `schema: { pushed, error }`
(null with no `drizzle.config.ts`), and the command exits 1. The error is the push's stderr, whole, and the end of its
stdout: drizzle-kit prints its progress on stdout, and on stderr what went wrong, which for a refused statement is the
reason and then the whole SQL. A push stopped for taking 30 s says that, not that
drizzle-kit is missing. With no `bun` to run it, the app never started: an error, exit 1, where it was "app started (PID
undefined)" and a crash. Studio's push keeps the project's own environment: it starts no
stack.

**Revised 2026-12-23 (DATABASE-1, KEY-1): after a push that failed the app is not started.** A push that stopped half way can leave the
database without its keys, those that hold a row to its tenant among them, and the app would write to it. `app.error` in the JSON says so,
as it does for an app that never started. `dev up` pushes as `codegen project database --push` does, so the error is both of drizzle-kit's
streams, whole, and a push gets 5 minutes. The rest stands: the stack's own database, `schema: { pushed, error }`, exit 1.

## 6. The gates (#298, #885, #932, #920)

- **#298:** most of it was fixed by `tscGateErrors` (#688) and a tracked `.mise.toml`. What was left: `run-smoke-frontend.ts` read
  only the diagnostics tsc printed, and it and the capability smoke mapped a null exit status to 0. The frontend smoke reads
  tsc through `tscGateErrors`, and no harness or test maps a missing status to 0.
- **#885:** `runPinned` (`src/__tests__/_pinned-tools.ts`) spawns the repo's own `tsc` or `hygen` for every test that used
  `bunx` (TypeScript 7.1.2 from a temp folder; the repo pins 6.0.3). `integration-source-rendering.test.ts` had been passing on
  nothing: with a type error written into the module it renders, it still passed. Its `baseUrl` stopped either compiler at the
  config, and it kept only lines naming its module. Without the `baseUrl` it showed 21 errors in its own copy of part of the
  runtime, so it compiles against the runtime itself, and the same broken module now fails it.
- **#932:** the project golden reads its junctions and relationships from an empty folder it makes. The baseline's prompt
  reads the repo root too, so `run-test.ts` stops, naming a leftover folder.
- **#920:** the baseline writes its `runtime/` outputs under `test/tmp/baseline/`. `compare` also holds the five tracked event
  files to the snapshot; only `run-test.ts baseline`, the explicit update, writes them. A run broken on purpose after the wipe
  leaves `git status` as it was.

## Tests (by part; each failed before its part)

2. `entity-validate-verdict.test.ts`: a case per fault in part 2's table. `entity validate` exits 1 naming what is at fault
   and the reason, in text and in JSON, `--dry-run` agrees, and `entity new` writes nothing (`emits:` alone keeps its
   per-entity skip). Also "an `emits:` fault in one entity doesn't switch the other checks off"; "a stale `registry.ts`
   doesn't decide a trigger"; "a fault both lists find is printed once"; "a sound project: every command exits 0"; "a
   project that was already generated, and moved on" (each wiring to the other, the bridge uninstalled): the tree is the
   same byte for byte after `validate` and `--dry-run`, and what the dry run names is what the real run deletes; a reason is
   never cut; a step's foreign error names its file. `emit-jobs.test.ts`: the first `entity new` lists the YAML jobs it
   writes, under both wirings. `validate-check-words.test.ts`: what is warned of, and what is not.
   `render-inputs.test.ts`: the prompt is asked and nothing written; a project's own printing doesn't get in the way; a
   check that can't run, or dies halfway, is a refusal.
3. `json-failures.test.ts`: the 11 commands, a bad config, a bad option and an unknown command each print one parseable
   envelope, with text mode's exit code; `project inspect` analyze, stats and doc over a project with errors print exactly
   one document; an error a payload leaves out is on stderr; a failed render has Hygen's reason, and nothing comes before
   the payload; uncommitted changes stop all five in JSON mode, and the edited file survives. `cli-answer.test.ts`: each of
   Studio's four readers passes the reason on, and an answer without what was asked is a failure.
4. `partial-answers.test.ts`: the three commands of part 4, in text and in JSON; a manifest an older version left over a
   partial set; and that a pattern file that throws changes nothing in one. `cli-answer.test.ts`: `getGraph` over a project
   with files that don't load. `tools/studio/src/__tests__/unread-files.test.tsx`: the page shows each with its reason.
5. `dev-stack.test.ts`, with stand-ins for `docker`, `bunx`, `bun` and `curl` on `PATH`: the push and the app get the
   stack's URL whatever the shell has (the push's half passed before); `up` and `restart` run `apps/api/src/main.ts`; a failed
   push is said, exits 1, and the app is not started (it was, until the revision in part 5); no drizzle config is no failure; no `bun` is said, without a crash;
   `project init`'s next steps name the app's own `main.ts`. `dev-drizzle-push.test.ts`: a push stopped for time, and a long
   output's end.
6. `gates-can-fail.test.ts`: no unit test spawns `bunx` (the CLI's own `bunx --bun hygen` is the product's); no harness or
   test reads a missing exit status as 0; every smoke that runs tsc judges it with `tscGateErrors` (the baseline's own check,
   which holds the #680 expectation and fails on a silent exit, is the one other); no folder the baseline wipes holds a
   tracked file. The project golden: "a leftover junctions/ at the root changes nothing".

**Goldens:** none moves.

## What an upgrading app sees

- `entity validate` and `--dry-run` fail where only `entity new` did. `entity validate <dir>` is gone.
- Two faults no command refused are refused by all three: a trigger on an event no YAML declares, in a project that declares
  no event at all; and a bad event YAML on a SQLite target, or under pattern-stack without the events subsystem.
- **One entity the templates refuse stops the whole run,** whatever `--continue-on-error` says. With a `belongs_to` to an
  entity that isn't there in `note`, `tag` used to be generated; now nothing is. (`emits:` and `roles:` errors still skip
  only their entity.)
- **`junction new` refuses a project `entity new` refuses,** for faults in files it doesn't write: a trigger on an undeclared
  event, an `electric` hop to an `api` entity, a bad event YAML. It used to exit 0.
- `--json` runs that fell through a dirty tree now stop; pass `--force`. That includes a set-up script in a vendored project
  that installs two subsystems in a row without a commit: `events` writes three of the bridge's files, and `bridge --json`
  then stops on them, as it always did in text mode. The refusal says that codegen wrote them, and that a commit or
  `--force` gets past it. `project inspect --kind doc --json` prints a
  payload, not markdown, and `project settings --json` that can't read a provider YAML has `status: 'error'`, not `ok: false`.
- `dev up` exits 1 when the schema push fails, and doesn't start the app (revised, part 5); its `--json` has a `schema` key, and `app` has an `error`.
- `project graph` and `orchestration list` exit 1 on an error, with the answer they gave before and the errors beside it.
  `project inspect --kind manifest` refuses a project with a definition that doesn't load.
- `entity new --json` that is refused for its access declarations, its feeds, a relation key or an unscoped client has the
  reason in `failed[]` (`stopped: 'pre-flight'`), not under `access.error`, `sync.error`, `relations.error` or `error`.

## Not in it

- **`entity validate` refuses four things `entity new` and `--dry-run` accept,** as before: a `queries: by:` on a field that
  isn't there (the repository then reads `t.ghost`), a `has_many` or `has_one` to an entity that isn't there, a metric over
  no measure, and an app pattern's column that is also a field. They are `analyzeDomain`'s. Moving them into the pre-flight
  is another change; until then CI should run `entity validate`.
- A failed semantic model stays a warning.
- `junction new` runs the pre-flight over its two parents; its own prompt's refusals still come from Hygen.
- Found, for their own issues: `subsystem list` shows a package project's installed subsystems as `available`, and jobs'
  backend as `unknown`; `subsystem remove` finds nothing to remove in package mode; `subsystem install` doesn't refuse a
  SQLite target.
