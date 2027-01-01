"""latest.json: what installed copies of the app read to find an update (tauri-plugin-updater).

  release_manifest.py --version 0.2.0 --dir <folder with CtxGraph_0.2.0_* and their .sig> --base-url <where they'll be>
                      [--require nsis,deb,appimage] [--pubkey <base64>]

Each installer's update signature (<file>.sig) goes in whole; the download address is --base-url + the file name.
Stops if a --require'd kind is missing, or if a file was signed with another key than the one installed copies trust
(--pubkey, by default the one in tauri.conf.json) — such an update would be refused on every machine.
The release workflow runs it with the project's key; the CI update test with its throwaway key.
"""
import argparse
import base64
import datetime
import glob
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
# installer kind → (file name ending, manifest keys). The updater looks for "{os}-{arch}-{kind}" first, then
# "{os}-{arch}" (what copies older than the kind keys ask for).
KINDS = {
    "nsis": ("-setup.exe", ["windows-x86_64-nsis", "windows-x86_64"]),
    "deb": (".deb", ["linux-x86_64-deb"]),
    "appimage": (".AppImage", ["linux-x86_64-appimage", "linux-x86_64"]),
}


def key_id(b64):
    """The 8-byte key id in a minisign public key or signature (base64 of the file, as Tauri stores both)."""
    line = base64.b64decode(b64).decode().splitlines()[1]
    return base64.b64decode(line)[2:10]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    ap.add_argument("--dir", required=True)
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--require", default="nsis,deb,appimage")
    ap.add_argument("--pubkey")
    ap.add_argument("--notes", default="")
    a = ap.parse_args()
    if a.pubkey is None:
        with open(os.path.join(HERE, "..", "tauri.conf.json"), encoding="utf-8") as f:
            a.pubkey = json.load(f)["plugins"]["updater"]["pubkey"]
    want = key_id(a.pubkey)
    required = [k for k in a.require.split(",") if k]
    platforms = {}
    for kind, (ending, keys) in KINDS.items():
        files = sorted(glob.glob(os.path.join(a.dir, f"CtxGraph_{a.version}_*{ending}")))
        if not files:
            if kind in required:
                sys.exit(f"no {kind} installer (CtxGraph_{a.version}_*{ending}) in {a.dir}")
            continue
        if len(files) > 1:
            sys.exit(f"more than one {kind} installer: {files}")
        f = files[0]
        try:
            with open(f + ".sig", encoding="utf-8") as s:
                sig = s.read().strip()
        except FileNotFoundError:
            sys.exit(f"{f} has no update signature ({os.path.basename(f)}.sig)")
        if key_id(sig) != want:
            sys.exit(f"{os.path.basename(f)} is signed with another key than the one installed copies trust")
        for k in keys:
            platforms[k] = {"signature": sig, "url": a.base_url + os.path.basename(f)}
    now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    json.dump({"version": a.version, "notes": a.notes, "pub_date": now, "platforms": platforms}, sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
