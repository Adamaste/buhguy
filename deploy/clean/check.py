import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path

state = Path(os.environ["STATE_DIRECTORY"]) / "state.json"
now = time.time()
try:
    old = json.loads(state.read_text())
except (FileNotFoundError, ValueError):
    old = {}
maintenance = set(os.environ.get("MAINTENANCE", "").split())
report = {}


def command(*args):
    return subprocess.check_output(args, timeout=4, stderr=subprocess.DEVNULL, text=True)


def unit(name):
    data = command("systemctl", "show", name, "-p", "LoadState,ActiveState,Result,ExecMainExitTimestampMonotonic", "--all")
    values = dict(line.split("=", 1) for line in data.splitlines())
    if values.get("LoadState") != "loaded":
        raise ValueError()
    return values


def probe(name, function):
    try:
        report[name] = function()
    except Exception:
        report[name] = "CHECK_ERROR"


def check(name, service, timer=None):
    info = unit(service)
    active = info["ActiveState"]
    scheduled = unit(timer)["ActiveState"] if timer else "inactive"
    if name in maintenance:
        if active not in ("inactive", "failed") or scheduled != "inactive":
            return "UNEXPECTED_ACTIVITY"
        if name == "backup" and command("systemctl", "show", timer, "-p", "UnitFileState", "--value").strip() != "disabled":
            return "AUTOSTART_ENABLED"
        return "MAINTENANCE"
    if not timer:
        if active != "active":
            return "DOWN"
        if name == "postgres":
            command("pg_isready", "-h", "/var/run/postgresql", "-p", "5432", "-t", "2")
        else:
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args):
                    return None
            client = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
            with client.open("http://127.0.0.1:8787/healthz", timeout=3) as response:
                if response.status != 200 or json.loads(response.read(1024)).get("status") != "ok":
                    return "HEALTH_ERROR"
        return "OK"
    if scheduled != "active":
        return "TIMER_DOWN"
    if active in ("active", "activating"):
        start = old.get("running", {}).get(name, now)
        running[name] = start
        return "STUCK" if now - start > 1800 else "RUNNING"
    if info.get("Result") != "success" or active == "failed":
        return "FAILED"
    end = int(info["ExecMainExitTimestampMonotonic"]) / 1e6
    age = time.clock_gettime(time.CLOCK_MONOTONIC) - end
    if not end or age > (2700 if name == "fns" else 93600):
        return "STALE"
    if name == "backup":
        # A separate backup verifier publishes this timestamp only on success.
        try:
            stamp = Path("/run/buhguy-backup/verified").stat().st_mtime
        except FileNotFoundError:
            return "UNVERIFIED"
        if not 0 <= now - stamp <= min(age + 600, 93600):
            return "UNVERIFIED"
    return "OK"


running = {}
fs = os.statvfs("/")
free = fs.f_bavail * fs.f_frsize / 1048576
report["disk"] = "CRITICAL" if free < 1024 else "LOW" if free < 1536 else "OK"
report["inodes"] = "LOW" if fs.f_files and fs.f_favail <= fs.f_files * .1 else "OK"
elapsed = now - old.get("time", now)
rate = (old.get("free", free) - free) * 60 / elapsed if 45 <= elapsed <= 900 else None
report["growth"] = "BASELINE" if rate is None else "FAST" if rate >= 5 else "OK"
probe("postgres", lambda: check("postgres", "postgresql@18-main.service"))
probe("bank", lambda: check("bank", "finance-bank-ingestion.service"))
for name, prefix in [("fns", "receipt-collector-sync"), ("backup", "receipt-collector-pg-backup")]:
    probe(name, lambda: check(name, prefix + ".service", prefix + ".timer"))

alerts = {k: v for k, v in report.items() if v not in ("OK", "RUNNING", "MAINTENANCE", "BASELINE")}
previous = old.get("alerts", {})
for name in running:
    if name in previous and name not in alerts:
        alerts[name] = previous[name]
last = old.get("last", 0)
if alerts != previous or now - last >= 21600:
    print(json.dumps({"status": report, "free_MiB": round(free), "loss_MiB_min": rate}))
    last = now
tmp = state.with_suffix(".tmp")
tmp.write_text(json.dumps(dict(time=now, free=free, loss_MiB_min=rate, running=running, alerts=alerts, last=last, status=report)))
tmp.replace(state)
