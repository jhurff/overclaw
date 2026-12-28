#!/usr/bin/env python3
"""Direct provider usage/cost pull for Siggy, SEE and local workers -> OverClaw Brain.

Reads daily cost straight from provider admin/billing APIs (no gateway in the
prod path), attributes each cost row to a logical project via projects.json,
and renders an `overclaw-spend/1` snapshot for
`08 - QA-and-Monitoring/Spend/YYYY-MM-DD.md`.

Safe by default: runs as a dry run and prints the rendered markdown. Pass
--write to merge into the Brain snapshot. Never fabricates figures: a provider
whose admin key is missing is skipped and named; a project with no successful
provider read gets null amounts, never 0.

Zero third-party dependencies (Python 3.9+ stdlib only).
"""
from __future__ import annotations

import argparse
import calendar
import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

SCHEMA = "overclaw-spend/1"
SPEND_DIR = "08 - QA-and-Monitoring/Spend"
ET = ZoneInfo("America/New_York")
UTC = dt.timezone.utc
USER_AGENT = "overclaw-agent/1.0"
DEFAULT_BRAIN_URL = "https://overclaw.getpractical.tech"
JSON_BLOCK = re.compile(r"```json\s*([\s\S]*?)```")

# Stream metadata mirrors the live Brain snapshots and lib/spend.js.
STREAM_DEFAULTS = {
    "siggy": {
        "stream_id": "siggy_api",
        "label": "Siggy API",
        "entity": "here2fish",
        "visibility": "internal",
        "budget": {"amount_usd": 50, "period": "month", "label": "Siggy $50/mo", "source": "peter"},
        "caps": [
            {"amount_usd": 2, "period": "day", "label": "$2/day"},
            {"amount_usd": 50, "period": "month", "label": "$50/month"},
        ],
    },
    "see": {
        "stream_id": "see_llm",
        "label": "SEE LLM API",
        "entity": "get_practical_tech",
        "visibility": "jimmy_only",
        "budget": {"amount_usd": None, "period": "month", "label": "No budget set", "source": "luther"},
        "caps": [],
    },
    "local-workers": {
        "stream_id": "local_workers_api",
        "label": "Local workers API",
        "entity": "jimmy_grok_bot",
        "visibility": "internal",
        "budget": {"amount_usd": None, "period": "month", "label": "No budget set", "source": "luther"},
        "caps": [],
    },
}

# Provider admin/billing credentials. A provider is skipped (and named) when
# none of its listed env vars is set.
PROVIDER_ENV = {
    "openai": ["OPENAI_ADMIN_KEY"],
    "anthropic": ["ANTHROPIC_ADMIN_KEY"],
    "xai": ["XAI_MANAGEMENT_KEY", "XAI_TEAM_ID"],
}
# Providers Siggy/SEE use that have no public billing API we can call.
MANUAL_PROVIDERS = {
    "gemini": "Google Gemini API spend is only exposed through Cloud Billing (BigQuery export / console); no per-key usage-cost API is called here. Record manually.",
    "perplexity": "Perplexity API has no public billing/usage API (console.perplexity.ai only). Record manually.",
    "neon_ai_gateway": "SEE can route LLM calls through the Neon AI Gateway; its LLM charges are not in OpenAI org costs and are not pulled here. Record manually from Neon.",
}


class ProviderError(Exception):
    pass


def et_today(now: dt.datetime | None = None) -> dt.date:
    now = now or dt.datetime.now(tz=UTC)
    return now.astimezone(ET).date()


def iso_et(now: dt.datetime | None = None) -> str:
    now = now or dt.datetime.now(tz=UTC)
    return now.astimezone(ET).replace(microsecond=0).isoformat()


def month_bounds(day: dt.date) -> tuple[dt.date, dt.date]:
    last = calendar.monthrange(day.year, day.month)[1]
    return day.replace(day=1), day.replace(day=last)


def round_usd(value):
    return None if value is None else round(float(value) + 0.0, 4)


# ---------------------------------------------------------------- HTTP

