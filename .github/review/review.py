#!/usr/bin/env python3
"""Claude's reviews, everything except the reading. docs/REVIEWS.md says it in plain words.

  decide    what happened on GitHub -> which review, if any; keeps the label and the checkbox the same
  prepare   the pull request -> review-input/ and review-tree/, for Claude to read
  publish   what Claude found -> comments on lines, and the one comment
  ask       somebody wrote @claude -> may it answer, and whose comments may it read

The repository is public: anybody can write here. Only what people with write access wrote reaches Claude.
"""
import functools
import json
import os
import re
import shutil
import sys
import uuid
from pathlib import Path

import change
import comment
from change import git
from github import GitHubError, gh

HERE = Path(__file__).resolve().parent
SWITCH = "ready-to-merge"
# Minutes are for the step in which Claude reads; the job's own limit in the workflow has to stay above them,
# so that the comment can still say that a review didn't finish.
KINDS = {
    "quick": {"model": "sonnet", "turns": 40, "minutes": 10},
    "deep": {"model": "opus", "turns": 120, "minutes": 30},
    "final": {"model": "opus", "turns": 160, "minutes": 40},
    "new": {"model": "opus", "turns": 60, "minutes": 15},
}
# Claude has the tokens of its own process around it, and its answer is public. So it gets no shell and no network,
# and none of these is allowed by name: with dontAsk they then stay inside the checkout. test_claude.py tries it.
TOOLS = "Read,Grep,Glob"
LARGE = 400_000  # characters of diff, over 100,000 tokens: Claude can no longer keep all of it in view at once
BOTS = [comment.BOT, "claude[bot]"]  # they only say what people who can write here asked for
MENTIONED = 10  # issues and pull requests that the text mentions, laid out for Claude


def output(**values):
    text = ""
    for key, value in values.items():
        end = f"end-{uuid.uuid4()}"
        text += f"{key}<<{end}\n{value}\n{end}\n"
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as file:
            file.write(text)
    else:
        print(text, end="")


# --- decide

def decide(facts):
    """-> {kind, why} and, where they apply, switch (True or False: set the label), stop, sync, same.

    facts: event, action, sender, writer, pr (state, draft, own_branch, old), on (is the label there now),
           before and after (the checkboxes), label (of a label event), changed (is there anything unread), final.
    """
    def answer(kind, why, **more):
        return {"kind": kind, "why": why, **more}

    pr, on, action = facts["pr"], facts["on"], facts["action"]
    if pr["state"] != "open":
        return answer("", "the pull request is closed")
    if not pr["own_branch"]:
        return answer("", "the branch is in another repository")
    bot = facts["sender"].endswith("[bot]")
    if bot and not (facts["sender"] == "claude[bot]" and action == "synchronize"):
        return answer("", "a bot did this")

    if facts["event"] == "issue_comment":
        (was_ready, was_again), (ready, again) = facts["before"], facts["after"]
        if action != "edited" or (ready == was_ready and not (again and not was_again)):
            return answer("", "no checkbox changed")
        if not facts["writer"]:
            return answer("", "only somebody with write access can use the checkboxes", sync=True)
        if ready and not was_ready and not on:
            return answer("final", "the switch was ticked on", switch=True, sync=True)
        if was_ready and not ready and on:
            return answer("", "the switch was ticked off", switch=False, sync=True, stop=True)
        if again and not was_again:
            return answer("final" if on else "deep", "asked to review again", sync=True)
        return answer("", "the switch was that way already", sync=True)

    if action == "unlabeled" and facts["label"] == SWITCH:
        return answer("", "the label is off", sync=True, stop=True) if not on else answer("", "the label is back already")
    if not (bot or facts["writer"]):
        return answer("", "only somebody with write access can start a review")
    if action == "labeled" and facts["label"] == SWITCH:
        return answer("final", "the label was put on", sync=True) if on else answer("", "the label is gone already")
    if action in ("opened", "ready_for_review"):
        if on:
            return answer("final", "it is there with the switch on")
        if pr["old"]:
            return answer("", "it is from before AUTOMATIC_FROM: put the label on to have it reviewed")
        if action == "opened" and pr["draft"]:
            return answer("quick", "a draft was opened")
        return answer("deep", "it is ready for review")
    if action == "synchronize" and on:
        if not facts["final"]:
            return answer("final", "a push, and the final check hasn't finished yet")
        return answer("new", "a push with something new") if facts["changed"] else answer("", "the same change, on other commits", same=True)
    return answer("", f"nothing to do for {action}")


