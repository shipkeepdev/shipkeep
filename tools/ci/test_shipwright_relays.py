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
            self.assertEqual(len(w["jobs"]), 1)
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

    def test_review_request_sends_numbers_and_a_fixed_reason_only(self):
        w = workflow("shipwright-review.yml")
        self.assertEqual(set(w["on"]), {"pull_request_target", "issue_comment"})
        job = w["jobs"]["request"]
        self.assertEqual(job["permissions"], {})
        for guard in ("SHIPWRIGHT_REVIEW_ENABLED == 'true'", "!github.event.pull_request.draft",
                      "head.repo.full_name == github.repository", "author_association"):
            self.assertIn(guard, job["if"])
        mint, start = job["steps"]
        self.assertEqual(mint["with"]["repositories"], "shipwright")
        self.assertEqual({k: v for k, v in mint["with"].items() if k.startswith("permission-")},
                         {"permission-actions": "write"})
        self.assertFalse(mint["with"]["skip-token-revoke"])
        # Nothing an author writes reaches the job: no title, branch, body or login.
        self.assertEqual(set(start["env"]), {"RELAY_TOKEN", "EVENT_NAME", "EVENT_ACTION", "PR_NUMBER", "COMMENT_ID"})
        for value in start["env"].values():
            for free_text in ("title", "body", "ref", "login", "label"):
                self.assertNotIn(free_text, value)
        ns = {"__name__": "contract_test"}
        exec(compile(code(start), "inline-review-request", "exec"), ns)
        push = {"GITHUB_REPOSITORY": "shipkeepdev/shipkeep", "EVENT_NAME": "pull_request_target",
                "EVENT_ACTION": "synchronize", "PR_NUMBER": "7", "COMMENT_ID": "", "RELAY_TOKEN": "synthetic-token"}
        self.assertEqual(ns["plan"](push), {"pr": "7", "reason": "push", "comment_id": ""})
        self.assertEqual(ns["plan"]({**push, "EVENT_ACTION": "ready_for_review"})["reason"], "ready")
        self.assertEqual(ns["plan"]({**push, "EVENT_ACTION": "reopened"})["reason"], "opened")
        command = {**push, "EVENT_NAME": "issue_comment", "EVENT_ACTION": "created", "COMMENT_ID": "55"}
        self.assertEqual(ns["plan"](command), {"pr": "7", "reason": "comment", "comment_id": "55"})
        for refused in [{"PR_NUMBER": "7; id"}, {"PR_NUMBER": "0"}, {"PR_NUMBER": ""}, {"EVENT_ACTION": "edited"},
                        {"EVENT_NAME": "push"}, {"GITHUB_REPOSITORY": "fork/shipkeep"}]:
            with self.assertRaises(ValueError):
                ns["plan"]({**push, **refused})
        with self.assertRaises(ValueError):
            ns["plan"]({**command, "COMMENT_ID": "55 --full"})
        calls = []
        ns["main"](command, lambda path, token, body: calls.append((path, token, body)))
        self.assertEqual(calls, [("/repos/shipkeepdev/shipwright/actions/workflows/direct-review.yml/dispatches",
                                  "synthetic-token",
                                  {"ref": "main", "inputs": {"pr": "7", "reason": "comment", "comment_id": "55"}})])
        for token in ("", "bad token", "x" * 4097):
            with self.assertRaises(ValueError):
                ns["main"]({**push, "RELAY_TOKEN": token}, lambda *args: self.fail("no request without a token"))
        with self.assertRaises(ValueError):
            ns["post"]("/repos/shipkeepdev/shipkeep/dispatches", "synthetic-token", {})

    def test_review_request_failure_is_reported_without_sensitive_log(self):
        source = code(workflow("shipwright-review.yml")["jobs"]["request"]["steps"][1])
        request_env = {"GITHUB_REPOSITORY": "shipkeepdev/shipkeep", "EVENT_NAME": "pull_request_target",
                       "EVENT_ACTION": "opened", "PR_NUMBER": "7", "COMMENT_ID": "", "RELAY_TOKEN": "synthetic-token"}
        failure = urllib.error.URLError("synthetic-token and https://api.invalid/?sig=sensitive")
        with patch.dict(os.environ, request_env, clear=True), \
                patch("urllib.request.OpenerDirector.open", side_effect=failure) as call, \
                patch("sys.stdout", new_callable=io.StringIO) as output, \
                self.assertRaises(SystemExit) as stopped:
            exec(compile(source, "inline-review-request", "exec"), {"__name__": "__main__"})
        self.assertEqual(stopped.exception.code, 1)
        self.assertEqual(call.call_count, 1)
        self.assertEqual(output.getvalue(), "::error::The Shipwright review could not be requested\n")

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
