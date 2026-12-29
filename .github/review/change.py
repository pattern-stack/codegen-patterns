"""What a pull request changes, read with git. No file of the pull request is ever run."""
import hashlib
import json
import os
import re
import subprocess
from collections import Counter
from pathlib import Path

# What the generator wrote and a test compares: worth reading, but one change repeats in hundreds of files.
SNAPSHOT = re.compile(r"^test/(baseline|[\w-]+-golden)/(?!(.*/)?(entities|junctions)/)|/__snapshots__/|(^|/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$")
FOLDED = "="  # in front of one fingerprint for a whole file
DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--full-index", "--src-prefix=a/", "--dst-prefix=b/"]


def git(*args, ok=(0,), env=None):
    done = subprocess.run(["git", "-c", "core.quotePath=false", *args], capture_output=True, env={**os.environ, **(env or {})})
    if done.returncode not in ok:
        raise SystemExit(f"git {' '.join(args)}: {done.stderr.decode(errors='replace').strip()}")
    return done.returncode, done.stdout.decode(errors="replace").strip("\n")


def merge(ours, theirs):
    """The commit that merging gives, without touching any files; None when it conflicts."""
    if not git("merge-base", "--is-ancestor", theirs, ours, ok=(0, 1))[0]:
        return ours
    code, tree = git("merge-tree", "--write-tree", "--no-messages", "--name-only", ours, theirs, ok=(0, 1))
    if code:
        return None
    who = {f"GIT_{role}_{what}": value for role in ("AUTHOR", "COMMITTER") for what, value in (("NAME", "review"), ("EMAIL", "review@localhost"))}
    return git("commit-tree", tree.split("\n")[0], "-p", ours, "-p", theirs, "-m", "for the review", env=who)[1]


def combine(head, base_ref, trunk):
    """-> (where the own change starts, the commit to read it in, what stands in the way of merging)."""
    base, main = f"refs/remotes/origin/{base_ref}", f"refs/remotes/origin/{trunk}"
    start, tree, notes = git("merge-base", base, head)[1], head, []
    if base_ref != trunk:
        merged = merge(tree, base)
        if merged is None:
            notes.append(f"it conflicts with `{base_ref}`, the branch below: please rebase (read without the newest `{base_ref}`)")
        elif git("merge-base", "--is-ancestor", base, head, ok=(0, 1))[0]:
            notes.append(f"`{base_ref}`, the branch below, has changed since: please rebase the stack")
        tree = merged or tree
    merged = merge(tree, main)
    if merged is None:
        notes.append(f"it conflicts with the newest `{trunk}`: please rebase (read without the newest `{trunk}`)")
    return start, merged or tree, notes


def write_tree(commit, folder):
    index = {"GIT_INDEX_FILE": str(Path(git("rev-parse", "--absolute-git-dir")[1]) / "review-index")}
    git("read-tree", commit, env=index)
    # A symbolic link becomes a small file that says where it points, so none can lead out of the folder.
    git("-c", "core.symlinks=false", "checkout-index", "--all", f"--prefix={folder}/", env=index)


