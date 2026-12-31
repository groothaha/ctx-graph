"""Settings written by one app must read the same in the other.

    python3 tools/settings_parity.py --mac <CtxGraph.app> --app <ctxgraph-app binary> [--work <dir>]

Two copies of the demo graph. The Mac app runs one sequence of settings steps on the first (settings, model profiles,
API keys, folders, work folders, strict mode) and the cross-platform app runs the same steps on the second, both
through their test actions. Then:
  1. the rows match: settings, models, places, each conversation's folders and write flags, and keys.json;
  2. each app opens the copy the other one wrote, and all four readings agree (default and summary model,
     which profiles are ready, which keys are saved, terminal face and size, folders and their use, sandbox keys).
Exit 1 on a difference. macOS only. Test data only: every path points into --work.
"""
import argparse
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from edit_parity import demo, encoded, env  # noqa: E402

I = "d0a1b2c3-0000-4000-8000-00000000000"
STEPS = [
    "setting:experimental|1", "setting:skip_permissions|1",
    "savemodel:my-1|GLM 5.3 · 사내 프록시|custom|glm-5.3||http://127.0.0.1:4000|201",
    "savemodel:my-2|Sol|openrouter|openai/gpt-6.1-sol|deepseek/deepseek-v4.1-flash||202",
    "savemodel:my-3|임시|anthropic|claude-sonnet-5-5|||203",
    "setting:default_model|my-3", "delmodel:my-3",                       # the default goes back to claude
    "savemodel:claude-haiku|Haiku (구독)|subscription|haiku|||3",         # a built-in one renamed
    "setting:summary_model|my-1",
    "setkey:openrouter|sk-or-parity", "setkey:custom|ck-parity", "setkey:anthropic|an-parity", "setkey:anthropic|",
    "setting:custom_base_url|http://127.0.0.1:4000", "setting:or_small|deepseek/deepseek-v4.1-flash",
    "setting:or_vision|z-ai/glm-5.3-flash", "setting:term_face|system", "setting:term_font|15", "setting:show_agents|0",
    "setting:sleep_idle_hours|3", "setting:sleep_idle_hours|6",
    f"addplace:@ROOT@/home/shop/web|{I}3", "addplace:@ROOT@/home/shop/api/../docs/",
    "addplace:@ROOT@/home/nowhere", "renameplace:@ROOT@/home/nowhere|없는 곳",
    f"limited:{I}3|1", f"strict:{I}3|1", f"limited:{I}1|1", f"folder:{I}1|@ROOT@/home/shop/web|1",
    f"addplace:@ROOT@/home/shop/api|{I}1", "removeplace:@ROOT@/home/shop/docs", f"folder:{I}3|@ROOT@/home/shop/api|1",
    f"limited:{I}2|1", f"limited:{I}2|0", f"strict:{I}4|1",
]


def steps(root):
    return [s.replace("@ROOT@", str(root)) for s in STEPS]


def open_mac(app, root, actions):
    spec = ";;".join(["wait:6", *actions, "wait:2", f"settingsview:{root}/view.json", "wait:1", "quit"])
    args = ["open", "-n", "-g", "-W"]
    for k, v in {**env(root), "CTXGRAPH_TEST_ACTIONS": spec}.items():
        args += ["--env", f"{k}={v}"]
    subprocess.run([*args, str(app), "--args", "-AppleLanguages", "(ko)"], timeout=300, check=True)
    return json.loads(Path(f"{root}/view.json").read_text(encoding="utf-8"))


