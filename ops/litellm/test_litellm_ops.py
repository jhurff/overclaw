import datetime as dt
import io
import json
import os
import re
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import bootstrap_keys  # noqa: E402
import export_spend as ex  # noqa: E402

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

TEAMS = [
    {"team_id": "t-lex", "team_alias": "local-lex", "max_budget": 25.0, "spend": 3.0},
    {"team_id": "t-oc", "team_alias": "local-overclaw", "max_budget": 10.0, "spend": 0.0},
]
LOGS = [
    {"startTime": "2026-12-25T14:00:00Z", "spend": 0.5, "team_id": "t-lex", "model_group": "gpt-4o-mini"},
    {"startTime": "2026-12-26T01:00:00Z", "spend": 0.25, "team_id": "t-lex", "model": "claude-haiku"},
    {"startTime": "2026-12-26T20:00:00-05:00", "spend": 0.1, "team_id": "t-lex", "model_group": "gpt-4o-mini"},  # 2026-12-27 UTC
    {"startTime": "2026-11-30T20:00:00Z", "spend": 9.0, "team_id": "t-lex", "model_group": "gpt-4o-mini"},
]
EXISTING = """---
title: Spend snapshot 2026-12-27
schema: overclaw-spend/1
source_agent: gunny
---

# Spend snapshot 2026-12-27

```json
{"schema": "overclaw-spend/1", "date": "2026-12-27", "as_of": "2026-12-27T03:50:00-05:00", "source_agent": "gunny", "currency": "USD",
 "streams": [{"id": "siggy_api", "mtd_usd": 13.05}, {"id": "gcp", "mtd_usd": 120.46}]}
```
"""
NOW = dt.datetime(2026, 12, 27, 10, 25, tzinfo=dt.timezone.utc)


def getter_ok(base, key, path, params=None):
    if path == "/team/list":
        return TEAMS, {}
    if path == "/spend/logs/v2":
        return {"data": LOGS, "total": len(LOGS), "page": 1, "page_size": 500, "total_pages": 1}, {}
    raise AssertionError(path)


def getter_down(base, key, path, params=None):
    raise ex.ExportError("GET %s: connection refused" % path)


class FakeBrain:
    def __init__(self, existing=None):
        self.existing = existing
        self.writes = []

    def get(self, path):
        return self.existing

    def put(self, path, content):
        self.writes.append((path, content))
        return 200


def run(argv, env, getter, brain):
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        return ex.run(argv, env=env, getter=getter, brain=brain, now=NOW)


