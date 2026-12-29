#!/usr/bin/env python3
"""Tests for the reviews: a pretend GitHub, real git in a temporary folder, nothing over the network.

  python3 .github/review/test_review.py            run them
  python3 .github/review/test_review.py --table    show what every event does
"""
import contextlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import change
import comment
import review
from github import GitHubError

WORKFLOW = (review.HERE.parent / "workflows/claude-code-review.yml").read_text()
ASK = (review.HERE.parent / "workflows/claude.yml").read_text()
REPO = "o/r"
OFF, ON = False, True

# --- what every event does: (what happened, switch on before it, extra facts) -> (review, label set to, stops a running one)
OPEN = {"state": "open", "draft": False, "own_branch": True, "old": False}
DRAFT = {**OPEN, "draft": True}
OLD = {**OPEN, "old": True}


def facts(event, action, on=OFF, **more):
    return {"event": event, "action": action, "sender": "someone", "writer": True, "pr": OPEN, "on": on, "label": None,
            "before": (on, False), "after": (on, False), "changed": True, "final": False, **more}


def pr(action, on=OFF, **more):
    return facts("pull_request_target", action, on, **more)


def tick(on, before, after, **more):
    return facts("issue_comment", "edited", on, before=before, after=after, **more)


LABEL = {"label": "ready-to-merge"}
TABLE = [
    ("A draft is opened", pr("opened", pr=DRAFT), ("quick", None, False)),
    ("Opened ready", pr("opened"), ("deep", None, False)),
    ("Marked ready", pr("ready_for_review"), ("deep", None, False)),
    ("Opened or marked ready, switch on already", pr("ready_for_review", ON), ("final", None, False)),
    ("A draft is opened with the switch on", pr("opened", ON, pr=DRAFT), ("final", None, False)),
    ("Push, rebase or restack, switch off", pr("synchronize"), ("", None, False)),
    ("Push with something new, switch on", pr("synchronize", ON, final=True), ("new", None, False)),
    ("Push by @claude, switch on", pr("synchronize", ON, final=True, sender="claude[bot]", writer=False), ("new", None, False)),
    ("Restack, the change is the same, switch on", pr("synchronize", ON, final=True, changed=False), ("", None, False)),
    ("Push or restack before the final check finished", pr("synchronize", ON, changed=False), ("final", None, False)),
    ("Label put on by hand", pr("labeled", ON, **LABEL), ("final", None, False)),
    ("Label taken off by hand", pr("unlabeled", **LABEL), ("", None, True)),
    ("Label on and off again at once", pr("labeled", OFF, **LABEL), ("", None, False)),
    ("Label off and on again at once", pr("unlabeled", ON, **LABEL), ("", None, False)),
    ("Another label", pr("labeled", ON, label="bug"), ("", None, False)),
    ("Ready box ticked", tick(OFF, (OFF, OFF), (ON, OFF)), ("final", True, False)),
    ("Ready box unticked", tick(ON, (ON, OFF), (OFF, OFF)), ("", False, True)),
    ("Ready box ticked, label is there already", tick(ON, (OFF, OFF), (ON, OFF)), ("", None, False)),
    ("Again box ticked, switch off", tick(OFF, (OFF, OFF), (OFF, ON)), ("deep", None, False)),
    ("Again box ticked, switch on", tick(ON, (ON, OFF), (ON, ON)), ("final", None, False)),
    ("Both boxes ticked at once", tick(OFF, (OFF, OFF), (ON, ON)), ("final", True, False)),
    ("Our comment edited, no box changed", tick(ON, (ON, OFF), (ON, OFF)), ("", None, False)),
    ("Box ticked without write access", tick(OFF, (OFF, OFF), (ON, OFF), writer=False), ("", None, False)),
    ("Label put on without write access", pr("labeled", ON, writer=False, **LABEL), ("", None, False)),
    ("Opened by a bot", pr("opened", sender="dependabot[bot]", writer=False), ("", None, False)),
    ("Our own edit, if it ever came back", tick(OFF, (OFF, OFF), (ON, OFF), sender=comment.BOT, writer=False), ("", None, False)),
    ("From another repository", pr("opened", pr={**OPEN, "own_branch": False}), ("", None, False)),
    ("From another repository, label put on", pr("labeled", ON, pr={**OPEN, "own_branch": False}, **LABEL), ("", None, False)),
    ("From another repository, box ticked", tick(OFF, (OFF, OFF), (ON, OFF), pr={**OPEN, "own_branch": False}), ("", None, False)),
    ("An old one is marked ready", pr("ready_for_review", pr=OLD), ("", None, False)),
    ("An old one is marked ready, switch on already", pr("ready_for_review", ON, pr=OLD), ("final", None, False)),
    ("An old one gets the label", pr("labeled", ON, pr=OLD, **LABEL), ("final", None, False)),
    ("An old one, ready box ticked", tick(OFF, (OFF, OFF), (ON, OFF), pr=OLD), ("final", True, False)),
    ("An old one, again box ticked", tick(OFF, (OFF, OFF), (OFF, ON), pr=OLD), ("deep", None, False)),
    ("Push to an old one, switch on", pr("synchronize", ON, final=True, pr=OLD), ("new", None, False)),
    ("On a closed pull request", tick(OFF, (OFF, OFF), (ON, OFF), pr={**OPEN, "state": "closed"}), ("", None, False)),
]


class Decision(unittest.TestCase):
    def test_every_row(self):
        for what, given, (kind, switch, stop) in TABLE:
            with self.subTest(what):
                result = review.decide(given)
                self.assertEqual((result["kind"], result.get("switch"), bool(result.get("stop"))), (kind, switch, stop))

    def test_a_refused_tick_is_put_back(self):
        self.assertTrue(review.decide(tick(OFF, (OFF, OFF), (ON, OFF), writer=False)).get("sync"))

    def test_an_edit_without_a_tick_is_left_alone(self):
        self.assertFalse(review.decide(tick(ON, (ON, OFF), (ON, OFF))).get("sync"))

    def test_the_again_box_is_always_unticked(self):
        for on in (OFF, ON):
            self.assertTrue(review.decide(tick(on, (on, OFF), (on, ON))).get("sync"))


# --- the conditions in the workflow file itself

def expression(job, workflow=WORKFLOW):
    """The `if` of a job, as Python."""
    part = re.search(rf"^  {job}:\n(.*?)(?=^  \w+:\n|\Z)", workflow, re.M | re.S)[1]
    text = re.search(r"^    if: (?:>-\n((?:      .*\n)+)|(.*)\n)", part, re.M)
    text = " ".join((text[1] or text[2]).split())
    text = text.replace("github.event.pull_request.labels.*.name", "names").replace("&&", " and ").replace("||", " or ")
    return re.sub(r"github\.([\w.]+)", r"at('\1')", text)