def the_event():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    return event, event["repository"]["full_name"], (event.get("pull_request") or event.get("issue"))["number"]


def our_comment(repo, number):
    for found in gh(f"repos/{repo}/issues/{number}/comments?per_page=100"):
        if found["user"]["login"] == comment.BOT and f"{comment.SIGN} " in found["body"]:
            return found
    return None


def save_comment(repo, number, old, body):
    if old:
        gh(f"repos/{repo}/issues/comments/{old['id']}", "PATCH", {"body": body})
    else:
        gh(f"repos/{repo}/issues/{number}/comments", "POST", {"body": body})


def switch_is_on(repo, number):
    return any(label["name"] == SWITCH for label in gh(f"repos/{repo}/issues/{number}/labels?per_page=100"))


@functools.cache
def is_writer(repo, login):
    """Asked for each person: "member" or "collaborator" can also be somebody who may only read."""
    try:
        return gh(f"repos/{repo}/collaborators/{login}/permission")["permission"] in ("admin", "write")
    except GitHubError as error:
        if error.status != 404:
            raise
        return False


def wrote(repo, thing):
    """Whether an issue, a pull request or a comment is by somebody who can write here."""
    return bool(thing["user"]) and is_writer(repo, thing["user"]["login"])


def fetch_head(number):
    git("fetch", "--no-tags", "origin", f"+refs/pull/{number}/head:refs/review/head")
    return git("rev-parse", "refs/review/head")[1]


def set_switch(repo, number, on):
    if on:
        gh(f"repos/{repo}/issues/{number}/labels", "POST", {"labels": [SWITCH]})
        return
    try:
        gh(f"repos/{repo}/issues/{number}/labels/{SWITCH}", "DELETE")
    except GitHubError as error:
        if error.status != 404:  # somebody else took it off meanwhile
            raise


def ask_people(repo, number, people):
    for login in filter(None, (name.strip() for name in people.split(","))):
        try:
            gh(f"repos/{repo}/pulls/{number}/requested_reviewers", "POST", {"reviewers": [login]})
        except GitHubError as error:
            if error.status != 422:  # the author can't be asked
                raise
            print(f"{login} can't be asked: {error}")


def command_decide():
    event, repo, number = the_event()
    name, action, sender = os.environ["GITHUB_EVENT_NAME"], event["action"], event["sender"]["login"]
    pr = gh(f"repos/{repo}/pulls/{number}")
    ours = our_comment(repo, number)
    state = comment.state_of(ours["body"]) if ours else dict(comment.NOTHING)
    facts = {
        "event": name, "action": action, "sender": sender,
        "writer": not sender.endswith("[bot]") and is_writer(repo, sender),
        # Draft as it was when it was opened: it may have been marked ready since, which is an event of its own.
        "pr": {"state": pr["state"], "old": number < int(os.environ["AUTOMATIC_FROM"]), "draft": (event.get("pull_request") or pr)["draft"], "own_branch": (pr["head"]["repo"] or {}).get("full_name") == repo},
        "on": switch_is_on(repo, number), "label": (event.get("label") or {}).get("name"),
        "before": (False, False), "after": (False, False), "changed": True,
        # Without its memory a look at "what is new" would be a look at everything, so that is a final check again.
        "final": state["final"] and bool(state["seen"]),
    }
    if name == "issue_comment":
        was = ((event.get("changes") or {}).get("body") or {}).get("from", event["comment"]["body"])
        facts["before"], facts["after"] = comment.boxes(was), comment.boxes(event["comment"]["body"])
    head = pr["head"]["sha"]
    if action == "synchronize" and facts["pr"]["own_branch"]:
        head = fetch_head(number)
        start = git("merge-base", f"refs/remotes/origin/{pr['base']['ref']}", head)[1]
        facts["changed"] = change.since(state["seen"], change.blocks(start, head)) != ([], {})

    result = decide(facts)
    print(f"{result['kind'] or 'no review'}: {result['why']}")
    if "switch" in result:
        set_switch(repo, number, result["switch"])
    on = result.get("switch", facts["on"])
    if result["kind"] == "final" and result.get("sync"):
        ask_people(repo, number, os.environ.get("ASK_WHEN_READY", ""))
    if ours and (result.get("sync") or result.get("same")):
        text = comment.text_of(ours["body"])
        if result.get("same"):
            text = comment.with_notice(text, f"Rebased since, and the change is still the same: now `{head[:7]}`.")
        if "stop" in result or result["kind"] == "final":
            state["final"] = False  # the next final check starts over
        save_comment(repo, number, ours, comment.compose(text, on, state))
    output(kind=result["kind"], stop="true" if result.get("stop") else "", minutes=KINDS.get(result["kind"], {"minutes": 1})["minutes"])


