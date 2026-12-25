"""Black-box agent protocol tests. Launch with the browser paths exported by pw."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
FORM = (ROOT / 'examples' / 'fixture.html').as_uri()


@contextmanager
def session(engine):
    process = subprocess.Popen(
        [ROOT / 'form-test'], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        env={**os.environ, "BLOOD_ENGINE": engine, "BLOOD_AGENT": "1"},
        encoding="utf-8",
    )
    try:
        yield process
    finally:
        process.stdin.close()
        try:
            rc = process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise
        finally:
            process.stdout.close()
        if rc:
            raise RuntimeError(f"{engine} agent exited with {rc}")


def send(p, request):
    p.stdin.write(json.dumps(request) + '\n')
    p.stdin.flush()
    response = json.loads(p.stdout.readline())
    assert response["id"] == request.get("id", "")
    return response


def find(page, role):
    matches = [item["ref"] for item in page["elements"] if item["role"] == role]
    if len(matches) != 1:
        raise AssertionError(f"Expected a single {role}: {page}")
    return matches[0]


class AgentTests(unittest.TestCase):
    def test_interactive(self):
        for engine in ("chromium", "firefox", "webkit"):
            with self.subTest(engine=engine), session(engine) as p:
                first = send(p, {"id":"one","actions":[{"op":"goto", "url":FORM}]})
                self.assertTrue(first["ok"], first)
                page = first["observation"]["page"]
                field, button = find(page, "textbox"), find(page, "button")
                same = send(p, {})
                self.assertEqual(same["observation"], {"kind":"delta","base":1,"revision":2})
                response = send(p, {"id":"two","actions":[
                    {"op":"fill", "ref":field, "value":'Jo "🦊"'},
                    {"op":"click", "ref":button},
                    {"op":"expectText","selector":"output","value":'Hallo Jo "🦊"'},
                ]})
                self.assertTrue(response["ok"], response)
                self.assertEqual(response["completed"], 3)
                again = send(p, {"observe":"full"})
                self.assertEqual(again["observation"]["kind"], "full")
                self.assertEqual(find(again["observation"]["page"], "button"), button)
                # Cross-context references must fail even with a byte-identical page.
                reloaded = send(p, {"reset":True, "actions":[{"op":"goto","url":FORM}]})
                self.assertTrue(reloaded["ok"], reloaded)
                self.assertNotEqual(find(reloaded["observation"]["page"], "textbox"), field)
                stale = send(p, {"actions":[{"op":"fill","ref":field,"value":"never-echo-this"},
                                            {"op":"click","selector":"button"}]})
                self.assertFalse(stale["ok"])
                self.assertEqual(stale["completed"], 0)
                self.assertNotIn("never-echo-this", json.dumps(stale))
                self.assertTrue(send(p, {"close":True})["ok"])

    def test_preflight_and_framing(self):
        with session("chromium") as p:
            p.stdin.write('bad json\n{}\n')
            p.stdin.flush()
            self.assertFalse(json.loads(p.stdout.readline())["ok"])
            self.assertTrue(json.loads(p.stdout.readline())["ok"])
            for actions in [[{"op":"goto","url":FORM},{"op":"eval"}],
                            [{"op":"click","selector":"button"}]*33]:
                self.assertFalse(send(p, {"actions":actions})["ok"])
            self.assertFalse(send(p, {"observe":"full"})["observation"]["page"]["elements"])
            r = send(p, {"actions":[{"op":"goto","url":FORM},{"op":"click","selector":"["},
                                    {"op":"fill","selector":"input","value":"should-not-run"}]})
            self.assertFalse(r["ok"])
            self.assertEqual(r["completed"], 1)
            self.assertTrue(send(p, {"observe":"none"})["ok"])
            self.assertEqual(send(p, {})["observation"]["kind"], "full")


if __name__ == "__main__":
    unittest.main()
