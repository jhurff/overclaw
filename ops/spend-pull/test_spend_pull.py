import datetime as dt
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stdout, redirect_stderr

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pull_provider_spend as psp  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))

OPENAI_PAGE = {
    "object": "page",
    "data": [
        {
            "object": "bucket",
            "start_time": 1798156800,  # 2026-12-25T00:00:00Z
            "end_time": 1798243200,
            "results": [
                {"object": "organization.costs.result", "amount": {"value": 1.25, "currency": "usd"}, "project_id": "proj_siggy", "api_key_id": "key_a", "line_item": "gpt-4o-mini"},
                {"object": "organization.costs.result", "amount": {"value": 0.40, "currency": "usd"}, "project_id": "proj_see", "api_key_id": "key_b", "line_item": "gpt-4o-mini"},
                {"object": "organization.costs.result", "amount": {"value": 9.99, "currency": "usd"}, "project_id": "proj_other", "api_key_id": "key_c", "line_item": "gpt-4o"},
            ],
        },
        {
            "object": "bucket",
            "start_time": 1798243200,  # 2026-12-26T00:00:00Z
            "end_time": 1798329600,
            "results": [
                {"object": "organization.costs.result", "amount": {"value": 0.75, "currency": "usd"}, "project_id": "proj_siggy", "api_key_id": "key_a", "line_item": "gpt-4o-mini"},
            ],
        },
    ],
    "has_more": False,
    "next_page": None,
}

ANTHROPIC_PAGE = {
    "data": [
        {
            "starting_at": "2026-12-26T00:00:00Z",
            "ending_at": "2026-12-27T00:00:00Z",
            "results": [
                {"amount": "123.5", "currency": "USD", "description": "Claude Usage - Input Tokens", "workspace_id": "wrkspc_siggy"},
            ],
        }
    ],
    "has_more": False,
    "next_page": None,
}

XAI_PAGE = {
    "timeSeries": [
        {"groupLabels": ["key-local"], "dataPoints": [
            {"timestamp": "2026-12-26T00:00:00Z", "values": [2.5]},
        ]},
    ],
    "limitReached": False,
}

EXISTING = """---
title: Spend snapshot 2026-12-27
type: spend-snapshot
schema: overclaw-spend/1
date: 2026-12-27
as_of: 2026-12-27T03:50:00-05:00
source_agent: gunny
---

# Spend snapshot 2026-12-27

```json
{
  "schema": "overclaw-spend/1",
  "date": "2026-12-27",
  "as_of": "2026-12-27T03:50:00-05:00",
  "source_agent": "gunny",
  "currency": "USD",
  "streams": [
    {"id": "siggy_api", "label": "Siggy API", "mtd_usd": 13.05},
    {"id": "gcp", "label": "Here2Fish GCP", "mtd_usd": 120.46}
  ]
}
```
"""


def cfg(tmp, projects):
    path = os.path.join(tmp, "projects.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"projects": projects}, fh)
    return path


class FakeBrain:
    def __init__(self, existing=None):
        self.existing = existing
        self.writes = []

    def get(self, path):
        return self.existing

    def put(self, path, content):
        self.writes.append((path, content))
        return 200


def fake_http(openai=OPENAI_PAGE, anthropic=ANTHROPIC_PAGE, xai=XAI_PAGE):
    calls = []

    def http(url, headers, method="GET", body=None, timeout=30):
        calls.append(url)
        if "api.openai.com" in url:
            return 200, openai
        if "api.anthropic.com" in url:
            return 200, anthropic
        if "management-api.x.ai" in url:
            return 200, xai
        raise AssertionError(url)
    http.calls = calls
    return http


NOW = dt.datetime(2026, 12, 27, 10, 15, tzinfo=dt.timezone.utc)


class ParseTests(unittest.TestCase):
    def test_openai_costs_parse_days_and_ids(self):
        rows = psp.parse_openai_costs(OPENAI_PAGE)
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[0]["date"], "2026-12-25")
        self.assertEqual(rows[0]["ids"]["project_id"], "proj_siggy")
        self.assertAlmostEqual(rows[3]["amount_usd"], 0.75)

    def test_openai_rejects_non_usd(self):
        bad = json.loads(json.dumps(OPENAI_PAGE))
        bad["data"][0]["results"][0]["amount"]["currency"] = "eur"
        with self.assertRaises(psp.ProviderError):
            psp.parse_openai_costs(bad)

    def test_anthropic_amount_is_cents(self):
        rows = psp.parse_anthropic_costs(ANTHROPIC_PAGE)
        self.assertEqual(rows[0]["date"], "2026-12-26")
        self.assertAlmostEqual(rows[0]["amount_usd"], 1.235)
        self.assertEqual(rows[0]["ids"]["workspace_id"], "wrkspc_siggy")

    def test_xai_usage_parse(self):
        rows, partial = psp.parse_xai_usage(XAI_PAGE)
        self.assertFalse(partial)
        self.assertEqual(rows[0]["ids"]["api_key"], "key-local")
        self.assertAlmostEqual(rows[0]["amount_usd"], 2.5)