# --- prepare

def by_writer(repo, author):
    """GraphQL gives a bot's name without its [bot], so a person can have the same one: the type tells them apart."""
    return (author or {}).get("__typename") == "User" and is_writer(repo, author["login"])


def mentioned(repo, number, text):
    """The issues and pull requests that the text mentions, without their comments."""
    numbers = [n for n in dict.fromkeys(map(int, re.findall(r"(?<![\w/&])#(\d{1,7})\b", text))) if n != number]
    parts = []
    for n in numbers[:MENTIONED]:
        try:
            issue = gh(f"repos/{repo}/issues/{n}")
        except GitHubError as error:
            if error.status not in (404, 410):
                raise
            continue
        if wrote(repo, issue):
            parts.append(f"# #{n} ({issue['state']}): {issue['title']}\n\n{issue['body'] or '(no text)'}\n")
        else:
            parts.append(f"# #{n}\n\n(left out: its author can't write here)\n")
    if numbers[MENTIONED:]:
        parts.append(f"Mentioned too, but not laid out: {', '.join(f'#{n}' for n in numbers[MENTIONED:])}\n")
    return "\n".join(parts) or "None.\n"


def threads(repo, number):
    """What earlier reviews said on lines, whether it is settled, and what people answered."""
    owner, name = repo.split("/")
    query = """query($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved path line comments(first: 100) { nodes { databaseId body author { login __typename } } } } } } } }"""
    found, after = [], None
    while True:
        answer = gh("graphql", "POST", {"query": query, "variables": {"owner": owner, "name": name, "number": number, "after": after}})
        page = answer["data"]["repository"]["pullRequest"]["reviewThreads"]
        for thread in page["nodes"]:
            first, *replies = thread["comments"]["nodes"] or [{}]
            if first.get("author") != {"login": comment.BOT.removesuffix("[bot]"), "__typename": "Bot"} or comment.MARKER not in first["body"]:
                continue
            title, _, why = first["body"].replace(comment.MARKER, "").strip().partition("\n")
            found.append({"id": f"T{first['databaseId']}", "on_line": True, "open": not thread["isResolved"], "fix_before_merge": True,
                          "path": thread["path"], "line": thread["line"] or 0, "title": title.strip("* "), "why": why.strip(),
                          "replies": [reply["body"] for reply in replies if by_writer(repo, reply["author"])]})
        if not page["pageInfo"]["hasNextPage"]:
            return found
        after = page["pageInfo"]["endCursor"]


def earlier_findings(repo, number, state):
    return threads(repo, number) + [{"id": f"L{i}", "on_line": False, "open": True, "replies": [], **finding} for i, finding in enumerate(state["listed"], 1)]


def tell_earlier(findings):
    parts = []
    for f in findings:
        where = f"{f['path']}, line {f['line']}" if f["line"] else f["path"] or "nowhere in particular"
        parts.append(f"## {f['id']} ({'open' if f['open'] else 'marked as settled'}): {f['title']}\nAt {where}.\n{f['why']}\n"
                     + "".join(f"\nAnswer:\n{reply}\n" for reply in f["replies"]))
    return "\n".join(parts) or "Nothing yet.\n"


def is_top_of_stack(pr, trunk):
    """The last of two or more that aren't merged yet."""
    stack = pr.get("stack") or {}
    return bool(stack) and stack["size"] > 1 and stack["position"] == stack["size"] and pr["base"]["ref"] != trunk


def claude_args(kind):
    schema = json.dumps(json.loads((HERE / "findings.schema.json").read_text()), separators=(",", ":"))
    if "'" in schema:
        raise SystemExit("findings.schema.json: no ' in it, because it goes to Claude between two of them")
    return "\n".join([
        f"--model {KINDS[kind]['model']}",
        f"--max-turns {KINDS[kind]['turns']}",
        "--permission-mode dontAsk",
        "--setting-sources user",  # no settings, hooks or instructions from any branch
        "--strict-mcp-config",
        f'--tools "{TOOLS}"',
        '--disallowedTools "Bash,WebFetch,WebSearch,Read(//proc/**),Read(.git/**)"',  # said twice, in case a default changes
        f"--json-schema '{schema}'",
    ])