def http_json(url, headers, method="GET", body=None, timeout=30):
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    for k, v in headers.items():
        req.add_header(k, v)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as err:
        detail = ""
        try:
            detail = err.read().decode("utf-8")[:300]
        except Exception:  # pragma: no cover
            pass
        raise ProviderError(f"HTTP {err.code} from {urllib.parse.urlsplit(url).netloc}{urllib.parse.urlsplit(url).path}: {detail}") from None
    except urllib.error.URLError as err:
        raise ProviderError(f"network error calling {urllib.parse.urlsplit(url).netloc}: {err.reason}") from None


# ---------------------------------------------------------------- providers
# Each fetcher returns rows: {"provider", "date" (UTC YYYY-MM-DD), "amount_usd", "ids": {...}, "name"}

def fetch_openai_costs(admin_key, start: dt.date, end_exclusive: dt.date, http=http_json):
    rows = []
    start_ts = int(dt.datetime.combine(start, dt.time(), tzinfo=UTC).timestamp())
    end_ts = int(dt.datetime.combine(end_exclusive, dt.time(), tzinfo=UTC).timestamp())
    page = None
    for _ in range(50):
        params = [
            ("start_time", str(start_ts)),
            ("end_time", str(end_ts)),
            ("bucket_width", "1d"),
            ("limit", "31"),
            ("group_by", "project_id"),
            ("group_by", "api_key_id"),
        ]
        if page:
            params.append(("page", page))
        url = "https://api.openai.com/v1/organization/costs?" + urllib.parse.urlencode(params)
        _, payload = http(url, {"Authorization": f"Bearer {admin_key}", "User-Agent": USER_AGENT})
        rows.extend(parse_openai_costs(payload))
        if not payload or not payload.get("has_more") or not payload.get("next_page"):
            break
        page = payload["next_page"]
    return rows


def parse_openai_costs(payload):
    rows = []
    for bucket in (payload or {}).get("data", []) or []:
        day = dt.datetime.fromtimestamp(int(bucket["start_time"]), tz=UTC).date().isoformat()
        for res in bucket.get("results", []) or []:
            amount = res.get("amount") or {}
            currency = (amount.get("currency") or "usd").lower()
            if currency != "usd":
                raise ProviderError(f"OpenAI costs returned non-USD currency {currency!r}; refusing to convert")
            value = amount.get("value")
            if value is None:
                continue
            rows.append({
                "provider": "openai",
                "date": day,
                "amount_usd": float(value),
                "ids": {"project_id": res.get("project_id"), "api_key_id": res.get("api_key_id")},
                "name": res.get("line_item") or "openai",
            })
    return rows


