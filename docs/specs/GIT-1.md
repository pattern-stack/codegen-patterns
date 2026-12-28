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

## What `entity new --all` names and leaves

The generated files no definition writes any more (`src/cli/shared/leftover-files.ts`). Codegen deletes, moves and
changes none of them: from the disk alone a leftover can't be told from a copy, or from another app's module. The author
looks and deletes.

They are looked for after everything is written, only on `--all`, and only when nothing failed or was refused. A dry run
uses the same finder before writing. A file is named when all of these hold:

1. It is under the modules folder, and its first line is the banner naming a YAML of the entities or junctions folder
   (`generatedBannerSource`, `templates/_shared/generated-banner.mjs`, the one reader of the banner).
2. That YAML is gone, or the file is not in the folder the YAML's files go to.
3. A run over the set as it is now would not write it (a dry render of the folder's definition).

The warning says what the leftovers do to the type check: the app won't compile until they are gone; it may not,
when only the folder moved (a changed `context:`: the old copy compiles while nothing else in the definition changes) or
in a folder a definition still writes to; on a storage-only target it still compiles.

A modules folder outside the project's own (by real path) is not looked at, since another app may write there. Nor is one
where a folder below the project's, down to the modules folder, has a `codegen.config.yaml` of its own: it is in another
app.

Files are listed by module folder and YAML, with the folder the definition writes to now when it is still there, and the
files without a banner of ours beside them (a link as itself, a `node_modules` as the one folder). The command printed is `git rm -r <folder>`. In a folder that holds, or lies
in, one a definition writes to, it is `git rm <files>`. When git's index has none of the folder's files, or there is no
repository, it is `rm`. When git can't say, there is no command. `--json` has `leftovers`: `from`, `folder`, `files`,
`own`, `writesTo?`, from the project's folder. It is absent from a run that doesn't look, and from one that
could not: the reason is then in `warnings`. The exit code doesn't change.

Limits:

- A stale file in a folder its definition still writes to (a query taken away) is not named.
- `paths.entities` changed and a definition deleted in one step: the banner names a YAML outside the folder, so the files
  are not named.
- `entity new --all` with no entity left stops before it gets here.
- The frontend tree is not looked at.
- An `entity.name` changed in the same YAML with the same `plural:`: the old files are in the folder the YAML writes to
  and name it, so they are not named, and the app doesn't compile.
- A `modules_dir` with brackets: `git rm` reads them in the printed path as a pattern.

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
