#!/bin/sh
# Installs thinkite, or brings it up to date. It is not started.
#
#   THINKITE_VERSION      a version such as v0.1.0 instead of the newest one
#   THINKITE_INSTALL_DIR  where it goes, by default ~/.local/bin
#   THINKITE_DOWNLOAD     another place to download from
set -eu

RELEASES=https://github.com/yyq1025/oc-slim/releases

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
    if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
        fail "this Linux uses musl, and thinkite needs glibc"
    fi
    echo "$os-$arch"
}

checksum() {
    if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

main() {
    name="thinkite-$(system).tar.gz"
    folder="${THINKITE_INSTALL_DIR:-$HOME/.local/bin}"
    if [ -n "${THINKITE_DOWNLOAD:-}" ]; then
        from="$THINKITE_DOWNLOAD"
    elif [ -n "${THINKITE_VERSION:-}" ]; then
        from="$RELEASES/download/$THINKITE_VERSION"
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

    # Moved within one folder, so that there is always a whole program, also while the old one runs.
    mkdir -p "$folder"
    cp "$work/thinkite" "$folder/.thinkite.new"
    chmod 755 "$folder/.thinkite.new"
    mv -f "$folder/.thinkite.new" "$folder/thinkite"
    echo "Installed $("$folder/thinkite" --version) as $folder/thinkite"

    found="$(command -v thinkite || true)"
    if [ -z "$found" ]; then
        printf '\n%s is not on your PATH. Add this to the settings of your shell:\n\n  export PATH="%s:$PATH"\n' "$folder" "$folder"
    elif [ "$found" != "$folder/thinkite" ]; then
        printf '\nYour shell finds another one first: %s\n' "$found"
    fi

    printf '\nThis is an experiment. To give the agent a task in the current folder:\n\n  thinkite run "What does this project do?"\n\nTo start the server:\n\n  thinkite serve\n'
}

# Only at the end, so that a download that breaks off does nothing.
main
