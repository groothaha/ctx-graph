"""tools/pin_plugin.py: pins the plugin to a release's CLIs only when every file matches SHA256SUMS."""
from __future__ import annotations

import contextlib
import functools
import hashlib
import http.server
import importlib.util
import io
import json
import shutil
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("pin_plugin", ROOT / "tools" / "pin_plugin.py")
pin = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pin)


class _Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


class PinPlugin(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.rel = self.tmp / "release"
        self.rel.mkdir()
        self.plugin = self.tmp / "plugin"
        (self.plugin / ".claude-plugin").mkdir(parents=True)
        (self.plugin / ".claude-plugin" / "plugin.json").write_text('{"name": "ctxgraph", "version": "0.0.1"}\n')
        handler = functools.partial(_Quiet, directory=str(self.rel))
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = "http://127.0.0.1:%d" % self.srv.server_address[1]

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def release(self, version="1.2.3", skip=(), wrong=()):
        sums = []
        for t in pin.TARGETS:
            name = pin.file_name(version, t)
            data = ("binary for " + t).encode()
            if t not in skip:
                (self.rel / name).write_bytes(b"tampered" if t in wrong else data)
                sums.append("%s  %s" % (hashlib.sha256(data).hexdigest(), name))
        (self.rel / "SHA256SUMS").write_text("\n".join(sums) + "\n")

    def run_pin(self, tag="v1.2.3"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            pin.main([tag, "--base-url", self.base, "--plugin", str(self.plugin)])
        return out.getvalue()

    def refused(self, tag="v1.2.3"):
        with self.assertRaises(SystemExit) as e, contextlib.redirect_stdout(io.StringIO()):
            self.run_pin(tag)
        self.assertFalse((self.plugin / "cli.lock").exists())
        return str(e.exception.code)

    def test_writes_the_lock_and_the_plugin_version(self):
        self.release()
        self.run_pin()
        lock = (self.plugin / "cli.lock").read_text().splitlines()
        self.assertTrue(lock[0].startswith("#"))
        self.assertEqual(lock[1], "version 1.2.3")
        self.assertEqual(lock[2], "url " + self.base)
        want = ["%s %s" % (t, hashlib.sha256(("binary for " + t).encode()).hexdigest()) for t in pin.TARGETS]
        self.assertEqual(lock[3:], want)
        manifest = json.loads((self.plugin / ".claude-plugin" / "plugin.json").read_text())
        self.assertEqual(manifest, {"name": "ctxgraph", "version": "1.2.3"})

    def test_a_file_that_differs_from_the_sums_is_refused(self):
        self.release(wrong={"x86_64-unknown-linux-musl"})
        self.assertIn("but SHA256SUMS says", self.refused())

    def test_a_missing_target_is_refused(self):
        self.release(skip={"x86_64-pc-windows-msvc"})
        self.assertIn("SHA256SUMS has no ctxgraph-1.2.3-x86_64-pc-windows-msvc.exe", self.refused())

    def test_another_versions_files_dont_count(self):
        self.release(version="1.2.2")
        self.assertIn("has no ctxgraph-1.2.3-", self.refused())

    def test_an_unpublished_release_says_so(self):
        self.assertIn("is the release published?", self.refused())

    def test_the_tag_must_be_a_version(self):
        self.release()
        self.assertIn("isn't vX.Y.Z", self.refused("latest"))


if __name__ == "__main__":
    unittest.main()
