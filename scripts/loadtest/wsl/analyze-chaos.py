"""Timeline of a chaos.sh run: requests/s, p95, errors, Hydra and gateway CPU per 10 s, aligned with
the Valkey events and the gateway's breaker log.

  python3 scripts/loadtest/wsl/analyze-chaos.py scripts/loadtest/results/cache-<STAMP>
"""
import csv, gzip, io, os, re, sys
from datetime import datetime, timezone

base = sys.argv[1]
timeline = open(os.path.join(base, "chaos-timeline.txt")).read()
start = re.search(r"scenario start (\d\d:\d\d:\d\d)Z", timeline).group(1)
events = re.findall(r"(\d\d:\d\d:\d\d)Z t=(\d+)s (.+)", timeline)
breaker = open(os.path.join(base, "chaos-gateway-breaker.log")).read().strip().splitlines()

rows = []
with gzip.open(os.path.join(base, "chaos", "raw.csv.gz"), "rt", newline="") as f:
    r = csv.DictReader(f)
    for x in r:
        if x["metric_name"] in ("http_req_duration", "http_req_failed") and x.get("scenario") == "resource":
            rows.append((x["metric_name"], float(x["timestamp"]), float(x["metric_value"])))
if not rows:
    sys.exit("no rows")
day = datetime.fromtimestamp(rows[0][1], tz=timezone.utc).date()
t0 = datetime.strptime(f"{day} {start}", "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).timestamp()

buckets = {}
for name, ts, v in rows:
    b = int((ts - t0) // 10) * 10
    d = buckets.setdefault(b, {"dur": [], "fail": 0, "n": 0})
    if name == "http_req_duration":
        d["dur"].append(v)
    else:
        d["n"] += 1
        d["fail"] += v

# Hydra / gateway / valkey CPU from the monitor (local time = UTC + offset)
mon = list(csv.DictReader(open(os.path.join(base, "chaos-monitor.csv"))))
def mon_avg(col, lo, hi, off):
    vals = []
    for m in mon:
        h, mi, s = map(int, m["time"].split(":"))
        sec = h * 3600 + mi * 60 + s - off
        if lo <= sec < hi and m.get(col) not in (None, ""):
            vals.append(float(m[col]))
    return sum(vals) / len(vals) if vals else None
sh, sm, ss = map(int, start.split(":"))
start_sec = sh * 3600 + sm * 60 + ss
first = mon[0]["time"].split(":")
off = round(((int(first[0]) * 3600 + int(first[1]) * 60 + int(first[2])) - start_sec) / 3600) * 3600

ev = {int(t) // 10 * 10: what for _, t, what in events}
print("| t (s) | req/s | p95 ms | max ms | errors | hydra CPU% | gateway CPU% | event |")
print("|---|---|---|---|---|---|---|---|")
for b in sorted(buckets):
    if b < 0:
        continue
    d = buckets[b]
    dur = sorted(d["dur"])
    p95 = dur[int(len(dur) * 0.95) - 1] if dur else 0
    errs = f"{(d['fail'] / d['n'] * 100 if d['n'] else 0):.2f}%"
    hy = mon_avg("hydra_cpu_pct", start_sec + b, start_sec + b + 10, off)
    gw = mon_avg("gateway_cpu_pct", start_sec + b, start_sec + b + 10, off)
    f = lambda v: "-" if v is None else f"{v:.0f}"
    print(f"| {b}-{b + 10} | {len(dur) / 10:.0f} | {p95:.1f} | {dur[-1] if dur else 0:.0f} | {errs} | {f(hy)} | {f(gw)} | {ev.get(b, '')} |")
total = sum(d["n"] for d in buckets.values())
failed = sum(d["fail"] for d in buckets.values())
print(f"\ntotal requests {total}, failed {failed:.0f} ({failed / total * 100 if total else 0:.3f}%)")
print("\nbreaker log (UTC):")
for l in breaker:
    print("  " + l)
