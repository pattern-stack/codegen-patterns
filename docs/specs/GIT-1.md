# GIT-1: the git check knows the files codegen wrote

`entity new` and `junction new` stop when git shows uncommitted work where they write. That included
their own last output, so one command after another could not pass in a repository, the message named no file, and
`--force` wrote over anything.

## The record

`codegen/written.json` inside the git directory (`git rev-parse --git-path`): path from the repository's root → sha256,
or `deleted`. Per worktree, never committed, no ignore line. An entry whose file is no longer uncommitted is dropped. A
record that can't be read counts as empty and is said; one that can't be written is said.

**Only what the run wrote is recorded.** Every write codegen makes into a project goes through
`src/utils/written-files.ts`, which fingerprints the content being written (a copy: the source);
`written-files-sites.test.ts` refuses a write made some other way. Hygen writes in a child process, so its log is read and each file fingerprinted when that
target's render ends. No folder is listed to find out what codegen wrote. What somebody saves into a file
after the run wrote it is theirs.

`entity new`, `junction new`, `subsystem install`, `project init`, `project update`,
`project upgrade-auth` and `project upgrade-openapi` record. In all but the first two, a file that was already
uncommitted and not codegen's when the command started is not recorded, unless the command changed it into a file with a
codegen banner: a block added to a file the owner had edited does not make the edit codegen's, and nor does putting it
back.

## What stops a run

An uncommitted file is **codegen's own** when it still has the recorded content.

1. Without `--force`: any other uncommitted file under the backend source, the modules or the generated folder, and
   any other one anywhere that the run would write (the frontend tree, the composition's `.env.example`), git-ignored
   ones aside. A file that is only deleted has nothing left to lose: it stops the run only when the run would write it
   again, under the three checked folders.
2. Always: a file the run would write that codegen **didn't make**, which is one that is uncommitted (git-ignored
   counts), not its own, and without a codegen banner. The banners are one list, `CODEGEN_BANNER_PREFIXES`
   (`src/utils/generated-file.ts`), in every comment form codegen prints (`//`, `--`, `<!--`, and `#` for
   `.env.example`). Commit it or move it. An author's emit-once file is never written over, so it never stops a run.

The first ten files are named; `--json` lists all of them in `files`.

## What a run would write

- Whole-set steps: each row of `WHOLE_SET_STEPS` has `files(result)`, read from its dry run. A new step has to say.
- Templates: each target rendered with hygen's `--dry`. A second render costs as much as the first, so it happens only
  when something under the modules folder needs protecting. A dry render that fails stops the run.

`git-check-planned-files.test.ts` holds the list to what a run really writes, under Nest and pattern-stack wiring.

## git

`git status --porcelain -z --untracked-files=all` with literal pathspecs. A repository inside the app (a submodule, a
nested clone) is asked about its own files. A git that fails, or a `.git` git can't open, stops the command: it used to
count as clean. With a `.git` and no git to run, the three generators stop and say so; with `--force` they go on and say
nothing could be checked. No repository is still no check. `subsystem install` / `remove`, `project update` and
`skills install` read git the same way, stop with the same message, skip their check under `--force`, and keep their own
rules, which don't read the record.

## Limits

- **A save into a file the run has still to write is lost.** The check runs once, before the first render, so the window is
  the time from there to that file's write: up to nearly the whole run. Checking again before each target's render would
  bring it down to one render; not built.
- **A save between a template's write and its fingerprint is taken as codegen's**, and the next run writes over it.
  That is the rest of one target's hygen process. Measured for one entity (17 files, five runs, a machine at load 27):
  4 to 82 ms. A measurement, not a guarantee: it grows with the number of files a target writes and with the load.
  Files written in this process are fingerprinted from their content and have no window after the write.
- **Only what the app's repository shows is checked.** A git-ignored file with a codegen banner, backend or frontend, is
  written over, edited or not. So is any uncommitted file of a frontend tree in another repository beside the app.
- **What the write-site test does not see:** a write function passed around under another name
  (`const put = fs.writeFileSync`), an async `fs` call on a namespace not called `fs`, `fsp` or `promises`, a file
  handle's own `write`, a library that writes for us (anything but ts-morph's `save`), and a hygen log line other than
  `added`, `FORCED` and `inject`. Studio's server and `runtime/` are not scanned: neither generates.
- A run that is killed records nothing; its files count as uncommitted work until committed.
