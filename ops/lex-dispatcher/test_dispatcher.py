#!/usr/bin/env python3
"""Unit tests for the Lex Brain dispatcher. Run:
python3 -m unittest discover -s ops/lex-dispatcher -v
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import lex_dispatcher as ld  # noqa: E402

BOARD = """# Task Board
- **Note:** preamble text mentioning TASK-20260101-001 is not a row.

## 📥 Inbox
*Tasks assigned but not yet picked up*

| Task ID | Title | Assigned To | Priority | Deadline | Created |
|---------|-------|-------------|----------|----------|---------|
| [TASK-20261201-001](Tasks/TASK-20261201-001.md) | **Old medium ready** [READY] | lex | Medium |  | 2026-12-01 |
| [TASK-20261202-002](Tasks/TASK-20261202-002.md) | **High ready** [READY] repo jhurff/overclaw | lex | High |  | 2026-12-02 |
| [TASK-20261203-003](Tasks/TASK-20261203-003.md) | **Not marked ready** | lex | High |  | 2026-12-03 |
| [TASK-20261203-004](Tasks/TASK-20261203-004.md) | **Someone else** [READY] | luther | High |  | 2026-12-03 |
| [TASK-20261203-005](Tasks/TASK-20261203-005.md) | **Waiting** [READY] [Wait: design] | lex | High |  | 2026-12-03 |
| [TASK-20261201-006](Tasks/TASK-20261201-006.md) | **Older high ready** [READY] | lex | High |  | 2026-12-01 |
| [[03 - Agents/Coordination/Tasks/TASK-20261204-007\\|TASK-20261204-007]] | **Changes requested: fix review notes** | lex | Low |  | 2026-12-04 |

## 🔄 In Progress

| Task ID | Title | Agent | Started | Deadline |
|---------|-------|-------|---------|----------|
| [TASK-20261205-001](Tasks/TASK-20261205-001.md) | Working | lex | 2026-12-05 |  |

## 🅿️ Parked

| Task ID | Title | Assigned To | Priority | Deadline | Created |
|---------|-------|-------------|----------|----------|---------|
| [TASK-20261206-001](Tasks/TASK-20261206-001.md) | Parked [READY] | lex | High |  | 2026-12-06 |

## 🔴 Blocked

| Task ID | Title | Agent | Blocked Since | Reason |
|---------|-------|-------|---------------|--------|
| [TASK-20261206-002](Tasks/TASK-20261206-002.md) | Blocked | lex | 2026-12-06 | x |

## 🔁 Changes requested

| Task ID | Title | Assigned To | Priority | Deadline | Created |
|---------|-------|-------------|----------|----------|---------|
| [TASK-20261207-001](Tasks/TASK-20261207-001.md) | Returned work | lex | Low |  | 2026-12-07 |
| [TASK-20261207-002](Tasks/TASK-20261207-002.md) | Returned other | peter | High |  | 2026-12-07 |

## 👀 Ready for Review

| Task ID | Title | Agent | Ready | Notes |
|---------|-------|-------|-------|-------|
| [TASK-20261208-001](Tasks/TASK-20261208-001.md) | **Changes requested (parked for decision)** | lex → luther | 2026-12-08 | |
| [TASK-20261208-002](Tasks/TASK-20261208-002.md) | Done coding [READY] | lex | 2026-12-08 | |

