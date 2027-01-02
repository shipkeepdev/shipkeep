"""Offline contract tests execute the exact inline workflow source, never target code."""
import ast
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
import urllib.error
import zipfile
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[2]


def workflow(name):
    return yaml.safe_load((ROOT / ".github/workflows" / name).read_text())


def code(step):
    shell = step["run"]
    prefix = "python3 -I -S -B - <<'PY'\n"
    assert shell.startswith(prefix) and shell.endswith("\nPY\n")
    source = shell[len(prefix):-4]
    ast.parse(source)
    return source


def github_if(expression, context):
    """Evaluate a GitHub Actions `if:` expression against a context of dotted names.

    Covers what the Shipwright workflows use: quoted strings, `==`, `!=`, `&&`, `||`, `!`,
    parentheses, `contains()` (array membership or case-insensitive substring) and `fromJSON()`.
    A name the context does not hold reads as null, as on GitHub."""

    def lookup(name):
        value = context
        for part in name.split("."):
            value = value.get(part) if isinstance(value, dict) else None
        return value

    def contains(haystack, needle):
        if isinstance(haystack, list):
            return needle in haystack
        return isinstance(haystack, str) and isinstance(needle, str) and needle.lower() in haystack.lower()

    out = []
    for i, piece in enumerate(re.split(r"('(?:[^']|'')*')", expression)):
        if i % 2:
            out.append(repr(piece[1:-1].replace("''", "'")))
            continue
        piece = re.sub(r"\b(github|vars)((?:\.[A-Za-z_][\w-]*)+)", lambda m: f"_get({m.group(0)!r})", piece)
        piece = piece.replace("&&", " and ").replace("||", " or ").replace("fromJSON(", "_json(")
        piece = re.sub(r"!(?!=)", " not ", piece)
        out.append(piece)
    source = " ".join("".join(out).split())
    return bool(eval(source, {"__builtins__": {}}, {"_get": lookup, "_json": json.loads, "contains": contains}))


def namespace(kind, step=0):
    w = workflow(f"shipwright-{kind}-relay.yml")
    source = code(w["jobs"]["relay"]["steps"][step])
    ns = {"__name__": "contract_test"}
    exec(compile(source, f"inline-{kind}-{step}", "exec"), ns)
    return ns


def user(bot=False):
    return {"id": 33, "login": "helper[bot]" if bot else "maintainer", "type": "Bot" if bot else "User"}


def repo():
    return {"id": 1444096955, "full_name": "shipkeepdev/shipkeep", "private": False,
            "default_branch": "main", "owner": {"id": 353710982, "login": "shipkeepdev"}}


def env():
    return {"GITHUB_REPOSITORY": "shipkeepdev/shipkeep", "GITHUB_REPOSITORY_ID": "1444096955",
            "GITHUB_REPOSITORY_OWNER_ID": "353710982", "GITHUB_REF": "refs/heads/main",
            "GITHUB_RUN_ID": "900", "GITHUB_RUN_ATTEMPT": "1", "RELAY_ENABLED": "true",
            "RELAY_KEY_PRESENT": "true", "APP_CLIENT_ID": "Iv1.synthetic",
            "APP_BOT_LOGIN": "relay-fixture[bot]", "APP_INSTALLATION_ID": "12",
            "WORKER_WORKFLOW_ID": "13", "COLLECTOR_WORKFLOW_ID": "14",
            "GITHUB_EVENT_NAME": "issue_comment"}


def comment(body="ordinary comment", bot=False):
    return {"action": "created", "repository": repo(), "sender": user(bot),
            "issue": {"number": 7}, "comment": {"id": 55, "user": user(bot), "body": body,
            "created_at": "2026-12-04T01:02:03Z", "updated_at": "2026-12-04T01:02:03Z",
            "issue_url": "https://api.github.com/repos/shipkeepdev/shipkeep/issues/7"}}


def pull_data(fallback=False, superseded=False):
    head, base, current = "a" * 40, "b" * 40, "c" * 40 if superseded else "a" * 40
    link = {"number": 7, "id": 77, "base": {"sha": base, "repo": {"id": 1444096955}},
            "head": {"sha": head, "repo": {"id": 2}}}
    source = {"id": 800, "workflow_id": 14, "repository": repo(), "run_attempt": 1,
              "event": "pull_request", "status": "completed", "conclusion": "success",
              "path": ".github/workflows/shipwright-collector.yml", "head_sha": head,
              "head_repository": {"id": 2, "full_name": "fixture/fork"},
              "pull_requests": [] if fallback else [link], "actor": user(), "created_at": "2026-12-04T00:00:00Z"}
    pull = copy.deepcopy(link)
    pull.update(state="open", draft=False)
    pull["head"]["sha"] = current
    association = copy.deepcopy(pull if fallback else link)
    values = [source, copy.deepcopy(source)] + ([ [association] ] if fallback else []) + [pull]
    return values


