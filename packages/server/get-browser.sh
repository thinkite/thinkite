#!/bin/sh
# Puts the browser that comes with thinkite into a folder: get-browser.sh <system> <folder>
#
# It is Blood Browser (https://github.com/context-dot-dev/blood-browser), in the one version that our tests ran with. For
# another one change what stands here, and see that conformance/browser.ts still passes.
set -eu

VERSION=0.1.14

case "$1" in
    linux-x64) file=blood-browser-linux-x64 sum=415e7da0b603b87ada0b6d73ee000b3125f3924b2be27360ba12cc6a5bdd13cd ;;
    linux-arm64) file=blood-browser-linux-arm64 sum=f3b0df5dc4b78b1e15170cfdef8dfdad90ca0632b6ed51c59e82dc6a634d992d ;;
    darwin-arm64) file=blood-browser-macos-arm64 sum=3b7034b0e16f6c9f7e8e8435f79a1896b282276b3d7fa11f0331a3e1addcfe70 ;;
    *) echo "there is no browser for $1" >&2 && exit 1 ;;
esac
notices=2ef435368d05f715096a22e47b72403b9463c4f77eb0a943deffbf5bb77ee3f6

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
from="https://github.com/context-dot-dev/blood-browser/releases/download/v$VERSION"
curl -fsSL --retry 3 "$from/$file.gz" -o "$work/$file.gz"
curl -fsSL --retry 3 "$from/NOTICES.txt" -o "$work/LICENSE-blood-browser"
printf '%s  %s\n' "$sum" "$file.gz" "$notices" LICENSE-blood-browser > "$work/sums"
(cd "$work" && shasum -a 256 -c sums >/dev/null)
gunzip "$work/$file.gz"
chmod 755 "$work/$file"
mkdir -p "$2"
mv "$work/$file" "$2/blood-browser"
mv "$work/LICENSE-blood-browser" "$2"
