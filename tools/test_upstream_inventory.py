import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("upstream_inventory.py")


class InventoryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.write("docs/src/api/class-page.md", """# class: Page
## event: Page.close
## async method: Page.close
* langs: js
## method: Page.close
* langs: java
## property: Page.url = %%-url-%%
```md
## method: Page.example
```
""")
        self.write("docs/src/test-api/class-test.md", """# class: Test
## method: Test.(call)
## method: Test.skip#1
## method: Test.skip#2
""")
        self.write("docs/src/test-reporter-api/class-reporter.md", """# class: Reporter
## optional async method: Reporter.onEnd
""")
        self.write("packages/protocol/spec/page.yml", """Page:
  type: interface
  commands:
    close:
      parameters:
        reason: string
  events:
    close:
  initializer:
    url: string
Other:
  type: object
  properties:
    commands: string
""")
        self.write("tests/page/nested/a.spec.ts")
        self.write("tests/page/a.spec.ts-snapshots/image.png")
        self.write("tests/page/node_modules/pkg/a.spec.js")
        self.write("tests/installation/a.spec.js")

    def write(self, name, content=""):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        return path

    def invoke(self, statuses=None):
        args = [sys.executable, SCRIPT, self.root]
        if statuses is not None:
            args.extend(["--status", self.write("status.json", json.dumps(statuses))])
        return subprocess.run(args, text=True, capture_output=True)

    def test_inventory(self):
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(set(data["items"]), {
            "api.class:Page", "api.class:Test", "api.class:Reporter",
            "api.event:Page.close", "api.method:Page.close", "api.property:Page.url",
            "api.method:Test.(call)", "api.method:Test.skip#1", "api.method:Test.skip#2",
            "api.method:Reporter.onEnd", "protocol.command:Page.close", "protocol.event:Page.close",
            "spec:page/nested/a.spec.ts", "spec:installation/a.spec.js",
        })
        self.assertEqual(data["counts"]["suites"], {"page": 1, "installation": 1})
        self.assertEqual(data["counts"]["statuses"], {"unverified": 14})

    def test_explicit_status_only(self):
        result = self.invoke({"api.method:Page.close": "partial"})
        self.assertEqual(result.returncode, 0, result.stderr)
        items = json.loads(result.stdout)["items"]
        self.assertEqual(items["api.method:Page.close"]["status"], "partial")
        self.assertEqual(items["api.event:Page.close"]["status"], "unverified")

    def test_unknown_id(self):
        result = self.invoke({"api.method:Page.missing": "partial"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("api.method:Page.missing", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_invalid_status(self):
        for value in ([], {"api.method:Page.close": True}, {"api.method:Page.close": " "}):
            with self.subTest(value=value):
                self.assertNotEqual(self.invoke(value).returncode, 0)


if __name__ == "__main__":
    unittest.main()