def fetch_anthropic_costs(admin_key, start: dt.date, end_exclusive: dt.date, http=http_json):
    rows = []
    page = None
    for _ in range(50):
        params = [
            ("starting_at", dt.datetime.combine(start, dt.time(), tzinfo=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")),
            ("ending_at", dt.datetime.combine(end_exclusive, dt.time(), tzinfo=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")),
            ("bucket_width", "1d"),
            ("limit", "31"),
            ("group_by[]", "workspace_id"),
            ("group_by[]", "description"),
        ]
        if page:
            params.append(("page", page))
        url = "https://api.anthropic.com/v1/organizations/cost_report?" + urllib.parse.urlencode(params)
        _, payload = http(url, {
            "x-api-key": admin_key,
            "anthropic-version": "2023-06-01",
            "User-Agent": USER_AGENT,
        })
        rows.extend(parse_anthropic_costs(payload))
        if not payload or not payload.get("has_more") or not payload.get("next_page"):
            break
        page = payload["next_page"]
    return rows


def parse_anthropic_costs(payload):
    """Anthropic reports `amount` in the lowest currency unit (cents) as a decimal string."""
    rows = []
    for bucket in (payload or {}).get("data", []) or []:
        day = str(bucket.get("starting_at", ""))[:10]
        for res in bucket.get("results", []) or []:
            currency = (res.get("currency") or "USD").upper()
            if currency != "USD":
                raise ProviderError(f"Anthropic cost report returned non-USD currency {currency!r}; refusing to convert")
            if res.get("amount") is None:
                continue
            rows.append({
                "provider": "anthropic",
                "date": day,
                "amount_usd": float(res["amount"]) / 100.0,
                "ids": {"workspace_id": res.get("workspace_id")},
                "name": res.get("description") or res.get("model") or "anthropic",
            })
    return rows


def fetch_xai_usage(mgmt_key, team_id, start: dt.date, end_inclusive: dt.date, http=http_json):
    url = f"https://management-api.x.ai/v1/billing/teams/{urllib.parse.quote(team_id)}/usage"
    body = {
        "analyticsRequest": {
            "timeRange": {
                "startTime": f"{start.isoformat()} 00:00:00",
                "endTime": f"{end_inclusive.isoformat()} 23:59:59",
                "timezone": "Etc/GMT",
            },
            "timeUnit": "TIME_UNIT_DAY",
            "values": [{"name": "usd", "aggregation": "AGGREGATION_SUM"}],
            "groupBy": ["api_key"],
            "filters": [],
        }
    }
    _, payload = http(url, {"Authorization": f"Bearer {mgmt_key}", "User-Agent": USER_AGENT}, method="POST", body=body)
    return parse_xai_usage(payload)


def parse_xai_usage(payload):
    rows = []
    partial = bool((payload or {}).get("limitReached"))
    for series in (payload or {}).get("timeSeries", []) or []:
        labels = series.get("groupLabels") or series.get("group") or []
        key_label = labels[0] if labels else None
        for point in series.get("dataPoints", []) or []:
            vals = point.get("values") or []
            if not vals:
                continue
            rows.append({
                "provider": "xai",
                "date": str(point.get("timestamp", ""))[:10],
                "amount_usd": float(vals[0]),
                "ids": {"api_key": key_label},
                "name": f"xai {key_label}" if key_label else "xai",
            })
    return rows, partial


# ---------------------------------------------------------------- attribution

def load_config(path):
    with open(path, encoding="utf-8") as fh:
        cfg = json.load(fh)
    projects = cfg.get("projects")
    if not isinstance(projects, dict) or not projects:
        raise SystemExit(f"config {path}: 'projects' must be a non-empty object")
    return cfg


def attribute(row, projects):
    """Return the logical project for a cost row, or None when unmapped.

    projects[name][provider] is a list of ids (OpenAI project_id or api_key_id,
    Anthropic workspace_id, xAI api key label). A row matching more than one
    project is treated as ambiguous and left unattributed.
    """
    provider = row["provider"]
    ids = {str(v) for v in (row.get("ids") or {}).values() if v}
    hits = []
    for name, spec in projects.items():
        wanted = {str(v) for v in (spec.get(provider) or [])}
        if ids & wanted:
            hits.append(name)
    return hits[0] if len(hits) == 1 else None


def summarize_projects(rows, projects, provider_status, month_start: dt.date, latest_day: dt.date):
    """Aggregate attributed rows per logical project."""
    out = {}
    unattributed = 0.0
    unattributed_ids = set()
    for name, spec in projects.items():
        meta = dict(STREAM_DEFAULTS.get(name, {}))
        meta.update({k: v for k, v in spec.items() if k in ("stream_id", "label", "entity", "visibility", "budget", "caps")})
        mapped = [p for p in PROVIDER_ENV if spec.get(p)]
        ok = [p for p in mapped if provider_status.get(p, {}).get("state") == "ok"]
        failed = [p for p in mapped if provider_status.get(p, {}).get("state") != "ok"]
        out[name] = {
            "meta": meta,
            "mapped_providers": mapped,
            "ok_providers": ok,
            "failed_providers": failed,
            "daily": {},
            "drivers": {},
        }
    for row in rows:
        if not (month_start.isoformat() <= row["date"] <= latest_day.isoformat()):
            continue
        name = attribute(row, projects)
        if name is None:
            unattributed += row["amount_usd"]
            for v in (row.get("ids") or {}).values():
                if v:
                    unattributed_ids.add(f"{row['provider']}:{v}")
            continue
        proj = out[name]
        proj["daily"][row["date"]] = proj["daily"].get(row["date"], 0.0) + row["amount_usd"]
        dkey = f"{row['provider']}: {row['name']}"
        proj["drivers"][dkey] = proj["drivers"].get(dkey, 0.0) + row["amount_usd"]
    return out, {"amount_usd": round_usd(unattributed), "ids": sorted(unattributed_ids)}


# ---------------------------------------------------------------- snapshot

def build_stream(name, proj, as_of: str, month_start: dt.date, month_end: dt.date, latest_day: dt.date, manual_notes):
    meta = proj["meta"]
    stream = {
        "id": meta.get("stream_id", name),
        "label": meta.get("label", name),
        "entity": meta.get("entity", "here2fish"),
        "visibility": meta.get("visibility", "internal"),
        "kind": "usd",
        "status": "ok",
        "as_of": as_of,
        "source_agent": "luther",
        "period": {"type": "month", "start": month_start.isoformat(), "end": month_end.isoformat(), "basis": "UTC"},
        "source": "ops/spend-pull/pull_provider_spend.py (provider admin/billing APIs)",
    }
    notes = []
    if not proj["mapped_providers"]:
        stream["status"] = "not_collected"
        notes.append("No provider ids mapped for this project in projects.json.")
    elif not proj["ok_providers"]:
        stream["status"] = "unavailable"
        notes.append("No mapped provider could be read: " + ", ".join(
            f"{p} ({provider_reason(p)})" for p in proj["failed_providers"]))
    if stream["status"] in ("ok",) and proj["failed_providers"]:
        stream["status"] = "partial"
        notes.append("Missing providers: " + ", ".join(proj["failed_providers"]) + ".")

    if stream["status"] in ("unavailable", "not_collected"):
        stream["actual_latest"] = {"date": latest_day.isoformat(), "amount_usd": None, "partial": False}
        stream["mtd_usd"] = None
    else:
        latest_amount = proj["daily"].get(latest_day.isoformat(), 0.0)
        mtd = sum(v for d, v in proj["daily"].items() if d <= latest_day.isoformat())
        stream["actual_latest"] = {"date": latest_day.isoformat(), "amount_usd": round_usd(latest_amount), "partial": stream["status"] == "partial"}
        stream["mtd_usd"] = round_usd(mtd)
        drivers = sorted(proj["drivers"].items(), key=lambda kv: kv[1], reverse=True)[:6]
        if drivers:
            stream["top_drivers"] = [
                {"name": n, "amount_usd": round_usd(v), "share_pct": (round(v / mtd * 100, 1) if mtd else None), "window": "mtd"}
                for n, v in drivers
            ]
    stream["budget"] = meta.get("budget") or {"amount_usd": None, "period": "month", "label": "No budget set", "source": "luther"}
    if meta.get("caps"):
        stream["caps"] = meta["caps"]
    stream["forecast"] = {"month_end_usd": None, "method": "linear", "reported_usd": None}
    for m in manual_notes:
        notes.append(m)
    if notes:
        stream["notes"] = " ".join(notes)
    return stream


_REASONS = {}


def provider_reason(p):
    return _REASONS.get(p, "not read")


def extract_snapshot(markdown):
    m = JSON_BLOCK.search(markdown or "")
    if not m:
        return None, None
    try:
        return json.loads(m.group(1)), m
    except json.JSONDecodeError:
        return None, m


def render_new_snapshot(date_str, as_of, streams):
    snap = {
        "schema": SCHEMA,
        "date": date_str,
        "as_of": as_of,
        "source_agent": "luther",
        "currency": "USD",
        "streams": streams,
    }
    private = any(s.get("visibility") == "jimmy_only" for s in streams)
    fm = [
        "---",
        f"title: Spend snapshot {date_str}",
        "type: spend-snapshot",
        f"schema: {SCHEMA}",
        f"date: {date_str}",
        f"as_of: {as_of}",
        "source_agent: luther",
    ]
    if private:
        fm.append("privacy: mixed (contains jimmy_only streams)")
    fm.append("---")
    body = "\n".join(fm) + f"\n\n# Spend snapshot {date_str}\n\nProvider spend pull (ops/spend-pull). Other streams are written by Gunny/Peter.\n\n```json\n"
    body += json.dumps(snap, indent=2, ensure_ascii=False) + "\n```\n"
    return body


def merge_snapshot(existing_md, date_str, as_of, streams, replace_siggy=False):
    """Merge our streams into an existing daily snapshot without touching others.

    - Existing streams keep their position and content.
    - `siggy_api` is owned by Peter/Gunny (producer contract). It is only
      replaced when replace_siggy=True; otherwise our Siggy figures are added as
      a separate `siggy_api_provider` stream.
    - Exactly one json block is kept.
    """
    if not existing_md:
        return render_new_snapshot(date_str, as_of, streams), [s["id"] for s in streams]
    snap, match = extract_snapshot(existing_md)
    if snap is None or match is None:
        raise SystemExit("existing snapshot has no parseable json block; refusing to overwrite")
    if snap.get("schema") != SCHEMA or not isinstance(snap.get("streams"), list):
        raise SystemExit("existing snapshot schema mismatch; refusing to overwrite")
    existing = snap["streams"]
    ids = [s.get("id") for s in existing if isinstance(s, dict)]
    changed = []
    for s in streams:
        s = dict(s)
        if s["id"] == "siggy_api" and "siggy_api" in ids and not replace_siggy:
            s["id"] = "siggy_api_provider"
            s["label"] = s.get("label", "Siggy API") + " (provider APIs)"
        if s["id"] in ids:
            idx = ids.index(s["id"])
            existing[idx] = s
        else:
            existing.append(s)
            ids.append(s["id"])
        changed.append(s["id"])
    snap["streams"] = existing
    rendered = "```json\n" + json.dumps(snap, indent=2, ensure_ascii=False) + "\n```"
    merged = existing_md[: match.start()] + rendered + existing_md[match.end():]
    return merged, changed


# ---------------------------------------------------------------- brain

class BrainError(Exception):
    pass


class Brain:
    def __init__(self, env=None):
        env = env or os.environ
        self.base = (env.get("OVERCLAW_BRAIN_URL") or DEFAULT_BRAIN_URL).rstrip("/")
        self.headers = {
            "Authorization": "Bearer " + env.get("OVERCLAW_BRAIN_TOKEN", ""),
            "X-Agent-Name": env.get("OVERCLAW_AGENT_NAME", "luther"),
            "User-Agent": USER_AGENT,
        }
        if env.get("CF_ACCESS_CLIENT_ID") and env.get("CF_ACCESS_CLIENT_SECRET"):
            self.headers["CF-Access-Client-Id"] = env["CF_ACCESS_CLIENT_ID"]
            self.headers["CF-Access-Client-Secret"] = env["CF_ACCESS_CLIENT_SECRET"]

    def _url(self, path):
        return f"{self.base}/api/brain/doc?path=" + urllib.parse.quote(path, safe="")

    def get(self, path):
        req = urllib.request.Request(self._url(path), headers=self.headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                doc = json.loads(resp.read().decode("utf-8"))
                return doc.get("content") if isinstance(doc, dict) else None
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            raise BrainError(f"Brain read failed: HTTP {err.code}")
        except urllib.error.URLError as err:
            raise BrainError(f"Brain read failed: {err.reason}")

    def put(self, path, content):
        data = json.dumps({"content": content}).encode("utf-8")
        headers = dict(self.headers, **{"Content-Type": "application/json"})
        req = urllib.request.Request(self._url(path), data=data, headers=headers, method="PUT")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status
        except urllib.error.HTTPError as err:
            raise BrainError(f"Brain write failed: HTTP {err.code}")


# ---------------------------------------------------------------- main

def provider_credentials(env):
    creds = {}
    missing = {}
    for p, names in PROVIDER_ENV.items():
        absent = [n for n in names if not env.get(n)]
        if absent:
            missing[p] = absent
        else:
            creds[p] = {n: env[n] for n in names}
    return creds, missing


def run(argv=None, env=None, http=http_json, brain=None, now=None):
    env = os.environ if env is None else env
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--config", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "projects.json"))
    ap.add_argument("--date", help="ET snapshot date YYYY-MM-DD (default: today ET)")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=True, help="default: print rendered snapshot, write nothing")
    mode.add_argument("--write", action="store_true", help="merge into the Brain snapshot")
    ap.add_argument("--replace-siggy", action="store_true", help="replace the existing siggy_api stream instead of adding siggy_api_provider")
    ap.add_argument("--json", action="store_true", help="also print the machine-readable summary")
    args = ap.parse_args(argv)

    cfg = load_config(args.config)
    projects = cfg["projects"]
    snap_date = dt.date.fromisoformat(args.date) if args.date else et_today(now)
    # Latest complete UTC usage day is the day before the snapshot date.
    latest_day = snap_date - dt.timedelta(days=1)
    month_start, month_end = month_bounds(latest_day)
    end_exclusive = latest_day + dt.timedelta(days=1)
    as_of = iso_et(now)

    creds, missing = provider_credentials(env)
    status = {}
    rows = []
    for p in PROVIDER_ENV:
        if p in missing:
            status[p] = {"state": "skipped", "reason": "missing env " + ", ".join(missing[p])}
            _REASONS[p] = status[p]["reason"]
            continue
        try:
            if p == "openai":
                rows.extend(fetch_openai_costs(creds[p]["OPENAI_ADMIN_KEY"], month_start, end_exclusive, http))
            elif p == "anthropic":
                rows.extend(fetch_anthropic_costs(creds[p]["ANTHROPIC_ADMIN_KEY"], month_start, end_exclusive, http))
            elif p == "xai":
                xrows, partial = fetch_xai_usage(creds[p]["XAI_MANAGEMENT_KEY"], creds[p]["XAI_TEAM_ID"], month_start, latest_day, http)
                rows.extend(xrows)
                if partial:
                    status[p] = {"state": "partial", "reason": "limitReached=true (cardinality cap)"}
            status.setdefault(p, {"state": "ok", "reason": ""})
        except ProviderError as err:
            status[p] = {"state": "error", "reason": str(err)}
            _REASONS[p] = str(err)

    summary, unattributed = summarize_projects(rows, projects, status, month_start, latest_day)
    streams = []
    for name, proj in summary.items():
        manual = [MANUAL_PROVIDERS[m] for m in (projects[name].get("manual_providers") or []) if m in MANUAL_PROVIDERS]
        streams.append(build_stream(name, proj, as_of, month_start, month_end, latest_day, manual))

    path = f"{SPEND_DIR}/{snap_date.isoformat()}.md"
    report = {
        "snapshot_path": path,
        "latest_usage_day_utc": latest_day.isoformat(),
        "providers": status,
        "missing_env": missing,
        "unattributed": unattributed,
        "streams": streams,
        "mode": "write" if args.write else "dry-run",
    }

    print("# Provider status")
    for p, st in status.items():
        print(f"- {p}: {st['state']}" + (f" ({st['reason']})" if st["reason"] else ""))
    for p, why in MANUAL_PROVIDERS.items():
        print(f"- {p}: manual/unsupported ({why})")
    if unattributed["ids"]:
        print(f"- unattributed cost rows: ${unattributed['amount_usd']} from {', '.join(unattributed['ids'])}")

    brain = brain or Brain(env)
    existing = None
    read_note = None
    if args.write or env.get("OVERCLAW_BRAIN_TOKEN"):
        try:
            existing = brain.get(path)
        except BrainError as err:
            if args.write:
                raise SystemExit(str(err))
            read_note = str(err)
    if read_note:
        print(f"- brain: could not read existing snapshot ({read_note}); rendering as a new snapshot")
    merged, changed = merge_snapshot(existing, snap_date.isoformat(), as_of, streams, args.replace_siggy)
    print(f"\n# Rendered {path} ({'merged with existing snapshot' if existing else 'new snapshot'}); streams written: {', '.join(changed)}\n")
    print(merged)
    if args.json:
        print(json.dumps(report, indent=2))
    if args.write:
        code = brain.put(path, merged)
        print(f"Brain PUT {path}: HTTP {code}", file=sys.stderr)
    else:
        print("\n(dry run: nothing written to Brain; pass --write to merge)", file=sys.stderr)
    return report


if __name__ == "__main__":
    run()