class AttributionTests(unittest.TestCase):
    projects = {
        "siggy": {"openai": ["proj_siggy"], "anthropic": ["wrkspc_siggy"]},
        "see": {"openai": ["key_b"]},
        "local-workers": {"xai": ["key-local"]},
    }

    def test_maps_by_project_or_key_id(self):
        rows = psp.parse_openai_costs(OPENAI_PAGE)
        self.assertEqual(psp.attribute(rows[0], self.projects), "siggy")
        self.assertEqual(psp.attribute(rows[1], self.projects), "see")
        self.assertIsNone(psp.attribute(rows[2], self.projects))

    def test_ambiguous_row_is_unattributed(self):
        projects = {"a": {"openai": ["proj_siggy"]}, "b": {"openai": ["key_a"]}}
        row = psp.parse_openai_costs(OPENAI_PAGE)[0]
        self.assertIsNone(psp.attribute(row, projects))

    def test_summary_mtd_and_unattributed(self):
        rows = psp.parse_openai_costs(OPENAI_PAGE) + psp.parse_anthropic_costs(ANTHROPIC_PAGE)
        status = {"openai": {"state": "ok"}, "anthropic": {"state": "ok"}, "xai": {"state": "skipped"}}
        summary, un = psp.summarize_projects(rows, self.projects, status, dt.date(2026, 12, 1), dt.date(2026, 12, 26))
        self.assertAlmostEqual(summary["siggy"]["daily"]["2026-12-26"], 0.75 + 1.235)
        self.assertAlmostEqual(summary["siggy"]["daily"]["2026-12-25"], 1.25)
        self.assertAlmostEqual(un["amount_usd"], 9.99)
        self.assertIn("openai:proj_other", un["ids"])