class ExportTests(unittest.TestCase):
    def test_parse_logs_page_shapes(self):
        self.assertEqual(ex.parse_logs_page(LOGS), (LOGS, 1))
        data, pages = ex.parse_logs_page({"data": LOGS, "total": 1200, "page_size": 500})
        self.assertEqual(pages, 3)

    def test_log_day_converts_to_utc(self):
        self.assertEqual(ex.log_day_utc({"startTime": "2026-12-26T20:00:00-05:00"}), "2026-12-27")
        self.assertEqual(ex.log_day_utc({"startTime": "2026-12-26T01:00:00"}), "2026-12-26")

    def test_aggregate_by_team_and_window(self):
        teams = ex.parse_teams(TEAMS)
        agg = ex.aggregate(LOGS, teams, dt.date(2026, 12, 1), dt.date(2026, 12, 26))
        self.assertEqual(list(agg), ["t-lex"])
        self.assertAlmostEqual(agg["t-lex"]["daily"]["2026-12-25"], 0.5)
        self.assertAlmostEqual(agg["t-lex"]["daily"]["2026-12-26"], 0.25)
        self.assertNotIn("2026-11-30", agg["t-lex"]["daily"])

    def test_streams_schema_and_team_budgets(self):
        out = run([], {"LITELLM_MASTER_KEY": "sk-x"}, getter_ok, FakeBrain())
        ids = [s["id"] for s in out["streams"]]
        self.assertEqual(ids[0], "litellm_local")
        self.assertIn("litellm_local_local_lex", ids)
        self.assertIn("litellm_local_local_overclaw", ids)
        total = out["streams"][0]
        for f in ("id", "label", "entity", "visibility", "kind", "status", "as_of", "period", "actual_latest", "mtd_usd", "budget", "forecast"):
            self.assertIn(f, total)
        self.assertAlmostEqual(total["mtd_usd"], 0.75)
        self.assertEqual(total["actual_latest"]["date"], "2026-12-26")
        self.assertEqual(total["budget"]["amount_usd"], 35.0)
        oc = next(s for s in out["streams"] if s["id"] == "litellm_local_local_overclaw")
        self.assertEqual(oc["mtd_usd"], 0.0)  # LiteLLM answered: real zero
        snap, _ = ex.extract_snapshot(out["markdown"])
        self.assertEqual(snap["schema"], "overclaw-spend/1")

    def test_missing_master_key_is_null_not_zero(self):
        out = run([], {}, getter_ok, FakeBrain())
        self.assertEqual(out["streams"][0]["status"], "unavailable")
        self.assertIsNone(out["streams"][0]["mtd_usd"])
        self.assertIn("LITELLM_MASTER_KEY", out["streams"][0]["notes"])

    def test_merge_preserves_other_streams(self):
        brain = FakeBrain(EXISTING)
        run(["--write"], {"LITELLM_MASTER_KEY": "sk-x"}, getter_ok, brain)
        self.assertEqual(len(brain.writes), 1)
        path, content = brain.writes[0]
        self.assertEqual(path, "08 - QA-and-Monitoring/Spend/2026-12-27.md")
        snap, _ = ex.extract_snapshot(content)
        ids = [s["id"] for s in snap["streams"]]
        self.assertEqual(ids[:2], ["siggy_api", "gcp"])
        self.assertIn("litellm_local", ids)
        self.assertEqual(content.count("```json"), 1)
        self.assertNotIn("sk-x", content)

    def test_dry_run_never_writes(self):
        brain = FakeBrain(EXISTING)
        run([], {"LITELLM_MASTER_KEY": "sk-x"}, getter_ok, brain)
        self.assertEqual(brain.writes, [])

    def test_transient_failure_keeps_previous_export(self):
        first = FakeBrain(EXISTING)
        run(["--write"], {"LITELLM_MASTER_KEY": "sk-x"}, getter_ok, first)
        prev = first.writes[0][1]
        brain = FakeBrain(prev)
        out = run(["--write"], {"LITELLM_MASTER_KEY": "sk-x"}, getter_down, brain)
        self.assertTrue(out.get("kept_previous"))
        self.assertEqual(brain.writes, [])

    def test_refuses_non_loopback(self):
        with self.assertRaises(SystemExit):
            ex.check_loopback("http://192.168.68.42:4000")


class BootstrapTests(unittest.TestCase):
    def test_plan_has_three_projects_with_caps(self):
        steps = bootstrap_keys.plan(bootstrap_keys.DEFAULT_PROJECTS)
        aliases = [s["body"].get("team_alias") for s in steps if s["call"] == "POST /team/new"]
        self.assertEqual(aliases, ["local-lex", "local-overclaw", "local-experiments"])
        for s in steps:
            self.assertGreater(s["body"]["max_budget"], 0)
            self.assertEqual(s["body"]["budget_duration"], "30d")
            self.assertTrue(s["body"]["models"])

    def test_apply_is_idempotent_and_keys_file_600(self):
        calls = []
        state = {"teams": [], "keys": []}

        def call(method, path, body=None):
            calls.append((method, path))
            if path == "/team/list":
                return state["teams"]
            if path.startswith("/key/list"):
                return {"keys": state["keys"]}
            if path == "/team/new":
                t = {"team_alias": body["team_alias"], "team_id": "id-" + body["team_alias"]}
                state["teams"].append(t)
                return t
            if path == "/key/generate":
                state["keys"].append({"key_alias": body["key_alias"]})
                return {"key": "sk-secret-" + body["key_alias"]}
            raise AssertionError(path)

        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "keys.env")
            report = bootstrap_keys.apply(bootstrap_keys.DEFAULT_PROJECTS, call, out)
            self.assertEqual(oct(os.stat(out).st_mode & 0o777), "0o600")
            self.assertNotIn("sk-secret", "\n".join(report))
            n = len(calls)
            bootstrap_keys.apply(bootstrap_keys.DEFAULT_PROJECTS, call, out)
            self.assertEqual([c for c in calls[n:] if c[0] == "POST"], [])

    def test_refuses_non_loopback(self):
        with self.assertRaises(SystemExit):
            bootstrap_keys.check_loopback("https://llm.example.com")