def command_prepare():
    event, repo, number = the_event()
    kind, head = os.environ["KIND"], fetch_head(number)
    pr = gh(f"repos/{repo}/pulls/{number}")
    trunk = ((pr.get("stack") or {}).get("base") or {}).get("ref") or event["repository"]["default_branch"]
    start, tree, notes = change.combine(head, pr["base"]["ref"], trunk)
    if pr["draft"] and kind in ("final", "new"):
        notes.append("it is still a draft")
    ours = our_comment(repo, number)
    state = comment.state_of(ours["body"]) if ours else dict(comment.NOTHING)
    whole = kind == "final" and is_top_of_stack(pr, trunk)

    folder = Path("review-input")
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir()
    change.write_tree(tree, "review-tree")
    own, snapshots, files = change.split(change.own_change(start, head))
    (folder / "change.diff").write_text(own + "\n")
    (folder / "snapshots.diff").write_text((snapshots or "None.") + "\n")
    (folder / "files.md").write_text((files or "None.") + "\n")
    remarks = []
    if len(own) > LARGE:
        remarks.append(f"this is a large change, {own.count(chr(10)) + 1:,} lines without the snapshots: a review of it can miss more than usual, and smaller pull requests get a better one")
    commits = git("log", "--format=- %h %s", f"{start}..{head}")[1]
    text = f"# {pr['title']}\n\n{pr['body'] or '(no text)'}" if wrote(repo, pr) else "(the title and the text are left out: their author can't write here)"
    (folder / "pull-request.md").write_text(f"{text}\n\n## Commits\n{commits}\n")
    (folder / "mentioned.md").write_text(mentioned(repo, number, f"{text}\n{commits}"))
    (folder / "earlier.md").write_text(tell_earlier(earlier_findings(repo, number, state)))
    new, gone = change.since(state["seen"], change.blocks(start, head))
    parts = [f"{path}, line {line or '-'}\n{text}\n" for path, line, text, _ in new] + [f"{path}: {n} earlier piece(s) of the change are gone or different now.\n" for path, n in gone.items()]
    (folder / "new.diff").write_text(("\n".join(parts) or "Nothing.\n") if state["seen"] else "No finished review yet, so everything in change.diff is new.\n")
    if whole:
        first = git("merge-base", f"refs/remotes/origin/{trunk}", head)[1]
        stack = change.split(change.own_change(first, head))[0]
        if len(stack) > LARGE:
            whole = False
            remarks.append(f"the stack as a whole is too large to read as one change ({stack.count(chr(10)) + 1:,} lines), so only this pull request was checked")
        else:
            (folder / "stack.diff").write_text(stack + "\n")
    (folder / "notes.md").write_text(
        f"The change runs from `{start}` to `{head}`, and is in change.diff. The pull request goes into `{pr['base']['ref']}`, and in the end into `{trunk}`.\n"
        + "\n".join(notes or ["review-tree/ holds the change, everything below it and the newest main."]) + "\n")
    prompt = "\n".join((HERE / f"prompt{part}.md").read_text() for part in ["", f"-{kind}"] + ["-stack"] * whole)
    print(f"{kind}{' and the whole stack' * whole}: {head[:7]} against {start[:7]}, {len(new)} new pieces, {len(notes)} notes")
    output(head=head, start=start, notes=json.dumps(notes), remarks=json.dumps(remarks), prompt=prompt, claude_args=claude_args(kind))


# --- publish

def post_on_lines(repo, number, head, placed):
    """-> the problems GitHub didn't take. One review, so that it is one notification."""
    comments = [{"path": p["path"], "line": line, "side": "RIGHT",
                 "body": f"**{comment.clean(p['title'])}**\n\n{comment.clean(p['why'])}\n\n{comment.MARKER}"} for p, line in placed]
    if not comments:
        return []
    try:
        gh(f"repos/{repo}/pulls/{number}/reviews", "POST", {"commit_id": head, "event": "COMMENT", "comments": comments})
        return []
    except GitHubError as error:
        if error.status != 422:
            raise
    left = []  # it refuses all of them for one bad line: go one by one
    for (problem, _), one in zip(placed, comments):
        try:
            gh(f"repos/{repo}/pulls/{number}/comments", "POST", {"commit_id": head, **one})
        except GitHubError as error:
            if error.status != 422:
                raise
            left.append(problem)
    return left


