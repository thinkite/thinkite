#!/bin/sh
# Puts the browser that comes with thinkite into a folder: get-browser.sh <system> <folder>
#
# It is Blood Browser (https://github.com/context-dot-dev/blood-browser), in the one version that our tests ran with. For
# another one change what stands here, and see that conformance/browser.ts still passes.
set -eu

VERSION=0.1.13

case "$1" in
    linux-x64) file=blood-browser-linux-x64 sum=9ea35971e51934b295c6e6e6606f6ca60de7f0338057a55712b70b9045dd4727 ;;
    linux-arm64) file=blood-browser-linux-arm64 sum=7804af563b09da58992111608d8c2871d61df9f36f351097b1ca785eee4693c9 ;;
    darwin-arm64) file=blood-browser-macos-arm64 sum=6674566a99cc9cb6281ff1d41730f16f9cdbfd57c659cea3025d3b0fd34c5c8e ;;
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
