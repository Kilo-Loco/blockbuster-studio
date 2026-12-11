#!/usr/bin/env python3
"""Handle a maintainer's /approve or /changes reply on a pull request.

Runs in GitHub Actions (see .github/workflows/inkling-commands.yml). Standard library only.

  /approve              merge the PR, but only the exact commit Inkling reviewed
  /changes <note>       request changes with the note
  (/fix is handled by fix.py)

Only comments from the accounts in ALLOWED_ASSOCIATIONS (default: the repo OWNER) count. The
model never merges anything: the merge is triggered by a person's comment, and GitHub refuses it
if anyone pushed a new commit after the review.

Environment: REPO, GITHUB_TOKEN, GITHUB_EVENT_PATH (set by Actions), ALLOWED_ASSOCIATIONS,
MERGE_METHOD (squash, merge or rebase; default squash).
"""
import json
import os
import re
import sys
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from review import MARKER, gh, gh_paged  # noqa: E402

ALLOWED = {a.strip().upper() for a in os.environ.get("ALLOWED_ASSOCIATIONS", "OWNER").split(",") if a.strip()}
MERGE_METHOD = os.environ.get("MERGE_METHOD", "squash")


def react(repo, comment_id, content):
    try:
        gh(f"/repos/{repo}/issues/comments/{comment_id}/reactions", method="POST", body={"content": content})
    except urllib.error.HTTPError:
        pass


def reply(repo, number, text):
    gh(f"/repos/{repo}/issues/{number}/comments", method="POST", body={"body": text})


def reviewed_sha(repo, number):
    """The commit in the newest Inkling review comment, trusting only comments by the Actions bot."""
    sha = None
    for c in gh_paged(f"/repos/{repo}/issues/{number}/comments"):
        if c["user"]["login"] != "github-actions[bot]":
            continue
        m = re.search(re.escape(MARKER) + r" sha=([0-9a-f]{40})", c.get("body") or "")
        if m:
            sha = m.group(1)
    return sha


def main():
    repo = os.environ["REPO"]
    with open(os.environ["GITHUB_EVENT_PATH"]) as f:
        event = json.load(f)
    comment, issue = event["comment"], event["issue"]
    number, body = issue["number"], (comment.get("body") or "").strip()

    if "pull_request" not in issue:
        print("not a pull request")
        return
    if comment.get("author_association", "").upper() not in ALLOWED:
        print(f"ignoring comment from {comment['user']['login']} ({comment.get('author_association')})")
        return

    command, _, note = body.partition(" ")
    command = command.lower()
    if command not in ("/approve", "/changes"):
        print("no command")
        return
    react(repo, comment["id"], "eyes")
    pr = gh(f"/repos/{repo}/pulls/{number}")

    if command == "/changes":
        note = note.strip() or "Changes requested. See the Inkling review above."
        try:
            gh(f"/repos/{repo}/pulls/{number}/reviews", method="POST",
               body={"event": "REQUEST_CHANGES", "body": f"Changes requested by @{comment['user']['login']}:\n\n{note}"})
        except urllib.error.HTTPError as e:
            # Some repos don't let Actions submit reviews; a comment still tells the author.
            print(f"could not submit a review (HTTP {e.code}); commenting instead")
            reply(repo, number, f"**Changes requested** by @{comment['user']['login']}:\n\n{note}")
        react(repo, comment["id"], "+1")
        return

    # /approve
    if pr["state"] != "open":
        reply(repo, number, "This PR is not open, so there is nothing to merge.")
        return
    sha = reviewed_sha(repo, number)
    if not sha:
        reply(repo, number, "No Inkling review found for this PR yet, so I won't merge it. Wait for the review, then reply `/approve`.")
        react(repo, comment["id"], "confused")
        return
    if sha != pr["head"]["sha"]:
        reply(repo, number,
              f"New commits were pushed after the review (reviewed `{sha[:7]}`, now `{pr['head']['sha'][:7]}`), "
              "so I won't merge. A new review is on its way; reply `/approve` again after it posts.")
        react(repo, comment["id"], "confused")
        return
    try:
        # `sha` makes GitHub refuse the merge if the head moved after this check.
        gh(f"/repos/{repo}/pulls/{number}/merge", method="PUT",
           body={"sha": sha, "merge_method": MERGE_METHOD})
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        reply(repo, number, f"GitHub refused the merge (HTTP {e.code}): `{detail}`")
        react(repo, comment["id"], "confused")
        sys.exit(1)
    react(repo, comment["id"], "rocket")
    print(f"merged {repo}#{number} at {sha[:7]}")

    # A fix PR from /fix carries the original's commits, so the original is done too.
    m = re.search(r"<!-- inkling-fix-pr for=(\d+) -->", pr.get("body") or "")
    if m and pr["user"]["login"] == "github-actions[bot]":
        original = int(m.group(1))
        reply(repo, original, f"Merged in #{number}, together with the Inkling fix. Thank you for the contribution!")
        gh(f"/repos/{repo}/pulls/{original}", method="PATCH", body={"state": "closed"})
        print(f"closed #{original}")


if __name__ == "__main__":
    main()