## ✅ Done (Recent)
| [TASK-20261209-001](Tasks/TASK-20261209-001.md) | Done [READY] | lex | 2026-12-09 | 2026-12-09 |
"""


class FakeBrain:
    def __init__(self, docs):
        self.docs = dict(docs)
        self.calls = []

    def get_doc(self, path):
        self.calls.append(("GET", path))
        return self.docs.get(path)

    def put_doc(self, path, content):
        self.calls.append(("PUT", path))
        self.docs[path] = content


def write_repos(tmp, checks=None):
    path = os.path.join(tmp, "repos.json")
    with open(path, "w") as fh:
        json.dump({"repos": {"jhurff/overclaw": {"base": "main", "checks": checks or []}}}, fh)
    return path


class BoardParsingTests(unittest.TestCase):
    def setUp(self):
        self.rows = ld.parse_board(BOARD)

    def test_sections_and_wikilinks(self):
        ids = {(r.task_id, r.section) for r in self.rows}
        self.assertIn(("TASK-20261204-007", "inbox"), ids)
        self.assertIn(("TASK-20261207-001", "changes_requested"), ids)
        self.assertNotIn("TASK-20260101-001", {r.task_id for r in self.rows})

    def test_queue_priority_order(self):
        q = ld.select_lex_queue(self.rows)
        got = [(i.row.task_id, i.kind) for i in q]
        self.assertEqual(
            got,
            [
                ("TASK-20261204-007", "changes_requested"),
                ("TASK-20261207-001", "changes_requested"),
                ("TASK-20261201-006", "inbox_ready"),
                ("TASK-20261202-002", "inbox_ready"),
                ("TASK-20261201-001", "inbox_ready"),
            ],
        )

    def test_ignores_non_lex_unready_parked_review_done(self):
        picked = {i.row.task_id for i in ld.select_lex_queue(self.rows)}
        for tid in (
            "TASK-20261203-003",  # lex but not [READY]
            "TASK-20261203-004",  # [READY] but luther
            "TASK-20261203-005",  # [READY] but [Wait: ...]
            "TASK-20261205-001",  # In Progress
            "TASK-20261206-001",  # Parked
            "TASK-20261206-002",  # Blocked
            "TASK-20261207-002",  # Changes requested, peter
            "TASK-20261208-001",  # Ready for Review, lex → luther, parked
            "TASK-20261208-002",  # Ready for Review
            "TASK-20261209-001",  # Done
        ):
            self.assertNotIn(tid, picked)

    def test_assignee_exact(self):
        self.assertTrue(ld.assigned_to_lex("lex"))
        self.assertTrue(ld.assigned_to_lex(" Lex "))
        self.assertFalse(ld.assigned_to_lex("lex → luther"))
        self.assertFalse(ld.assigned_to_lex("lex (+luther, brad, peter)"))
        self.assertFalse(ld.assigned_to_lex("alex"))


class PushGuardTests(unittest.TestCase):
    def test_protected_branches_rejected(self):
        for b in ("main", "master", "develop", "master-agent", "develop-agent", "staging", "main-live",
                  "refs/heads/main", "HEAD:refs/heads/main", "MAIN", "origin/main"):
            with self.subTest(b=b), self.assertRaises(ld.PushRejected):
                ld.guard_push_ref(b)

    def test_non_lex_branches_rejected(self):
        for b in ("luther/lex-brain-dispatcher", "feature/x", "lex", "lex/", "lex/not-a-task",
                  "lex/TASK-20261201-001", "refs/tags/lex/TASK-20261201-001-x", ":refs/heads/lex/TASK-20261201-001-x",
                  "+lex/TASK-20261201-001-x", "lex/TASK-20261201-001-../main", "lex/TASK-20261201-001-a b"):
            with self.subTest(b=b), self.assertRaises(ld.PushRejected):
                ld.guard_push_ref(b)

    def test_valid_lex_branch_allowed(self):
        self.assertEqual(ld.guard_push_ref("lex/TASK-20261201-001-fix-scroll"), "lex/TASK-20261201-001-fix-scroll")
        self.assertEqual(ld.guard_push_ref("HEAD:refs/heads/lex/TASK-20261201-001-fix-scroll"), "lex/TASK-20261201-001-fix-scroll")
        with self.assertRaises(ld.PushRejected):
            ld.guard_push_ref("lex/TASK-20261201-002-fix", task_id="TASK-20261201-001")

    def test_base_branch_guard(self):
        self.assertEqual(ld.guard_base_branch("origin/develop-agent"), "develop-agent")
        for bad in ("--upload-pack=x", "a..b", "lex/TASK-20261201-001-x", "a b"):
            with self.subTest(bad=bad), self.assertRaises(ld.DispatcherError):
                ld.guard_base_branch(bad)


class SlugTests(unittest.TestCase):
    def test_injection_characters_removed(self):
        for title in (
            "Fix; rm -rf / ` whoami ` $(id)",
            "../../main",
            "a b|c&d>e<f",
            "--upload-pack=evil",
            "quote' newline",
            "**Bold** [READY] `code`",
        ):
            slug = ld.slugify(title)
            self.assertRegex(slug, r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
            branch = ld.branch_name("TASK-20261201-001", title)
            self.assertEqual(ld.guard_push_ref(branch), branch)

    def test_empty_and_long(self):
        self.assertEqual(ld.slugify("***"), "task")
        self.assertLessEqual(len(ld.slugify("word " * 50)), 40)

    def test_branch_matches_convention(self):
        self.assertEqual(
            ld.branch_name("TASK-20261226-001", "**OverClaw security alerts: 22 code scanning** [READY]"),
            "lex/TASK-20261226-001-overclaw-security-alerts-22-code",
        )
        with self.assertRaises(ld.DispatcherError):
            ld.branch_name("TASK-bad", "x")


class LockTests(unittest.TestCase):
    def test_second_lock_is_refused_until_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "lock")
            a = ld.RunLock(path).acquire()
            try:
                with self.assertRaises(ld.LockBusy):
                    ld.RunLock(path).acquire()
                code = (
                    "import sys; sys.path.insert(0, %r); import lex_dispatcher as ld\n"
                    "try:\n    ld.RunLock(%r).acquire(); print('acquired')\n"
                    "except ld.LockBusy:\n    print('busy')\n" % (os.path.dirname(ld.__file__), path)
                )
                out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
                self.assertEqual(out.stdout.strip(), "busy", out.stderr)
            finally:
                a.release()
            ld.RunLock(path).acquire().release()

    def test_live_run_skips_when_locked(self):
        with tempfile.TemporaryDirectory() as tmp:
            held = ld.RunLock(os.path.join(tmp, "lex-dispatcher.lock")).acquire()
            try:
                brain = FakeBrain({ld.BOARD_PATH: BOARD})
                d = ld.Dispatcher(ld.Config(dry_run=False, state_dir=tmp), brain)
                out = d.run_live()
                self.assertEqual(out["status"], "skipped")
                self.assertEqual(brain.calls, [])
            finally:
                held.release()


class ModeTests(unittest.TestCase):
    def test_default_is_dry_run(self):
        self.assertTrue(ld.decide_dry_run(False, False, {}))
        self.assertFalse(ld.decide_dry_run(False, True, {}))
        self.assertFalse(ld.decide_dry_run(False, False, {"DRY_RUN": "0"}))
        self.assertTrue(ld.decide_dry_run(False, True, {"DRY_RUN": "1"}))
        self.assertTrue(ld.decide_dry_run(True, False, {"DRY_RUN": "0"}))

    def test_read_only_client_refuses_put(self):
        c = ld.BrainClient("https://example.invalid", "t", read_only=True)
        with self.assertRaises(ld.DispatcherError):
            c.put_doc("x.md", "y")
        self.assertEqual(c.calls, [])

    def test_env_file_requires_600(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = os.path.join(tmp, "env")
            with open(p, "w") as fh:
                fh.write("LEX_CLI=claude\n")
            os.chmod(p, 0o644)
            with self.assertRaises(ld.DispatcherError):
                ld.load_env_file(p, {})
            os.chmod(p, 0o600)
            env = {}
            self.assertEqual(ld.load_env_file(p, env), ["LEX_CLI"])
            self.assertEqual(env["LEX_CLI"], "claude")


class CliProfileTests(unittest.TestCase):
    def test_default_claude_and_allowlist(self):
        self.assertEqual(ld.DEFAULT_CLI, "claude")
        name, argv = ld.resolve_cli("")
        self.assertEqual(name, "claude")
        self.assertEqual(argv[:2], ["claude", "-p"])
        for n in ("cursor", "codex", "grok"):
            ld.resolve_cli(n)
        for bad in ("bash", "gh", "/bin/sh", "claude; rm"):
            with self.subTest(bad=bad), self.assertRaises(ld.DispatcherError):
                ld.resolve_cli(bad)

    def test_prompt_never_in_argv(self):
        for name in ("claude", "cursor", "codex", "grok"):
            _, argv = ld.resolve_cli(name)
            self.assertFalse(any("{prompt}" in a for a in argv))
            self.assertEqual(ld.build_cli_argv(argv), argv)
        with self.assertRaises(ld.DispatcherError):
            ld.resolve_cli("bad", {"bad": ["claude", "-p", "{prompt}"]})

    def test_permission_bypass_flags_rejected(self):
        for flag in ("--dangerously-skip-permissions", "--dangerously-bypass-approvals-and-sandbox", "--yolo", "--force"):
            with self.subTest(flag=flag), self.assertRaises(ld.DispatcherError):
                ld.resolve_cli("x", {"x": ["claude", "-p", flag]})
        for argv in ld.CLI_PROFILES.values():
            self.assertFalse(any("dangerously" in a or a in ld.FORBIDDEN_CLI_FLAGS for a in argv))

    def test_secrets_not_in_child_env(self):
        os.environ["LEX_GITHUB_TOKEN"] = "secret"
        try:
            env = ld.child_env()
            self.assertNotIn("LEX_GITHUB_TOKEN", env)
            self.assertNotIn("BRAIN_TOKEN", env)
        finally:
            del os.environ["LEX_GITHUB_TOKEN"]


class DryRunTests(unittest.TestCase):
    def test_dry_run_plan_makes_zero_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            brain = FakeBrain({
                ld.BOARD_PATH: BOARD,
                "03 - Agents/Coordination/Tasks/TASK-20261204-007.md": "---\nrepo: jhurff/overclaw\nbase: main\n---\n# spec\n",
            })
            before = dict(brain.docs)
            cfg = ld.Config(dry_run=True, repos_path=write_repos(tmp), state_dir=os.path.join(tmp, "state"))
            out = ld.Dispatcher(cfg, brain).plan()
            self.assertEqual(out["mode"], "dry-run")
            self.assertEqual(out["selected"]["task_id"], "TASK-20261204-007")
            self.assertEqual(out["selected"]["repo"], "jhurff/overclaw")
            self.assertEqual(out["selected"]["planned_branch"], "lex/TASK-20261204-007-changes-requested-fix-review-notes")
            self.assertEqual(out["selected"]["cli"], "claude")
            self.assertTrue(all(m == "GET" for m, _ in brain.calls))
            self.assertEqual(brain.docs, before)
            self.assertFalse(os.path.exists(os.path.join(tmp, "state")))

    def test_repo_resolution_and_base(self):
        repos = {"jhurff/overclaw": ld.RepoConfig("jhurff/overclaw", "main")}
        self.assertEqual(ld.resolve_repo("Repo: jhurff/overclaw", "", repos)[0], "jhurff/overclaw")
        self.assertEqual(ld.resolve_repo("touch overclaw only", "", repos)[0], "jhurff/overclaw")
        self.assertIsNone(ld.resolve_repo("Repo: evil/overclaw-fork", "", repos)[0])
        self.assertEqual(ld.resolve_base("Base `develop-agent`.", "", "main"), "develop-agent")
        self.assertEqual(ld.resolve_base("base `57b8792a0185`", "", "main"), "main")
        self.assertEqual(ld.resolve_base("nothing", "", "main"), "main")


def git(args, cwd):
    return subprocess.run(["git"] + args, cwd=cwd, check=True, capture_output=True, text=True,
                          env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}).stdout


class LiveFlowTests(unittest.TestCase):
    """End-to-end live run against a local bare remote and a fake coding CLI."""

    def _setup(self, tmp, cli_script):
        remote_root = os.path.join(tmp, "remotes")
        bare = os.path.join(remote_root, "jhurff", "overclaw.git")
        os.makedirs(bare)
        git(["init", "--bare", "-b", "main"], bare)
        src = os.path.join(tmp, "src")
        os.makedirs(src)
        git(["init", "-b", "main"], src)
        with open(os.path.join(src, "README.md"), "w") as fh:
            fh.write("hello\n")
        git(["add", "-A"], src)
        git(["commit", "-m", "init"], src)
        git(["push", bare, "main"], src)
        cli = os.path.join(tmp, "bin", "claude")
        os.makedirs(os.path.dirname(cli))
        with open(cli, "w") as fh:
            fh.write(cli_script)
        os.chmod(cli, 0o755)
        return remote_root, bare, cli

    def _brain(self):
        board = BOARD.replace("| [TASK-20261207-001](Tasks/TASK-20261207-001.md) | Returned work | lex | Low |  | 2026-12-07 |\n", "")
        board = board.replace("## 🔁 Changes requested", "## 🔁 Returned")
        board = "\n".join(l for l in board.split("\n") if "TASK-20261204-007" not in l)
        return FakeBrain({
            ld.BOARD_PATH: board,
            "03 - Agents/Coordination/Tasks/TASK-20261201-006.md": "---\nrepo: jhurff/overclaw\n---\n# spec\nBase main.\n",
            ld.ROUTINE_PATH: "routine",
        })

    def _run(self, tmp, cli_script, checks=None):
        remote_root, bare, cli = self._setup(tmp, cli_script)
        brain = self._brain()
        cfg = ld.Config(dry_run=False, repos_path=write_repos(tmp, checks), state_dir=os.path.join(tmp, "state"),
                        remote_base="file://" + remote_root + "/", cli_timeout=60)
        old_path = os.environ["PATH"]
        old_tok = os.environ.get("LEX_GITHUB_TOKEN")
        os.environ["PATH"] = os.path.dirname(cli) + os.pathsep + old_path
        old_child = os.environ.get("LEX_CHILD_PATH")
        os.environ["LEX_CHILD_PATH"] = os.path.dirname(cli) + os.pathsep + "/usr/local/bin:/usr/bin:/bin"
        os.environ["LEX_GITHUB_TOKEN"] = "dummy"
        try:
            out = ld.Dispatcher(cfg, brain).run_live()
        finally:
            os.environ["PATH"] = old_path
            if old_child is None:
                os.environ.pop("LEX_CHILD_PATH", None)
            else:
                os.environ["LEX_CHILD_PATH"] = old_child
            if old_tok is None:
                del os.environ["LEX_GITHUB_TOKEN"]
            else:
                os.environ["LEX_GITHUB_TOKEN"] = old_tok
        return out, brain, bare

    def test_live_success_pushes_lex_branch_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = "#!/bin/sh\necho changed > feature.txt\ngit add -A\ngit -c user.name=x -c user.email=x@x commit -qm work\n"
            out, brain, bare = self._run(tmp, script, checks=[["test", "-f", "feature.txt"]])
            self.assertEqual(out["status"], "ready_for_review", out)
            branch = out["branch"]
            self.assertEqual(branch, "lex/TASK-20261201-006-older-high-ready")
            refs = git(["for-each-ref", "--format=%(refname:short)"], bare).split()
            self.assertEqual(sorted(refs), sorted(["main", branch]))
            rows = ld.parse_board(brain.docs[ld.BOARD_PATH])
            self.assertTrue(any(r.task_id == "TASK-20261201-006" and r.section == "ready_for_review" for r in rows))
            puts = [p for m, p in brain.calls if m == "PUT"]
            self.assertTrue(any(p.startswith(ld.LUTHER_NOTES_DIR) for p in puts))
            self.assertTrue(any(p.startswith(ld.LEX_LOGS_DIR) for p in puts))
            self.assertTrue(any(p.startswith(ld.LEX_HEARTBEATS_DIR) for p in puts))
            self.assertFalse(os.path.exists(os.path.join(tmp, "state", "worktrees", branch.replace("/", "__"))))

    def test_cli_switching_to_main_is_blocked_and_nothing_pushed(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = "#!/bin/sh\ngit checkout -q main\necho bad > bad.txt\ngit add -A\ngit -c user.name=x -c user.email=x@x commit -qm bad\n"
            out, brain, bare = self._run(tmp, script)
            self.assertEqual(out["status"], "blocked", out)
            refs = git(["for-each-ref", "--format=%(refname:short)"], bare).split()
            self.assertEqual(refs, ["main"])
            rows = ld.parse_board(brain.docs[ld.BOARD_PATH])
            self.assertTrue(any(r.task_id == "TASK-20261201-006" and r.section == "blocked" for r in rows))

    def test_failing_check_blocks_and_does_not_push(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = "#!/bin/sh\necho changed > feature.txt\n"
            out, brain, bare = self._run(tmp, script, checks=[["test", "-f", "missing.txt"]])
            self.assertEqual(out["status"], "blocked", out)
            self.assertEqual(git(["for-each-ref", "--format=%(refname:short)"], bare).split(), ["main"])


class BoardMoveTests(unittest.TestCase):
    def test_move_row(self):
        moved = ld.move_board_row(BOARD, "TASK-20261201-006", "in_progress", "| [TASK-20261201-006](x) | t | lex | d | |", ["inbox"])
        rows = ld.parse_board(moved)
        hit = [r for r in rows if r.task_id == "TASK-20261201-006"]
        self.assertEqual([r.section for r in hit], ["in_progress"])
        with self.assertRaises(ld.DispatcherError):
            ld.move_board_row(moved, "TASK-20261201-006", "blocked", "| x |", ["inbox"])


# ───────────── Brad guardrails (2026-12-27 security review) ─────────────


class D027AllowlistTests(unittest.TestCase):
    def _load(self, repos):
        tmp = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        p = os.path.join(tmp, "repos.json")
        with open(p, "w") as fh:
            json.dump({"repos": repos}, fh)
        return ld.load_repos(p)

    def test_readonly_brightmove_repos_excluded_even_if_listed(self):
        repos = self._load({
            "jhurff/overclaw": {"base": "main"},
            "BrightMove/brightmove-ats": {"base": "main", "d027_reviewed": True},
            "brightmove/airflow-dags": {},
            "BrightMove/some-future-repo": {},
        })
        self.assertEqual(sorted(repos), ["jhurff/overclaw"])

    def test_six_writable_brightmove_repos_need_review_flag(self):
        repos = self._load({"BrightMove/Siggy-AEO-Monitor": {"base": "main-live"}})
        self.assertEqual(repos, {})
        repos = self._load({"BrightMove/Siggy-AEO-Monitor": {"base": "main-live", "d027_reviewed": True}})
        self.assertIn("brightmove/siggy-aeo-monitor", repos)

    def test_shipped_allowlist_has_no_brightmove_readonly(self):
        repos = ld.load_repos(os.path.join(os.path.dirname(ld.__file__), "repos.json"))
        for name in repos:
            self.assertIsNone(ld.brightmove_exclusion(name, repos[name].d027_reviewed))

    def test_strict_repo_regex(self):
        for bad in ("owner/repo;rm", "owner repo/x", "../x/y", "owner/re po", "owner"):
            with self.subTest(bad=bad), self.assertRaises(ld.DispatcherError):
                self._load({bad: {}})

    def test_strict_branch_regex(self):
        for bad in ("lex/TASK-2026120-001-x", "lex/TASK-20261201-01-x", "lex/TASK-20261201-001-UPPER", "lex/TASK-20261201-001-a_b"):
            with self.subTest(bad=bad), self.assertRaises(ld.PushRejected):
                ld.guard_push_ref(bad)


class PrePushGuardTests(unittest.TestCase):
    def test_workflow_paths_detected(self):
        self.assertEqual(ld.workflow_paths(["a.py", ".github/workflows/deploy.yml"]), [".github/workflows/deploy.yml"])
        self.assertEqual(ld.workflow_paths([".github/workflows"]), [".github/workflows"])
        self.assertEqual(ld.workflow_paths([".github/dependabot.yml", "workflows/x"]), [])

    def test_secret_scan(self):
        diff = "+++ b/x\n+ok line\n+token = \"" + "ghp_" + "a" * 36 + "\"\n"
        self.assertIn("github-token", ld.scan_diff_for_secrets(diff))
        self.assertIn("aws-access-key", ld.scan_diff_for_secrets("+AKIA" + "A" * 16))
        self.assertIn("private-key", ld.scan_diff_for_secrets("+-----BEGIN OPENSSH PRIVATE KEY-----"))
        self.assertEqual(ld.scan_diff_for_secrets("+normal code\n-ghp_" + "b" * 36), [])

    def test_diff_limits(self):
        self.assertIsNone(ld.check_diff_limits("10\t5\ta.py\n")[2])
        big_lines = "\n".join("100\t0\tf%d.py" % i for i in range(16))
        self.assertIn("lines", ld.check_diff_limits(big_lines)[2])
        many_files = "\n".join("1\t0\tf%d.py" % i for i in range(41))
        self.assertIn("files", ld.check_diff_limits(many_files)[2])
        self.assertIsNone(ld.check_diff_limits("\n".join("1\t0\tf%d.py" % i for i in range(40)))[2])


class EnvAllowlistTests(unittest.TestCase):
    def test_child_env_is_allowlist(self):
        for k in ("BRAIN_TOKEN", "LEX_GITHUB_TOKEN", "CF_ACCESS_CLIENT_SECRET", "GITHUB_AI_AGENTS_PAT", "STRIPE_SECRET"):
            os.environ[k] = "x"
        try:
            env = ld.child_env()
        finally:
            for k in ("BRAIN_TOKEN", "LEX_GITHUB_TOKEN", "CF_ACCESS_CLIENT_SECRET", "GITHUB_AI_AGENTS_PAT", "STRIPE_SECRET"):
                os.environ.pop(k, None)
        self.assertTrue(set(env) <= {"PATH", "HOME", "LANG", "GIT_TERMINAL_PROMPT", "GIT_CONFIG_NOSYSTEM"})
        self.assertIn("PATH", env)
        self.assertIn("HOME", env)


class BreakerTests(unittest.TestCase):
    def test_daily_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            b = ld.BreakerState(os.path.join(tmp, "b.json"))
            for _ in range(ld.MAX_TASKS_PER_DAY):
                self.assertIsNone(b.blocked_reason("2026-12-27"))
                b.record_start("2026-12-27")
            self.assertIn("daily cap", b.blocked_reason("2026-12-27"))
            self.assertIsNone(b.blocked_reason("2026-12-28"))

    def test_halt_after_three_consecutive_failures_until_cleared(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "b.json")
            b = ld.BreakerState(path)
            b.record_result(False, "x")
            b.record_result(False, "x")
            b.record_result(True)
            b.record_result(False, "x")
            b.record_result(False, "x")
            self.assertIsNone(b.blocked_reason("2026-12-27"))
            b.record_result(False, "third")
            self.assertIn("halted", ld.BreakerState(path).blocked_reason("2026-12-27"))
            self.assertIn("halted", ld.BreakerState(path).blocked_reason("2026-12-30"))

    def test_limits_constants(self):
        self.assertEqual(ld.MAX_TASKS_PER_DAY, 4)
        self.assertEqual(ld.MAX_TASK_SECONDS, 3600)
        self.assertEqual(ld.MAX_DIFF_LINES, 1500)
        self.assertEqual(ld.MAX_DIFF_FILES, 40)
        self.assertEqual(ld.MAX_CHECK_RETRIES, 1)
        self.assertEqual(ld.HALT_AFTER_CONSECUTIVE_FAILURES, 3)

    def test_timeout_kills_process_group(self):
        start = __import__("time").monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            ld.run(["sh-not-used"] if False else ["sleep", "30"], timeout=1)
        self.assertLess(__import__("time").monotonic() - start, 10)


class LiveGuardFlowTests(LiveFlowTests):
    def test_workflow_change_is_blocked_and_not_pushed(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = "#!/bin/sh\nmkdir -p .github/workflows\necho 'on: push' > .github/workflows/x.yml\n"
            out, brain, bare = self._run(tmp, script)
            self.assertEqual(out["status"], "blocked", out)
            self.assertIn(".github/workflows", out["reason"])
            self.assertEqual(git(["for-each-ref", "--format=%(refname:short)"], bare).split(), ["main"])

    def test_secret_in_diff_is_blocked_and_not_pushed(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = "#!/bin/sh\necho 'ghp_" + "c" * 36 + "' > leak.txt\n"
            out, brain, bare = self._run(tmp, script)
            self.assertEqual(out["status"], "blocked", out)
            self.assertIn("secret scan", out["reason"])
            self.assertEqual(git(["for-each-ref", "--format=%(refname:short)"], bare).split(), ["main"])

    def test_oversized_diff_is_blocked(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = "#!/bin/sh\ni=0\nwhile [ $i -lt 41 ]; do echo x > f$i.txt; i=$((i+1)); done\n"
            out, brain, bare = self._run(tmp, script)
            self.assertEqual(out["status"], "blocked", out)
            self.assertIn("files", out["reason"])
            self.assertEqual(git(["for-each-ref", "--format=%(refname:short)"], bare).split(), ["main"])

    def test_prompt_delivered_on_stdin_not_argv(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = os.path.join(tmp, "seen.txt")
            script = "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + marker + ".argv\ncat > " + marker + "\necho changed > feature.txt\n"
            out, brain, bare = self._run(tmp, script)
            self.assertEqual(out["status"], "ready_for_review", out)
            with open(marker) as fh:
                stdin_seen = fh.read()
            with open(marker + ".argv") as fh:
                argv_seen = fh.read()
            self.assertIn("BEGIN UNTRUSTED TASK CONTENT", stdin_seen)
            self.assertNotIn("UNTRUSTED", argv_seen)
            self.assertNotIn("spec", argv_seen)

    def test_check_retried_once_then_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = "#!/bin/sh\necho changed > feature.txt\n"
            flag = os.path.join(tmp, "flag")
            checks = [["sh", "-c", "if [ -f %s ]; then exit 0; else touch %s; exit 1; fi" % (flag, flag)]]
            out, brain, bare = self._run(tmp, script, checks=checks)
            self.assertEqual(out["status"], "ready_for_review", out)
            self.assertEqual([c["attempt"] for c in out["checks"]], [1, 2])

    def test_daily_cap_stops_live_run_before_claim(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = os.path.join(tmp, "state")
            b = ld.BreakerState(os.path.join(state, "breaker.json"))
            for _ in range(4):
                b.record_start(ld.now_et().strftime("%Y-%m-%d"))
            brain = FakeBrain({ld.BOARD_PATH: BOARD})
            os.environ["LEX_GITHUB_TOKEN"] = "dummy"
            try:
                out = ld.Dispatcher(ld.Config(dry_run=False, state_dir=state), brain).run_live()
            finally:
                del os.environ["LEX_GITHUB_TOKEN"]
            self.assertEqual(out["status"], "halted")
            self.assertEqual(brain.calls, [])


class DryRunLogTests(unittest.TestCase):
    def test_dry_run_cli_writes_local_log_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_dir = os.path.join(tmp, "logs")
            env = dict(os.environ)
            env.update({"DRY_RUN": "1", "LEX_DRY_RUN_LOG_DIR": log_dir, "LEX_STATE_DIR": os.path.join(tmp, "state"),
                        "BRAIN_TOKEN": "x", "BRAIN_URL": "http://127.0.0.1:9", "LEX_DISPATCHER_ENV": os.path.join(tmp, "none")})
            res = subprocess.run([sys.executable, os.path.join(os.path.dirname(ld.__file__), "lex_dispatcher.py"), "--dry-run"],
                                 capture_output=True, text=True, env=env)
            # Brain unreachable -> error exit, but never a write; and no branch/worktree created.
            self.assertFalse(os.path.exists(os.path.join(tmp, "state", "worktrees")))
            self.assertFalse(os.path.exists(os.path.join(tmp, "state", "mirrors")))


if __name__ == "__main__":
    unittest.main()
