"""The Claude Code plugin (plugin/): its launcher fetches the pinned CLI, checks it, and runs hooks and commands.

Runs the launcher the way Claude Code does (sh "<plugin>/scripts/ctxgraph" …, hook JSON on stdin) against the CLI
being tested (CTXGRAPH_BIN), which a server on this machine offers as a release named in a test cli.lock.
"""
from __future__ import annotations

import functools
import hashlib
import http.server
import json
import os
import platform
import shutil
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

from support import A, B, BIN, IS_MAC, IS_WIN, ROOT, Sandbox, two_conversations

SH = shutil.which("sh")
VERSION = "9.9.9"
if IS_WIN:
    TARGET, EXE = "x86_64-pc-windows-msvc", ".exe"
elif IS_MAC:
    TARGET, EXE = "universal-apple-darwin", ""
else:
    TARGET, EXE = ("x86_64-unknown-linux-musl" if platform.machine() == "x86_64" else ""), ""


class _Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


@unittest.skipUnless(BIN and SH and TARGET, "the plugin runs the Rust CLI through sh (Git Bash on Windows)")
class PluginTest(unittest.TestCase):
    def setUp(self):
        self.sb = Sandbox("en")
        two_conversations(self.sb)
        self.plugin = self.sb.dir / "plugin"
        shutil.copytree(ROOT / "plugin", self.plugin)
        self.rel = self.sb.dir / "release"
        self.rel.mkdir()
        self.name = "ctxgraph-%s-%s%s" % (VERSION, TARGET, EXE)
        shutil.copy2(BIN, self.rel / self.name)
        handler = functools.partial(_Quiet, directory=str(self.rel))
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.pin(hashlib.sha256((self.rel / self.name).read_bytes()).hexdigest())
        self.cli = self.sb.app_dir / "plugin" / VERSION / ("ctxgraph" + EXE)
        # the launcher's tools (sh, awk, grep, sha256sum…): on Windows they're Git's, next to its sh
        self.env = {**self.sb.env, "PATH": os.pathsep.join([str(Path(SH).parent), self.sb.env["PATH"]])}

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.sb.close()

    def pin(self, sha: str) -> None:
        url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        # bytes, so Windows writes \n too (write_text's newline= needs Python 3.10)
        (self.plugin / "cli.lock").write_bytes(
            ("# test\nversion %s\nurl %s\n%s %s\n" % (VERSION, url, TARGET, sha)).encode("utf-8"))

    def launch(self, *args: str, input: str = "") -> subprocess.CompletedProcess:
        return subprocess.run([SH, str(self.plugin / "scripts" / "ctxgraph"), *args], input=input, capture_output=True,
                              text=True, encoding="utf-8", env=self.env, timeout=60)

    def hook(self, verb: str, event: str, sid: str) -> subprocess.CompletedProcess:
        data = {"hook_event_name": event, "session_id": sid, "transcript_path": str(self.sb.transcript_path(sid)),
                "prompt": "hi", "cwd": "/tmp"}
        t = time.time()
        r = self.launch(verb, input=json.dumps(data))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertLess(time.time() - t, 5, "hooks never wait for a download")
        return r

    def injected(self) -> int:
        rows = self.sb.q("SELECT version FROM injections WHERE target=? AND source=?", B, A)
        return rows[0][0] if rows else 0

    def wait_for(self, path: Path) -> None:
        end = time.time() + 30
        while not path.exists() and time.time() < end:
            time.sleep(0.2)
        self.assertTrue(path.exists(), "%s never appeared" % path)

    def test_session_start_fetches_the_cli_in_the_background(self):
        old = self.sb.app_dir / "plugin" / "9.9.8"
        old.mkdir(parents=True)
        (old / ("ctxgraph" + EXE)).write_bytes(b"old")
        self.assertEqual(self.hook("hook-start", "SessionStart", B).stdout, "")
        self.wait_for(self.cli)
        self.wait_for_no(self.sb.app_dir / "plugin" / ".fetching")
        self.assertEqual(self.cli.read_bytes(), Path(BIN).read_bytes())
        self.assertFalse(old.exists(), "an earlier version's CLI goes")
        self.assertEqual(sorted(p.name for p in (self.sb.app_dir / "plugin").iterdir()), [VERSION])

    def wait_for_no(self, path: Path) -> None:
        end = time.time() + 30
        while path.exists() and time.time() < end:
            time.sleep(0.2)
        self.assertFalse(path.exists())

    def test_hooks_carry_context_once_the_cli_is_there(self):
        self.sb.run("summarize", A)
        self.sb.run("link", A, B)
        # before the CLI is there: nothing, and no waiting (only the session start fetches)
        self.assertEqual(self.hook("hook", "UserPromptSubmit", B).stdout, "")
        self.assertFalse(self.cli.exists())
        # a command fetches it first, then runs
        r = self.launch("links")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("downloading the ctxgraph CLI %s" % VERSION, r.stderr)
        self.assertIn("goes with the next message", r.stdout)
        self.assertTrue(self.cli.exists())
        out = json.loads(self.hook("hook", "UserPromptSubmit", B).stdout)
        self.assertIn("SUMMARY 1", out["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(self.injected(), 1)
        self.assertIn("up to date (v1)", self.launch("links").stdout)

    def test_a_download_with_another_hash_never_runs(self):
        self.pin("0" * 64)
        r = self.launch("links")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("not the pinned", r.stderr)
        self.assertFalse(self.cli.exists())
        self.assertEqual([p.name for p in (self.sb.app_dir / "plugin").iterdir()], [], "no download left behind")

    def test_stands_aside_while_the_app_hooks_are_in(self):
        self.sb.run("summarize", A)
        self.sb.run("link", A, B)
        self.assertEqual(self.launch("status", B).returncode, 0)     # fetch the CLI
        self.sb.run("install-hooks")
        self.assertEqual(self.hook("hook", "UserPromptSubmit", B).stdout, "", "the app's hooks handle this message")
        self.assertEqual(self.injected(), 0)
        self.sb.run("uninstall-hooks")
        self.assertIn("SUMMARY 1", self.hook("hook", "UserPromptSubmit", B).stdout)
        self.assertEqual(self.injected(), 1)

    def test_without_a_pinned_release(self):
        (self.plugin / "cli.lock").unlink()
        self.assertEqual(self.hook("hook-start", "SessionStart", B).stdout, "")
        r = self.launch("links")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no CLI release pinned yet", r.stderr)

    def test_hook_status_and_the_skill_make_way_for_the_plugin(self):
        self.sb.run("install-hooks")
        skill = self.sb.claude_dir / "skills" / "ctx" / "SKILL.md"
        self.assertTrue(skill.exists())
        settings = self.sb.claude_dir / "settings.json"
        data = json.loads(settings.read_text(encoding="utf-8"))
        data["enabledPlugins"] = {"ctxgraph@ctx-graph": True}
        settings.write_text(json.dumps(data), encoding="utf-8")
        self.assertTrue(json.loads(self.sb.run("hooks-status").stdout)["plugin"])
        self.assertIn("/ctx comes from the plugin", self.sb.run("install-hooks").stdout)
        self.assertFalse(skill.exists(), "one /ctx, the plugin's")


if __name__ == "__main__":
    unittest.main()
