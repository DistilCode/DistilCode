#!/usr/bin/env python3
"""Save GitHub traffic numbers so history outlives GitHub's 14-day window.

Writes into DATA_DIR (default: traffic/):
  clones.csv     date,count,uniques      one row per UTC day
  views.csv      date,count,uniques      one row per UTC day
  referrers.csv  snapshot_date,referrer,count,uniques   (GitHub's 14-day totals, as of that day)
  paths.csv      snapshot_date,path,title,count,uniques (same)

Daily rows are merged by date: days already saved are kept, and days GitHub
still reports are overwritten with its latest numbers (so a partial "today"
gets completed on the next run). Nothing is double counted.
No dependencies beyond the Python standard library.
"""
import csv
import json
import os
import sys
import urllib.request
from datetime import datetime, timezone

API = os.environ.get("GITHUB_API_URL", "https://api.github.com")
REPO = os.environ["REPO"]                # owner/name
TOKEN = os.environ["TRAFFIC_TOKEN"]
DATA_DIR = os.environ.get("DATA_DIR", "traffic")


def get(path):
    req = urllib.request.Request(
        f"{API}/repos/{REPO}/traffic/{path}",
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "traffic-logger",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def merge_daily(name, entries):
    path = os.path.join(DATA_DIR, f"{name}.csv")
    rows = {}
    if os.path.exists(path):
        with open(path, newline="") as f:
            for row in csv.DictReader(f):
                rows[row["date"]] = row
    for e in entries:
        day = e["timestamp"][:10]
        rows[day] = {"date": day, "count": e["count"], "uniques": e["uniques"]}
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["date", "count", "uniques"])
        w.writeheader()
        for day in sorted(rows):
            w.writerow(rows[day])
    return len(rows)


def snapshot(name, fields, items, today):
    path = os.path.join(DATA_DIR, f"{name}.csv")
    cols = ["snapshot_date"] + fields
    kept = []
    if os.path.exists(path):
        with open(path, newline="") as f:
            kept = [r for r in csv.DictReader(f) if r["snapshot_date"] != today]
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(kept)
        for it in items:
            w.writerow({"snapshot_date": today, **{k: it.get(k, "") for k in fields}})


def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    clones = get("clones?per=day")
    views = get("views?per=day")
    referrers = get("popular/referrers")
    paths = get("popular/paths")
    n_c = merge_daily("clones", clones.get("clones", []))
    n_v = merge_daily("views", views.get("views", []))
    snapshot("referrers", ["referrer", "count", "uniques"], referrers, today)
    snapshot("paths", ["path", "title", "count", "uniques"], paths, today)
    print(f"clones: {n_c} days saved, views: {n_v} days saved, "
          f"{len(referrers)} referrers, {len(paths)} paths for {today}")


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as e:
        sys.exit(f"GitHub API error {e.code}: {e.read().decode()[:300]}\n"
                 "Check that the TRAFFIC_TOKEN secret has Administration: Read on this repo.")
