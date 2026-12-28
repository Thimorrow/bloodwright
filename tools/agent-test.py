"""Black-box agent protocol tests. Launch with the browser paths exported by pw."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
FORM = (ROOT / 'examples' / 'fixture.html').as_uri()
# Blood Browser is optional, so only test it when the caller names it.
ENGINES = ("chromium", "firefox", "webkit") + (("blood",) if os.environ.get("BLOOD_BROWSER") else ())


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
        for engine in ENGINES:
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

    def test_text_and_settling(self):
        page = """<title>Order</title><p>Arrives on <b>3 May</b>.</p><div style="display:contents">Paid</div>
            <p hidden>secret-a<br></p><div style="display:contents;visibility:hidden">secret-d</div><div style="display:contents" aria-hidden="true">secret-e</div><textarea>secret-b</textarea><div contenteditable>secret-c</div><p>See https://x.test/?token=1</p>
            <button onclick="setTimeout(()=>this.textContent='Saved',300)">Save</button>
            <a href="next.html" onclick="event.preventDefault();setTimeout(()=>location=this.href,200)">Next</a>"""
        with tempfile.TemporaryDirectory() as work:
            first, second = Path(work, 'order.html'), Path(work, 'next.html')
            first.write_text('<meta charset=utf-8>' + page, encoding='utf-8')
            second.write_text('<h1>Done</h1><script>setInterval(()=>document.title=performance.now(),20)</script>', encoding='utf-8')
            for engine in ENGINES:
                with self.subTest(engine=engine), session(engine) as p:
                    go = {"op":"goto", "url":first.as_uri()}
                    self.assertNotIn("text", send(p, {"actions":[go]})["observation"]["page"])
                    seen = send(p, {"actions":[go], "includeText":1000})["observation"]["page"]
                    self.assertEqual(seen["text"], "Arrives on 3 May.\nPaid\nSee …\nSave Next")
                    self.assertFalse(seen["textTruncated"])
                    self.assertNotIn("text", send(p, {"includeText":1000})["observation"])
                    short = send(p, {"includeText":7})["observation"]
                    self.assertEqual((short["text"], short["textTruncated"]), ("Arrives", True))
                    self.assertNotIn("text", send(p, {})["observation"])
                    self.assertNotIn("text", send(p, {"includeText":7})["observation"])
                    click = {"op":"click", "selector":"button"}
                    self.assertNotIn("Saved", json.dumps(send(p, {"actions":[click]})))
                    send(p, {"actions":[go]})
                    self.assertIn("Saved", json.dumps(send(p, {"actions":[click], "settleMs":600})))
                    # The document changes while settling and the next one never rests.
                    moved = send(p, {"actions":[{"op":"click", "selector":"a"}], "settleMs":400})
                    self.assertIn("Done", json.dumps(moved))
                    self.assertGreater(moved["elapsedUs"], 9_000_000)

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
