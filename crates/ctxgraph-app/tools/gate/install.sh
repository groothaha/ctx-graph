#!/usr/bin/env bash
# install.sh <nsis|deb|appimage> <folder with CtxGraph_* installers>
# Installs CtxGraph the way a person would (CI: the gate and update jobs) and prints KEY=value lines for
# $GITHUB_ENV: APP (the program to start), CLI (the ctxgraph it ships), and PKGNAME / APPIMAGE_EXTRACT_AND_RUN.
set -euo pipefail
KIND=$1 I=$2
ls -la "$I" >&2
case "$KIND" in
  nsis)
    MSYS_NO_PATHCONV=1 "$(ls "$I"/CtxGraph_*-setup.exe | head -1)" /S   # Git Bash would turn /S into a drive path
    DIR="$(cygpath -u "$LOCALAPPDATA")/CtxGraph"
    ls -la "$DIR" >&2
    APP=$(ls "$DIR"/*.exe | grep -v -i -e '/uninstall.exe$' -e '/ctxgraph.exe$' | head -1)
    CLI="$DIR/ctxgraph.exe" ;;
  deb)
    DEB=$(ls "$I"/CtxGraph_*.deb | head -1)
    sudo apt-get update >&2
    sudo apt-get install -y "$DEB" xvfb >&2
    PKGNAME=$(dpkg-deb -f "$DEB" Package)
    dpkg -L "$PKGNAME" | grep /bin/ >&2
    APP=$(dpkg -L "$PKGNAME" | grep '/bin/' | grep -v '/ctxgraph$' | head -1)
    CLI=$(dpkg -L "$PKGNAME" | grep '/bin/ctxgraph$')
    if ldd "$APP" | grep 'not found' >&2; then exit 1; fi
    echo "PKGNAME=$PKGNAME" ;;
  appimage)
    # an AppImage brings its libraries except the graphics ones tied to the GPU driver (libEGL, libGL, libgbm),
    # which every desktop Linux has and a bare runner doesn't
    sudo apt-get update >&2
    sudo apt-get install -y xvfb libegl1 libgl1 libgbm1 >&2
    APP=$(ls "$I"/CtxGraph_*.AppImage | head -1); chmod +x "$APP"
    (cd "$RUNNER_TEMP" && "$APP" --appimage-extract usr/bin/ctxgraph > /dev/null)   # to compare with the copy
    CLI="$RUNNER_TEMP/squashfs-root/usr/bin/ctxgraph"
    echo "APPIMAGE_EXTRACT_AND_RUN=1" ;;   # unpacks to a temporary folder, removed on exit (runners have no FUSE)
  *) echo "unknown kind $KIND" >&2; exit 2 ;;
esac
[ -f "$APP" ] && [ -f "$CLI" ]
echo "APP=$APP"
echo "CLI=$CLI"
