#!/usr/bin/env python3
"""
JSON-lines bridge between the Node server and TinyTuya (local LAN control of Tuya / Smart Life devices).

One JSON request per stdin line, one JSON reply per stdout line, matched by "id":
  {"id":1,"cmd":"ping"}
  {"id":2,"cmd":"status","devices":[{"id","ip","key","version"}]}      -> {"results":{id:{"dps":{..}}|{"error":".."}}}
  {"id":3,"cmd":"set","device":{...},"dp":"1","value":true}           -> {"ok":true} | {"error":".."}
  {"id":4,"cmd":"probe","ip":"..","candidates":[{"id","key"}]}        -> {"match":{id,version,dps}} | {"error":".."}
Install: python3 -m venv .venv && .venv/bin/pip install tinytuya
"""
import json
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

import tinytuya

VERSIONS = [3.3, 3.4, 3.5, 3.1, 3.2]
out_lock = threading.Lock()


def make(d, version=None):
    dev = tinytuya.Device(
        d["id"], d.get("ip"), d.get("key", ""),
        version=float(version or d.get("version") or 3.3),
        connection_timeout=3, connection_retry_limit=1, connection_retry_delay=0,
        port=int(d.get('port') or 6668),
    )
    dev.set_socketTimeout(3)
    dev.set_socketRetryLimit(1)
    return dev


def status_of(d, version=None):
    try:
        r = make(d, version).status()
    except Exception as e:  # tinytuya normally returns an error dict, but be safe
        return {"error": str(e)}
    if isinstance(r, dict) and isinstance(r.get("dps"), dict):
        return {"dps": r["dps"]}
    return {"error": (r or {}).get("Error", "no data") if isinstance(r, dict) else "no data", "code": (r or {}).get("Err") if isinstance(r, dict) else None}


def cmd_status(req):
    devs = {d["id"]: d for d in req.get("devices", [])}
    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = {i: ex.submit(status_of, d) for i, d in devs.items()}
        return {"results": {i: f.result() for i, f in futs.items()}}


def cmd_set(req):
    d, dp, value = req["device"], str(req["dp"]), req["value"]
    try:
        r = make(d).set_value(dp, value)
    except Exception as e:
        return {"error": str(e)}
    if isinstance(r, dict) and r.get("Error"):
        return {"error": r["Error"]}
    return {"ok": True}


def cmd_probe(req):
    ip, last = req["ip"], "no candidates"
    for c in req.get("candidates", []):
        for v in VERSIONS:
            r = status_of({"id": c["id"], "ip": ip, "key": c["key"], "port": req.get("port")}, v)
            if "dps" in r:
                return {"match": {"id": c["id"], "version": v, "dps": r["dps"]}}
            last = r.get("error", last)
            if str(r.get("code")) == "901":  # nothing listening: no point trying other versions/devices
                return {"error": last}
    return {"error": last}


def cmd_ping(_req):
    return {"ok": True, "tinytuya": getattr(tinytuya, "version", "?")}


HANDLERS = {"status": cmd_status, "set": cmd_set, "probe": cmd_probe, "ping": cmd_ping}


def handle(line):
    try:
        req = json.loads(line)
    except ValueError:
        return
    rid = req.get("id")
    try:
        res = HANDLERS[req["cmd"]](req)
    except Exception as e:
        res = {"error": f"{type(e).__name__}: {e}"}
    res["id"] = rid
    with out_lock:
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


def main():
    with ThreadPoolExecutor(max_workers=6) as ex:
        for line in sys.stdin:
            if line.strip():
                ex.submit(handle, line)


if __name__ == "__main__":
    main()
