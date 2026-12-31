"""Two conversations on a fresh machine, for the step-4 gate (test setup only; the app never runs Python).

    python fixture.py <dir>

Writes <dir>/home/.claude/projects/<folder>/<id>.jsonl for "Alpha" (the session design) and "Beta" (the login page,
which will receive Alpha's context), and <dir>/prompt-beta.json: the UserPromptSubmit input Claude Code would send
when the user writes in Beta. No data folder: the app makes it on first start.
"""
import json
import re
import sys
import time
from pathlib import Path

ALPHA = "1a1a0001-1111-4aaa-8aaa-000000000001"
BETA = "2b2b0002-2222-4bbb-8bbb-000000000002"


def main() -> None:
    out = Path(sys.argv[1]).resolve()
    home = out / "home"
    cwd = home / "shop" / "web"
    cwd.mkdir(parents=True, exist_ok=True)
    proj = home / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(cwd))
    proj.mkdir(parents=True, exist_ok=True)
    now = time.time()
    convs = {
        ALPHA: ("Session design", now - 1800, [
            ("U", "How should the login session work?"),
            ("A", "Use a 15 minute access token and a refresh token in an httpOnly cookie."),
            ("U", "OK, go with that."),
            ("A", "Done: the API now sets the httpOnly refresh cookie."),
        ]),
        BETA: ("Login page", now - 600, [
            ("U", "Build the login page."),
            ("A", "Started the form; waiting on how the session works."),
        ]),
    }
    paths = {}
    for sid, (title, start, turns) in convs.items():
        lines = [{"type": "ai-title", "aiTitle": title, "sessionId": sid}]
        for i, (who, text) in enumerate(turns):
            ts = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(start + i * 60))
            msg = ({"type": "user", "message": {"role": "user", "content": text}, "origin": {"kind": "human"}} if who == "U"
                   else {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}})
            lines.append({**msg, "timestamp": ts, "cwd": str(cwd), "sessionId": sid})
        p = proj / f"{sid}.jsonl"
        p.write_text("\n".join(json.dumps(x, separators=(",", ":")) for x in lines) + "\n", encoding="utf-8")
        paths[sid] = p
    (out / "prompt-beta.json").write_text(json.dumps(
        {"hook_event_name": "UserPromptSubmit", "session_id": BETA, "prompt": "Wire the login form to the API",
         "transcript_path": str(paths[BETA]), "cwd": str(cwd)}), encoding="utf-8")
    print(ALPHA, BETA)


if __name__ == "__main__":
    main()
