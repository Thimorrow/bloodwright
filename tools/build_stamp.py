"""Fingerprint a successful ./pw build for verification in the same checkout."""
import hashlib
import os
from pathlib import Path
import platform
import subprocess
import sys

STAMP = Path(".blood/verified-build.sha256")
BINARIES = (Path("form-test"), Path("runner/runner"), Path("api/api"))


def fingerprint():
    digest = hashlib.sha256()
    digest.update(subprocess.check_output(["blood", "--version"]))
    for setting in (platform.system(), platform.machine(), os.environ.get("BLOOD_CC", "")):
        digest.update(setting.encode() + b"\0")
    for binary in BINARIES:
        if not binary.is_file() or not os.access(binary, os.X_OK):
            return None
        sources = sorted(p for p in binary.parent.glob("*.blood") if p.is_file())
        lock = binary.parent / "package.lock"
        for path in [binary, *sources, *([lock] if lock.exists() else [])]:
            digest.update(os.fsencode(path) + b"\0")
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


if __name__ == "__main__":
    if sys.argv[1] == "check":
        sys.exit(not STAMP.is_file() or STAMP.read_text().strip() != fingerprint())
    value = fingerprint()
    if not value or sys.argv[1] != "save":
        sys.exit("Cannot record this build")
    STAMP.parent.mkdir(exist_ok=True)
    STAMP.write_text(value + "\n")
