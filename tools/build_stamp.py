"""Fingerprint a successful ./pw build for verification in the same checkout."""
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time

STAMP = Path(".blood/verified-build.sha256")
BINARIES = (Path("form-test"), Path("runner/runner"), Path("api/api"))


def toolchain():
    digest = hashlib.sha256()
    digest.update(os.fsencode(os.environ.get("BLOOD_CPU", "")) + b"\0")
    # Wrappers can delegate to the system compiler, so include both.
    for name in dict.fromkeys(["blood", os.environ.get("BLOOD_CC") or "clang", "clang", "cc"]):
        executable = shutil.which(name)
        digest.update(os.fsencode(name) + b"\0")
        if not executable:
            digest.update(b"missing\0")
            continue
        path = Path(executable).resolve()
        digest.update(os.fsencode(path) + b"\0")
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
    return digest.digest()


def inputs():
    digest = hashlib.sha256(toolchain())
    digest.update(subprocess.check_output(["blood", "--version"]))
    for setting in (platform.system(), platform.machine(), os.environ.get("BLOOD_CC", "")):
        digest.update(setting.encode() + b"\0")
    for binary in BINARIES:
        sources = sorted(p for p in binary.parent.glob("*.blood") if p.is_file())
        lock = binary.parent / "package.lock"
        for path in [*sources, *([lock] if lock.exists() else [])]:
            digest.update(os.fsencode(path) + b"\0")
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def fingerprint(start=None):
    digest = hashlib.sha256()
    for binary in BINARIES:
        if not binary.is_file() or not os.access(binary, os.X_OK):
            return None
        digest.update(hashlib.sha256(binary.read_bytes()).digest())
    current = inputs()
    if start is not None and current != start:
        raise SystemExit("Build inputs changed during compilation. Run ./pw build again.")
    digest.update(current.encode())
    return digest.hexdigest()


def reuse():
    if not STAMP.is_file():
        return False
    checked_at = time.time_ns()
    if STAMP.read_text().strip() != fingerprint():
        return False
    # GitHub restores the original mtimes. The fast paths in pw compare them
    # with checkout times. Keep source edits after validation started visible.
    for binary in BINARIES:
        os.utime(binary, ns=(binary.stat().st_atime_ns, checked_at))
    return True


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "toolchain":
        print(toolchain().hex())
    elif command == "begin":
        STAMP.unlink(missing_ok=True)
        print(inputs())
    elif command == "check":
        sys.exit(not reuse())
    elif command == "save":
        value = fingerprint(sys.argv[2])
        if not value:
            sys.exit("Cannot record this build")
        STAMP.parent.mkdir(exist_ok=True)
        STAMP.write_text(value + "\n")
    else:
        sys.exit("Unknown build stamp command")
