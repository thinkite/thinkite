#!/usr/bin/env python3
"""Signs the packaged Mac app with rcodesign, as electron-builder does on a Mac.

usage: sign-on-linux.py <Thinkite.app> <rcodesign's options for the certificate...>

rcodesign signs everything within the app, but hands neither the hardened
runtime nor the entitlements down: each program is named here.
"""

import os
import struct
import subprocess
import sys

ENTITLEMENTS = os.path.join(
    os.path.dirname(__file__), "..", "build", "entitlements.mac.plist"
)
MACH_O_64 = 0xFEEDFACF
MH_EXECUTE = 2


def file_type(path: str) -> int | None:
    """The type of a Mach-O file; None for any other file."""
    with open(path, "rb") as file:
        header = file.read(16)
    if len(header) < 16:
        return None
    magic, _cpu, _subtype, kind = struct.unpack("<4I", header)
    return kind if magic == MACH_O_64 else None


def scope(path: str) -> str:
    """How rcodesign names it: an app's main program by the app's folder."""
    folder = os.path.dirname(path)
    if folder.endswith(".app/Contents/MacOS"):
        return folder.removesuffix("/Contents/MacOS")
    return path


def main(app: str, certificate: list[str]) -> None:
    options = ["--code-signature-flags", "runtime"]
    options += ["--entitlements-xml-file", ENTITLEMENTS]
    programs = []
    for folder, _, names in os.walk(app):
        for name in sorted(names):
            path = os.path.join(folder, name)
            kind = None if os.path.islink(path) else file_type(path)
            relative = os.path.relpath(path, app)
            if kind is not None:
                programs.append(path)
            # The app itself is what the options without a scope are for.
            if kind is None or relative.startswith("Contents/MacOS/"):
                continue
            options += ["--code-signature-flags", f"{scope(relative)}:runtime"]
            if kind == MH_EXECUTE:
                options += [
                    "--entitlements-xml-file",
                    f"{scope(relative)}:{ENTITLEMENTS}",
                ]
    rcodesign = os.environ.get("RCODESIGN", "rcodesign")
    subprocess.run([rcodesign, "sign", *certificate, *options, app], check=True)
    # A certificate that isn't the key's own is signed with all the same, and
    # only Apple would say so.
    for program in programs:
        subprocess.run([rcodesign, "verify", program], check=True)


if __name__ == "__main__":
    main(sys.argv[1].rstrip("/"), sys.argv[2:])
