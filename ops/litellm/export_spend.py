#!/usr/bin/env python3
"""Daily LiteLLM pilot spend export -> OverClaw Brain Spend snapshot.

Reads per-day, per-team spend from the local LiteLLM proxy
(GET /spend/logs/v2, individual rows, paginated) and team budgets
(GET /team/list), then merges one `litellm_local` stream (plus one
`litellm_local_<team>` stream per project team) into
`08 - QA-and-Monitoring/Spend/YYYY-MM-DD.md` in the `overclaw-spend/1` schema.

Dry run by default (prints the rendered markdown). Pass --write to merge.
Loopback only. Never writes keys. Unknown figures are null, never guessed.
Stdlib only.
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
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
JSON_BLOCK = re.compile(r"```json\s*([\s\S]*?)```")
OWNED_PREFIX = "litellm_local"
PAGE_SIZE = 500


class ExportError(Exception):
    pass


def check_loopback(base):
    if urllib.parse.urlsplit(base).hostname not in LOOPBACK:
        raise SystemExit(f"refusing non-loopback LiteLLM URL {base!r}; the pilot is local-only")
    return base.rstrip("/")


def api_get(base, master_key, path, params=None):
    url = base + path + ("?" + urllib.parse.urlencode(params) if params else "")
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + master_key, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read().decode("utf-8") or "null"), dict(resp.headers)
    except urllib.error.HTTPError as err:
        raise ExportError(f"GET {path}: HTTP {err.code}") from None
    except urllib.error.URLError as err:
        raise ExportError(f"GET {path}: {err.reason}") from None


def parse_logs_page(payload):
    if isinstance(payload, list):
        return payload, 1
    if not isinstance(payload, dict):
        raise ExportError("unexpected /spend/logs/v2 response")
    data = payload.get("data") or []
    total_pages = payload.get("total_pages")
    if total_pages is None:
        total = payload.get("total")
        size = payload.get("page_size") or PAGE_SIZE
        total_pages = max(1, -(-int(total) // int(size))) if total is not None else 1
    return data, int(total_pages)


def fetch_logs(base, master_key, start: dt.date, end_exclusive: dt.date, getter=api_get):
    rows = []
    page = 1
    while True:
        payload, _ = getter(base, master_key, "/spend/logs/v2", {
            "start_date": start.isoformat(),
            "end_date": end_exclusive.isoformat(),
            "page": page,
            "page_size": PAGE_SIZE,
            "sort_by": "startTime",
            "sort_order": "asc",
        })
        data, total_pages = parse_logs_page(payload)
        rows.extend(data)
        if page >= total_pages or not data:
            break
        page += 1
        if page > 1000:
            raise ExportError("too many pages from /spend/logs/v2")
    return rows


def parse_teams(payload):
    teams = payload if isinstance(payload, list) else (payload or {}).get("teams", [])
    out = {}
    for t in teams or []:
        if isinstance(t, dict) and t.get("team_id"):
            out[t["team_id"]] = {
                "alias": t.get("team_alias") or t["team_id"],
                "max_budget": t.get("max_budget"),
                "spend": t.get("spend"),
            }
    return out


def log_day_utc(row):
    raw = str(row.get("startTime") or "")
    if not raw:
        return None
    try:
        t = dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return raw[:10] or None
    if t.tzinfo is None:
        t = t.replace(tzinfo=UTC)
    return t.astimezone(UTC).date().isoformat()


def aggregate(rows, teams, month_start: dt.date, latest_day: dt.date):
    agg = {}
    for row in rows:
        day = log_day_utc(row)
        if not day or not (month_start.isoformat() <= day <= latest_day.isoformat()):
            continue
        spend = row.get("spend")
        if spend is None:
            continue
        tid = row.get("team_id") or "_no_team"
        alias = teams.get(tid, {}).get("alias") if tid != "_no_team" else "no team"
        entry = agg.setdefault(tid, {"alias": alias or tid, "daily": {}, "models": {},
                                     "budget": teams.get(tid, {}).get("max_budget")})
        entry["daily"][day] = entry["daily"].get(day, 0.0) + float(spend)
        model = row.get("model_group") or row.get("model") or "unknown"
        entry["models"][model] = entry["models"].get(model, 0.0) + float(spend)
    return agg


def slug(text):
    return re.sub(r"[^a-z0-9]+", "_", str(text).lower()).strip("_") or "team"


def r6(v):
    return None if v is None else round(float(v), 6)


def usd_stream(sid, label, daily, models, budget, as_of, month_start, month_end, latest_day, status="ok", notes=None):
    s = {
        "id": sid,
        "label": label,
        "entity": "jimmy_grok_bot",
        "visibility": "internal",
        "kind": "usd",
        "status": status,
        "as_of": as_of,
        "source_agent": "luther",
        "period": {"type": "month", "start": month_start.isoformat(), "end": month_end.isoformat(), "basis": "UTC"},
        "source": "ops/litellm/export_spend.py (local LiteLLM /spend/logs/v2 + /team/list)",
    }
    if status == "unavailable":
        s["actual_latest"] = {"date": latest_day.isoformat(), "amount_usd": None, "partial": False}
        s["mtd_usd"] = None
    else:
        mtd = sum(daily.values())
        s["actual_latest"] = {"date": latest_day.isoformat(), "amount_usd": r6(daily.get(latest_day.isoformat(), 0.0)), "partial": False}
        s["mtd_usd"] = r6(mtd)
        top = sorted(models.items(), key=lambda kv: kv[1], reverse=True)[:6]
        if top:
            s["top_drivers"] = [{"name": n, "amount_usd": r6(v), "share_pct": round(v / mtd * 100, 1) if mtd else None, "window": "mtd"} for n, v in top]
    if isinstance(budget, (int, float)):
        s["budget"] = {"amount_usd": float(budget), "period": "month", "label": "%s $%g/30d" % (label, float(budget)), "source": "litellm team budget"}
    else:
        s["budget"] = {"amount_usd": None, "period": "month", "label": "No budget set", "source": "litellm"}
    s["forecast"] = {"month_end_usd": None, "method": "linear", "reported_usd": None}
    if notes:
        s["notes"] = notes
    return s


def build_streams(agg, teams, as_of, month_start, month_end, latest_day, error=None):
    if error:
        return [usd_stream(OWNED_PREFIX, "Local LiteLLM pilot", {}, {}, None, as_of, month_start, month_end, latest_day,
                           status="unavailable", notes="LiteLLM spend could not be read: " + error)]
    total_daily, total_models, total_budget, have_budget = {}, {}, 0.0, False
    streams = []
    for tid, e in sorted(agg.items(), key=lambda kv: kv[1]["alias"]):
        for d, v in e["daily"].items():
            total_daily[d] = total_daily.get(d, 0.0) + v
        for m, v in e["models"].items():
            total_models[m] = total_models.get(m, 0.0) + v
        if isinstance(e["budget"], (int, float)):
            total_budget += float(e["budget"])
            have_budget = True
        streams.append(usd_stream(OWNED_PREFIX + "_" + slug(e["alias"]), "LiteLLM " + e["alias"], e["daily"], e["models"],
                                  e["budget"], as_of, month_start, month_end, latest_day))
    seen = {slug(e["alias"]) for e in agg.values()}
    for tid, t in sorted(teams.items(), key=lambda kv: kv[1]["alias"]):
        if slug(t["alias"]) not in seen:
            # LiteLLM answered and this team had no requests: a real zero.
            if isinstance(t.get("max_budget"), (int, float)):
                total_budget += float(t["max_budget"])
                have_budget = True
            streams.append(usd_stream(OWNED_PREFIX + "_" + slug(t["alias"]), "LiteLLM " + t["alias"], {}, {},
                                      t.get("max_budget"), as_of, month_start, month_end, latest_day))
    total = usd_stream(OWNED_PREFIX, "Local LiteLLM pilot", total_daily, total_models,
                       total_budget if have_budget else None, as_of, month_start, month_end, latest_day)
    return [total] + streams


def extract_snapshot(markdown):
    m = JSON_BLOCK.search(markdown or "")
    if not m:
        return None, None
    try:
        return json.loads(m.group(1)), m
    except json.JSONDecodeError:
        return None, m


def render_new_snapshot(date_str, as_of, streams):
    snap = {"schema": SCHEMA, "date": date_str, "as_of": as_of, "source_agent": "luther", "currency": "USD", "streams": streams}
    fm = ["---", "title: Spend snapshot " + date_str, "type: spend-snapshot", "schema: " + SCHEMA, "date: " + date_str,
          "as_of: " + as_of, "source_agent: luther", "---"]
    return ("\n".join(fm) + "\n\n# Spend snapshot " + date_str
            + "\n\nLiteLLM local pilot export (ops/litellm). Other streams are written by Gunny/Peter.\n\n```json\n"
            + json.dumps(snap, indent=2, ensure_ascii=False) + "\n```\n")


def merge_snapshot(existing_md, date_str, as_of, streams):
    """Replace/append only streams whose id starts with litellm_local; keep one json block."""
    for s in streams:
        if not str(s["id"]).startswith(OWNED_PREFIX):
            raise SystemExit("refusing to write non-LiteLLM stream " + str(s["id"]))
    if not existing_md:
        return render_new_snapshot(date_str, as_of, streams)
    snap, match = extract_snapshot(existing_md)
    if snap is None or match is None or snap.get("schema") != SCHEMA or not isinstance(snap.get("streams"), list):
        raise SystemExit("existing snapshot has no parseable overclaw-spend/1 json block; refusing to overwrite")
    existing = snap["streams"]
    ids = [s.get("id") for s in existing if isinstance(s, dict)]
    for s in streams:
        if s["id"] in ids:
            existing[ids.index(s["id"])] = s
        else:
            existing.append(s)
            ids.append(s["id"])
    snap["streams"] = existing
    rendered = "```json\n" + json.dumps(snap, indent=2, ensure_ascii=False) + "\n```"
    return existing_md[: match.start()] + rendered + existing_md[match.end():]


class Brain:
    def __init__(self, env):
        self.base = (env.get("OVERCLAW_BRAIN_URL") or "https://overclaw.getpractical.tech").rstrip("/")
        self.headers = {
            "Authorization": "Bearer " + env.get("OVERCLAW_BRAIN_TOKEN", ""),
            "X-Agent-Name": env.get("OVERCLAW_AGENT_NAME", "luther"),
            "User-Agent": "overclaw-agent/1.0",
        }
        if env.get("CF_ACCESS_CLIENT_ID") and env.get("CF_ACCESS_CLIENT_SECRET"):
            self.headers["CF-Access-Client-Id"] = env["CF_ACCESS_CLIENT_ID"]
            self.headers["CF-Access-Client-Secret"] = env["CF_ACCESS_CLIENT_SECRET"]

    def _url(self, path):
        return self.base + "/api/brain/doc?path=" + urllib.parse.quote(path, safe="")

    def get(self, path):
        try:
            with urllib.request.urlopen(urllib.request.Request(self._url(path), headers=self.headers), timeout=30) as resp:
                doc = json.loads(resp.read().decode("utf-8"))
                return doc.get("content") if isinstance(doc, dict) else None
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            raise ExportError("Brain read failed: HTTP %d" % err.code) from None
        except urllib.error.URLError as err:
            raise ExportError("Brain read failed: %s" % err.reason) from None

    def put(self, path, content):
        req = urllib.request.Request(self._url(path), data=json.dumps({"content": content}).encode(), method="PUT",
                                     headers=dict(self.headers, **{"Content-Type": "application/json"}))
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status
        except urllib.error.HTTPError as err:
            raise ExportError("Brain write failed: HTTP %d" % err.code) from None


def month_bounds(day):
    return day.replace(day=1), day.replace(day=calendar.monthrange(day.year, day.month)[1])


def run(argv=None, env=None, getter=api_get, brain=None, now=None):
    env = os.environ if env is None else env
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--base-url", default=env.get("LITELLM_BASE_URL", "http://127.0.0.1:4000"))
    ap.add_argument("--date", help="ET snapshot date (default today ET)")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--dry-run", action="store_true", default=True)
    g.add_argument("--write", action="store_true")
    args = ap.parse_args(argv)
    base = check_loopback(args.base_url)
    now = now or dt.datetime.now(tz=UTC)
    snap_date = dt.date.fromisoformat(args.date) if args.date else now.astimezone(ET).date()
    latest_day = snap_date - dt.timedelta(days=1)
    month_start, month_end = month_bounds(latest_day)
    as_of = now.astimezone(ET).replace(microsecond=0).isoformat()

    error = None
    agg, teams = {}, {}
    master = env.get("LITELLM_MASTER_KEY")
    if not master:
        error = "missing env LITELLM_MASTER_KEY"
    else:
        try:
            teams = parse_teams(getter(base, master, "/team/list")[0])
            rows = fetch_logs(base, master, month_start, latest_day + dt.timedelta(days=1), getter)
            agg = aggregate(rows, teams, month_start, latest_day)
        except ExportError as err:
            error = str(err)
    streams = build_streams(agg, teams, as_of, month_start, month_end, latest_day, error)
    path = SPEND_DIR + "/" + snap_date.isoformat() + ".md"

    brain = brain or Brain(env)
    existing = None
    if args.write or env.get("OVERCLAW_BRAIN_TOKEN"):
        try:
            existing = brain.get(path)
        except ExportError as err:
            if args.write:
                raise SystemExit(str(err))
            print("- brain: %s; rendering as new snapshot" % err)
    if error and existing:
        prev, _ = extract_snapshot(existing)
        if prev and any(str(s.get("id", "")).startswith(OWNED_PREFIX) and s.get("status") != "unavailable"
                        for s in prev.get("streams", []) if isinstance(s, dict)):
            # Transient failure: keep the previously exported LiteLLM figures instead of blanking them.
            print("- litellm: unavailable (%s); keeping previously exported litellm_local streams" % error)
            print(existing)
            return {"path": path, "streams": [], "error": error, "markdown": existing, "kept_previous": True}
    merged = merge_snapshot(existing, snap_date.isoformat(), as_of, streams)
    if error:
        print("- litellm: unavailable (%s)" % error)
    else:
        print("- litellm: ok, %d team(s) with traffic, %d team(s) total" % (len(agg), len(teams)))
    print("\n# Rendered %s (%s)\n" % (path, "merged" if existing else "new"))
    print(merged)
    if args.write:
        try:
            print("Brain PUT %s: HTTP %s" % (path, brain.put(path, merged)), file=sys.stderr)
        except ExportError as err:
            raise SystemExit(str(err))
    else:
        print("\n(dry run: nothing written to Brain; pass --write to merge)", file=sys.stderr)
    return {"path": path, "streams": streams, "error": error, "markdown": merged}


if __name__ == "__main__":
    run()
