#!/usr/bin/env python3
"""Create per-project OSS Teams + Virtual Keys on the local LiteLLM pilot.

Projects: local-lex, local-overclaw, local-experiments. Each gets one Team with
a model allowlist and a hard monthly budget (free OSS team budgets; exceeding
the budget returns HTTP 422 budget_exceeded), plus one virtual key bound to it.

Dry run by default: prints the planned API calls. Pass --apply to create.
Generated keys are written to --keys-out (chmod 600) and never printed.
Idempotent: existing teams (by alias) and keys (by alias) are left alone.

Loopback only: refuses any base URL that is not 127.0.0.1/localhost/::1.
Stdlib only.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_PROJECTS = {
    "local-lex": {"models": ["local-default", "gpt-4o-mini", "claude-haiku", "gemini-flash"], "max_budget_usd": 25.0},
    "local-overclaw": {"models": ["local-default", "gpt-4o-mini"], "max_budget_usd": 10.0},
    "local-experiments": {"models": ["local-default", "gpt-4o-mini", "claude-haiku", "gemini-flash"], "max_budget_usd": 5.0},
}
BUDGET_DURATION = "30d"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}


class ApiError(Exception):
    pass


def check_loopback(base):
    host = urllib.parse.urlsplit(base).hostname
    if host not in LOOPBACK:
        raise SystemExit(f"refusing non-loopback LiteLLM URL {base!r}; the pilot is local-only")
    return base.rstrip("/")


def api(base, master_key, method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + master_key)
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as err:
        raise ApiError(f"{method} {path}: HTTP {err.code} {err.read().decode()[:200]}") from None
    except urllib.error.URLError as err:
        raise ApiError(f"{method} {path}: {err.reason}") from None


def load_projects(path):
    if not path:
        return DEFAULT_PROJECTS
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    for name, spec in data.items():
        if not spec.get("models") or not isinstance(spec.get("max_budget_usd"), (int, float)) or spec["max_budget_usd"] <= 0:
            raise SystemExit(f"project {name}: needs models[] and a positive max_budget_usd")
    return data


def plan(projects):
    steps = []
    for name, spec in projects.items():
        steps.append({"call": "POST /team/new", "body": {
            "team_alias": name,
            "models": list(spec["models"]),
            "max_budget": float(spec["max_budget_usd"]),
            "budget_duration": BUDGET_DURATION,
        }})
        steps.append({"call": "POST /key/generate", "body": {
            "key_alias": f"{name}-key",
            "team_id": f"<{name} team_id>",
            "models": list(spec["models"]),
            "max_budget": float(spec["max_budget_usd"]),
            "budget_duration": BUDGET_DURATION,
        }})
    return steps


def existing_teams(call):
    data = call("GET", "/team/list")
    teams = data if isinstance(data, list) else (data or {}).get("teams", [])
    return {t.get("team_alias"): t.get("team_id") for t in teams if isinstance(t, dict)}


def existing_key_aliases(call):
    data = call("GET", "/key/list?return_full_object=true&size=100")
    keys = (data or {}).get("keys", []) if isinstance(data, dict) else (data or [])
    return {k.get("key_alias") for k in keys if isinstance(k, dict)}


def apply(projects, call, keys_out):
    teams = existing_teams(call)
    aliases = existing_key_aliases(call)
    created = {}
    report = []
    for name, spec in projects.items():
        team_id = teams.get(name)
        if team_id:
            report.append(f"team {name}: exists")
        else:
            res = call("POST", "/team/new", {
                "team_alias": name,
                "models": list(spec["models"]),
                "max_budget": float(spec["max_budget_usd"]),
                "budget_duration": BUDGET_DURATION,
            })
            team_id = (res or {}).get("team_id")
            report.append(f"team {name}: created (budget ${spec['max_budget_usd']}/{BUDGET_DURATION})")
        alias = f"{name}-key"
        if alias in aliases:
            report.append(f"key {alias}: exists (not regenerated)")
            continue
        res = call("POST", "/key/generate", {
            "key_alias": alias,
            "team_id": team_id,
            "models": list(spec["models"]),
            "max_budget": float(spec["max_budget_usd"]),
            "budget_duration": BUDGET_DURATION,
        })
        if res and res.get("key"):
            created[alias] = res["key"]
        report.append(f"key {alias}: created")
    if created:
        fd = os.open(keys_out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            for alias, key in created.items():
                fh.write(f"{alias}={key}\n")
        os.chmod(keys_out, 0o600)
        report.append(f"wrote {len(created)} new key(s) to {keys_out} (chmod 600)")
    return report


def main(argv=None, env=None):
    env = os.environ if env is None else env
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--base-url", default=env.get("LITELLM_BASE_URL", "http://127.0.0.1:4000"))
    ap.add_argument("--projects", help="optional JSON file overriding the default projects")
    ap.add_argument("--keys-out", default=os.path.expanduser("~/.config/overclaw/litellm-project-keys.env"))
    ap.add_argument("--apply", action="store_true", help="actually create teams/keys (default is dry run)")
    args = ap.parse_args(argv)
    base = check_loopback(args.base_url)
    projects = load_projects(args.projects)
    if not args.apply:
        print(json.dumps({"mode": "dry-run", "base_url": base, "steps": plan(projects)}, indent=2))
        print("(dry run: nothing created; pass --apply)", file=sys.stderr)
        return 0
    master = env.get("LITELLM_MASTER_KEY")
    if not master:
        raise SystemExit("LITELLM_MASTER_KEY is not set")
    os.makedirs(os.path.dirname(args.keys_out) or ".", mode=0o700, exist_ok=True)
    try:
        for line in apply(projects, lambda m, p, b=None: api(base, master, m, p, b), args.keys_out):
            print(line)
    except ApiError as err:
        raise SystemExit(str(err))
    return 0


if __name__ == "__main__":
    sys.exit(main())
