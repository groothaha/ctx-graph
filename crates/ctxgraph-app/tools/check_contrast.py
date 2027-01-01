"""Contrast floors for both apps' colours (WCAG 2): fail CI if a token drifts below them.

Reads the light and dark custom properties of crates/ctxgraph-app/ui/css/app.css and the Color.dyn(light, dark)
values of app/Sources/CtxGraph/Theme.swift. Lines, pins and the arrival wave need 3:1 on the canvas (non-text
graphics); small text needs 4.5:1 on what it sits on.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


def parse_css(text):
    """{'light': {...}, 'dark': {...}}: the :root block, then the one inside prefers-color-scheme: dark"""
    dark_at = text.index("@media (prefers-color-scheme: dark)")
    out = {}
    for mode, chunk in (("light", text[:dark_at]), ("dark", text[dark_at:text.index("}", text.index("{", dark_at) + 1) + 1])):
        out[mode] = dict(re.findall(r"--([\w-]+):\s*([^;]+);", chunk))
    return out


def rgb(value, under=None):
    """#RRGGBB, or rgba(r, g, b, a) laid over `under` (an (r, g, b) tuple)"""
    value = value.strip()
    if value.startswith("#"):
        return tuple(int(value[i:i + 2], 16) for i in (1, 3, 5))
    m = re.match(r"rgba?\(([^)]+)\)", value)
    if not m:
        raise ValueError(f"not a colour: {value}")
    parts = [float(x) for x in m.group(1).split(",")]
    a = parts[3] if len(parts) > 3 else 1.0
    if a < 1 and under is None:
        raise ValueError(f"{value} needs a background")
    return tuple(round(a * c + (1 - a) * (under[i] if under else 0)) for i, c in enumerate(parts[:3]))


def lum(c):
    def f(x):
        x /= 255
        return x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4
    r, g, b = c
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)


def ratio(a, b):
    hi, lo = sorted((lum(a), lum(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def main():
    css = parse_css((ROOT / "crates/ctxgraph-app/ui/css/app.css").read_text(encoding="utf-8"))
    white = (255, 255, 255)
    bad = []

    def need(name, fg, bg, floor):
        r = ratio(fg, bg)
        print(f"{'ok ' if r >= floor else 'LOW'} {r:5.2f}:1 (≥ {floor}) {name}")
        if r < floor:
            bad.append(name)

    for mode, v in css.items():
        col = lambda k, under=None: rgb(v[k], under)
        basin, card, panel, chrome = col("basin"), col("card"), col("panel"), col("chrome")
        need(f"{mode}: grey line on the canvas (--pipe)", col("pipe"), basin, 3)
        need(f"{mode}: amber line on the canvas (--flow)", col("flow"), basin, 3)
        need(f"{mode}: arrival wave on the canvas (--wave)", col("wave"), basin, 3)
        need(f"{mode}: meta text on a card", col("meta"), card, 4.5)
        need(f"{mode}: inspector text (--meta) on the panel", col("meta"), panel, 4.5)
        need(f"{mode}: white on a primary button (--accent-fill)", white, col("accent-fill"), 4.5)
        need(f"{mode}: white on a destructive button (--fail-fill)", white, col("fail-fill"), 4.5)
        need(f"{mode}: blue text on the sidebar (--accent-text)", col("accent-text"), chrome, 4.5)
        need(f"{mode}: blue text on the panel (--accent-text)", col("accent-text"), panel, 4.5)

    theme = (ROOT / "app/Sources/CtxGraph/Theme.swift").read_text(encoding="utf-8")
    dyn = {name: (int(a, 16), int(b, 16)) for name, a, b in
           re.findall(r"static let (\w+) = Color\.dyn\(0x([0-9A-Fa-f]{6}), 0x([0-9A-Fa-f]{6})\)", theme)}
    hexrgb = lambda n: ((n >> 16) & 255, (n >> 8) & 255, n & 255)
    for i, mode in enumerate(("light", "dark")):
        basin = hexrgb(dyn["basin"][i])
        for name in ("pipe", "flow", "flowBright"):
            need(f"Mac {mode}: Ink.{name} on the canvas", hexrgb(dyn[name][i]), basin, 3)
        need(f"Mac {mode}: Ink.meta on a card", hexrgb(dyn["meta"][i]), hexrgb(dyn["card"][i]), 4.5)
        # the two apps draw the same lines: same colours
        for name, token in (("pipe", "pipe"), ("flow", "flow")):
            if hexrgb(dyn[name][i]) != rgb(css[mode][token]):
                print(f"LOW  Mac Ink.{name} differs from --{token} in {mode} mode")
                bad.append(f"{mode} {name} parity")

    if bad:
        sys.exit(f"{len(bad)} below the floor: " + "; ".join(bad))
    print("contrast ok")


if __name__ == "__main__":
    main()