def walk(text):
    """A git diff, line by line -> (path, sign, number in the new file or None, text). The sign is "" outside the hunks."""
    path, old, new, number = None, 0, 0, 0
    for raw in text.split("\n"):
        if old > 0 or new > 0:  # inside a hunk any text can follow the sign, also "+++ b/…"
            sign, rest = raw[:1] or " ", raw[1:]
            if sign == "\\":
                yield path, sign, None, rest
            elif sign == "-":
                old -= 1
                yield path, sign, None, rest
            else:
                new -= 1
                old -= sign != "+"
                yield path, sign, number, rest
                number += 1
            continue
        hunk = re.match(r"@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", raw)
        if hunk:
            old, number, new = int(hunk[1] or 1), int(hunk[2]), int(hunk[3] or 1)
        elif raw.startswith("diff --git "):
            # Without renames both names are the same, so half of the rest is the name.
            path = raw[len("diff --git a/"):][:(len(raw) - len("diff --git a/ b/")) // 2]
        yield path, "", None, raw


def numbered(text):
    """The diff with each line's number in front."""
    return "\n".join(raw if not sign else f"{number or '':>6} {sign}{raw}" for _, sign, number, raw in walk(text))


def split(text):
    """-> (the numbered diff without snapshots, the snapshots, a list of the files and where each one starts)."""
    parts, at, files = {"change.diff": [], "snapshots.diff": []}, None, []
    for line in numbered(text).split("\n") if text else []:
        if line.startswith("diff --git "):  # lines inside a hunk start with a number or a space
            path = line[len("diff --git a/"):][:(len(line) - len("diff --git a/ b/")) // 2]
            at = "snapshots.diff" if SNAPSHOT.search(path) else "change.diff"
            files.append(f"{at}, line {len(parts[at]) + 1}: {path}")
        parts[at].append(line)
    return "\n".join(parts["change.diff"]), "\n".join(parts["snapshots.diff"]), "\n".join(files)


def commentable(text):
    """{path: {line: text}}: the lines GitHub takes a comment on."""
    lines = {}
    for path, sign, number, raw in walk(text):
        if number:
            lines.setdefault(path, {})[number] = raw
    return lines


def own_change(start, head, *options):
    return git(*DIFF, *options, start, head)[1]


def blocks(start, head):
    """The own change in pieces -> [(path, line, text, fingerprint)].

    A piece is a run of changed lines with nothing around it, so a rebase doesn't alter it, wherever it ends up
    in the file. Not `git patch-id --stable`: that skips spaces, so new indentation would go unread, and it counts
    the lines around a change, so a neighbour's edit on main would look like a new one.
    """
    found, piece, index = [], None, ""

    def close():
        if piece:
            path, line, lines = piece
            text = "\n".join(lines)
            found.append((path, line, text, hashlib.sha256(f"{path}\0{text}".encode()).hexdigest()[:8]))

    for path, sign, number, raw in walk(own_change(start, head, "--unified=0")):
        if sign:
            piece = piece or [path, number, []]
            piece[1] = piece[1] or number
            piece[2].append(sign + raw)
            continue
        close()
        piece = None
        if raw.startswith("index "):
            index = raw
        elif raw and not raw.startswith(("diff --git ", "--- ", "+++ ", "@@ ")):  # a mode, a new or deleted file, a picture
            piece = [path, None, [raw + (f" ({index})" if raw.startswith("Binary") else "")]]
            close()
            piece = None
    close()
    return found


def fingerprints(pieces):
    """{path: "all the fingerprints in that file, one after the other"}, small enough for the hidden marker."""
    seen = {}
    for path, _, _, mark in pieces:
        seen[path] = seen.get(path, "") + mark
    return seen


def fold(marks):
    """One fingerprint for all of a file's: any change in the file then makes the whole file new."""
    return marks if marks.startswith(FOLDED) else FOLDED + hashlib.sha256(marks.encode()).hexdigest()[:8]


def fit(seen, room):
    """The fingerprints, with the files that have the most folded until all of it fits in `room` characters."""
    seen, size = dict(seen), len(json.dumps(seen, separators=(",", ":")))
    for path in sorted(seen, key=lambda path: -len(seen[path])):
        if size <= room:
            break
        size -= len(seen[path])
        seen[path] = fold(seen[path])
        size += len(seen[path])
    return seen


def since(seen, pieces):
    """-> (the pieces that weren't there at the last review, {path: how many are gone since})."""
    now = fingerprints(pieces)
    same = {path for path, marks in seen.items() if marks.startswith(FOLDED) and path in now and fold(now[path]) == marks}
    seen = {path: now[path] if path in same else "00000000" if marks.startswith(FOLDED) else marks for path, marks in seen.items()}
    left = {path: Counter(re.findall(".{8}", marks)) for path, marks in seen.items()}
    new = []
    for piece in pieces:
        there = left.get(piece[0], Counter())
        if there[piece[3]] > 0:
            there[piece[3]] -= 1
        else:
            new.append(piece)
    return new, {path: sum(count.values()) for path, count in left.items() if sum(count.values())}
