#!/usr/bin/env bash
# build_cli.sh <out dir> <version>: the standalone ctxgraph CLI that the Claude Code plugin downloads (plugin/,
# pinned by tools/pin_plugin.py). One file per OS, needing nothing on the machine: on a Mac both architectures in
# one (lipo); on Linux linked statically against musl, so it runs whatever the glibc; on Windows with the C runtime
# inside (crt-static), so it doesn't need the Visual C++ redistributable. CI (the cli job) and release.yml run it.
set -euo pipefail
OUT=$1
V=$2
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
cd "$(dirname "$0")/../crates/ctxgraph"
build() { rustup target add "$1" > /dev/null; cargo build --release --locked --target "$1"; }
case "$(uname -s)" in
  Darwin)
    build aarch64-apple-darwin
    build x86_64-apple-darwin
    lipo -create -output "$OUT/ctxgraph-$V-universal-apple-darwin" \
      target/aarch64-apple-darwin/release/ctxgraph target/x86_64-apple-darwin/release/ctxgraph
    ;;
  Linux)
    # needs musl-gcc (Ubuntu: musl-tools) for the bundled SQLite and aws-lc
    build x86_64-unknown-linux-musl
    cp target/x86_64-unknown-linux-musl/release/ctxgraph "$OUT/ctxgraph-$V-x86_64-unknown-linux-musl"
    ;;
  MINGW* | MSYS* | CYGWIN*)
    RUSTFLAGS="-C target-feature=+crt-static" build x86_64-pc-windows-msvc
    cp target/x86_64-pc-windows-msvc/release/ctxgraph.exe "$OUT/ctxgraph-$V-x86_64-pc-windows-msvc.exe"
    ;;
  *)
    echo "build_cli.sh: no standalone build for $(uname -s)" >&2
    exit 1
    ;;
esac
ls -la "$OUT"
