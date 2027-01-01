#!/usr/bin/env python3
"""pin_plugin.py <tag>: pin the Claude Code plugin to the standalone CLIs of a published release.

The plugin (plugin/) downloads the ctxgraph CLI from a GitHub release and runs it only when its SHA-256 matches
plugin/cli.lock. This writes that file: it reads the release's SHA256SUMS, downloads every CLI listed there and
checks it against the list, and stops unless all of TARGETS are there for the tag's version. It also sets the
plugin's version (plugin/.claude-plugin/plugin.json) to the release's, so `/plugin update` sees the change.

Run it after publishing the release (a draft's files aren't downloadable yet) and commit what it changes: the
hashes then come from the repository, so a file swapped on GitHub later fails the plugin's check.

    python3 tools/pin_plugin.py v0.3.0
"""
import argparse
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request

REPO = "groothaha/ctx-graph"
# what tools/build_cli.sh makes: ctxgraph-<version>-<target>, .exe on Windows
TARGETS = ["universal-apple-darwin", "x86_64-unknown-linux-musl", "x86_64-pc-windows-msvc"]
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def file_name(version, target):
    return "ctxgraph-%s-%s%s" % (version, target, ".exe" if "windows" in target else "")


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "ctxgraph-pin"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        hint = " (is the release published? a draft's files can't be downloaded)" if e.code == 404 else ""
        sys.exit("pin_plugin: %s: HTTP %d%s" % (url, e.code, hint))
    except urllib.error.URLError as e:
        sys.exit("pin_plugin: %s: %s" % (url, e.reason))


def parse_sums(text):
    """SHA256SUMS lines ("<hash>  <name>", or "<hash> *<name>") → {name: hash}"""
    sums = {}
    for line in text.splitlines():
        m = re.match(r"^([0-9a-f]{64}) [ *](\S+)$", line.strip())
        if m:
            sums[m.group(2)] = m.group(1)
    return sums


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("tag", help="release tag, e.g. v0.3.0")
    ap.add_argument("--base-url", help="where the release's files are (default: its GitHub download folder)")
    ap.add_argument("--plugin", default=os.path.join(ROOT, "plugin"), help="plugin folder (default: plugin/)")
    a = ap.parse_args(argv)
    if not re.match(r"^v\d+\.\d+\.\d+$", a.tag):
        sys.exit("pin_plugin: tag %r isn't vX.Y.Z" % a.tag)
    version = a.tag[1:]
    base = (a.base_url or "https://github.com/%s/releases/download/%s" % (REPO, a.tag)).rstrip("/")

    sums = parse_sums(fetch(base + "/SHA256SUMS").decode("utf-8", "replace"))
    lines = []
    for t in TARGETS:
        name = file_name(version, t)
        if name not in sums:
            sys.exit("pin_plugin: SHA256SUMS has no %s" % name)
        got = hashlib.sha256(fetch(base + "/" + name)).hexdigest()
        if got != sums[name]:
            sys.exit("pin_plugin: %s is %s, but SHA256SUMS says %s" % (name, got, sums[name]))
        lines.append("%s %s" % (t, got))
        print("%s  %s" % (got, name))

    lock = os.path.join(a.plugin, "cli.lock")
    os.makedirs(a.plugin, exist_ok=True)
    with open(lock, "w", encoding="utf-8", newline="\n") as f:
        f.write("# written by tools/pin_plugin.py from the published release %s; the plugin runs no other file\n" % a.tag)
        f.write("version %s\nurl %s\n" % (version, base))
        f.write("".join(l + "\n" for l in lines))
    manifest = os.path.join(a.plugin, ".claude-plugin", "plugin.json")
    if os.path.exists(manifest):
        with open(manifest, encoding="utf-8") as f:
            m = json.load(f)
        m["version"] = version
        with open(manifest, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(m, indent=2, ensure_ascii=False) + "\n")
    try:
        shown = os.path.relpath(lock, ROOT)
    except ValueError:      # Windows: another drive
        shown = lock
    print("wrote %s%s" % (shown, " and the plugin's version" if os.path.exists(manifest) else ""))


if __name__ == "__main__":
    main()
