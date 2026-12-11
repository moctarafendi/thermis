"""Summary of a run.sh results folder: capacity per configuration, then k6 per step with container CPU.

  python3 scripts/loadtest/wsl/analyze.py scripts/loadtest/results/cache-<STAMP> [config,config,...]

For PROFILE=stress runs (7 steps of 1 minute).

Capacity = the last step before the first failing one; a step passes with actual >= 95% of the
expected rate (including its 10 s ramp), p95 < 100 ms and errors < 1%. Default configs: every
<name>-k6.log in the folder.
"""
import csv, glob, json, os, re, sys
from datetime import datetime, timedelta

base = sys.argv[1]
configs = sys.argv[2].split(",") if len(sys.argv) > 2 else sorted(f[: -len("-k6.log")] for f in os.listdir(base) if f.endswith("-k6.log") and not f.startswith("chaos"))
PCTS = [10, 25, 50, 75, 100, 150, 200]
env = open(os.path.join(base, "env.txt")).read()
scale = float(re.search(r"scale=(\S+)", env).group(1))
targets = [round(200 * scale * p / 100) for p in PCTS]
SVC = ["gateway", "hydra", "api", "postgres", "valkey"]

def load_monitor(path):
    rows = []
    if not os.path.exists(path):
        return rows
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            rows.append(r)
    return rows

def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None

out = []
summary_rows = []
for name in configs:
    files = glob.glob(os.path.join(base, name, "summary-*.json"))
    if not files:
        out.append(f"\n### {name}: no summary\n")
        continue
    d = json.load(open(files[0]))
    m = d["metrics"]
    pick = lambda k, s: (m.get(k, {}).get("values", {}) or {}).get(s)
    log = open(os.path.join(base, f"{name}-k6.log"), encoding="utf-8", errors="replace").read()
    t0 = re.search(r'time="([^"]+)Z" level=info msg="\[setup\] puncak', log)
    start_utc = datetime.strptime(t0.group(1), "%Y-%m-%dT%H:%M:%S") if t0 else None
    mon = load_monitor(os.path.join(base, f"{name}-monitor.csv"))
    # monitor time is local HH:MM:SS; find the UTC offset (whole hours) closest to the k6 start
    offset = None
    if start_utc and mon:
        first = datetime.strptime(mon[0]["time"], "%H:%M:%S").time()
        local_first = datetime.combine(start_utc.date(), first)
        offset = timedelta(hours=round((local_first - start_utc).total_seconds() / 3600))
    out.append(f"\n### {name}\n")
    out.append("| step | target it/s | actual it/s | p95 ms | p99 ms | error | " + " | ".join(f"{s} CPU%" for s in SVC) + " | sys CPU% |")
    out.append("|---|---|---|---|---|---|" + "---|" * (len(SVC) + 1))
    best = None
    failed_once = False
    for i, tgt in enumerate(targets, start=1):
        cnt = pick(f"iterations{{scenario:resource,step:{i}}}", "count")
        rate = cnt / 60 if cnt is not None else None
        p95 = pick(f"http_req_duration{{scenario:resource,step:{i}}}", "p(95)")
        p99 = pick(f"http_req_duration{{scenario:resource,step:{i}}}", "p(99)")
        err = pick(f"http_req_failed{{scenario:resource,step:{i}}}", "rate")
        cpu = {}
        if start_utc and mon and offset is not None:
            lo = start_utc + offset + timedelta(seconds=60 * (i - 1) + 15)
            hi = start_utc + offset + timedelta(seconds=60 * i)
            sel = [r for r in mon if lo.time() <= datetime.strptime(r["time"], "%H:%M:%S").time() <= hi.time()]
            for s in SVC + ["sys"]:
                col = "sys_cpu_pct" if s == "sys" else f"{s}_cpu_pct"
                vals = [num(r.get(col)) for r in sel if num(r.get(col)) is not None]
                cpu[s] = sum(vals) / len(vals) if vals else None
        f = lambda v, fmt: "-" if v is None else fmt.format(v)
        out.append(f"| {i} | {tgt} | {f(rate, '{:.0f}')} | {f(p95, '{:.1f}')} | {f(p99, '{:.1f}')} | {f(err * 100 if err is not None else None, '{:.2f}%')} | "
                   + " | ".join(f(cpu.get(s), "{:.0f}") for s in SVC) + f" | {f(cpu.get('sys'), '{:.0f}')} |")
        prev = targets[i - 2] if i > 1 else 1
        expected = (10 * (prev + tgt) / 2 + 50 * tgt) / 60  # 10 s ramp from the previous step, 50 s hold
        ok = rate is not None and rate >= 0.95 * expected and (p95 or 0) < 100 and (err or 0) < 0.01
        if ok and not failed_once:
            best = (tgt, rate, p95, cpu)
        if not ok:
            failed_once = True
    hops = {h: (pick(h, "avg"), pick(h, "p(95)")) for h in ("hop_resource_introspect", "hop_userinfo")}
    dropped = pick("dropped_iterations", "count") or 0
    failed = pick("http_req_failed", "rate") or 0
    reqs = pick("http_reqs", "count")
    out.append("")
    out.append(f"- total requests {reqs:.0f}, failed {failed*100:.2f}%, dropped_iterations {dropped:.0f}")
    for h, (a, p) in hops.items():
        if a is not None:
            out.append(f"- {h}: avg {a:.1f} ms, p95 {p:.1f} ms")
    vk = os.path.join(base, f"{name}-valkey.txt")
    if os.path.exists(vk):
        out.append("- valkey: " + ", ".join(l.strip() for l in open(vk) if l.strip()))
    summary_rows.append((name, best, dropped, failed))

out.insert(0, "## Capacity per config (last step before the first failing one; pass = actual >= 95% of expected rate incl. ramp, p95 < 100 ms, error < 1%)\n")
idx = 1
out.insert(idx, "| config | sustained it/s | req/s (x2) | p95 ms at that step | gateway CPU% | hydra CPU% | total dropped | overall error |")
out.insert(idx + 1, "|---|---|---|---|---|---|---|---|")
for j, (name, best, dropped, failed) in enumerate(summary_rows):
    if best:
        tgt, rate, p95, cpu = best
        line = f"| {name} | {rate:.0f} | {rate*2:.0f} | {p95:.1f} | {cpu.get('gateway') or 0:.0f} | {cpu.get('hydra') or 0:.0f} | {dropped:.0f} | {failed*100:.2f}% |"
    else:
        line = f"| {name} | < {targets[0]} | - | - | - | - | {dropped:.0f} | {failed*100:.2f}% |"
    out.insert(idx + 2 + j, line)
print("\n".join(out))
