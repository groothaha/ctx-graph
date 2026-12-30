"""Every t("…") key in ui/js must have English: app/Localization/en.py (shared with the Mac app) or tools/app_en.py
(strings only this app uses). Exit 1 and list the missing ones.
    python3 crates/ctxgraph-app/tools/check_i18n.py
"""
import importlib.util
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


en = load(ROOT / "app" / "Localization" / "en.py")
app = load(Path(__file__).with_name("app_en.py"))
known = set(en.EN) | set(en.PLURALS) | set(getattr(en, "EXPLICIT", {})) | set(app.EN) | set(app.PLURALS)
KEY = re.compile(r'\bt\("((?:[^"\\]|\\.)*)"')
missing = {}
for f in sorted((ROOT / "crates" / "ctxgraph-app" / "ui" / "js").glob("*.js")):
    if f.name == "en.js":
        continue
    for n, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
        for k in KEY.findall(line):
            k = json.loads(f'"{k}"')
            if k not in known:
                missing.setdefault(k, f"{f.name}:{n}")
spec = re.compile(r"%(?:lld|ld|d|@)")
bad = [k for k, v in app.EN.items() if sorted(spec.findall(k)) != sorted(spec.findall(v))]
for k, where in missing.items():
    print(f"missing  {where}  {k}")
for k in bad:
    print(f"format   app_en.py  {k}")
print(f"{len(known)} keys known · {len(missing)} missing · {len(bad)} format mismatches")
sys.exit(1 if missing or bad else 0)