@unittest.skipIf(yaml is None, "PyYAML not installed")
class ComposePolicyTests(unittest.TestCase):
    def setUp(self):
        with open(os.path.join(HERE, "docker-compose.yml"), encoding="utf-8") as fh:
            self.text = fh.read()
        self.c = yaml.safe_load(self.text)

    def test_images_pinned_by_digest(self):
        self.assertEqual(self.c["services"]["litellm"]["image"],
                         "ghcr.io/berriai/litellm@sha256:77a5829661ef3bcf03ba661ce9e59668ceaab6e1d1dc6dc52b14811209c43110")
        self.assertRegex(self.c["services"]["postgres"]["image"], r"^postgres:[\w.-]+@sha256:[0-9a-f]{64}$")
        for bad in ("1.82.7", "1.82.8", "1.107.0", ":latest", "main-latest", "main-stable"):
            for svc in self.c["services"].values():
                self.assertNotIn(bad, svc["image"])

    def test_network_and_hardening(self):
        ll = self.c["services"]["litellm"]
        pg = self.c["services"]["postgres"]
        self.assertEqual(ll["ports"], ["127.0.0.1:4000:4000"])
        self.assertNotIn("ports", pg)
        self.assertTrue(self.c["networks"]["db_internal"]["internal"])
        self.assertEqual(pg["networks"], ["db_internal"])
        self.assertEqual(ll["mem_limit"], "1536m")
        self.assertEqual(pg["mem_limit"], "512m")
        self.assertEqual(ll["user"], "65532:65532")
        env = ll["environment"]
        for k in ("NO_DOCS", "NO_OPENAPI", "DISABLE_ADMIN_UI"):
            self.assertEqual(env[k], "True")
        self.assertEqual(env["DISABLE_SPEND_LOGS"], "false")
        self.assertEqual(env["STORE_MODEL_IN_DB"], "false")
        for k in ("DOCS_URL", "OPENAPI_URL", "SWAGGER_URL", "LITELLM_ENABLE_MCP_STDIO"):
            self.assertNotIn(k, env)
        self.assertNotIn("docker.sock", self.text)
        self.assertNotIn("privileged", self.text)
        self.assertEqual(ll["restart"], "unless-stopped")
        self.assertEqual(pg["restart"], "unless-stopped")
        self.assertIn("healthcheck", pg)
        self.assertIn("litellm_pgdata", self.c["volumes"])

    def test_config_security_defaults(self):
        with open(os.path.join(HERE, "config.yaml"), encoding="utf-8") as fh:
            cfg = yaml.safe_load(fh)
        g = cfg["general_settings"]
        self.assertIs(g["store_prompts_in_spend_logs"], False)
        self.assertIs(g["redact_tokens_in_spend_logs"], True)
        self.assertIs(g["disable_env_credential_login"], True)
        self.assertIs(g["store_model_in_db"], False)
        self.assertIs(cfg["litellm_settings"]["turn_off_message_logging"], True)
        for k in ("mcp_servers", "pass_through_endpoints", "guardrails"):
            self.assertNotIn(k, cfg)
        self.assertTrue(cfg["router_settings"]["fallbacks"])
        self.assertNotRegex(open(os.path.join(HERE, "config.yaml")).read(), r"sk-[A-Za-z0-9]{8,}")


if __name__ == "__main__":
    unittest.main()