def publish(repo, number, kind, head, notes, findings, lines, seen, run_url, remarks=()):
    ours = our_comment(repo, number)
    state = comment.state_of(ours["body"]) if ours else dict(comment.NOTHING)
    on = switch_is_on(repo, number)
    if findings is None:  # what an earlier review said stays, with a line on top of it
        name = comment.NAMES[kind].lower() + (f" of `{head[:7]}`" if head else "")
        line = f"⚠️ The {name} didn't finish: [what happened]({run_url}). Tick \"{comment.AGAIN}\" to try once more."
        text = comment.with_notice(comment.text_of(ours["body"]) if ours else "", line)
        save_comment(repo, number, ours, comment.compose(text, on, state))
        return
    judged = comment.judge(earlier_findings(repo, number, state), findings["earlier"])
    taken = {(f["path"], f["line"]) for f in judged if f["on_line"] and f["open"] and f["now"] == "still there"}
    placed, listed = [], []
    for problem in findings["problems"]:
        line = comment.place(problem, lines) if kind != "quick" and problem["fix_before_merge"] else None
        if line is None:
            listed.append(problem)
        elif (problem["path"], line) not in taken:
            placed.append((problem, line))
    left = post_on_lines(repo, number, head, placed)
    listed = left + listed
    unread = findings["unread"]
    text = comment.write(kind, head, notes, findings["summary"], len(placed) - len(left), listed, judged, remarks, unread)
    keep = listed + [f for f in judged if not f["on_line"] and f["now"] == "still there"]
    save_comment(repo, number, ours, comment.compose(text, on, {
        "head": head,
        # A quick look isn't a review of anything: what comes after it still reads everything.
        # What wasn't read is new the next time.
        "seen": state["seen"] if kind == "quick" else {path: marks for path, marks in seen.items() if path not in unread},
        "final": on and kind in ("final", "new"),
        "listed": [{key: f[key] for key in comment.FINDING} for f in keep],
    }))


def command_publish():
    env = os.environ
    _, repo, number = the_event()
    head, lines, seen = env.get("HEAD", ""), {}, {}
    findings = json.loads(env["FINDINGS"]) if env.get("FINDINGS") else None
    if findings:
        git("fetch", "--no-tags", "origin", head)
        lines = change.commentable(change.own_change(env["START"], head))
        seen = change.fingerprints(change.blocks(env["START"], head))
    run_url = f"{env['GITHUB_SERVER_URL']}/{repo}/actions/runs/{env['GITHUB_RUN_ID']}"
    publish(repo, number, env["KIND"], head, json.loads(env.get("NOTES") or "[]"), findings, lines, seen, run_url, json.loads(env.get("REMARKS") or "[]"))


# --- ask

def may_answer(repo, event, issue, pr):
    """-> why @claude may not answer here, or "". It would read the text above the comments whatever we do."""
    if not is_writer(repo, event["sender"]["login"]):
        return "only somebody with write access can ask"
    if not wrote(repo, issue):
        return "the text here is by somebody without write access"
    if pr and (pr["head"]["repo"] or {}).get("full_name") != repo:
        return "the branch is in another repository"
    return ""


def readable(repo, number, is_pr):
    """Everybody who commented and can write here, and the two bots that only say what such people asked for."""
    lists = [f"issues/{number}/comments"] + [f"pulls/{number}/comments", f"pulls/{number}/reviews"] * is_pr
    people = {found["user"]["login"] for path in lists for found in gh(f"repos/{repo}/{path}?per_page=100") if wrote(repo, found)}
    return sorted(people - set(BOTS)) + BOTS


def command_ask():
    event, repo, number = the_event()
    issue = gh(f"repos/{repo}/issues/{number}")
    pr = gh(f"repos/{repo}/pulls/{number}") if issue.get("pull_request") else None
    refusal = may_answer(repo, event, issue, pr)
    print(f"no answer: {refusal}" if refusal else "may answer")
    output(answer="" if refusal else "true", people="" if refusal else ",".join(readable(repo, number, bool(pr))))


if __name__ == "__main__":
    {"decide": command_decide, "prepare": command_prepare, "publish": command_publish, "ask": command_ask}[sys.argv[1]]()
