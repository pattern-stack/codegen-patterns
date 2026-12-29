"""The one comment on a pull request: its text, its two checkboxes, and what it remembers.

It remembers, in a hidden marker: the commit last read, fingerprints of what was read, whether the final check
is done, and the findings that have no line to sit on. Findings on a line are not in there: they live in GitHub's
review threads, which survive rebases, know whether they are settled, and hold the replies.
The marker is data that somebody could edit. It is checked for its shape, and anything odd counts as "nothing read
yet", so the worst it can do is a review that reads too much or, by somebody who can write here anyway, too little.
"""
import json
import re

import change

SIGN = "<!-- claude-review"  # every comment of ours has it; the workflow looks for it too
MARKER = f"{SIGN} -->"
SWITCHES = f"{SIGN}: switches -->"
NOTICE = f"{SIGN}: notice -->"
BOT = "github-actions[bot]"
READY = "Ready to merge: final check now, then after each push"
AGAIN = "Review again now"
NAMES = {"quick": "Quick look", "deep": "Deep review", "final": "Final check", "new": "Look at what is new"}
NOTHING = {"head": "", "seen": {}, "final": False, "listed": []}
FINDING = {"title": str, "why": str, "path": str, "line": int, "fix_before_merge": bool}


# A last net: Claude can't read a token (test_claude.py), and one that is in the change shouldn't be repeated either.
SECRET = re.compile(r"sk-ant-[\w-]{8,}|gh[a-z]_\w{8,}|github_pat_\w{8,}|npm_\w{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----")
ROOM = 30000  # characters for the text, and as many for the memory: a comment holds 65,536


def clean(text):
    """The reviewer's text can't hide anything, forge a marker, call anybody or show a secret."""
    text = SECRET.sub("[hidden]", text)
    text = text.replace("<!--", "").replace("-->", "").strip()
    parts = re.split(r"(```.*?```|`[^`\n]*`)", text, flags=re.S)
    return "".join(part if i % 2 else re.sub(r"@(?=\w)", "@\u200b", part) for i, part in enumerate(parts))


def remember(state):
    return json.dumps(state, separators=(",", ":")).replace("<", "\\u003c").replace(">", "\\u003e")


def compose(text, on, state):
    memory = remember(state)
    if len(memory) > ROOM:  # first one fingerprint for a whole file, then none: the next review reads everything
        memory = remember({**state, "seen": change.fit(state["seen"], ROOM - len(remember({**state, "seen": {}})))})
    if len(memory) > ROOM:
        memory = remember({**state, "seen": {}, "listed": state["listed"][:20]})
    if len(text) > ROOM:
        text = text[:ROOM] + "\n\n(cut here)"
    return f"{text}\n\n{SWITCHES}\n- [{'x' if on else ' '}] {READY}\n- [ ] {AGAIN}\n\n{SIGN} {memory} -->"


def text_of(body):
    return body.split(SWITCHES)[0].split(f"{SIGN} {{")[0].strip()


def state_of(body):
    found = re.search(re.escape(SIGN) + r" (\{[^<>]*\}) -->\s*$", body)
    try:
        state = json.loads(found[1]) if found else {}
        good = (re.fullmatch(r"[0-9a-f]{40}", state["head"]) and isinstance(state["final"], bool)
                and all(re.fullmatch(r"([0-9a-f]{8})+|=[0-9a-f]{8}", marks) for marks in state["seen"].values())
                and all(isinstance(f[key], kind) for f in state["listed"] for key, kind in FINDING.items()))
    except (ValueError, KeyError, TypeError, AttributeError):
        good = False
    return {key: state[key] for key in NOTHING} if good else dict(NOTHING)


def boxes(body):
    """-> (is "ready" ticked, is "again" ticked), read only below our own sign."""
    below = body.split(SWITCHES)[-1] if SWITCHES in body else ""
    return tuple(bool(re.search(rf"^- \[[xX]\] {re.escape(label)}", below, re.M)) for label in (READY, AGAIN))