class RelayTests(unittest.TestCase):
    def test_workflows_are_autonomous_scoped_and_receipt_precedes_wake(self):
        pins = {
            "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
            "actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc",
        }
        for path in sorted((ROOT / ".github/workflows").glob("shipwright-*.yml")):
            w = yaml.safe_load(path.read_text())
            self.assertEqual(w["permissions"], {})
            self.assertNotIn("concurrency", w)
            # The review request decides in one job and asks in another; the relays have one.
            self.assertEqual(len(w["jobs"]), 2 if path.name == "shipwright-review.yml" else 1)
            self.assertNotIn("workflow_dispatch", w["on"])
            self.assertNotIn("schedule", w["on"])
            for job in w["jobs"].values():
                self.assertNotIn("strategy", job)
                for step in job["steps"]:
                    if "uses" in step:
                        self.assertIn(step["uses"], pins)
                        self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")
                    if "run" in step:
                        self.assertNotIn("${{", step["run"])
                        self.assertEqual(subprocess.run(["bash", "-n"], input=step["run"], text=True).returncode, 0)
            self.assertNotIn("checkout@", path.read_text())
            self.assertNotIn("PROVIDER_API_KEY", path.read_text())
        for kind in ("comment", "pull"):
            w = workflow(f"shipwright-{kind}-relay.yml")
            steps = w["jobs"]["relay"]["steps"]
            self.assertEqual(w["jobs"]["relay"]["name"], "relay")
            self.assertNotIn("conclusion", w["jobs"]["relay"]["if"])
            self.assertNotIn("actor", w["jobs"]["relay"]["if"])
            self.assertEqual(steps[1]["id"], "receipt")
            self.assertEqual(steps[1]["with"]["name"], "shipwright-relay-${{ github.run_id }}-1")
            self.assertEqual(steps[1]["with"]["retention-days"], 1)
            self.assertEqual(steps[2]["with"]["owner"], "shipkeepdev")
            self.assertEqual(steps[2]["with"]["repositories"], "shipwright")
            self.assertEqual({k:v for k,v in steps[2]["with"].items() if k.startswith("permission-")}, {"permission-actions":"write"})
            self.assertFalse(steps[2]["with"]["skip-token-revoke"])
            self.assertTrue(steps[2]["continue-on-error"])
            self.assertTrue(steps[3]["continue-on-error"])
            self.assertNotIn("if", steps[0])
            self.assertNotIn("if", steps[1])

    def test_activation_requires_identity_key_presence_and_first_attempt(self):
        activate = namespace("comment")["activation"]
        self.assertEqual(activate(env()), 900)
        for key, bad in [("APP_CLIENT_ID", ""), ("APP_BOT_LOGIN", ""),
                         ("APP_INSTALLATION_ID", "0"), ("WORKER_WORKFLOW_ID", "0"),
                         ("RELAY_ENABLED", "false"), ("RELAY_KEY_PRESENT", "false"),
                         ("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_REPOSITORY_ID", "44"),
                         ("GITHUB_REF", "refs/heads/untrusted")]:
            with self.subTest(key=key), self.assertRaises((ValueError, KeyError)):
                activate({**env(), key: bad})

    def test_all_comment_kinds_emit_only_hint_and_exact_utf8_digest(self):
        observe = namespace("comment")["observe"]
        bodies = ["ordinary comment", "/shipwright pause", "```\n/shipwright pause\n```",
                  "$(touch /tmp/forbidden)\n${{ secrets.X }}\n::error::untrusted <>& é🛶",
                  "é" * 65536]
        for bot in (False, True):
            for body in bodies:
                value = observe(comment(body, bot), env(), lambda _: self.fail("unexpected network"))
                self.assertEqual(set(value), {"kind", "issue_number", "comment_id", "actor", "body_digest", "updated_at"})
                self.assertEqual(value["body_digest"], hashlib.sha256(body.encode()).hexdigest())
                self.assertEqual(value["actor"]["kind"], "Bot" if bot else "User")
                self.assertNotIn(body, json.dumps(value))
        # Issues/closed PRs/bots are not filtered; the private verifier determines disposition.
        value = comment()
        value["issue"].update(state="closed", pull_request={"url":"ignored here"})
        self.assertEqual(observe(value, env(), None)["issue_number"], 7)

    def test_comment_forgery_edited_and_oversize_refused(self):
        observe = namespace("comment")["observe"]
        for mutate in [lambda e:e["sender"].update(id=999),
                       lambda e:e["comment"].update(updated_at="2026-12-04T01:02:04Z"),
                       lambda e:e["comment"].update(body="x" * 262145),
                       lambda e:e["comment"].update(issue_url="https://evil.invalid/x"),
                       lambda e:e.update(action="edited"),
                       lambda e:e["issue"].update(number=True)]:
            event = comment()
            mutate(event)
            with self.assertRaises(ValueError):
                observe(event, env(), None)

    def test_comment_full_process_writes_one_small_receipt_and_no_body_log(self):
        source = code(workflow("shipwright-comment-relay.yml")["jobs"]["relay"]["steps"][0])
        with tempfile.TemporaryDirectory() as root:
            event_path = Path(root) / "event.json"
            event_path.write_text(json.dumps(comment("🛶\r\n<secret-like-text>")))
            process = subprocess.run(["/usr/bin/python3", "-I", "-S", "-B", "-c", source],
                env={**env(), "GITHUB_EVENT_PATH": str(event_path), "RUNNER_TEMP": root},
                capture_output=True, timeout=5)
            self.assertEqual(process.returncode, 0, process.stderr)
            self.assertEqual(process.stdout, b"")
            self.assertEqual(process.stderr, b"")
            files = list((Path(root) / "shipwright-relay").iterdir())
            self.assertEqual([p.name for p in files], ["receipt.json"])
            receipt = json.loads(files[0].read_bytes())
            self.assertEqual(set(receipt), {"schema", "repository_id", "relay_run_id", "relay_attempt", "observation"})
            self.assertLess(files[0].stat().st_size, 16384)
            self.assertEqual(receipt["relay_attempt"], 1)

    def test_strict_json_duplicate_and_event_size_rejection(self):
        ns = namespace("comment")
        with self.assertRaises(ValueError):
            ns["parse"](b'{"x":1,"x":2}')
        with self.assertRaises(ValueError):
            ns["parse"](b'{"x":NaN}')
        with tempfile.TemporaryDirectory() as root:
            event = Path(root) / "event.json"
            event.write_bytes(b" " * 4194305)
            with self.assertRaises(ValueError):
                ns["load_event"]({"GITHUB_EVENT_PATH": str(event)})

    def test_pull_api_corroboration_fork_and_superseded_head(self):
        observe = namespace("pull")["observe"]
        for fallback in (False, True):
            for superseded in (False, True):
                values = pull_data(fallback, superseded)
                paths = []
                def get(path):
                    paths.append(path)
                    return values.pop(0)
                hint = observe({"action":"completed","workflow_run":{"id":800,"run_attempt":1}},
                               {**env(), "GITHUB_EVENT_NAME":"workflow_run"}, get)
                self.assertEqual(hint["head_sha"], "a" * 40)
                self.assertEqual(hint["head_repository_id"], 2)
                self.assertEqual(hint["collector_attempt"], 1)
                self.assertEqual(len(paths), 4 if fallback else 3)
                self.assertFalse(values)

    def test_pull_ambiguity_inconsistent_collector_or_repo_mismatch_stops(self):
        observe = namespace("pull")["observe"]
        for mutate in [lambda v:v[1].update(run_attempt=0),
                       lambda v:v[0].update(conclusion="failure"),
                       lambda v:v[0].update(workflow_id=99),
                       lambda v:v[0]["repository"].update(id=99),
                       lambda v:v[0]["pull_requests"].append(copy.deepcopy(v[0]["pull_requests"][0]))]:
            values = pull_data()
            mutate(values)
            with self.assertRaises(ValueError):
                observe({"action":"completed","workflow_run":{"id":800,"run_attempt":1}},
                        {**env(), "GITHUB_EVENT_NAME":"workflow_run"}, lambda _: values.pop(0))

    def test_api_origin_proxy_and_redirects_are_closed(self):
        ns = namespace("pull")
        with self.assertRaises(ValueError):
            ns["api"]("https://evil.invalid/", "synthetic")
        self.assertIsNone(ns["NoRedirect"]().redirect_request(None, None, 302, "", {}, "https://evil.invalid/"))

    def test_ineligible_collector_is_a_hint_without_pr_lookup_or_admission(self):
        observe = namespace("pull")["observe"]
        for attempt, latest_attempt, conclusion in [
            (1, 1, "skipped"), (1, 1, "action_required"), (1, 1, "failure"),
            (1, 1, "cancelled"), (1, 1, "timed_out"), (1, 1, "neutral"),
            (1, 1, "stale"), (1, 1, "startup_failure"),
            (2, 2, "success"), (2, 2, "failure"), (1, 2, "success"),
        ]:
            values = pull_data()[:2]
            for value in values:
                value.update(run_attempt=attempt, conclusion=conclusion, pull_requests=[])
            values[1]["run_attempt"] = latest_attempt
            if latest_attempt > attempt:
                values[1].update(status="in_progress", conclusion=None)
            paths = []
            def get(path):
                paths.append(path)
                return values.pop(0)
            hint = observe({"action":"completed","workflow_run":{"id":800,"run_attempt":attempt}},
                           {**env(), "GITHUB_EVENT_NAME":"workflow_run"}, get)
            self.assertEqual(hint, {"kind":"pull_ineligible", "collector_run_id":800,
                "collector_attempt":attempt, "collector_workflow_id":14,
                "head_sha":"a" * 40, "head_repository_id":2})
            self.assertEqual(paths, [f"/repos/shipkeepdev/shipkeep/actions/runs/800/attempts/{attempt}",
                                    "/repos/shipkeepdev/shipkeep/actions/runs/800"])
            self.assertFalse(values)

    def test_ineligible_hint_never_converts_errors_or_mismatched_identity(self):
        observe = namespace("pull")["observe"]
        for mutate in [lambda v:v[0].update(status="in_progress"),
                       lambda v:v[0].update(conclusion="unknown_outcome"),
                       lambda v:v[0].update(conclusion=None),
                       lambda v:v[0].update(run_attempt=2),
                       lambda v:v[0].update(workflow_id=99),
                       lambda v:v[0].update(path=".github/workflows/other.yml"),
                       lambda v:v[1].update(head_sha="b" * 40),
                       lambda v:v[1].update(run_attempt=0),
                       lambda v:v[1].update(conclusion="success")]:
            values = pull_data()[:2]
            for value in values:
                value.update(conclusion="skipped", pull_requests=[])
            mutate(values)
            with self.assertRaises(ValueError):
                observe({"action":"completed","workflow_run":{"id":800,"run_attempt":1}},
                        {**env(), "GITHUB_EVENT_NAME":"workflow_run"}, lambda _: values.pop(0))
        def unavailable(path):
            raise urllib.error.URLError("synthetic failure")
        with self.assertRaises(urllib.error.URLError):
            observe({"action":"completed","workflow_run":{"id":800,"run_attempt":1}},
                    {**env(), "GITHUB_EVENT_NAME":"workflow_run"}, unavailable)

    def test_closed_and_draft_pr_keep_exact_positive_collector_contract(self):
        observe = namespace("pull")["observe"]
        for state, draft in [("closed", False), ("open", True)]:
            values = pull_data()
            values[-1].update(state=state, draft=draft)
            hint = observe({"action":"completed","workflow_run":{"id":800,"run_attempt":1}},
                           {**env(), "GITHUB_EVENT_NAME":"workflow_run"}, lambda _: values.pop(0))
            self.assertEqual(hint["kind"], "pull_completed")
            self.assertEqual(hint["collector_attempt"], 1)

    def test_wake_validates_installation_app_repo_and_fixed_workflow_before_post(self):
        ns = namespace("comment", 3)
        wake_env = {**env(), "MINT_INSTALLATION_ID":"12", "MINT_APP_SLUG":"relay-fixture", "RELAY_TOKEN":"synthetic-token"}
        def values():
            private = {"id":1483275589,"full_name":"shipkeepdev/shipwright","private":True,
                       "owner":{"id":353710982},"default_branch":"main","archived":False,"disabled":False}
            return [{"total_count":1,"repositories":[private]}, private,
                    {"id":13,"path":".github/workflows/actions-worker.yml","state":"active"}]
        remaining = values()
        calls = []
        def call(path, token, body=None):
            calls.append((path, body))
            return remaining.pop(0) if body is None else None
        ns["wake"](wake_env, call)
        self.assertEqual(calls[-1], ("/repos/shipkeepdev/shipwright/actions/workflows/actions-worker.yml/dispatches", {"ref":"main"}))
        self.assertEqual(len(calls), 4)
        for key, value in [("MINT_INSTALLATION_ID","99"), ("MINT_APP_SLUG","wrong")]:
            with self.assertRaises(ValueError):
                ns["wake"]({**wake_env,key:value}, lambda *args:self.fail("no HTTP before identity"))
        for mutate in [lambda v:v[0].update(total_count=2),
                       lambda v:v[1].update(id=7),
                       lambda v:v[2].update(id=14),
                       lambda v:v[2].update(path=".github/workflows/operator.yml")]:
            remaining = values()
            mutate(remaining)
            with self.assertRaises(ValueError):
                ns["wake"](wake_env, lambda p,t,b=None: self.fail("must not POST") if b else remaining.pop(0))

    def review_pull(self, **changes):
        head = "a" * 40
        pull = {"number": 7, "state": "open", "draft": False, "author_association": "OWNER",
                "user": {"login": "maintainer", "type": "User"},
                "head": {"sha": head, "repo": {"full_name": "shipkeepdev/shipkeep"}},
                "base": {"repo": {"full_name": "shipkeepdev/shipkeep"}}}
        pull.update(changes)
        return pull

    def test_review_request_asks_only_for_a_maintainer_pull_request_or_command(self):
        w = workflow("shipwright-review.yml")
        self.assertEqual(set(w["on"]), {"workflow_run", "issue_comment"})
        # An edit asks for a review only when it turns a comment into a command: editing a
        # comment that already was one must not ask again.
        self.assertEqual(w["on"]["issue_comment"]["types"], ["created", "edited"])
        self.assertIn("github.event.action == 'created'", w["jobs"]["request"]["if"])
        # Only the author's own edit counts: an App or another maintainer rewriting the comment
        # must not speak for its author.
        self.assertIn("github.event.sender.id == github.event.comment.user.id", w["jobs"]["request"]["if"])
        # One test of "is a command", for the text now and for the text before the edit: a
        # comment asks once, when it is created as a command or when it becomes one.
        for command in ("'/shipwright review'", "'/shipwright help'", "'@shipwrightbot review'", "'@shipwrightbot help'"):
            self.assertIn(f"contains(github.event.comment.body, {command})", w["jobs"]["request"]["if"])
            self.assertIn(f"!contains(github.event.changes.body.from, {command})", w["jobs"]["request"]["if"])
        self.assertEqual(w["jobs"]["request"]["if"].count("contains(github.event.comment.body,"), 4)
        self.assertEqual(w["jobs"]["request"]["if"].count("contains(github.event.changes.body.from,"), 4)
        self.assertEqual(w["on"]["workflow_run"]["workflows"], ["Shipwright PR signal", "Shipwright review requested"])
        self.assertEqual(workflow("shipwright-collector.yml")["name"], "Shipwright PR signal")
        job = w["jobs"]["request"]
        self.assertEqual(job["permissions"], {"pull-requests": "read"})
        # A pull request event asks for a review only while automatic reviews are on; a
        # maintainer's command asks for one either way.
        signal = {"event_name": "workflow_run", "repository": "shipkeepdev/shipkeep",
                  "event": {"workflow_run": {"name": "Shipwright PR signal", "event": "pull_request", "conclusion": "success",
                                             "head_repository": {"full_name": "shipkeepdev/shipkeep"}}}}
        command = {"event_name": "issue_comment", "repository": "shipkeepdev/shipkeep",
                   "event": {"action": "created", "issue": {"pull_request": {"url": "x"}},
                             "comment": {"body": "/shipwright review", "author_association": "OWNER",
                                         "user": {"type": "User", "id": 1}}, "sender": {"id": 1}}}
        for automatic, signal_asks in (("true", True), ("", False), ("false", False)):
            setting = {"SHIPWRIGHT_REVIEW_ENABLED": "true", "SHIPWRIGHT_REVIEW_AUTOMATIC": automatic}
            self.assertEqual(github_if(job["if"], {"github": signal, "vars": setting}), signal_asks)
            self.assertTrue(github_if(job["if"], {"github": command, "vars": setting}))
        off = {"SHIPWRIGHT_REVIEW_ENABLED": "false", "SHIPWRIGHT_REVIEW_AUTOMATIC": "true"}
        self.assertFalse(github_if(job["if"], {"github": signal, "vars": off}))
        self.assertFalse(github_if(job["if"], {"github": command, "vars": off}))
        for guard in ("SHIPWRIGHT_REVIEW_ENABLED == 'true'", "workflow_run.conclusion == 'success'",
                      "head_repository.full_name == github.repository", "comment.author_association"):
            self.assertIn(guard, job["if"])
        # Two jobs. The one that reads the API holds no secret; the one that holds the App key
        # reads nothing and only runs when the first has a review to ask for.
        ask = w["jobs"]["ask"]
        self.assertEqual(set(w["jobs"]), {"request", "ask"})
        (plan,) = job["steps"]
        wait, mint, start = ask["steps"]
        self.assertNotIn("secrets.", json.dumps(job))
        self.assertEqual(job["outputs"], {key: "${{ steps.plan.outputs.%s }}" % key
                                          for key in ("pr", "reason", "comment_id", "wait")})
        self.assertEqual((ask["needs"], ask["if"], ask["permissions"]),
                         ("request", "needs.request.outputs.pr != ''", {}))
        self.assertNotIn("github.token", json.dumps(ask))
        # Nothing an author writes reaches a script: no title, branch name, body or login.
        # The one login is that of the account that caused the run: GitHub writes it, and the step
        # checks its form before it asks what the account may do.
        self.assertEqual(set(plan["env"]), {"GH_READ_TOKEN", "EVENT_NAME", "SIGNAL", "ACTOR", "HEAD_SHA", "PR_NUMBER",
                                            "COMMENT_ID", "QUIET_SECONDS"})
        self.assertEqual(plan["env"]["ACTOR"], "${{ github.event.workflow_run.triggering_actor.login }}")
        self.assertEqual(wait["env"], {"WAIT": "${{ needs.request.outputs.wait }}"})
        self.assertEqual(set(start["env"]), {"RELAY_TOKEN", "PR", "REASON", "COMMENT_ID"})
        others = [value for name, value in plan["env"].items() if name != "ACTOR"]
        for value in others + list(wait["env"].values()) + list(start["env"].values()):
            for free_text in ("title", "body", "head_branch", "login", "label"):
                self.assertNotIn(free_text, value)
        # The wait holds nothing: it comes before the token, and only a checked number reaches it.
        self.assertEqual(wait["if"], "needs.request.outputs.wait != '' && needs.request.outputs.wait != '0'")
        self.assertNotIn("secrets.", json.dumps(wait))
        self.assertLess(wait["timeout-minutes"], ask["timeout-minutes"])
        self.assertEqual([step["name"] for step in ask["steps"]].index("Wait for the pushes to stop"), 0)
        # One pending request per pull request: a push cancels the request of the push before
        # it, a command never cancels anything and is never cancelled. The group is made of
        # checked numbers, and only a run with something to ask for can enter it: a late signal
        # about an older commit asks for nothing, so it cannot cancel the request of the head.
        self.assertNotIn("concurrency", job)
        self.assertNotIn("concurrency", w)
        self.assertEqual(ask["concurrency"], {
            "group": "shipwright-review-request-${{ needs.request.outputs.pr }}-"
                     "${{ needs.request.outputs.comment_id || needs.request.outputs.reason }}",
            "cancel-in-progress": "${{ needs.request.outputs.reason == 'push' }}"})
        self.assertEqual(start["env"]["PR"], "${{ needs.request.outputs.pr }}")
        # The token is minted only when there is something to ask for: the whole job is
        # conditional, and no step of it weakens that.
        self.assertNotIn("if", mint)
        self.assertNotIn("if", start)
        self.assertEqual(mint["with"]["repositories"], "shipwright")
        self.assertEqual({k: v for k, v in mint["with"].items() if k.startswith("permission-")},
                         {"permission-actions": "write"})
        self.assertFalse(mint["with"]["skip-token-revoke"])

        ns = {"__name__": "contract_test"}
        exec(compile(code(plan), "inline-review-plan", "exec"), ns)
        head = "a" * 40
        signal = {"GITHUB_REPOSITORY": "shipkeepdev/shipkeep", "EVENT_NAME": "workflow_run",
                  "SIGNAL": "Shipwright PR signal", "ACTOR": "maintainer",
                  "HEAD_SHA": head, "PR_NUMBER": "", "COMMENT_ID": "", "GH_READ_TOKEN": "synthetic-read"}
        calls = []
        def answer(pulls, comments=()):
            def call(path, token):
                calls.append((path, token))
                return list(comments) if "/issues/" in path else pulls
            return call
        # A pull request the reviewer has not written on yet is reviewed at once.
        self.assertEqual(ns["plan"](signal, answer([self.review_pull()])),
                         {"pr": "7", "reason": "push", "comment_id": "", "wait": "0"})
        self.assertEqual(calls, [(f"/repos/shipkeepdev/shipkeep/commits/{head}/pulls?per_page=20", "synthetic-read"),
                                 ("/repos/shipkeepdev/shipkeep/issues/7/comments?per_page=100", "synthetic-read")])
        # Once it has, a push waits for the branch to be quiet: ten minutes, or the owner's setting.
        status = {"user": {"login": "shipwrightbot[bot]", "type": "Bot"}, "body": "## Shipwright"}
        others = [{"user": {"login": "maintainer", "type": "User"}, "body": "shipwrightbot[bot] reviewed this"},
                  {"user": {"login": "shipwrightbot[bot]", "type": "User"}, "body": "a user cannot hold this login"},
                  {"user": {"login": "coderabbitai[bot]", "type": "Bot"}, "body": "another reviewer"},
                  {"user": None, "body": "deleted account"}, "not a comment"]
        self.assertEqual(ns["plan"](signal, answer([self.review_pull()], others))["wait"], "0")
        self.assertEqual(ns["plan"](signal, answer([self.review_pull()], others + [status]))["wait"], "600")
        for setting, expected in [("120", "120"), ("0", "0"), ("1800", "1800"), ("1801", "600"), ("", "600"),
                                  ("ten", "600"), ("-5", "600"), ("12345", "600"), ("60; id", "600"), (None, "600")]:
            asked = ns["plan"]({**signal, "QUIET_SECONDS": setting}, answer([self.review_pull()], [status]))
            self.assertEqual(asked["wait"], expected, setting)
        # A list of comments that cannot be read, or is too large to read, does not lose the
        # review: it is asked for after the wait.
        def unreadable(path, token):
            if "/issues/" in path:
                raise urllib.error.URLError("synthetic-read")
            return [self.review_pull()]
        self.assertEqual(ns["plan"](signal, unreadable)["wait"], "600")
        refused = lambda path, token: {"message": "Not Found"} if "/issues/" in path else [self.review_pull()]
        self.assertEqual(ns["plan"](signal, refused)["wait"], "600")
        # Only the first page is read. When it is full the reviewer's comment may be further
        # down: the push waits instead of being taken for the first review.
        self.assertEqual(ns["plan"](signal, answer([self.review_pull()], others[:1] * 99))["wait"], "0")
        self.assertEqual(ns["plan"](signal, answer([self.review_pull()], others[:1] * 100))["wait"], "600")
        calls.clear()
        fork = {"sha": head, "repo": {"full_name": "fixture/fork"}}
        for refused in [self.review_pull(draft=True), self.review_pull(state="closed"),
                        self.review_pull(author_association="CONTRIBUTOR"),
                        self.review_pull(user={"login": "renovate[bot]", "type": "Bot"}),
                        self.review_pull(head=fork), self.review_pull(head={"sha": head, "repo": None}),
                        self.review_pull(head={"sha": "c" * 40, "repo": {"full_name": "shipkeepdev/shipkeep"}})]:
            self.assertIsNone(ns["plan"](signal, answer([refused])))
        # Two pull requests on one commit: no guess.
        self.assertIsNone(ns["plan"](signal, answer([self.review_pull(), self.review_pull(number=8)])))
        self.assertIsNone(ns["plan"](signal, answer([])))
        for bad in [{"HEAD_SHA": "main"}, {"HEAD_SHA": "A" * 40}, {"GITHUB_REPOSITORY": "fork/shipkeep"},
                    {"EVENT_NAME": "pull_request_target"}]:
            with self.assertRaises(ValueError):
                ns["plan"]({**signal, **bad}, lambda *args: self.fail("no API call for a refused event"))
        # The job reads what it names and nothing else: no other path, no other query.
        for path in ("/repos/shipkeepdev/shipkeep/pulls/7", "/repos/shipkeepdev/shipkeep/pulls?state=all",
                     "/repos/shipkeepdev/shipkeep/pulls/7/requested_reviewers?x=1",
                     "/repos/shipkeepdev/shipkeep/collaborators/../permission",
                     "/repos/shipkeepdev/shipkeep/collaborators/maintainer", "/repos/shipkeepdev/shipkeep/issues/7/comments",
                     "/repos/shipkeepdev/shipkeep/issues/7/comments?per_page=100&page=2",
                     "/repos/shipkeepdev/shipkeep/issues/0/comments?per_page=100",
                     f"/repos/shipkeepdev/shipkeep/commits/{head}/pulls?per_page=20&x=1",
                     f"/repos/shipkeepdev/shipkeep/commits/{head}/../../../other/repo/pulls?per_page=20",
                     f"/repos/fork/shipkeep/commits/{head}/pulls?per_page=20"):
            with self.assertRaises(ValueError):
                ns["get"](path, "synthetic-read")
        command = {**signal, "EVENT_NAME": "issue_comment", "HEAD_SHA": "", "PR_NUMBER": "7", "COMMENT_ID": "55"}
        self.assertEqual(ns["plan"](command, lambda *args: self.fail("a command needs no lookup")),
                         {"pr": "7", "reason": "comment", "comment_id": "55", "wait": "0"})
        for bad in [{"PR_NUMBER": "7; id"}, {"PR_NUMBER": "0"}, {"COMMENT_ID": ""}, {"COMMENT_ID": "55 --full"}]:
            with self.assertRaises(ValueError):
                ns["plan"]({**command, **bad}, lambda *args: None)

    def test_review_asked_of_the_team_is_checked_again_through_the_api(self):
        signal = workflow("shipwright-request-signal.yml")
        self.assertEqual(signal["name"], "Shipwright review requested")
        self.assertEqual(signal["on"], {"pull_request": {"types": ["review_requested"]}})
        self.assertEqual(signal["permissions"], {})
        self.assertNotIn("secrets.", json.dumps(signal))
        self.assertNotIn("uses", json.dumps(signal))
        event = {"repository": "shipkeepdev/shipkeep", "repository_id": "1444096955", "repository_owner_id": "353710982"}
        on = {"SHIPWRIGHT_REVIEW_ENABLED": "true"}
        team = {**event, "event": {"requested_team": {"slug": "shipwright"}}}
        self.assertTrue(github_if(signal["jobs"]["signal"]["if"], {"github": team, "vars": on}))
        # GitHub passes no variable to the pull request of a fork: the job below reads it instead.
        self.assertTrue(github_if(signal["jobs"]["signal"]["if"], {"github": team, "vars": {}}))
        for other in ({"requested_team": {"slug": "docs"}}, {"requested_reviewer": {"login": "shipwright"}}):
            self.assertFalse(github_if(signal["jobs"]["signal"]["if"], {"github": {**event, "event": other}, "vars": on}))

        # It asks whether automatic reviews are on or not, from a fork too, and only once it has run.
        job = workflow("shipwright-review.yml")["jobs"]["request"]
        def runs(vars=on, **run):
            run = {"name": "Shipwright review requested", "event": "pull_request", "conclusion": "success",
                   "head_repository": {"full_name": "fixture/fork"}, **run}
            github = {"event_name": "workflow_run", "repository": "shipkeepdev/shipkeep", "event": {"workflow_run": run}}
            return github_if(job["if"], {"github": github, "vars": vars})
        self.assertTrue(runs())
        self.assertFalse(runs(conclusion="skipped"))
        self.assertFalse(runs(event="push"))
        self.assertFalse(runs(vars={}))
        self.assertFalse(runs(name="Shipwright PR signal", vars={**on, "SHIPWRIGHT_REVIEW_AUTOMATIC": "true"}))

        ns = {"__name__": "contract_test"}
        exec(compile(code(job["steps"][0]), "inline-review-plan", "exec"), ns)
        head, api = "a" * 40, "/repos/shipkeepdev/shipkeep"
        env = {"GITHUB_REPOSITORY": "shipkeepdev/shipkeep", "EVENT_NAME": "workflow_run",
               "SIGNAL": "Shipwright review requested", "ACTOR": "main-tainer1", "HEAD_SHA": head,
               "PR_NUMBER": "", "COMMENT_ID": "", "GH_READ_TOKEN": "synthetic-read"}
        calls = []
        def answer(pulls, teams=("docs", "shipwright"), permission="admin"):
            calls.clear()
            def call(path, token):
                # Every path the step builds is one its own reader accepts.
                self.assertRegex(path, ns["READS"])
                calls.append(path)
                if path.endswith("/permission"):
                    return {"permission": permission}
                if path.endswith("/requested_reviewers"):
                    return {"users": [{"login": "shipwright"}], "teams": [{"slug": slug} for slug in teams]}
                return pulls
            return call
        asked = {"pr": "7", "reason": "request", "comment_id": "", "wait": "0"}
        self.assertEqual(ns["plan"](env, answer([self.review_pull(number=8, head={"sha": "b" * 40}), self.review_pull()])), asked)
        self.assertEqual(calls, [f"{api}/pulls?state=open&sort=updated&direction=desc&per_page=30",
                                 f"{api}/pulls/7/requested_reviewers", f"{api}/collaborators/main-tainer1/permission"])
        # A person asked: a draft, a fork, a contributor or a bot as the author changes nothing.
        for pull in [self.review_pull(draft=True), self.review_pull(author_association="NONE"),
                     self.review_pull(user={"login": "renovate[bot]", "type": "Bot"}),
                     self.review_pull(head={"sha": head, "repo": {"full_name": "fixture/fork"}}),
                     self.review_pull(head={"sha": head, "repo": None})]:
            self.assertEqual(ns["plan"](env, answer([pull], permission="write")), asked)
        # The signal can be forged by the author of a branch, on each push. It asks for nothing
        # when the team is not asked, or when who pushed may not write here.
        self.assertIsNone(ns["plan"](env, answer([self.review_pull()], teams=())))
        self.assertIsNone(ns["plan"](env, answer([self.review_pull()], teams=("shipwrights",))))
        for permission in ("read", "none", ""):
            self.assertIsNone(ns["plan"](env, answer([self.review_pull()], permission=permission)))
        # No pull request has that commit, or two do: no guess.
        for pulls in ([], [self.review_pull(), self.review_pull(number=8)], [self.review_pull(state="closed")]):
            self.assertIsNone(ns["plan"](env, answer(pulls)))
        refused = lambda *args: self.fail("no API call for a refused event")
        for actor in ("renovate[bot]", "", None, "a/../../b", "-a", "a b"):
            self.assertIsNone(ns["plan"]({**env, "ACTOR": actor}, refused))
        for bad in ({"HEAD_SHA": "main"}, {"HEAD_SHA": ""}, {"GITHUB_REPOSITORY": "fork/shipkeep"}):
            with self.assertRaises(ValueError):
                ns["plan"]({**env, **bad}, refused)

    def test_review_request_writes_outputs_only_when_there_is_something_to_ask(self):
        ns = {"__name__": "contract_test"}
        exec(compile(code(workflow("shipwright-review.yml")["jobs"]["request"]["steps"][0]), "inline-review-plan", "exec"), ns)
        head = "a" * 40
        with tempfile.TemporaryDirectory() as directory:
            output = os.path.join(directory, "output")
            signal = {"GITHUB_REPOSITORY": "shipkeepdev/shipkeep", "EVENT_NAME": "workflow_run",
                      "SIGNAL": "Shipwright PR signal", "ACTOR": "maintainer", "HEAD_SHA": head,
                      "PR_NUMBER": "", "COMMENT_ID": "", "GH_READ_TOKEN": "synthetic-read", "GITHUB_OUTPUT": output}
            open(output, "w").close()
            ns["main"](signal, lambda path, token: [self.review_pull(draft=True)])
            self.assertEqual(Path(output).read_text(), "")
            reviewer = {"user": {"login": "shipwrightbot[bot]", "type": "Bot"}}
            ns["main"](signal, lambda path, token: [reviewer] if "/issues/" in path else [self.review_pull()])
            self.assertEqual(Path(output).read_text(), "pr=7\nreason=push\ncomment_id=\nwait=600\n")

    def test_review_request_waits_only_for_a_checked_number_of_seconds(self):
        wait = workflow("shipwright-review.yml")["jobs"]["ask"]["steps"][0]
        self.assertEqual(wait["shell"], "bash")
        # The step's own script, with `sleep` replaced so that the test does not wait.
        script = 'sleep() { printf "slept %s\\n" "$1"; }\n' + wait["run"]
        def run(value):
            return subprocess.run(["bash", "-c", script], env={"WAIT": value, "PATH": os.environ["PATH"]},
                                  capture_output=True, text=True, timeout=10)
        for value in ("1", "600", "1800"):
            done = run(value)
            self.assertEqual((done.returncode, done.stdout), (0, f"slept {value}\n"), value)
        for value in ("", "0", "1801", "99999", "600; id", "$(id)", "-1", "1e3", " 600"):
            done = run(value)
            self.assertEqual((done.returncode, done.stdout), (1, ""), value)

    def test_review_request_dispatches_checked_numbers_to_one_endpoint(self):
        start = workflow("shipwright-review.yml")["jobs"]["ask"]["steps"][2]
        ns = {"__name__": "contract_test"}
        exec(compile(code(start), "inline-review-start", "exec"), ns)
        push = {"RELAY_TOKEN": "synthetic-token", "PR": "7", "REASON": "push", "COMMENT_ID": ""}
        calls = []
        ns["main"](push, lambda path, token, body: calls.append((path, token, body)))
        ns["main"]({**push, "REASON": "comment", "COMMENT_ID": "55"}, lambda path, token, body: calls.append((path, token, body)))
        ns["main"]({**push, "REASON": "request"}, lambda path, token, body: calls.append((path, token, body)))
        endpoint = "/repos/shipkeepdev/shipwright/actions/workflows/direct-review.yml/dispatches"
        self.assertEqual(calls.pop(), (endpoint, "synthetic-token",
                                       {"ref": "main", "inputs": {"pr": "7", "reason": "request", "comment_id": ""}}))
        self.assertEqual(calls, [
            (endpoint, "synthetic-token", {"ref": "main", "inputs": {"pr": "7", "reason": "push", "comment_id": ""}}),
            (endpoint, "synthetic-token", {"ref": "main", "inputs": {"pr": "7", "reason": "comment", "comment_id": "55"}})])
        for bad in [{"PR": "7 --full"}, {"PR": ""}, {"REASON": "manual"}, {"COMMENT_ID": "55"},
                    {"REASON": "comment"}, {"RELAY_TOKEN": ""}, {"RELAY_TOKEN": "bad token"}]:
            with self.assertRaises(ValueError):
                ns["main"]({**push, **bad}, lambda *args: self.fail("no request for refused inputs"))
        with self.assertRaises(ValueError):
            ns["post"]("/repos/shipkeepdev/shipkeep/dispatches", "synthetic-token", {})

    def test_review_request_failure_is_reported_without_sensitive_log(self):
        jobs = workflow("shipwright-review.yml")["jobs"]
        failure = urllib.error.URLError("synthetic-token and https://api.invalid/?sig=sensitive")
        cases = [(jobs["request"]["steps"][0], {"GITHUB_REPOSITORY": "shipkeepdev/shipkeep", "EVENT_NAME": "workflow_run",
                             "SIGNAL": "Shipwright PR signal", "ACTOR": "maintainer",
                             "HEAD_SHA": "a" * 40, "PR_NUMBER": "", "COMMENT_ID": "", "GH_READ_TOKEN": "synthetic-token",
                             "GITHUB_OUTPUT": os.devnull},
                  "::error::The Shipwright review request could not be prepared\n"),
                 (jobs["ask"]["steps"][2], {"RELAY_TOKEN": "synthetic-token", "PR": "7", "REASON": "push", "COMMENT_ID": ""},
                  "::error::The Shipwright review could not be requested\n")]
        for step, step_env, message in cases:
            with patch.dict(os.environ, step_env, clear=True), \
                    patch("urllib.request.OpenerDirector.open", side_effect=failure) as call, \
                    patch("sys.stdout", new_callable=io.StringIO) as output, \
                    self.assertRaises(SystemExit) as stopped:
                exec(compile(code(step), "inline-review-request", "exec"), {"__name__": "__main__"})
            self.assertEqual(stopped.exception.code, 1)
            self.assertEqual(call.call_count, 1)
            self.assertEqual(output.getvalue(), message)

    def test_wake_network_failure_exits_success_without_sensitive_log(self):
        source = code(workflow("shipwright-comment-relay.yml")["jobs"]["relay"]["steps"][3])
        wake_env = {**env(), "MINT_INSTALLATION_ID":"12", "MINT_APP_SLUG":"relay-fixture", "RELAY_TOKEN":"synthetic-token"}
        failure = urllib.error.URLError("sensitive-token and https://storage.invalid/?sig=sensitive")
        with patch.dict(os.environ, wake_env, clear=True), \
                patch("urllib.request.OpenerDirector.open", side_effect=failure) as call, \
                patch("sys.stdout", new_callable=io.StringIO) as output:
            exec(compile(source, "inline-wake", "exec"), {"__name__":"__main__"})
        self.assertEqual(call.call_count, 1)
        self.assertEqual(output.getvalue(), "::warning::Worker wake unavailable; durable relay receipt remains recoverable\n")


if __name__ == "__main__":
    unittest.main()