class MissingKeyTests(unittest.TestCase):
    def test_missing_env_names_reported(self):
        creds, missing = psp.provider_credentials({"OPENAI_ADMIN_KEY": "x"})
        self.assertIn("openai", creds)
        self.assertEqual(missing["anthropic"], ["ANTHROPIC_ADMIN_KEY"])
        self.assertEqual(missing["xai"], ["XAI_MANAGEMENT_KEY", "XAI_TEAM_ID"])

    def test_run_skips_missing_providers_and_never_writes_in_dry_run(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = cfg(tmp, {"siggy": {"openai": ["proj_siggy"]}, "see": {"openai": ["proj_see"]}})
            brain = FakeBrain()
            out = io.StringIO()
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                report = psp.run(["--config", path], env={"OPENAI_ADMIN_KEY": "k"}, http=fake_http(), brain=brain, now=NOW)
            self.assertEqual(brain.writes, [])
            self.assertEqual(report["providers"]["anthropic"]["state"], "skipped")
            self.assertIn("ANTHROPIC_ADMIN_KEY", out.getvalue())
            siggy = next(s for s in report["streams"] if s["id"] == "siggy_api")
            # anthropic is not mapped for siggy here, so openai alone is complete
            self.assertEqual(siggy["status"], "ok")
            self.assertAlmostEqual(siggy["mtd_usd"], 2.0)
            self.assertEqual(siggy["actual_latest"], {"date": "2026-12-26", "amount_usd": 0.75, "partial": False})

    def test_mapped_provider_missing_key_marks_partial_or_unavailable(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = cfg(tmp, {"siggy": {"openai": ["proj_siggy"], "anthropic": ["wrkspc_siggy"]}, "see": {"anthropic": ["wrkspc_see"]}})
            out = io.StringIO()
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                report = psp.run(["--config", path], env={"OPENAI_ADMIN_KEY": "k"}, http=fake_http(), brain=FakeBrain(), now=NOW)
            siggy = next(s for s in report["streams"] if s["id"] == "siggy_api")
            see = next(s for s in report["streams"] if s["id"] == "see_llm")
            self.assertEqual(siggy["status"], "partial")
            self.assertEqual(see["status"], "unavailable")
            self.assertIsNone(see["mtd_usd"])
            self.assertIsNone(see["actual_latest"]["amount_usd"])

    def test_no_keys_at_all_gives_null_not_zero(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = cfg(tmp, {"siggy": {"openai": ["proj_siggy"]}})
            http = fake_http()
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                report = psp.run(["--config", path], env={}, http=http, brain=FakeBrain(), now=NOW)
            self.assertEqual(http.calls, [])
            self.assertIsNone(report["streams"][0]["mtd_usd"])
            self.assertEqual(report["streams"][0]["status"], "unavailable")


class SnapshotTests(unittest.TestCase):
    def stream(self, sid="see_llm"):
        return {
            "id": sid, "label": "SEE LLM API", "entity": "get_practical_tech", "visibility": "jimmy_only",
            "kind": "usd", "status": "ok", "as_of": "2026-12-27T05:15:00-05:00",
            "period": {"type": "month", "start": "2026-12-01", "end": "2026-12-31", "basis": "UTC"},
            "actual_latest": {"date": "2026-12-26", "amount_usd": 0.4, "partial": False},
            "mtd_usd": 0.4,
            "budget": {"amount_usd": None, "period": "month", "label": "No budget set", "source": "luther"},
            "forecast": {"month_end_usd": None, "method": "linear", "reported_usd": None},
        }

    def test_new_snapshot_matches_schema(self):
        md = psp.render_new_snapshot("2026-12-27", "2026-12-27T05:15:00-05:00", [self.stream()])
        self.assertTrue(md.startswith("---\n"))
        self.assertIn("schema: overclaw-spend/1", md)
        snap, _ = psp.extract_snapshot(md)
        self.assertEqual(snap["schema"], "overclaw-spend/1")
        self.assertEqual(snap["currency"], "USD")
        s = snap["streams"][0]
        for field in ("id", "label", "entity", "visibility", "kind", "status", "as_of", "period", "actual_latest", "mtd_usd", "budget", "forecast"):
            self.assertIn(field, s)
        self.assertEqual(md.count("```json"), 1)

    def test_merge_preserves_other_streams_and_gunny_siggy(self):
        merged, changed = psp.merge_snapshot(EXISTING, "2026-12-27", "x", [self.stream("siggy_api"), self.stream()])
        snap, _ = psp.extract_snapshot(merged)
        ids = [s["id"] for s in snap["streams"]]
        self.assertEqual(ids, ["siggy_api", "gcp", "siggy_api_provider", "see_llm"])
        self.assertEqual(snap["streams"][0]["mtd_usd"], 13.05)
        self.assertEqual(snap["streams"][1]["mtd_usd"], 120.46)
        self.assertEqual(snap["source_agent"], "gunny")
        self.assertEqual(merged.count("```json"), 1)
        self.assertIn("source_agent: gunny", merged)

    def test_replace_siggy_flag(self):
        merged, _ = psp.merge_snapshot(EXISTING, "2026-12-27", "x", [self.stream("siggy_api")], replace_siggy=True)
        snap, _ = psp.extract_snapshot(merged)
        self.assertEqual(snap["streams"][0]["mtd_usd"], 0.4)
        self.assertEqual(len(snap["streams"]), 2)

    def test_merge_updates_own_stream_in_place(self):
        first, _ = psp.merge_snapshot(EXISTING, "2026-12-27", "x", [self.stream()])
        second_stream = self.stream()
        second_stream["mtd_usd"] = 0.9
        second, _ = psp.merge_snapshot(first, "2026-12-27", "x", [second_stream])
        snap, _ = psp.extract_snapshot(second)
        self.assertEqual([s["id"] for s in snap["streams"]].count("see_llm"), 1)
        self.assertEqual(snap["streams"][-1]["mtd_usd"], 0.9)

    def test_write_merges_into_brain(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = cfg(tmp, {"siggy": {"openai": ["proj_siggy"]}, "see": {"openai": ["proj_see"], "manual_providers": ["neon_ai_gateway"]}})
            brain = FakeBrain(EXISTING)
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                psp.run(["--config", path, "--write"], env={"OPENAI_ADMIN_KEY": "k"}, http=fake_http(), brain=brain, now=NOW)
            self.assertEqual(len(brain.writes), 1)
            p, content = brain.writes[0]
            self.assertEqual(p, "08 - QA-and-Monitoring/Spend/2026-12-27.md")
            snap, _ = psp.extract_snapshot(content)
            ids = [s["id"] for s in snap["streams"]]
            self.assertIn("gcp", ids)
            self.assertIn("siggy_api_provider", ids)
            see = next(s for s in snap["streams"] if s["id"] == "see_llm")
            self.assertEqual(see["visibility"], "jimmy_only")
            self.assertIn("Neon AI Gateway", see["notes"])
            self.assertNotIn("\"k\"", content)

    def test_refuses_to_overwrite_unparseable_snapshot(self):
        with self.assertRaises(SystemExit):
            psp.merge_snapshot("# broken\n", "2026-12-27", "x", [self.stream()])

    def test_shipped_config_loads(self):
        c = psp.load_config(os.path.join(HERE, "projects.json"))
        self.assertEqual(set(c["projects"]), {"siggy", "see", "local-workers"})


if __name__ == "__main__":
    unittest.main()
