import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import build_stamp


ROOT = Path(__file__).resolve().parents[1]


class VerifyGroupTest(unittest.TestCase):
    def test_failure_does_not_skip_the_next_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tools").mkdir()
            (root / ".reference").mkdir()
            shutil.copy(ROOT / "pw", root / "pw")
            (root / "tools/engines.sh").write_text("CHROMIUM=x FIREFOX=x WEBKIT=x\n")
            (root / "tools/build_stamp.py").touch()
            node = root / "node"
            node.write_text('#!/bin/sh\necho "$1" >> calls\n[ "$1" = tools/spec-gaps-test.mjs ]\n')
            node.chmod(0o755)
            failed = root / ".reference/verify-failed.txt"
            failed.write_text("browser-dom\nspec-gaps-test\n")
            result = subprocess.run(["sh", "pw", "verify", "--failed"], cwd=root,
                                    env=dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"]),
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual((root / "calls").read_text().splitlines(),
                             ["tools/browser-dom.mjs", "tools/spec-gaps-test.mjs"])
            self.assertEqual(failed.read_text(), "browser-dom\n")


class BuildStampTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        for binary in build_stamp.BINARIES:
            binary.parent.mkdir(exist_ok=True)
            binary.write_bytes(b"binary")
            binary.chmod(0o755)
            (binary.parent / "main.blood").write_bytes(b"source")
        Path(".blood").mkdir()

    def test_source_edit_during_compile_prevents_reuse(self):
        Path("tools").mkdir()
        shutil.copy(ROOT / "tools/build_stamp.py", "tools")
        Path("tools/engines.sh").touch()
        shutil.copy(ROOT / "pw", "pw")
        build_stamp.STAMP.write_text("old stamp")
        compiler = Path("blood")
        compiler.write_text("""#!/bin/sh
if [ "$1" = --version ]; then echo test; exit 0; fi
if [ -f form-test ]; then echo edited >> main.blood; fi
""")
        compiler.chmod(0o755)
        result = subprocess.run(["sh", "pw", "build"], capture_output=True, text=True,
                                env=dict(os.environ, PATH=str(Path.cwd()) + os.pathsep + os.environ["PATH"]))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Build inputs changed", result.stderr)
        self.assertFalse(build_stamp.STAMP.exists())

    @patch("build_stamp.subprocess.check_output", return_value=b"compiler")
    def test_restore_refreshes_only_verified_outputs(self, _compiler):
        with patch.dict(os.environ, BLOOD_CPU="generic"):
            build_stamp.STAMP.write_text(build_stamp.fingerprint())
            for binary in build_stamp.BINARIES:
                os.utime(binary, (1, 1))
            with patch.dict(os.environ, BLOOD_CPU="x86-64-v3"):
                self.assertFalse(build_stamp.reuse())
                for binary in build_stamp.BINARIES:
                    self.assertEqual(binary.stat().st_mtime, 1)
            self.assertTrue(build_stamp.reuse())
            for binary in build_stamp.BINARIES:
                source = binary.parent / "main.blood"
                self.assertGreaterEqual(binary.stat().st_mtime_ns, source.stat().st_mtime_ns)

    def test_same_version_replacement_invalidates_stamp(self):
        for name in ("blood", "clang", "cc", "custom-cc"):
            path = Path(name)
            path.write_text("#!/bin/sh\necho same-version\n")
            path.chmod(0o755)
        with patch.dict(os.environ, PATH=str(Path.cwd()), BLOOD_CC="custom-cc"):
            before = build_stamp.fingerprint()
            for name in ("blood", "clang", "cc", "custom-cc"):
                path = Path(name)
                original = path.read_text()
                path.write_text(original + "# replacement\n")
                self.assertNotEqual(before, build_stamp.fingerprint(), name)
                path.write_text(original)

    @patch("build_stamp.subprocess.check_output", return_value=b"compiler")
    def test_only_matching_builds_are_reused(self, compiler):
        before = build_stamp.fingerprint()
        self.assertIsNotNone(before)
        Path("README.md").touch()
        self.assertEqual(before, build_stamp.fingerprint())
        for path in ["runner/extra.blood", "api/package.lock", "extra.blood"]:
            Path(path).touch()
            self.assertNotEqual(before, build_stamp.fingerprint())
            Path(path).unlink()
        compiler.return_value = b"new compiler"
        self.assertNotEqual(before, build_stamp.fingerprint())
        compiler.return_value = b"compiler"
        Path("form-test").write_bytes(b"replacement")
        self.assertNotEqual(before, build_stamp.fingerprint())
        Path("api/api").unlink()
        self.assertIsNone(build_stamp.fingerprint())


if __name__ == "__main__":
    unittest.main()
