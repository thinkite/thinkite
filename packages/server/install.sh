#!/bin/sh
# Installs thinkite, the command line program, or brings it up to date. It does not start it.
#
#   THINKITE_VERSION      a version such as v0.7.0 instead of the one that this script came with
#   THINKITE_INSTALL_DIR  where it goes, by default ~/.local/bin
#   THINKITE_DOWNLOAD     another place to download from
set -eu

# Each release has a copy of this script with its own version here.
VERSION=
RELEASES=https://github.com/thinkite/thinkite/releases

fail() {
    echo "Error: $1" >&2
    exit 1
}

system() {
    case "$(uname -s)" in
        Darwin) os=darwin ;;
        Linux) os=linux ;;
        *) fail "there is no thinkite for $(uname -s), only for macOS and Linux" ;;
    esac
    case "$(uname -m)" in
        arm64 | aarch64) arch=arm64 ;;
        x86_64 | amd64) arch=x64 ;;
        *) fail "there is no thinkite for $(uname -m)" ;;
    esac
    # A shell under Rosetta takes an Apple chip for one of Intel.
    if [ "$os" = darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
        arch=arm64
    fi
    [ "$os-$arch" = darwin-x64 ] && fail "there is no thinkite for Intel Macs"
    if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
        fail "this Linux uses musl, and thinkite needs glibc"
    fi
    echo "$os-$arch"
}

checksum() {
    if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

# Moved within one folder, so that there is always a whole program, also while the old one runs.
put() {
    cp "$work/$1" "$folder/.$1.new"
    chmod 755 "$folder/.$1.new"
    mv -f "$folder/.$1.new" "$folder/$1"
}

main() {
    name="thinkite-$(system).tar.gz"
    folder="${THINKITE_INSTALL_DIR:-$HOME/.local/bin}"
    version="${THINKITE_VERSION:-$VERSION}"
    if [ -n "${THINKITE_DOWNLOAD:-}" ]; then
        from="$THINKITE_DOWNLOAD"
    elif [ -n "$version" ]; then
        from="$RELEASES/download/$version"
    else
        from="$RELEASES/latest/download"
    fi

    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    trap 'exit 1' INT TERM
    echo "Downloading $name"
    curl -fsSL "$from/$name" -o "$work/$name" || fail "cannot download $from/$name"
    curl -fsSL "$from/$name.sha256" -o "$work/sum" || fail "cannot download the checksum of $name"
    [ "$(checksum "$work/$name")" = "$(cut -d ' ' -f 1 "$work/sum")" ] || fail "the checksum of $name is wrong"
    tar -xzf "$work/$name" -C "$work"
    "$work/thinkite" --version >/dev/null || fail "thinkite does not run on this system"

    mkdir -p "$folder"
    # The agent's browser. Processors from before about 2013 cannot run it, and thinkite does without.
    if "$work/blood-browser" --version >/dev/null 2>&1; then put blood-browser; else rm -f "$folder/blood-browser"; fi
    put thinkite
    echo "Installed $("$folder/thinkite" --version) as $folder/thinkite"

    found="$(command -v thinkite || true)"
    if [ -z "$found" ]; then
        printf '\n%s is not on your PATH. Add this to the settings of your shell:\n\n  export PATH="%s:$PATH"\n' "$folder" "$folder"
    elif [ "$found" != "$folder/thinkite" ]; then
        printf '\nYour shell finds another one first: %s\n' "$found"
    fi

    printf '\nTo reach this computer from your other devices:\n\n  thinkite login\n\nTo go on with this version, if an older one is running:\n\n  thinkite start\n'
}

# Only at the end, so that a download that breaks off does nothing.
main
