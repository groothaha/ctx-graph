"""Stands in for `claude` in the app's screen checks (point CTXGRAPH_CLAUDE at a wrapper that runs this).

    claude --version                          a version line
    claude agents --json                      the conversations this stand-in has open and whose process still runs:
                                              [{sessionId, pid, status: "idle", kind, cwd, startedAt (ms)}]
    claude [flags] --resume|--session-id <id> records itself, prints "fake claude <id>", then waits until its
                                              terminal closes (the app ending the tab or putting it to sleep)

State lives in the folder $FAKE_CLAUDE_LIVE: <id>.json per open conversation, and launches.log (one line per start).
"""
import json
import os
import sys
import time


def alive(pid: int) -> bool:
    if os.name == "nt":   # os.kill(pid, 0) would end the process on Windows
        import ctypes
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x1000, False, pid)   # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        ok = k.GetExitCodeProcess(h, ctypes.byref(code))
        k.CloseHandle(h)
        return bool(ok) and code.value == 259     # STILL_ACTIVE
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def main() -> None:
    args = sys.argv[1:]
    live = os.environ.get("FAKE_CLAUDE_LIVE") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "live")
    os.makedirs(live, exist_ok=True)
    if args[:1] == ["--version"]:
        print("2.1.0 (Claude Code)")
        return
    if args[:1] == ["agents"]:
        out = []
        for name in sorted(os.listdir(live)):
            if name.endswith(".json"):
                try:
                    with open(os.path.join(live, name), encoding="utf-8") as f:
                        rec = json.load(f)
                except (OSError, ValueError):
                    continue
                if alive(int(rec.get("pid", 0))):
                    out.append(rec)
        print(json.dumps(out))
        return
    sid = next((args[i + 1] for i, a in enumerate(args[:-1]) if a in ("--resume", "--session-id")), "unknown")
    rec = {"sessionId": sid, "pid": os.getpid(), "status": "idle", "kind": "interactive", "cwd": os.getcwd(),
           "startedAt": int(time.time() * 1000)}
    with open(os.path.join(live, f"{sid}.json"), "w", encoding="utf-8") as f:
        json.dump(rec, f)
    with open(os.path.join(live, "launches.log"), "a", encoding="utf-8") as f:
        f.write(f"{sid} {os.getpid()}\n")
    print(f"fake claude {sid}", flush=True)
    try:
        while sys.stdin.buffer.read1(1024) if hasattr(sys.stdin.buffer, "read1") else sys.stdin.buffer.read(1):
            pass
    except (OSError, ValueError):
        pass


if __name__ == "__main__":
    main()