def open_app(exe, root, actions):
    spec = ";;".join(["wait:3000", *actions, "wait:1500", "dump"])
    e = {**os.environ, **env(root), "CTXGRAPH_TEST_ACTIONS": spec, "CTXGRAPH_TEST_DUMP": f"{root}/dump.json"}
    subprocess.run([str(exe)], env=e, timeout=300, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    d = json.loads(Path(f"{root}/dump.json").read_text(encoding="utf-8"))
    if d["errors"]:
        print("page errors:", d["errors"])
        sys.exit(1)
    view = d["prefs"]
    view.pop("open", None)
    return view


def norm(root):
    """the copy's own folder (also as stored: macOS drops a leading /private) → <R>"""
    r = str(root)
    forms = sorted({r, r.removeprefix("/private"), encoded(r)}, key=len, reverse=True)

    def f(v):
        if isinstance(v, str):
            for x in forms:
                v = v.replace(x, "<R>")
            return v
        if isinstance(v, list):
            return [f(x) for x in v]
        if isinstance(v, dict):
            return {k: f(x) for k, x in v.items()}
        return v
    return f


def rows(root):
    con = sqlite3.connect(f"{root}/data/graph.sqlite")
    place = dict(con.execute("SELECT id, path FROM places"))
    out = {
        # current_space and the scan bookkeeping aren't settings the steps touch
        "settings": sorted(r for r in con.execute("SELECT key, value FROM settings")
                           if r[0] not in ("current_space", "last_scan", "scan_at", "lang")),
        "models": sorted(con.execute("SELECT id, name, provider, model, small_model, base_url, sort FROM models")),
        "places": sorted(con.execute("SELECT name, path, sort FROM places")),
        "node_places": sorted((s, place.get(p, p)) for s, p in con.execute("SELECT session_id, place_id FROM node_places")),
        "write": sorted(con.execute("SELECT session_id, write_limited, write_strict, model_id FROM nodes")),
    }
    con.close()
    keys = Path(f"{root}/data/keys.json")
    out["keys.json"] = json.loads(keys.read_text(encoding="utf-8")) if keys.exists() else None
    out["keys.json mode"] = oct(keys.stat().st_mode & 0o777) if keys.exists() else None
    return norm(root)({k: [list(x) if isinstance(x, tuple) else x for x in v] if isinstance(v, list) else v for k, v in out.items()})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mac", required=True, help="CtxGraph.app (a test build: OUT=… ./build.sh)")
    ap.add_argument("--app", required=True, help="crates/ctxgraph-app/target/release/ctxgraph-app")
    ap.add_argument("--work", default=None)
    a = ap.parse_args()
    work = Path(a.work or tempfile.mkdtemp(prefix="settings-parity-")).resolve()
    work.mkdir(parents=True, exist_ok=True)
    ra, rb = work / "mac", work / "app"
    demo(ra)
    demo(rb)
    t = time.time()
    mac_own = norm(ra)(open_mac(Path(a.mac), ra, steps(ra)))
    app_own = norm(rb)(open_app(Path(a.app), rb, steps(rb)))
    print(f"steps in both apps: {time.time() - t:.0f}s")
    t = time.time()
    app_reads_mac = norm(ra)(open_app(Path(a.app), ra, []))
    mac_reads_app = norm(rb)(open_mac(Path(a.mac), rb, []))
    print(f"each app reading the other's copy: {time.time() - t:.0f}s")
    fails = []
    row_a, row_b = rows(ra), rows(rb)
    for k in row_a:
        if row_a[k] != row_b[k]:
            fails.append(f"rows {k}\n  mac: {row_a[k]}\n  app: {row_b[k]}")
    views = {"Mac app, its own copy": mac_own, "this app, its own copy": app_own,
             "this app, the Mac app's copy": app_reads_mac, "Mac app, this app's copy": mac_reads_app}
    base = mac_own
    for name, v in views.items():
        for k in sorted(set(base) | set(v)):
            if base.get(k) != v.get(k):
                fails.append(f"view {k} — {name}\n  Mac app, its own copy: {base.get(k)}\n  {name}: {v.get(k)}")
    (work / "result.json").write_text(json.dumps({"rows": {"mac": row_a, "app": row_b}, "views": views}, ensure_ascii=False, indent=1),
                                      encoding="utf-8")
    if row_a["settings"] == rows_of_demo(work)["settings"]:
        fails.append("the steps changed no settings — did the test actions run?")
    for f in fails:
        print("DIFF", f)
    print("rows:", ", ".join(f"{k} {len(v) if isinstance(v, (list, dict)) else v}" for k, v in row_a.items()))
    if fails:
        sys.exit(1)
    print("same rows, and both apps read both copies the same way")


def rows_of_demo(work):
    root = work / "base"
    demo(root)
    return rows(root)


if __name__ == "__main__":
    main()
