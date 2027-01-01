"""The same graph edits in the Mac app and in the cross-platform app must leave the same rows behind.

    python3 tools/edit_parity.py --mac <CtxGraph.app> --app <ctxgraph-app binary> [--work <dir>]

Makes two copies of the demo graph (tools/demo_graph.py), runs one sequence of editing steps in each app through
its test actions (CTXGRAPH_TEST_ACTIONS: the Mac app's runner in Terminals.swift, the new app's in ui/js/main.js),
then compares spaces, placements, nodes, links, labels and the current workspace. Workspace ids are random, so
they are compared by name; timestamps are left out; each copy's own folder is replaced by <R>. Exit 1 on a difference.
macOS only (the Mac app). Test data only: every path points into --work.
"""
import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
I = "d0a1b2c3-0000-4000-8000-00000000000"     # demo conversations 1–7 (1–4 in the default workspace, 7 in docs)
NEW = "e0a1b2c3-0000-4000-8000-0000000000aa"   # a conversation started in the app (no transcript yet)

# step names are shared by both test runners; "wait" differs (seconds vs ms) and is added per app
STEPS = [
    "newspace:실험", f"addat:{I}5|500|300", f"add:{I}6", "space:기본",
    f"alsoshow:{I}1|실험", f"movenode:{I}2|실험", f"link:{I}4|{I}1", f"link:{I}5|{I}6",
    f"dir:{I}1|{I}3|both", f"unlink:{I}2|{I}3", f"label:{I}3|프론트 화면", f"position:{I}4|900|650",
    f"addat:{I}1|700|300", "renamespace:문서|문서 작업", "movespace:문서 작업|-1",
    f"pending:{NEW}|@ROOT@/home/shop/web|{I}3", f"unplace:{I}1|실험", f"removenode:{I}4",
    f"removenode:{I}5", "undo", f"unlink:{I}1|{I}3", "undo",   # both come back as they were
    f"addto:{I}6|기본", f"addat:{I}7|330|190", "delspace:실험", f"dir:{I}5|{I}6|backward",
    "newspace:", f"alsoshow:{I}3|공간 3", f"movenode:{I}3|문서 작업", f"label:{I}3|", f"label:{I}1|API 설계",
    "space:문서 작업",
]


def encoded(p):
    return "".join(c if c.isascii() and c.isalnum() else "-" for c in p)


def demo(root):
    shutil.rmtree(root, ignore_errors=True)
    subprocess.run([sys.executable, str(ROOT / "tools" / "demo_graph.py"), str(root), "--lang", "ko"],
                   check=True, stdout=subprocess.DEVNULL)


def env(root):
    return {"HOME": f"{root}/home", "CFFIXED_USER_HOME": f"{root}/home", "CTXGRAPH_HOME": f"{root}/data",
            "CLAUDE_CONFIG_DIR": f"{root}/home/.claude", "CTXGRAPH_CLAUDE": "/usr/bin/false", "CTXGRAPH_OFFSCREEN": "1",
            "CTXGRAPH_LANG": "ko"}


def steps(root):
    return [s.replace("@ROOT@", str(root)) for s in STEPS]


def run_mac(app, root, lang="ko"):
    spec = ";;".join(["wait:6", *steps(root), "wait:2", "quit"])
    args = ["open", "-n", "-g", "-W"]
    for k, v in {**env(root), "CTXGRAPH_TEST_ACTIONS": spec}.items():
        args += ["--env", f"{k}={v}"]
    # the Mac app goes by the bundle's preferred language, not CTXGRAPH_LANG: new workspace names must match
    subprocess.run([*args, str(app), "--args", "-AppleLanguages", f"({lang})"], timeout=300, check=True)


def run_app(exe, root):
    spec = ";;".join(["wait:3000", *steps(root), "wait:1500", "dump"])
    e = {**os.environ, **env(root), "CTXGRAPH_TEST_ACTIONS": spec, "CTXGRAPH_TEST_DUMP": f"{root}/dump.json"}
    subprocess.run([str(exe)], env=e, timeout=300, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    d = json.loads(Path(f"{root}/dump.json").read_text(encoding="utf-8"))
    if d["errors"]:
        print("page errors:", d["errors"])
        sys.exit(1)


def rows(root):
    con = sqlite3.connect(f"{root}/data/graph.sqlite")
    name = dict(con.execute("SELECT id, name FROM spaces"))
    r, enc = str(root), encoded(str(root))
    norm = lambda v: v.replace(r, "<R>").replace(enc, "<ENC>") if isinstance(v, str) else v
    out = {
        "spaces": sorted(con.execute("SELECT name, sort FROM spaces")),
        "placements": sorted((s, name.get(sp, sp), x, y) for s, sp, x, y in con.execute("SELECT session_id, space, x, y FROM placements")),
        "nodes": sorted(tuple(norm(v) for v in row) for row in con.execute("SELECT session_id, transcript_path, cwd, model_id FROM nodes")),
        "links": sorted(con.execute("SELECT src, dst FROM links")),
        "labels": sorted(con.execute("SELECT session_id, label FROM labels")),
        "current_space": [name.get(v, v) for (v,) in con.execute("SELECT value FROM settings WHERE key='current_space'")],
    }
    con.close()
    return {k: [list(x) if isinstance(x, tuple) else x for x in v] for k, v in out.items()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mac", required=True, help="CtxGraph.app (a test build: OUT=… ./build.sh)")
    ap.add_argument("--app", required=True, help="crates/ctxgraph-app/target/release/ctxgraph-app")
    ap.add_argument("--work", default=None)
    a = ap.parse_args()
    work = Path(a.work or tempfile.mkdtemp(prefix="edit-parity-")).resolve()
    work.mkdir(parents=True, exist_ok=True)
    ra_root, rb_root = work / "mac", work / "app"
    demo(ra_root)
    demo(rb_root)
    t = time.time()
    run_mac(Path(a.mac), ra_root)
    print(f"Mac app: {time.time() - t:.0f}s")
    t = time.time()
    run_app(Path(a.app), rb_root)
    print(f"cross-platform app: {time.time() - t:.0f}s")
    ra, rb = rows(ra_root), rows(rb_root)
    (work / "rows.json").write_text(json.dumps({"mac": ra, "app": rb}, ensure_ascii=False, indent=1), encoding="utf-8")
    base = rows_of_demo(work)
    diff = [k for k in ra if ra[k] != rb[k]]
    for k in diff:
        print(f"DIFF {k}\n  mac: {ra[k]}\n  app: {rb[k]}")
    unchanged = [k for k in ("spaces", "placements", "links") if ra[k] == base[k]]
    print("rows:", ", ".join(f"{k} {len(v)}" for k, v in ra.items()))
    if unchanged:
        print(f"the steps changed nothing in: {', '.join(unchanged)} — did the test actions run?")
        sys.exit(1)
    if diff:
        sys.exit(1)
    print("same rows in both apps")


def rows_of_demo(work):
    root = work / "base"
    demo(root)
    return rows(root)


if __name__ == "__main__":
    main()
