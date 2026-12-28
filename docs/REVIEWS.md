# Claude's reviews on GitHub

Claude reads each pull request and keeps **one comment** on it up to date. The comment says which commit it read. When nothing is wrong it is one line.

| You | Claude |
|---|---|
| Open a draft | Takes a quick look: is this going the right way? |
| Mark it ready, or open it ready | Reviews it properly, once. What has to be fixed before merging also becomes a comment on its line |
| Push, rebase, restack | Nothing |
| Tick **Ready to merge** in the comment, or add the label `ready-to-merge` | Final check: what became of each earlier finding, everything new, and the change as a whole. It says "Ready to merge" or "Not yet", and why |
| Push while that is on | Reads only what is new. After a restack that leaves the change the same, nothing |
| Untick it, or take the label off | Stops, also in the middle of a review |
| Tick **Review again now** | Reviews it all once more, and the box unticks itself |
| Write `@claude` in a comment | Answers. This is a separate thing, and it can push to the branch when asked |

The label and the checkbox are the same switch. Only people who can push here can use it.

**Older pull requests.** The first two rows count from one number on: `AUTOMATIC_FROM` in `.github/workflows/claude-code-review.yml`. An older one is
reviewed when somebody puts the label on, or ticks a box if it has the comment.

**Stacks.** Each pull request is judged on its own change, in a copy that also has the ones below it and the newest `main`. If that doesn't fit together, the comment
asks for a rebase and the review goes on without `main`. Switch on the top one, and its final check also reads the whole stack as one change, unless that is too
large: then the comment says so.

**Large ones.** Nothing is cut. Recorded output and lock files go in a file of their own. The comment warns when the rest is over 400,000 characters, and names each file
that Claude says it didn't read to the end. Then the final check says "Not yet", and those files count as new the next time.

**What it looks for:** what breaks. Generated code that is wrong or doesn't compile, a generator that no longer agrees with its templates, snapshots or docs, rows or
access that leak, tests that can't fail, private names, text that claims what the code doesn't do. Not style, and never backwards compatibility.

**What it can't do:** push, approve or merge. No review is a required check, so a failed one never blocks a merge. If a review breaks off, the comment says so.

## This repository is public

- **Only what people with write access wrote reaches Claude.** Others' comments and answers are left out, and so are the texts of issues and pull requests that they opened.
  A pull request from a fork gets no review. `@claude` doesn't answer on one, nor below a stranger's text.
- **`@claude` answers only people with write access.** Anybody with a merged commit can start the run, but a script asks GitHub for their rights before Claude starts. If that
  can't be found out, there is no answer.
- **Tokens are kept away from Claude by its settings, not by what it is told.** It has no shell and no web, and its own tools read only the checkout. For `@claude` that is
  the checkout without `.git`, where the action keeps its GitHub token, and `/tmp`, where the pictures from comments are. `test_claude.py` tries to get made-up tokens out past
  these settings, for the reviews and for `@claude`'s own tools. It doesn't try the GitHub tools that the action adds to `@claude`, for its comment and its commits.
- **The price:** `@claude` can change files and commit them, but can't run tests or read the logs of a run.
- **The log of a run is public** and shows the prompt, the settings and the findings, never what Claude read.

## Changing it

The rules are in `.github/review/`, what Claude is told in the `prompt` files there, and people to ask when the switch goes on in `ASK_WHEN_READY` in
`.github/workflows/claude-code-review.yml`. After a change run `python3 .github/review/test_review.py`; with `--table` it shows what every event does.
`test_claude.py` runs the real Claude Code against a pretend API that tries to steal made-up tokens; the top of it says how to run it on a Mac. Run it when the pinned
action, a tool or a permission changes. `review-tests.yml` runs both on a pull request. Reviews always follow the rules that are on `main`, so a change to them works only
once it is merged.
