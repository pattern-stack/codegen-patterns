"""Asking GitHub, through `gh`."""
import json
import re
import subprocess


class GitHubError(Exception):
    def __init__(self, status, text):
        super().__init__(text)
        self.status = status


def gh(path, method="GET", body=None):
    command = ["gh", "api", path, "--method", method]
    if method == "GET":
        command += ["--paginate", "--slurp"]
    if body is not None:
        command += ["--input", "-"]
    done = subprocess.run(command, input=json.dumps(body) if body is not None else None, capture_output=True, text=True)
    if done.returncode:
        status = re.search(r"HTTP (\d+)", done.stderr)
        raise GitHubError(int(status[1]) if status else 0, f"{method} {path}: {done.stderr.strip()}")
    answer = json.loads(done.stdout) if done.stdout.strip() else None
    if method == "GET":  # a list of pages: join them, or unwrap the only one
        answer = [item for page in answer for item in page] if isinstance(answer[0], list) else answer[0]
    return answer