def starts(name, event, job="decide", workflow=WORKFLOW):
    def at(path):
        value = {"event_name": name, "event": event, "repository": REPO}
        for key in path.split("."):
            value = (value or {}).get(key)
        return value
    names = [label["name"] for label in (event.get("pull_request") or {}).get("labels", [])]
    return bool(eval(expression(job, workflow), {"at": at, "names": names, "fromJSON": json.loads, "contains": lambda where, what: what in (where or "")}))


class Workflow(unittest.TestCase):
    def test_which_events_start_a_run(self):
        switch, other = {"name": "ready-to-merge"}, {"name": "bug"}
        of = lambda action, labels=(), repo=REPO, **more: ("pull_request_target", {
            "action": action, "pull_request": {"labels": list(labels), "head": {"repo": repo and {"full_name": repo}}}, **more})
        edit = lambda sender="User", author=comment.BOT, body=comment.MARKER, on_pr=True: ("issue_comment", {
            "action": "edited", "issue": {"pull_request": {} if not on_pr else {"url": "x"}}, "sender": {"type": sender},
            "comment": {"user": {"login": author}, "body": body}})
        for expected, event in [
            (True, of("opened")), (True, of("ready_for_review")),
            (False, of("synchronize")), (False, of("synchronize", [other])), (True, of("synchronize", [other, switch])),
            (True, of("labeled", [switch], label=switch)), (True, of("unlabeled", label=switch)),
            (False, of("labeled", [switch, other], label=other)), (False, of("unlabeled", [switch], label=other)),
            (False, of("opened", repo="stranger/r")), (False, of("labeled", [switch], repo="stranger/r", label=switch)), (False, of("opened", repo=None)),
            (True, edit()), (False, edit(sender="Bot")), (False, edit(author="someone")), (False, edit(body="hello")), (False, edit(on_pr=False)),
        ]:
            with self.subTest(event=event):
                self.assertEqual(starts(*event), expected)

    def test_who_can_start_the_run_in_which_we_ask(self):
        for name, thing in [("issue_comment", "comment"), ("pull_request_review_comment", "comment"), ("pull_request_review", "review"), ("issues", "issue")]:
            for who, expected in [("OWNER", True), ("MEMBER", True), ("COLLABORATOR", True), ("CONTRIBUTOR", True), ("FIRST_TIME_CONTRIBUTOR", False), ("FIRST_TIMER", False), ("NONE", False)]:
                for text in ("@claude look", "hello"):
                    with self.subTest(name=name, who=who, text=text):
                        event = {thing: {"body": text, "author_association": who}}
                        self.assertEqual(starts(name, event, "claude", ASK), expected and text != "hello")
        # Below a member's own words it is the asker who counts, not the one who opened the issue.
        event = {"comment": {"body": "@claude", "author_association": "NONE"}, "issue": {"body": "@claude", "author_association": "OWNER"}}
        self.assertFalse(starts("issue_comment", event, "claude", ASK))

    def test_the_action_runs_only_after_our_own_check_and_with_its_list(self):
        # Anybody with a merged commit starts the job, so this is what keeps them out. A step whose `if` has no
        # always() or failure() in it is also skipped when an earlier one failed.
        steps = re.split(r"^      - ", ASK, flags=re.M)[1:]
        [ask] = [i for i, step in enumerate(steps) if "review.py ask" in step]
        [action] = [i for i, step in enumerate(steps) if "anthropics/" in step]
        self.assertLess(ask, action)
        self.assertEqual(re.findall(r"^ +if: (.*)", steps[action], re.M), ["steps.ask.outputs.answer == 'true'"])
        self.assertIn("\n        id: ask\n", steps[ask])
        self.assertIn("\n        run: python3 .github/review/review.py ask\n", steps[ask])  # nothing after it that hides a failure
        self.assertNotIn("continue-on-error", ASK)
        self.assertEqual([i for i, step in enumerate(steps) if "secrets." in step], [action])
        self.assertEqual(ASK.count("secrets."), 1)
        self.assertIn("include_comments_by_actor: ${{ steps.ask.outputs.people }}", ASK)
        self.assertIn('allow_fork_prs: "false"', ASK)
        self.assertNotIn("allowed_non_write_users", ASK)
        self.assertNotIn("allowed_bots", ASK)
        self.assertIn("--permission-mode acceptEdits", ASK)  # without it a model decides what no rule covers

    def test_what_claude_reads_is_not_printed_in_the_public_log(self):
        for text in (WORKFLOW, ASK):
            self.assertIn('show_full_output: "false"', text)
            self.assertNotIn("display_report", text)

    def test_no_github_token_is_near_the_reviewer(self):
        read = WORKFLOW.split("\n  read:\n")[1].split("\n  write:\n")[0]
        self.assertIn("persist-credentials: false", read)
        self.assertEqual(read.count("github.token"), 1)
        prepare = read[read.index("- name: Lay out"):read.index("# The plain half")]
        self.assertIn("GH_TOKEN: ${{ github.token }}", prepare)

    def test_the_setting_for_older_ones_is_a_number(self):
        self.assertRegex(WORKFLOW, r'\n          AUTOMATIC_FROM: "\d+"\n')

    def test_it_listens_to_these_and_nothing_else(self):
        self.assertEqual(re.findall(r"^  (\w+):\n    types: \[(.*)\]", WORKFLOW, re.M),
                         [("pull_request_target", "opened, ready_for_review, synchronize, labeled, unlabeled"), ("issue_comment", "edited")])

    def test_the_job_outlives_every_reading_step(self):
        job = int(re.search(r"^  read:.*?timeout-minutes: (\d+)", WORKFLOW, re.M | re.S)[1])
        self.assertGreater(job, max(kind["minutes"] for kind in review.KINDS.values()) + 5)

    def test_claude_never_gets_a_token_that_writes(self):
        jobs = dict(re.findall(r"^  (\w+):\n(.*?)(?=^  \w+:\n|\Z)", WORKFLOW.split("\njobs:\n")[1], re.M | re.S))
        self.assertEqual([name for name, text in jobs.items() if "CLAUDE_CODE_OAUTH_TOKEN" in text], ["read"])
        self.assertNotIn(": write", jobs["read"])

    def test_every_action_is_pinned(self):
        for file in (review.HERE.parent / "workflows").glob("claude*.yml"):
            for used in re.findall(r"uses: (.*)", file.read_text()):
                self.assertRegex(used, r"@[0-9a-f]{40} # v\d")


