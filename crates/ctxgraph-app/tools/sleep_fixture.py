"""Three more conversations for the auto-sleep screen check, next to a demo graph (tools/demo_graph.py).

    python sleep_fixture.py <demo dir>

The demo ids share their first 18 characters, and terminal holders are named by that prefix (the Mac app does the
same; real session ids differ there), so tabs need conversations with ids of their own. Prints the ids. Run the
backend's `scan` afterwards so they are in the conversation list.
"""
import json
import re
import sys
import time
from pathlib import Path

IDS = ["5a5a0001-1111-4aaa-8aaa-000000000001", "5b5b0002-2222-4bbb-8bbb-000000000002", "5c5c0003-3333-4ccc-8ccc-000000000003"]


def main() -> None:
    home = Path(sys.argv[1]).resolve() / "home"
    cwd = home / "shop" / "web"
    proj = home / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(cwd))
    proj.mkdir(parents=True, exist_ok=True)
    last = time.time() - 2 * 3600
    for i, sid in enumerate(IDS):
        ts = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t))
        lines = [{"type": "ai-title", "aiTitle": f"Sleep test {'ABC'[i]}", "sessionId": sid},
                 {"type": "user", "message": {"role": "user", "content": "hi"}, "origin": {"kind": "human"},
                  "timestamp": ts(last - 60), "cwd": str(cwd), "sessionId": sid},
                 {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
                  "timestamp": ts(last), "cwd": str(cwd), "sessionId": sid}]
        (proj / f"{sid}.jsonl").write_text("\n".join(json.dumps(x, separators=(",", ":")) for x in lines) + "\n", encoding="utf-8")
    print(" ".join(IDS))


if __name__ == "__main__":
    main()