def with_notice(text, line):
    """The text with one line on top of it, instead of the one that may be there already."""
    said = text.split(NOTICE)[-1].strip()
    return f"{line}\n{NOTICE}\n\n{said}" if line else said


def place(problem, lines):
    """The line to put a comment on, or None. The number has to fit the text; if it doesn't, the text decides."""
    there = lines.get(problem["path"], {})
    code, line = problem["code"].strip(), problem["line"]
    if line in there and (not code or there[line].strip() == code):
        return line
    same = [n for n, text in there.items() if code and text.strip() == code]
    return min(same, key=lambda n: abs(n - line)) if same else None


def bullet(problem, before="", after=""):
    where = f" `{clean(problem['path'])}`" + (f", line {problem['line']}" if problem["line"] else "") if problem["path"] else ""
    return f"- {before}**{clean(problem['title'])}**{where}: {clean(after or problem['why'])}"


def many(count, word):
    return f"{count} {word}{'' if count == 1 else 's'}"


def judge(earlier, verdicts):
    """What became of each earlier finding. One that the reviewer left out counts as still there while it is open."""
    said = {v["id"]: v for v in verdicts}
    result = []
    for finding in earlier:
        verdict = said.get(finding["id"])
        if not verdict:
            if not finding["open"]:
                continue
            verdict = {"now": "still there", "note": "Not looked at this time."}
        result.append({**finding, "now": verdict["now"], "note": verdict["note"]})
    return result


def write(kind, head, notes, summary, on_lines, listed, judged, remarks=(), unread=()):
    """The text. `on_lines`: how many problems were just put on lines; `listed`: those told here instead."""
    still = [f for f in judged if f["now"] == "still there"]
    must = [p for p in listed if p["fix_before_merge"]]
    minor = [p for p in listed if not p["fix_before_merge"]] + [f for f in still if not f["fix_before_merge"]]
    old = [f for f in still if f["fix_before_merge"]]
    count = on_lines + len(must) + len(old)
    unsettled = sum(1 for f in judged if f["on_line"] and f["open"] and f["now"] != "still there")
    check = kind in ("final", "new")

    if check:
        why = ([many(count, "problem") + " to fix"] if count else []) + notes + ([many(len(unread), "file") + " not read"] if unread else [])
        first = f"**Not yet:** {'; '.join(why)}." if why else "**Ready to merge.**"
    elif count:
        first = f"**{many(count, 'problem')} to fix before merging.**"
    elif minor:
        first = "**Nothing that has to be fixed before merging.**"
    else:
        first = "**Nothing wrong found.**"
    if on_lines:
        first += f" {on_lines} new on the lines."
    if unsettled:
        first += f" {many(unsettled, 'comment')} fixed but not marked resolved yet."
    text = [f"{first} {NAMES[kind]} of `{head[:7]}`."]
    if (count or minor) and summary.strip():
        text.append(clean(summary))
    if must:
        text.append("\n".join(map(bullet, must)))
    if judged and kind == "final":
        words = {"fixed": "Fixed: ", "still there": "Still there: ", "no longer matters": "No longer matters: "}
        text.append("What became of the earlier findings:\n" + "\n".join(bullet(f, words[f["now"]], f["note"]) for f in judged))
    elif old:
        text.append("Still there from before:\n" + "\n".join(bullet(f, "", f["note"]) for f in old))
    if minor:
        text.append("Smaller things:\n" + "\n".join(map(bullet, minor)))
    warnings = ([] if check else notes) + list(remarks)
    if unread:
        names = ", ".join(f"`{clean(path)}`" for path in unread[:20])
        warnings.append(f"not read to the end: {names}" + (f" and {len(unread) - 20} more" if len(unread) > 20 else ""))
    if warnings:
        text.append("\n".join(f"⚠️ {note[0].upper()}{note[1:]}." for note in warnings))
    return "\n\n".join(text)