# --- git, for real

class GitCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(folder.name)
        self.run_git("init", "-q", "-b", "main")
        self.file("a.py", "".join(f"line {i}\n" for i in range(1, 31)))
        self.commit("start")

    def run_git(self, *args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@localhost", *args], check=True, capture_output=True, text=True).stdout.strip()

    def file(self, name, text):
        Path(name).write_text(text)

    def edit(self, old, new, name="a.py"):
        self.file(name, Path(name).read_text().replace(old, new))

    def commit(self, message):
        self.run_git("add", "-A")
        self.run_git("commit", "-qm", message)
        return self.run_git("rev-parse", "HEAD")

    def pushed(self, *branches):
        for branch in branches:
            self.run_git("update-ref", f"refs/remotes/origin/{branch}", branch)

    def pieces(self, base="main", head="HEAD"):
        return change.blocks(self.run_git("merge-base", base, head), head)


class Git(GitCase):
    def test_a_rebase_brings_nothing_new_even_next_to_other_edits(self):
        self.run_git("checkout", "-qb", "work")
        self.edit("line 15\n", "line fifteen\n")
        self.commit("work")
        before = change.fingerprints(self.pieces())
        self.run_git("checkout", "-q", "main")
        self.edit("line 13\n", "line thirteen\n")   # inside the three lines around the change
        self.edit("line 2\n", "line 2\nmore\nmore\n")  # moves it down
        self.commit("main moves")
        self.run_git("checkout", "-q", "work")
        self.run_git("rebase", "-q", "main")
        self.assertEqual(change.since(before, self.pieces()), ([], {}))

    def test_after_a_rebase_only_the_new_piece_is_new(self):
        self.run_git("checkout", "-qb", "work")
        self.edit("line 15\n", "line fifteen\n")
        self.commit("work")
        before = change.fingerprints(self.pieces())
        self.run_git("commit", "-q", "--amend", "-m", "other commit")
        self.edit("line 25\n", "line twentyfive\n")
        self.commit("fix")
        new, gone = change.since(before, self.pieces())
        self.assertEqual(([(p[0], p[1], p[2]) for p in new], gone), ([("a.py", 25, "-line 25\n+line twentyfive")], {}))

    def test_taking_a_piece_back_is_a_change(self):
        self.run_git("checkout", "-qb", "work")
        self.edit("line 5\n", "line five\n")
        self.edit("line 15\n", "line fifteen\n")
        self.commit("work")
        before = change.fingerprints(self.pieces())
        self.edit("line five\n", "line 5\n")
        self.commit("back")
        self.assertEqual(change.since(before, self.pieces()), ([], {"a.py": 1}))

    def test_new_indentation_is_new_though_patch_id_misses_it(self):
        patch_id = lambda: subprocess.run("git diff main HEAD | git patch-id --stable", shell=True, capture_output=True, text=True).stdout.split()[0]
        self.run_git("checkout", "-qb", "work")
        self.file("b.py", "if owed:\n    pay()\n    log()\n")
        self.commit("work")
        before, id_before = change.fingerprints(self.pieces()), patch_id()
        self.file("b.py", "if owed:\n    pay()\nlog()\n")
        self.commit("indent")
        self.assertEqual(patch_id(), id_before)
        self.assertEqual(len(change.since(before, self.pieces())[0]), 1)

    def test_pictures_modes_and_odd_names_count(self):
        self.run_git("checkout", "-qb", "work")
        Path("a b.png").write_bytes(b"\0\1\2")
        self.commit("work")
        before = change.fingerprints(self.pieces())
        self.assertIn("a b.png", before)
        Path("a b.png").write_bytes(b"\0\1\3")
        self.commit("other picture")
        self.assertTrue(change.since(before, self.pieces())[0])
        before = change.fingerprints(self.pieces())
        os.chmod("a.py", 0o755)
        self.commit("mode")
        self.assertEqual({p[0] for p in change.since(before, self.pieces())[0]}, {"a.py"})

    def test_a_renamed_file_goes_by_its_new_name(self):
        self.run_git("checkout", "-qb", "work")
        self.run_git("mv", "a.py", "moved.py")
        self.edit("line 15\n", "line fifteen\n", "moved.py")
        self.commit("work")
        self.assertEqual(change.commentable(change.own_change("main", "HEAD"))["moved.py"][15], "line fifteen")
        self.assertEqual(set(change.fingerprints(self.pieces())), {"a.py", "moved.py"})

    def test_lines_that_look_like_a_diff_are_text(self):
        self.run_git("checkout", "-qb", "work")
        self.file("n.md", "++ b/other.md\n-- a/x\n@@ -1 +1 @@\nlast")
        self.commit("work")
        text = change.own_change("main", "HEAD")
        self.assertEqual(change.commentable(text), {"n.md": {1: "++ b/other.md", 2: "-- a/x", 3: "@@ -1 +1 @@", 4: "last"}})
        self.assertIn("     4 +last", change.numbered(text))

    def test_a_folded_file_is_the_same_or_all_new(self):
        self.run_git("checkout", "-qb", "work")
        self.edit("line 5\n", "line five\n")
        self.edit("line 15\n", "line fifteen\n")
        self.commit("work")
        folded = {path: change.fold(marks) for path, marks in change.fingerprints(self.pieces()).items()}
        self.assertEqual(change.since(folded, self.pieces()), ([], {}))
        self.edit("line 25\n", "line twentyfive\n")
        self.commit("more")
        new, gone = change.since(folded, self.pieces())
        self.assertEqual((len(new), gone), (3, {"a.py": 1}))

    def test_no_link_leads_out_of_the_tree(self):
        self.run_git("checkout", "-qb", "work")
        os.symlink("/etc/hosts", "link")
        os.symlink("..", "folder")
        self.commit("links")
        change.write_tree("HEAD", "review-tree")
        self.assertEqual([p for p in Path("review-tree").rglob("*") if p.is_symlink()], [])
        self.assertEqual(Path("review-tree/link").read_text(), "/etc/hosts")

    def stack(self):
        self.run_git("checkout", "-qb", "low")
        self.file("low.py", "low\n")
        self.commit("low")
        self.run_git("checkout", "-qb", "top")
        self.edit("line 15\n", "line fifteen\n")
        return self.commit("top")

    def test_a_stacked_one_is_its_own_change_in_a_tree_with_everything(self):
        head = self.stack()
        self.run_git("checkout", "-q", "main")
        self.file("new.py", "new on main\n")
        self.commit("main moves")
        self.pushed("main", "low", "top")
        start, tree, notes = change.combine(head, "low", "main")
        self.assertEqual((list(change.commentable(change.own_change(start, head))), notes), (["a.py"], []))
        change.write_tree(tree, "review-tree")
        self.assertEqual(sorted(p.name for p in Path("review-tree").iterdir()), ["a.py", "low.py", "new.py"])
        self.assertIn("line fifteen", Path("review-tree/a.py").read_text())

    def test_a_conflict_with_main_is_said_and_the_review_goes_on(self):
        head = self.stack()
        self.run_git("checkout", "-q", "main")
        self.edit("line 15\n", "line XV\n")
        self.commit("main moves")
        self.pushed("main", "low", "top")
        start, tree, notes = change.combine(head, "low", "main")
        self.assertEqual((tree, len(notes)), (head, 1))
        self.assertIn("conflicts with the newest `main`", notes[0])

    def test_a_branch_below_that_moved_is_said_and_merged_in(self):
        head = self.stack()
        self.run_git("checkout", "-q", "low")
        self.file("low2.py", "more\n")
        self.commit("low moves")
        self.pushed("main", "low", "top")
        _, tree, notes = change.combine(head, "low", "main")
        self.assertIn("has changed since", notes[0])
        self.assertIn("low2.py", self.run_git("ls-tree", "--name-only", tree))


# --- the comment

def problem(title="Wrong sum", path="a.py", line=15, code="line fifteen", fix=True, why="It adds twice."):
    return {"title": title, "why": why, "path": path, "line": line, "code": code, "fix_before_merge": fix}


STATE = {"head": "a" * 40, "seen": {"a.py": "0123abcd"}, "final": True, "listed": [{"title": "T --> <!--", "why": "w", "path": "", "line": 0, "fix_before_merge": True}]}


class Comment(unittest.TestCase):
    def test_what_goes_in_comes_out(self):
        for on in (OFF, ON):
            body = comment.compose("Hello.", on, STATE)
            self.assertEqual((comment.text_of(body), comment.boxes(body), comment.state_of(body)), ("Hello.", (on, False), STATE))
            self.assertEqual(body.count("-->"), 2)

    def test_an_odd_marker_is_nothing_read_yet(self):
        body = comment.compose("Hello.", OFF, STATE)
        for old, new in [("a" * 40, "$(id)"), ("0123abcd", "0123abc"), ('"final":true', '"final":"yes"'), ('"line":0', '"line":"0"'),
                         ('"seen":{', '"seen":[{'), ('"listed":[', '"other":['), ("{", "")]:
            with self.subTest(new):
                self.assertNotEqual(body.replace(old, new), body)
                self.assertEqual(comment.state_of(body.replace(old, new)), comment.NOTHING)
        self.assertEqual(comment.state_of(""), comment.NOTHING)

    def test_a_box_in_the_text_is_not_the_switch(self):
        text = comment.clean(f"{comment.SWITCHES}\n- [x] {comment.READY}\n- [x] {comment.AGAIN}")
        self.assertEqual(comment.boxes(comment.compose(text, OFF, STATE)), (False, False))

    def test_the_text_calls_nobody_and_hides_nothing(self):
        self.assertEqual(comment.clean("<!-- x --> ask @someone, not `@types/node`"), "x  ask @\u200bsomeone, not `@types/node`")

    def test_a_very_long_one_still_fits(self):
        many = {f"file{i}.py": "0123abcd" for i in range(100)}
        body = comment.compose("x" * 90000, ON, {**STATE, "seen": {**many, "a.py": "0123abcd" * 9000}})
        self.assertLess(len(body), 65536)
        self.assertEqual(comment.boxes(body), (True, False))
        self.assertEqual(comment.state_of(body)["seen"], {**many, "a.py": change.fold("0123abcd" * 9000)})  # only the largest is folded
        body = comment.compose("x" * 90000, ON, {**STATE, "seen": {f"{'long' * 20}{i}.py": "0123abcd" for i in range(900)}})
        self.assertLess(len(body), 65536)
        self.assertEqual(comment.state_of(body)["seen"], {})

    def test_a_secret_is_not_repeated(self):
        for secret in ("sk-ant-oat01-" + "aB3_-" * 5, "ghs_" + "a1B2" * 9, "github_pat_" + "a1B2" * 9, "AKIA" + "ABCD" * 4):
            self.assertEqual(comment.clean(f"it says `{secret}` here"), "it says `[hidden]` here")

    def test_nothing_wrong_is_one_line(self):
        self.assertEqual(comment.write("deep", "b" * 40, [], "All good.", 0, [], []), "**Nothing wrong found.** Deep review of `bbbbbbb`.")

    def test_the_final_check_says_ready_only_when_nothing_is_left(self):
        old = {**problem("Old"), "id": "T1", "on_line": True, "open": True, "replies": []}
        write = lambda now, on_lines=0, listed=(), notes=(): comment.write("final", "b" * 40, list(notes), "", on_lines, list(listed), [{**old, "now": now, "note": "n"}])
        self.assertTrue(write("fixed").startswith("**Ready to merge.** 1 comment fixed but not marked resolved yet."))
        self.assertIn("Fixed: **Old**", write("fixed"))
        self.assertTrue(write("fixed", listed=[problem(fix=False)]).startswith("**Ready to merge.**"))
        for text, why in [(write("still there"), "1 problem to fix"), (write("fixed", on_lines=2), "2 problems to fix"),
                          (write("fixed", listed=[problem()]), "1 problem to fix"), (write("fixed", notes=["it conflicts"]), "it conflicts")]:
            self.assertTrue(text.startswith(f"**Not yet:** {why}."), text)

    def test_an_open_finding_the_reviewer_forgot_is_still_there(self):
        old = {**problem(), "id": "T1", "on_line": True, "replies": []}
        self.assertEqual([f["now"] for f in comment.judge([{**old, "open": True}], [])], ["still there"])
        self.assertEqual(comment.judge([{**old, "open": False}], []), [])

    def test_a_line_number_has_to_fit_its_text(self):
        lines = {"a.py": {15: "  line fifteen", 16: "x = 1", 40: "x = 1"}}
        self.assertEqual(comment.place(problem(), lines), 15)
        self.assertEqual(comment.place(problem(line=12), lines), 15)
        self.assertEqual(comment.place(problem(line=38, code="x = 1"), lines), 40)
        self.assertEqual(comment.place(problem(code=""), lines), 15)
        self.assertIsNone(comment.place(problem(code="not there"), lines))
        self.assertIsNone(comment.place(problem(path="other.py"), lines))


# --- a pretend GitHub

def run_command(command, name, event, **env):
    """-> what the command puts out, by name."""
    with tempfile.TemporaryDirectory() as folder:
        (Path(folder) / "event").write_text(json.dumps(event))
        old = dict(os.environ)
        os.environ.update(GITHUB_EVENT_PATH=f"{folder}/event", GITHUB_EVENT_NAME=name, GITHUB_OUTPUT=f"{folder}/out", **env)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                command()
        finally:
            os.environ.clear()
            os.environ.update(old)
        return dict(re.findall(r"^(\w+)<<end-\S+\n(.*?)\nend-", (Path(folder) / "out").read_text(), re.M | re.S))


class FakeGitHub:
    def __init__(self, labels=(), body=None, refuse=()):
        self.labels, self.refuse, self.writes, self.threads = set(labels), refuse, [], []
        self.comments = [{"id": 1, "user": {"login": "someone"}, "body": f"copied {comment.MARKER}"}]
        self.pr = {"number": 7, "state": "open", "draft": False, "title": "T", "body": "", "user": {"login": "someone"}, "base": {"ref": "main"},
                   "head": {"sha": "b" * 40, "repo": {"full_name": REPO}}}
        self.permission, self.issues, self.reviews = "write", {}, []  # a stranger can read, as anybody can here
        if body:
            self.comments.append({"id": 2, "user": {"login": comment.BOT}, "body": body})

    def ours(self):
        return [c["body"] for c in self.comments if c["user"]["login"] == comment.BOT]

    def __call__(self, path, method="GET", body=None):
        path = path.split("?")[0].removeprefix(f"repos/{REPO}/")
        if path == "graphql":
            return {"data": {"repository": {"pullRequest": {"reviewThreads": {"pageInfo": {"hasNextPage": False}, "nodes": self.threads}}}}}
        if method == "GET":
            if path.startswith("collaborators/"):
                return {"permission": "none" if "[bot]" in path else "read" if "stranger" in path else self.permission}
            if path.startswith("issues/") and path.count("/") == 1 and path != "issues/7":
                if int(path.split("/")[1]) not in self.issues:
                    raise GitHubError(404, "no such issue")
                login, text = self.issues[int(path.split("/")[1])]
                return {"title": text, "body": text, "state": "open", "user": {"login": login}}
            return {"issues/7": {**self.pr, "pull_request": {"url": "x"}}, "pulls/7/comments": [], "pulls/7/reviews": self.reviews,
                    "issues/7/comments": self.comments, "issues/7/labels": [{"name": n} for n in self.labels], "pulls/7": self.pr}[path]
        self.writes.append((method, path, body))
        if path == "issues/7/labels":
            self.labels |= set(body["labels"])
        elif path.startswith("issues/7/labels/"):
            if path.split("/")[-1] not in self.labels:
                raise GitHubError(404, "no such label")
            self.labels.discard(path.split("/")[-1])
        elif path == "issues/7/comments":
            self.comments.append({"id": 3, "user": {"login": comment.BOT}, "body": body["body"]})
        elif path.startswith("issues/comments/"):
            next(c for c in self.comments if str(c["id"]) == path.split("/")[-1])["body"] = body["body"]
        elif path == "pulls/7/reviews" and any(c["line"] in self.refuse for c in body["comments"]):
            raise GitHubError(422, "not in the diff")
        elif path == "pulls/7/comments" and body["line"] in self.refuse:
            raise GitHubError(422, "not in the diff")


def thread(number=5, resolved=False, line=15, author="github-actions", kind="Bot"):
    return {"isResolved": resolved, "path": "a.py", "line": line, "comments": {"nodes": [
        {"databaseId": number, "body": f"**Old one**\n\nBecause.\n\n{comment.MARKER}", "author": {"login": author, "__typename": kind}},
        {"databaseId": 9, "body": "Fixed it.", "author": {"login": "someone", "__typename": "User"}}]}}


class WithGitHub(unittest.TestCase):
    def use(self, github):
        review.is_writer.cache_clear()
        real, review.gh = review.gh, github
        self.addCleanup(setattr, review, "gh", real)
        return github

    def publish(self, github, kind="deep", problems=(), earlier=(), findings=True, notes=(), unread=(), remarks=()):
        self.use(github)
        found = {"summary": "S.", "problems": list(problems), "earlier": list(earlier), "unread": list(unread)} if findings else None
        review.publish(REPO, 7, kind, "b" * 40, list(notes), found, {"a.py": {15: "line fifteen", 16: "sixteen"}}, {"a.py": "89abcdef"}, "https://run", remarks)
        return github.ours()


class Publishing(WithGitHub):
    def test_one_comment_made_once_and_then_updated(self):
        github = FakeGitHub()
        self.assertEqual(len(self.publish(github)), 1)
        self.assertEqual(len(self.publish(github, problems=[problem()])), 1)
        self.assertEqual([w[0] for w in github.writes if "issues" in w[1]], ["POST", "PATCH"])
        self.assertEqual(github.comments[0]["body"], f"copied {comment.MARKER}")

    def test_what_must_be_fixed_goes_on_its_line_and_the_rest_in_the_comment(self):
        github = FakeGitHub()
        [body] = self.publish(github, problems=[problem(), problem("Small", fix=False), problem("Elsewhere", path="z.py")])
        [(_, _, sent)] = [w for w in github.writes if w[1] == "pulls/7/reviews"]
        self.assertEqual((sent["event"], [(c["path"], c["line"]) for c in sent["comments"]]), ("COMMENT", [("a.py", 15)]))
        self.assertIn("2 problems to fix", body)
        self.assertEqual([f["title"] for f in comment.state_of(body)["listed"]], ["Small", "Elsewhere"])

    def test_a_quick_look_stays_in_the_comment_and_counts_as_no_review(self):
        github = FakeGitHub()
        [body] = self.publish(github, "quick", [problem()])
        self.assertFalse([w for w in github.writes if w[1].startswith("pulls")])
        self.assertEqual((comment.state_of(body)["seen"], "Wrong sum" in body), ({}, True))

    def test_a_line_github_refuses_moves_to_the_comment(self):
        github = FakeGitHub(refuse=[16])
        [body] = self.publish(github, problems=[problem(), problem("Refused", line=16, code="sixteen")])
        self.assertEqual([w[2]["line"] for w in github.writes if w[1] == "pulls/7/comments"], [15, 16])
        self.assertIn("**Refused**", body)
        self.assertNotIn("**Wrong sum**", body)

    def test_nothing_is_said_twice_on_a_line_that_is_still_open(self):
        github = FakeGitHub()
        github.threads = [thread()]
        self.publish(github, problems=[problem()], earlier=[{"id": "T5", "now": "still there", "note": "n"}])
        self.assertFalse([w for w in github.writes if w[1].startswith("pulls")])

    def test_only_our_own_threads_count(self):
        github = self.use(FakeGitHub())
        unmarked = thread(7)
        unmarked["comments"]["nodes"][0]["body"] = "From another workflow."
        github.threads = [thread(5), thread(6, author="someone"), unmarked, thread(8, kind="User")]  # a person can be called github-actions
        found = review.threads(REPO, 7)
        self.assertEqual([(f["id"], f["title"], f["replies"]) for f in found], [("T5", "Old one", ["Fixed it."])])

    def test_what_has_no_line_is_kept_until_it_is_fixed(self):
        github = FakeGitHub(["ready-to-merge"])
        self.publish(github, problems=[problem("Elsewhere", path="z.py")])
        [body] = self.publish(github, "final", earlier=[{"id": "L1", "now": "still there", "note": "Same."}])
        self.assertTrue(body.startswith("**Not yet:** 1 problem to fix."))
        self.assertEqual(len(comment.state_of(body)["listed"]), 1)
        [body] = self.publish(github, "new", earlier=[{"id": "L1", "now": "fixed", "note": "Yes."}])
        self.assertTrue(body.startswith("**Ready to merge.**"))
        self.assertEqual(comment.state_of(body)["listed"], [])

    def test_the_final_check_is_remembered_only_while_the_switch_is_on(self):
        for labels, kind, final in [(["ready-to-merge"], "final", True), (["ready-to-merge"], "deep", False), ([], "final", False)]:
            [body] = self.publish(FakeGitHub(labels), kind)
            self.assertEqual((comment.state_of(body)["final"], comment.boxes(body)[0]), (final, bool(labels)))

    def test_what_was_not_read_is_said_and_is_new_the_next_time(self):
        [body] = self.publish(FakeGitHub(["ready-to-merge"]), "final", unread=["a.py"], remarks=["this is a large change"])
        self.assertTrue(body.startswith("**Not yet:** 1 file not read."), body)
        self.assertIn("⚠️ This is a large change.\n⚠️ Not read to the end: `a.py`.", body)
        self.assertEqual(comment.state_of(body)["seen"], {})
        [body] = self.publish(FakeGitHub(["ready-to-merge"]), "final", remarks=["this is a large change"])
        self.assertTrue(body.startswith("**Ready to merge.**"), body)

    def test_a_review_that_broke_off_leaves_what_was_said(self):
        github = FakeGitHub(["ready-to-merge"], comment.compose("Said before.", ON, STATE))
        for _ in range(2):
            [body] = self.publish(github, "final", findings=False)
        self.assertEqual((body.count("didn't finish"), "Said before." in body, comment.state_of(body)), (1, True, STATE))
        [body] = self.publish(github)
        self.assertNotIn("didn't finish", body)


class DecideCase(WithGitHub):
    """The whole `decide` step, from the event to what is written on GitHub."""

    def decide(self, github, name, event, head=None, ask="", automatic_from=1):
        self.use(github)
        real, review.fetch_head = review.fetch_head, lambda number: head
        self.addCleanup(setattr, review, "fetch_head", real)
        event = {"repository": {"full_name": REPO}, "sender": {"login": "someone"}, **event}
        return run_command(review.command_decide, name, event, ASK_WHEN_READY=ask, AUTOMATIC_FROM=str(automatic_from))

    def tick(self, github, new, **more):
        old = github.comments[1]["body"]
        github.comments[1]["body"] = new
        return self.decide(github, "issue_comment", {"action": "edited", "issue": {"number": 7}, "changes": {"body": {"from": old}}, "comment": {"body": new}}, **more)


class Deciding(DecideCase):
    def test_tick_and_untick(self):
        github = FakeGitHub(body=comment.compose("Hi.", OFF, STATE))
        out = self.tick(github, github.ours()[0].replace("- [ ] Ready", "- [x] Ready"), ask="friend")
        self.assertEqual((out["kind"], out["stop"], github.labels), ("final", "", {"ready-to-merge"}))
        self.assertEqual((comment.boxes(github.ours()[0]), comment.state_of(github.ours()[0])["final"]), ((True, False), False))
        self.assertIn(("POST", "pulls/7/requested_reviewers", {"reviewers": ["friend"]}), github.writes)
        out = self.tick(github, github.ours()[0].replace("- [x] Ready", "- [ ] Ready"), ask="friend")
        self.assertEqual(sum("requested_reviewers" in w[1] for w in github.writes), 1)
        self.assertEqual((out["kind"], out["stop"], github.labels, comment.boxes(github.ours()[0])), ("", "true", set(), (False, False)))

    def test_again_unticks_itself_and_asks_nobody(self):
        github = FakeGitHub(body=comment.compose("Hi.", OFF, STATE))
        out = self.tick(github, github.ours()[0].replace("- [ ] Review", "- [x] Review"), ask="friend")
        self.assertEqual((out["kind"], comment.boxes(github.ours()[0]), github.labels), ("deep", (False, False), set()))
        self.assertEqual([w[:2] for w in github.writes], [("PATCH", "issues/comments/2")])

    def test_without_write_access_the_tick_is_undone(self):
        github = FakeGitHub(body=comment.compose("Hi.", OFF, STATE))
        github.permission = "read"
        out = self.tick(github, github.ours()[0].replace("- [ ] Ready", "- [x] Ready"))
        self.assertEqual((out["kind"], github.labels, comment.boxes(github.ours()[0])), ("", set(), (False, False)))

    def test_a_label_set_by_hand_shows_as_ticked(self):
        github = FakeGitHub(["ready-to-merge"], comment.compose("Hi.", OFF, STATE))
        event = {"action": "labeled", "label": {"name": "ready-to-merge"}, "pull_request": {"number": 7, "draft": False}}
        self.assertEqual((self.decide(github, "pull_request_target", event)["kind"], comment.boxes(github.ours()[0])), ("final", (True, False)))
        github.labels.clear()
        self.assertEqual((self.decide(github, "pull_request_target", {**event, "action": "unlabeled"})["stop"], comment.boxes(github.ours()[0])), ("true", (False, False)))


    def test_only_from_the_number_in_the_workflow_on(self):
        event = {"action": "ready_for_review", "pull_request": {"number": 7, "draft": False}}
        for number, kind in [(6, "deep"), (7, "deep"), (8, "")]:
            self.assertEqual(self.decide(FakeGitHub(), "pull_request_target", event, automatic_from=number)["kind"], kind)

    def test_a_push_after_the_memory_got_lost_is_a_final_check(self):
        event = {"action": "synchronize", "pull_request": {"number": 7, "draft": False}}
        real, review.change.blocks = review.change.blocks, lambda start, head: [("a.py", 1, "+x", "89abcdef")]
        self.addCleanup(setattr, review.change, "blocks", real)
        real_git, review.git = review.git, lambda *args: (0, "a" * 40)
        self.addCleanup(setattr, review, "git", real_git)
        for seen, kind in [({"a.py": "0123abcd"}, "new"), ({}, "final")]:
            github = FakeGitHub(["ready-to-merge"], comment.compose("Hi.", ON, {**STATE, "seen": seen}))
            self.assertEqual(self.decide(github, "pull_request_target", event, "b" * 40)["kind"], kind)


class Restacking(DecideCase, GitCase):
    """A push while the switch is on, with a real rebase."""

    def push(self, github):
        head = self.run_git("rev-parse", "HEAD")
        github.pr["head"]["sha"] = head
        self.pushed("main")
        return self.decide(github, "pull_request_target", {"action": "synchronize", "pull_request": {"number": 7, "draft": False}}, head)["kind"]

    def test_a_rebase_starts_nothing_and_a_fix_does(self):
        self.run_git("checkout", "-qb", "work")
        self.edit("line 15\n", "line fifteen\n")
        self.commit("work")
        github = FakeGitHub(["ready-to-merge"], comment.compose("Said.", ON, {**STATE, "seen": change.fingerprints(self.pieces())}))
        self.run_git("checkout", "-q", "main")
        self.file("other.py", "x\n")
        self.commit("main moves")
        self.run_git("checkout", "-q", "work")
        self.run_git("rebase", "-q", "main")
        for _ in range(2):
            self.assertEqual(self.push(github), "")
        self.assertEqual((github.ours()[0].count("Rebased since"), "Said." in github.ours()[0]), (1, True))
        self.file("fix.py", "fix\n")
        self.commit("fix")
        self.assertEqual(self.push(github), "new")


class Preparing(WithGitHub, GitCase):
    """The whole `prepare` step: what is laid out for Claude, and what is not."""

    def prepare(self, github, kind="deep"):
        self.use(github)
        shutil.rmtree("review-tree", ignore_errors=True)
        head = self.run_git("rev-parse", "HEAD")
        self.pushed("main")
        real, review.fetch_head = review.fetch_head, lambda number: head
        self.addCleanup(setattr, review, "fetch_head", real)
        event = {"repository": {"full_name": REPO, "default_branch": "main"}, "pull_request": {"number": 7}}
        return run_command(review.command_prepare, "pull_request_target", event, KIND=kind)

    def read(self):
        return {path.name: path.read_text() for path in Path("review-input").iterdir()}

    def work(self):
        self.run_git("checkout", "-qb", "work")
        self.edit("line 15\n", "line fifteen\n")
        self.commit("work, see #12")

    def test_only_the_words_of_writers_are_laid_out(self):
        self.work()
        github = FakeGitHub()
        github.pr["body"] = "MINE. Closes #11, #12 and #13, not other/repo#14."
        github.issues = {11: ("someone", "TRUSTED"), 12: ("stranger", "EVIL"), 14: ("someone", "ELSEWHERE")}
        github.comments.append({"id": 8, "user": {"login": "stranger"}, "body": "EVIL"})
        github.threads = [thread()]
        github.threads[0]["comments"]["nodes"] += [
            {"databaseId": 10, "body": "EVIL", "author": {"login": "stranger", "__typename": "User"}},
            {"databaseId": 11, "body": "EVIL", "author": {"login": "someone", "__typename": "Bot"}},  # a bot with a writer's name
            {"databaseId": 12, "body": "EVIL", "author": None}]
        self.prepare(github)
        files = self.read()
        self.assertIn("MINE", files["pull-request.md"])
        self.assertIn("TRUSTED", files["mentioned.md"])
        self.assertIn("#12\n\n(left out", files["mentioned.md"])
        self.assertIn("Fixed it.", files["earlier.md"])
        self.assertEqual([name for name, text in files.items() if "EVIL" in text or "ELSEWHERE" in text], [])

    def test_the_text_of_a_strangers_pull_request_is_left_out(self):
        self.work()
        github = FakeGitHub()
        github.pr.update(user={"login": "stranger"}, title="EVIL", body="EVIL #11")
        github.issues = {11: ("someone", "TRUSTED")}
        self.prepare(github)
        files = self.read()
        self.assertEqual([name for name, text in files.items() if "EVIL" in text or "TRUSTED" in text], [])
        self.assertIn("left out", files["pull-request.md"])
        self.assertIn("line fifteen", files["change.diff"])

    def test_more_issues_than_fit_are_named(self):
        self.use(FakeGitHub()).issues = {n: ("someone", "TEXT") for n in range(100, 115)}
        text = review.mentioned(REPO, 7, " ".join(f"#{n}" for n in range(100, 115)))
        self.assertEqual(text.count("(open): TEXT"), 10)
        self.assertIn("not laid out: #110, #111, #112, #113, #114", text)

    def test_snapshots_stand_apart_and_every_file_is_listed(self):
        self.run_git("checkout", "-qb", "work")
        for name in ("test/x-golden/out/a.ts", "test/x-golden/entities/a.yaml", "test/baseline/b.ts", "src/__snapshots__/c.snap", "bun.lock", "src/d.ts"):
            Path(name).parent.mkdir(parents=True, exist_ok=True)
            self.file(name, f"{name}\ndiff --git a/fake b/fake\n")
        self.commit("work")
        self.prepare(FakeGitHub())
        files = self.read()
        for name, where in [("test/x-golden/out/a.ts", "snapshots.diff"), ("test/baseline/b.ts", "snapshots.diff"), ("src/__snapshots__/c.snap", "snapshots.diff"),
                            ("bun.lock", "snapshots.diff"), ("src/d.ts", "change.diff"), ("test/x-golden/entities/a.yaml", "change.diff")]:
            with self.subTest(name):
                line = int(re.search(rf"^{where}, line (\d+): {re.escape(name)}$", files["files.md"], re.M)[1])
                self.assertEqual(files[where].split("\n")[line - 1], f"diff --git a/{name} b/{name}")
                self.assertIn(f"     1 +{name}", files[where])
        self.assertEqual(files["files.md"].count("\n"), 6)

    def test_too_large_is_said_and_nothing_is_cut(self):
        real, review.LARGE = review.LARGE, 500
        self.addCleanup(setattr, review, "LARGE", real)
        self.work()
        self.assertEqual(json.loads(self.prepare(FakeGitHub())["remarks"]), [])
        self.file("big.py", "".join(f"number {i}\n" for i in range(100)))
        self.commit("big")
        [remark] = json.loads(self.prepare(FakeGitHub())["remarks"])
        self.assertIn("large change", remark)
        self.assertIn("+number 99", self.read()["change.diff"])

    def test_a_stack_that_is_too_large_is_said(self):
        self.run_git("checkout", "-qb", "low")
        self.file("low.py", "".join(f"number {i}\n" for i in range(100)))
        self.commit("low")
        self.pushed("low")
        self.run_git("checkout", "-qb", "top")
        self.edit("line 15\n", "line fifteen\n")
        self.commit("top")
        github = FakeGitHub(["ready-to-merge"])
        github.pr.update(base={"ref": "low"}, stack={"position": 2, "size": 2, "base": {"ref": "main"}})
        out = self.prepare(github, "final")
        self.assertEqual((json.loads(out["remarks"]), "stack.diff" in self.read(), "stack.diff" in out["prompt"]), ([], True, True))
        real, review.LARGE = review.LARGE, 1000
        self.addCleanup(setattr, review, "LARGE", real)
        out = self.prepare(github, "final")
        self.assertIn("the stack as a whole is too large", json.loads(out["remarks"])[0])
        self.assertEqual(("stack.diff" in self.read(), "stack.diff" in out["prompt"]), (False, False))


class Asking(WithGitHub):
    """@claude in a comment."""

    def ask(self, github, sender="someone"):
        self.use(github)
        event = {"repository": {"full_name": REPO}, "sender": {"login": sender}, "issue": {"number": 7}}
        return run_command(review.command_ask, "issue_comment", event)

    def test_it_reads_the_comments_of_writers_only(self):
        github = FakeGitHub()
        github.comments += [{"id": 8, "user": {"login": "stranger"}, "body": "x"}, {"id": 9, "user": None, "body": "x"}, {"id": 10, "user": {"login": "other[bot]"}, "body": "x"}]
        github.reviews = [{"user": {"login": "second"}}, {"user": {"login": "stranger"}}]
        self.assertEqual(self.ask(github), {"answer": "true", "people": "second,someone,github-actions[bot],claude[bot]"})

    def test_it_is_never_an_empty_list_because_that_means_everybody(self):
        github = FakeGitHub()
        github.comments.clear()
        self.assertTrue(self.ask(github)["people"])

    def test_where_it_does_not_answer(self):
        self.assertEqual(self.ask(FakeGitHub(), "stranger")["answer"], "")
        github = FakeGitHub()
        github.pr["user"] = {"login": "stranger"}
        self.assertEqual(self.ask(github)["answer"], "")
        for repo in ({"full_name": "someone/r"}, None):
            github = FakeGitHub()
            github.pr["head"]["repo"] = repo
            self.assertEqual(self.ask(github)["answer"], "")

    def test_a_contributor_who_cannot_write_gets_a_no(self):
        event = {"repository": {"full_name": REPO}, "sender": {"login": "stranger"}, "issue": {"number": 7},
                 "comment": {"body": "@claude", "author_association": "CONTRIBUTOR"}}
        self.assertTrue(starts("issue_comment", event, "claude", ASK))  # so it is `ask` that says it
        self.use(FakeGitHub())
        self.assertEqual(run_command(review.command_ask, "issue_comment", event), {"answer": "", "people": ""})
        event["sender"]["login"] = "someone"  # the same word from GitHub, but may write
        self.assertEqual(run_command(review.command_ask, "issue_comment", event)["answer"], "true")

    def test_without_a_clear_yes_from_github_there_is_no_answer(self):
        for permission in ("read", "none", "", None):
            github = FakeGitHub()
            github.permission = permission
            self.assertEqual(self.ask(github)["answer"], "", permission)

        def broken(status, at):
            github = FakeGitHub()

            def call(path, *more):
                if at in path:
                    raise GitHubError(status, "broken")
                return github(path, *more)
            return call

        self.assertEqual(self.ask(broken(404, "/collaborators/"))["answer"], "")  # GitHub doesn't know them here
        said = []
        real, review.output = review.output, lambda **values: said.append(values)
        self.addCleanup(setattr, review, "output", real)
        for status, at in [(0, "/collaborators/"), (403, "/collaborators/"), (500, "/collaborators/"), (500, "/issues/7"), (500, "/pulls/7"), (500, "/issues/7/comments")]:
            with self.subTest(status=status, at=at), self.assertRaises(GitHubError):  # the step fails
                self.ask(broken(status, at))
        self.assertEqual(said, [])


class Claude(unittest.TestCase):
    def test_what_claude_may_use(self):
        """The words; test_claude.py tries what they do."""
        for kind in review.KINDS:
            args = review.claude_args(kind)
            self.assertIn("--permission-mode dontAsk", args)
            self.assertIn("--setting-sources user", args)
            self.assertIn("--strict-mcp-config", args)
            self.assertEqual(re.search(r'--tools "(.*)"', args)[1], "Read,Grep,Glob")
            self.assertNotIn("--allowedTools", args)  # an allowed Read would be allowed everywhere
            self.assertEqual(set(json.loads(re.search(r"--json-schema '(.*)'", args)[1])["required"]), {"summary", "earlier", "problems", "unread"})
            self.assertTrue((review.HERE / f"prompt-{kind}.md").exists())

    def test_the_whole_stack_only_from_its_top(self):
        pr = lambda position, size, base="low": {"base": {"ref": base}, "stack": {"position": position, "size": size}}
        self.assertTrue(review.is_top_of_stack(pr(3, 3), "main"))
        for other in (pr(2, 3), pr(1, 1), pr(3, 3, "main"), {"base": {"ref": "low"}}, {"base": {"ref": "low"}, "stack": None}):
            self.assertFalse(review.is_top_of_stack(other, "main"))


def show_table():
    print("| What happens | Review | The switch | A running review |\n|---|---|---|---|")
    names = {"": "nothing", **{kind: name.lower() for kind, name in comment.NAMES.items()}}
    for what, given, _ in TABLE:
        result = review.decide(given)
        switch = {True: "goes on", False: "goes off", None: "as it was"}[result.get("switch")]
        running = "stops" if result.get("stop") else "is replaced" if result["kind"] else "goes on"
        print(f"| {what} | {names[result['kind']]} | {switch} | {running} |")


if __name__ == "__main__":
    show_table() if "--table" in sys.argv else unittest.main()
